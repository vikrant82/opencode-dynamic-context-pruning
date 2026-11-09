import path from "node:path"
import { Plugin } from "@opencode/plugin"
import type { ToolContext, ToolDefinition } from "@opencode-ai/plugin"
import { z } from "zod"
import { getConfig, type PluginConfig } from "../lib/config"
import { createCompressMessageTool } from "../lib/compress/message"
import { createCompressRangeTool } from "../lib/compress/range"
import { createAgentPruneTool } from "../lib/agent-prune"
import { createDelegatedCompressTool } from "../lib/delegated-compress"
import {
    compressDisabledByOpencode,
    resolveDelegatedCompressHostPermission,
    resolvePruneHostPermission,
    type HostPermissionSnapshot,
} from "../lib/host-permissions"
import { Logger } from "../lib/logger"
import { SessionStateStore, type WithParts } from "../lib/state"
import { isSubAgentSession, resetOnCompaction } from "../lib/state/utils"
import { saveSessionState } from "../lib/state/persistence"
import { PromptStore } from "../lib/prompts/store"
import {
    createChatMessageTransformHandler,
    createCommandExecuteHandler,
    createEventHandler,
    createSystemPromptHandler,
    createToolExecuteAfterHandler,
} from "../lib/hooks"
import {
    adaptV2EventForServer,
    applyModifiedToolResultText,
    applyWithPartsToV2Messages,
    convertV2MessagesToWithParts,
    createV2AdapterRuntime,
    createV2CompatClient,
    extractToolResultText,
    filterContextToolsAndSkillsInPlugin,
    handleGenerateHook,
    handleSideGenerateHttpRequest,
    isWorkProfileEnv,
    normalizeToPermissionConfig,
    parseHostModelRef,
    type V2AdapterRuntime,
} from "./v2-adapter"
import {
    clearPersistedDcpToasts,
    DcpToastRpc,
    setDcpToastRpcEmitter,
} from "./toast-bus"

interface RawHostAgentConfig {
    permission?: unknown
    permissions?: unknown
    prompt?: string
    system?: string
}

interface RawHostCommandConfig {
    model?: unknown
    agent?: string
}

interface RawHostConfig {
    permission?: unknown
    permissions?: unknown
    agent?: Record<string, RawHostAgentConfig | undefined>
    agents?: Record<string, RawHostAgentConfig | undefined>
    mcp?: Record<string, { enabled?: boolean } | undefined>
    instructions?: string[]
    commands?: Record<string, RawHostCommandConfig | undefined>
    command?: Record<string, RawHostCommandConfig | undefined>
}

export interface DcpServerPluginOptions {
    configOverride?: Partial<PluginConfig>
    toastQueuePath?: string
    runtime?: V2AdapterRuntime
    hostPermissionsOverride?: Partial<HostPermissionSnapshot>
}

export async function setupDcpServer(
    ctx: Plugin.Context,
    options?: DcpServerPluginOptions,
): Promise<{
    enabled: boolean
    config?: PluginConfig
    store?: SessionStateStore
    runtime: V2AdapterRuntime
    hostPermissions?: HostPermissionSnapshot
    cleanup: () => Promise<void>
}> {
    const runtime = options?.runtime ?? createV2AdapterRuntime()
    const noopCleanup = async () => {}

    if (!isWorkProfileEnv()) {
        return { enabled: false, runtime, cleanup: noopCleanup }
    }

    const legacyCtx = ctx as Plugin.Context & {
        directory?: string
        worktree?: string
        project?: { id: string; directory: string; worktree: string }
        config?: RawHostConfig
    }
    const directory = ctx.location?.directory ?? legacyCtx.directory ?? process.cwd()
    const worktree =
        ctx.location?.project?.directory ?? legacyCtx.worktree ?? directory

    const latestContextWithParts = new Map<string, WithParts[]>()
    const sessionActiveProvider = runtime.sessionActiveProvider

    const compatClient = createV2CompatClient(ctx, runtime, {
        toastQueuePath: options?.toastQueuePath,
        getLatestContextMessages: (sessionID) => latestContextWithParts.get(sessionID),
        getSessionActiveProvider: (sessionID) => sessionActiveProvider.get(sessionID),
    })

    // Bridge dynamic XDG_CONFIG_HOME to OPENCODE_CONFIG_DIR so verbatim lib/config.ts
    // resolves $XDG_CONFIG_HOME/opencode/dcp.jsonc even when XDG_CONFIG_HOME is set after module load.
    const prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR
    if (!prevOpencodeConfigDir && process.env.XDG_CONFIG_HOME) {
        process.env.OPENCODE_CONFIG_DIR = path.join(process.env.XDG_CONFIG_HOME, "opencode")
    }
    let baseConfig: PluginConfig
    try {
        baseConfig = getConfig({
            client: compatClient,
            project: legacyCtx.project ?? { id: "default", directory, worktree },
            directory,
            worktree,
            serverUrl: new URL("http://localhost"),
            $: undefined,
        })
    } finally {
        if (prevOpencodeConfigDir === undefined) {
            delete process.env.OPENCODE_CONFIG_DIR
        } else {
            process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir
        }
    }

    const config: PluginConfig = options?.configOverride
        ? {
              ...baseConfig,
              ...options.configOverride,
              commands: {
                  ...baseConfig.commands,
                  ...(options.configOverride.commands ?? {}),
              },
              manualMode: {
                  ...baseConfig.manualMode,
                  ...(options.configOverride.manualMode ?? {}),
              },
              compress: {
                  ...baseConfig.compress,
                  ...(options.configOverride.compress ?? {}),
              },
              prune: {
                  ...baseConfig.prune,
                  ...(options.configOverride.prune ?? {}),
              },
              delegatedCompress: {
                  ...baseConfig.delegatedCompress,
                  ...(options.configOverride.delegatedCompress ?? {}),
                  nudge: {
                      ...baseConfig.delegatedCompress.nudge,
                      ...(options.configOverride.delegatedCompress?.nudge ?? {}),
                  },
              },
              turnProtection: {
                  ...baseConfig.turnProtection,
                  ...(options.configOverride.turnProtection ?? {}),
              },
              strategies: {
                  ...baseConfig.strategies,
                  ...(options.configOverride.strategies ?? {}),
              },
              experimental: {
                  ...baseConfig.experimental,
                  ...(options.configOverride.experimental ?? {}),
              },
          }
        : baseConfig

    if (!config.enabled) {
        return { enabled: false, config, runtime, cleanup: noopCleanup }
    }

    const logger = new Logger(config.debug)
    const store = new SessionStateStore()
    const prompts = new PromptStore(
        logger,
        directory,
        config.experimental.customPrompts,
    )

    const rawHostCfg: RawHostConfig =
        ctx.options && typeof ctx.options === "object"
            ? (ctx.options as RawHostConfig)
            : legacyCtx.config && typeof legacyCtx.config === "object"
              ? legacyCtx.config
              : {}

    const discoveredAgentPrompts: Record<string, string> = {}
    const discoveredAgentPermissions: Record<
        string,
        ReturnType<typeof normalizeToPermissionConfig>
    > = {}
    if (typeof ctx.agent?.list === "function") {
        try {
            const agentListResult = await ctx.agent.list()
            const agents = Array.isArray(agentListResult)
                ? agentListResult
                : Array.isArray((agentListResult as { data?: unknown })?.data)
                  ? (agentListResult as { data: any[] }).data
                  : undefined
            if (Array.isArray(agents)) {
                for (const agent of agents) {
                    if (!agent || typeof agent !== "object") continue
                    const prompt =
                        typeof (agent as any).system === "string"
                            ? (agent as any).system
                            : typeof (agent as any).prompt === "string"
                              ? (agent as any).prompt
                              : undefined
                    if (prompt !== undefined) {
                        if (typeof (agent as any).id === "string" && (agent as any).id) {
                            discoveredAgentPrompts[(agent as any).id] = prompt
                        }
                        if (typeof agent.name === "string" && agent.name) {
                            discoveredAgentPrompts[agent.name] = prompt
                        }
                    }
                    const rawAgentPerm =
                        (agent as any).permission ?? (agent as any).permissions
                    if (rawAgentPerm !== undefined) {
                        const normalized = normalizeToPermissionConfig(rawAgentPerm)
                        if (typeof (agent as any).id === "string" && (agent as any).id) {
                            discoveredAgentPermissions[(agent as any).id] = normalized
                        }
                        if (typeof agent.name === "string" && agent.name) {
                            discoveredAgentPermissions[agent.name] = normalized
                        }
                    }
                }
            }
        } catch {
            // Ignore optional host agent discovery failures
        }
    }

    let discoveredMcpServers: string[] | undefined
    if (typeof ctx.mcp?.list === "function") {
        try {
            const mcpListResult = await ctx.mcp.list()
            const mcpList = Array.isArray(mcpListResult)
                ? mcpListResult
                : Array.isArray((mcpListResult as { data?: unknown })?.data)
                  ? (mcpListResult as { data: any[] }).data
                  : undefined
            if (Array.isArray(mcpList)) {
                discoveredMcpServers = mcpList
                    .filter((m) => {
                        if (!m || typeof m.name !== "string") return false
                        const statusValue =
                            typeof m.status === "string"
                                ? m.status
                                : m.status && typeof m.status === "object"
                                  ? (m.status as { status?: unknown }).status
                                  : undefined
                        return statusValue !== "disabled"
                    })
                    .map((m) => m.name)
            }
        } catch {
            // Ignore optional host MCP discovery failures
        }
    }

    const rawHostAgents = {
        ...(rawHostCfg.agents ?? {}),
        ...(rawHostCfg.agent ?? {}),
    }

    const hostPermissions: HostPermissionSnapshot = {
        global:
            options?.hostPermissionsOverride?.global ??
            normalizeToPermissionConfig(
                rawHostCfg.permission ?? rawHostCfg.permissions,
            ),
        agents: {
            ...discoveredAgentPermissions,
            ...Object.fromEntries(
                Object.entries(rawHostAgents).map(([name, agent]) => [
                    name,
                    normalizeToPermissionConfig(
                        agent?.permission ?? agent?.permissions,
                    ),
                ]),
            ),
            ...(options?.hostPermissionsOverride?.agents ?? {}),
        },
        mcpServers:
            options?.hostPermissionsOverride?.mcpServers ??
            discoveredMcpServers ??
            Object.entries(rawHostCfg.mcp ?? {})
                .filter(([, mcpCfg]) => mcpCfg?.enabled !== false)
                .map(([name]) => name),
        instructions:
            options?.hostPermissionsOverride?.instructions ??
            (Array.isArray(rawHostCfg.instructions) ? [...rawHostCfg.instructions] : []),
        agentPrompts:
            options?.hostPermissionsOverride?.agentPrompts ?? {
                ...discoveredAgentPrompts,
                ...Object.fromEntries(
                    Object.entries(rawHostAgents).flatMap(([name, agent]) => {
                        const p =
                            typeof agent?.prompt === "string"
                                ? agent.prompt
                                : typeof agent?.system === "string"
                                  ? agent.system
                                  : undefined
                        return p !== undefined ? [[name, p]] : []
                    }),
                ),
            },
        seenToolDefinitions:
            options?.hostPermissionsOverride?.seenToolDefinitions ?? new Map(),
    }

    const preGlobalPrunePermission = resolvePruneHostPermission({
        global: hostPermissions.global,
        agents: {},
    })
    if (preGlobalPrunePermission === "deny") {
        config.prune.permission = "deny"
    }
    const preGlobalDelegatedCompressPermission = resolveDelegatedCompressHostPermission({
        global: hostPermissions.global,
        agents: {},
    })
    if (preGlobalDelegatedCompressPermission === "deny") {
        config.delegatedCompress.permission = "deny"
    }
    if (
        config.compress.permission !== "deny" &&
        compressDisabledByOpencode(hostPermissions.global)
    ) {
        config.compress.permission = "deny"
    }

    const systemPromptHandler = createSystemPromptHandler(
        store,
        logger,
        config,
        prompts,
        compatClient,
    )

    const chatMessageTransformHandler = createChatMessageTransformHandler(
        compatClient,
        store,
        logger,
        config,
        prompts,
        hostPermissions,
        directory,
    )

    const commandExecuteHandler = createCommandExecuteHandler(
        compatClient,
        store,
        logger,
        config,
        directory,
        hostPermissions,
        prompts,
    )

    const toolExecuteAfterHandler = createToolExecuteAfterHandler(
        compatClient,
        store,
        logger,
        config,
        hostPermissions,
    )

    const eventHandler = createEventHandler(store, logger)
    const disposers: Array<() => Promise<void> | void> = []

    if (typeof ctx.tool?.hook === "function") {
        const afterHookReg = await ctx.tool.hook("execute.after", async (event: any) => {
            if (event?.status !== "completed" || !event?.result) return
            const rawTool = String(event?.tool ?? "")
            const sessionID = String(event?.sessionID ?? "")
            const callID = String(event?.id ?? event?.callID ?? "")
            if (!sessionID || !callID || !rawTool) return
            const originalText = extractToolResultText(event.result)
            const outputObj = {
                output: originalText,
                metadata: event.metadata,
            }
            await toolExecuteAfterHandler(
                {
                    tool: rawTool,
                    sessionID,
                    callID,
                    args: event.input,
                },
                outputObj,
            )
            if (outputObj.output !== originalText) {
                applyModifiedToolResultText(event.result, outputObj.output)
            }
        })
        if (typeof afterHookReg?.dispose === "function") {
            disposers.push(() => afterHookReg.dispose())
        }
    }

    // 0. Register official OpenCode 2.1.4 server -> TUI RPC toast channel (`rpc.opencode-dcp.toast`)
    if (typeof ctx.rpc?.register === "function") {
        const rpcReg = await ctx.rpc.register(DcpToastRpc, {})
        const clearEmitter = setDcpToastRpcEmitter((payload) =>
            rpcReg.events.emit("toast", payload),
        )
        disposers.push(clearEmitter)
        if (typeof rpcReg?.dispose === "function") {
            disposers.push(() => rpcReg.dispose())
        }
    }

    // 1. Context mutation + host-permission tool/skill filtering via ctx.session.hook("context")
    const contextHookReg = await ctx.session.hook("context", async (input) => {
        const sessionID = String(input.sessionID)
        if (input.model?.providerID) {
            sessionActiveProvider.set(sessionID, String(input.model.providerID))
        }

        // Evaluate host-permission tool & skill filtering in-plugin from agent/config rules
        filterContextToolsAndSkillsInPlugin(input, hostPermissions)

        const rawAgent = input.agent as string | { name?: string } | undefined
        const agentName =
            typeof rawAgent === "string" ? rawAgent : (rawAgent?.name ?? "build")

        // Build 1.x WithParts[] from input.messages
        const defaults = {
            agent: agentName,
            providerID: String(input.model?.providerID ?? "github-copilot"),
            modelID: String(input.model?.id ?? "claude-sonnet-4"),
            variant: input.model?.variant ? String(input.model.variant) : undefined,
            directory,
        }

        const withParts = convertV2MessagesToWithParts(
            sessionID,
            input.messages,
            runtime,
            defaults,
        )

        // Hydrate tool timestamps and metadata from ctx.session.context when input.messages
        // are lowered @opencode/ai Message[] (which strip AssistantTool.time.completed).
        if (typeof ctx.session?.context === "function") {
            try {
                const rawSessionContext = await ctx.session.context({ sessionID })
                if (Array.isArray(rawSessionContext) && rawSessionContext.length > 0) {
                    const sessionWithParts = convertV2MessagesToWithParts(
                        sessionID,
                        rawSessionContext,
                        runtime,
                        defaults,
                    )
                    const sessionMsgTimeById = new Map<
                        string,
                        {
                            created: number
                            completed?: number
                            providerID?: string
                            modelID?: string
                            agent?: string
                            variant?: string
                            tokens?: {
                                total?: number
                                input: number
                                output: number
                                reasoning: number
                                cache: {
                                    read: number
                                    write: number
                                }
                            }
                        }
                    >()
                    const sessionToolStateByCallId = new Map<
                        string,
                        {
                            time?: { start: number; end?: number; compacted?: number }
                            metadata?: Record<string, unknown>
                        }
                    >()
                    for (const sm of sessionWithParts) {
                        if (sm.info?.id && sm.info.time) {
                            sessionMsgTimeById.set(sm.info.id, {
                                created: sm.info.time.created,
                                completed: (sm.info.time as { completed?: number }).completed,
                                ...(sm.info.role === "assistant"
                                    ? {
                                          providerID: sm.info.providerID,
                                          modelID: sm.info.modelID,
                                          agent: sm.info.agent,
                                          variant: sm.info.variant,
                                          tokens: sm.info.tokens,
                                      }
                                    : {}),
                            })
                        }
                        for (const sp of sm.parts) {
                            if (sp.type === "tool" && sp.callID) {
                                const st = sp.state as {
                                    time?: { start: number; end?: number; compacted?: number }
                                    metadata?: Record<string, unknown>
                                }
                                sessionToolStateByCallId.set(sp.callID, {
                                    time: st.time,
                                    metadata: st.metadata,
                                })
                            }
                        }
                    }
                    for (const wm of withParts) {
                        const msgTime = wm.info?.id
                            ? sessionMsgTimeById.get(wm.info.id)
                            : undefined
                        if (msgTime) {
                            wm.info.time.created = msgTime.created
                            if (
                                msgTime.completed !== undefined &&
                                "completed" in wm.info.time
                            ) {
                                ;(wm.info.time as { completed?: number }).completed =
                                    msgTime.completed
                            }
                            if (wm.info.role === "assistant") {
                                if (msgTime.providerID) {
                                    wm.info.providerID = msgTime.providerID
                                }
                                if (msgTime.modelID) {
                                    wm.info.modelID = msgTime.modelID
                                }
                                if (msgTime.agent) {
                                    wm.info.agent = msgTime.agent
                                    wm.info.mode = msgTime.agent
                                }
                                if (msgTime.variant !== undefined) {
                                    wm.info.variant = msgTime.variant
                                }
                                if (msgTime.tokens !== undefined) {
                                    wm.info.tokens = {
                                        ...msgTime.tokens,
                                        cache: { ...msgTime.tokens.cache },
                                    }
                                    for (const wp of wm.parts) {
                                        if (wp.type === "step-finish") {
                                            wp.tokens = {
                                                ...msgTime.tokens,
                                                cache: { ...msgTime.tokens.cache },
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        for (const wp of wm.parts) {
                            if (wp.type === "tool" && wp.callID) {
                                const saved = sessionToolStateByCallId.get(wp.callID)
                                if (!saved) continue
                                const wt = wp.state as {
                                    time?: { start: number; end?: number; compacted?: number }
                                    metadata?: Record<string, unknown>
                                }
                                if (saved.time && wt.time) {
                                    wt.time.start = saved.time.start
                                    if (saved.time.end !== undefined) {
                                        wt.time.end = saved.time.end
                                    }
                                }
                                if (
                                    saved.metadata &&
                                    Object.keys(saved.metadata).length > 0 &&
                                    (!wt.metadata || Object.keys(wt.metadata).length === 0)
                                ) {
                                    wt.metadata = { ...saved.metadata }
                                }
                            }
                        }
                    }
                }
            } catch {
                // Ignore optional session.context hydration errors
            }
        }

        // Cache pre-transform snapshot so compatClient.session.messages() sees unpruned history
        latestContextWithParts.set(sessionID, structuredClone(withParts))

        // Transform system prompt
        const systemStrings = Array.isArray(input.system)
            ? input.system.map((s) => s.text)
            : []
        const rawModel = input.model as
            | { limit?: { context?: number } }
            | undefined
        await systemPromptHandler(
            {
                sessionID,
                model: {
                    limit: {
                        context: rawModel?.limit?.context ?? 200_000,
                    },
                },
            },
            { system: systemStrings },
        )

        if (Array.isArray(input.system)) {
            const newSystemParts = systemStrings.map((text, idx) => {
                const existing = input.system[idx]
                return existing
                    ? { ...existing, text }
                    : { type: "text" as const, text }
            })
            input.system.splice(0, input.system.length, ...newSystemParts)
        }

        // Transform messages (prune tool outputs/inputs/errors/reasoning/peer-messages,
        // filter compressed ranges, inject [mNNNN] message IDs, inject nudges/manual triggers)
        await chatMessageTransformHandler({ sessionID }, { messages: withParts })

        // Hide primary-only tools (dcp_compress, dcp_prune) from subagent tool schemas on v2
        const initializedState = store.peekInitialized(sessionID)
        const isSubAgent =
            initializedState?.isSubAgent ?? (await isSubAgentSession(compatClient, sessionID))
        if (isSubAgent && input.tools) {
            const primaryOnlyTools = new Set(["dcp_compress", "dcp_prune"])
            if (!config.experimental.allowSubAgents) {
                primaryOnlyTools.add("compress")
            }
            if (Array.isArray(input.tools)) {
                const kept = input.tools.filter(
                    (t: any) => !t || !primaryOnlyTools.has(String(t.name ?? "")),
                )
                input.tools.splice(0, input.tools.length, ...kept)
            } else if (typeof input.tools === "object") {
                for (const toolName of primaryOnlyTools) {
                    delete (input.tools as Record<string, unknown>)[toolName]
                }
            }
        }

        // Apply mutated WithParts[] back to input.messages in-place and strip synthetic DCP notices
        applyWithPartsToV2Messages(input.messages, withParts, runtime)
    })
    if (typeof contextHookReg?.dispose === "function") {
        disposers.push(() => contextHookReg.dispose())
    }

    // 2. Side-LLM isolation & synthetic notice stripping via ctx.session.hook("generate")
    const generateHookReg = await ctx.session.hook("generate", async (input) => {
        handleGenerateHook(input, runtime)
    })
    if (typeof generateHookReg?.dispose === "function") {
        disposers.push(() => generateHookReg.dispose())
    }

    // 3. Same-provider compression.model rewrite on tagged generate calls via ctx.session.hook("http.request")
    const httpHookReg = await ctx.session.hook("http.request", async (input) => {
        await handleSideGenerateHttpRequest(
            input,
            runtime,
            config.compress.model,
            logger,
        )
    })
    if (typeof httpHookReg?.dispose === "function") {
        disposers.push(() => httpHookReg.dispose())
    }

    // 4. Register compress and dcp_prune tools via ctx.tool.transform((editor) => editor.add(...))
    const compressToolContext = {
        client: compatClient,
        stateStore: store,
        logger,
        config,
        prompts,
    }

    let toolCallSeq = 0
    const toolTransformReg = await ctx.tool.transform((editor) => {
        const register1xTool = <TArgs extends z.ZodRawShape>(
            name: string,
            def: ToolDefinition<TArgs>,
        ) => {
            const inputSchema = z.object(def.args)
            editor.add({
                name,
                description: def.description,
                input: inputSchema,
                options: { codemode: false },
                async execute(args: z.infer<typeof inputSchema>, toolCtx) {
                    toolCallSeq += 1
                    const legacyToolCtx = toolCtx as typeof toolCtx & {
                        callID?: string
                        abort?: AbortSignal
                    }
                    const sessionID = String(toolCtx?.sessionID ?? "default")
                    const stepInfo = runtime.latestStepBySession.get(sessionID)
                    const messageID = String(
                        toolCtx?.messageID ?? stepInfo?.messageID ?? `msg_step_${toolCallSeq}`,
                    )
                    const callID = String(
                        toolCtx?.id ?? legacyToolCtx?.callID ?? `call_${name}_${toolCallSeq}`,
                    )
                    const agent = String(toolCtx?.agent ?? "build")
                    const signal: AbortSignal =
                        toolCtx?.signal ?? legacyToolCtx?.abort ?? new AbortController().signal

                    if (name === "compress" || name === "dcp_compress") {
                        await eventHandler({
                            event: {
                                type: "message.part.updated",
                                time: Date.now(),
                                properties: {
                                    sessionID,
                                    part: {
                                        type: "tool",
                                        tool: name,
                                        sessionID,
                                        messageID,
                                        callID,
                                        state: { status: "pending" },
                                    },
                                },
                            },
                        })
                    }

                    const bridgedContext: ToolContext = {
                        sessionID,
                        messageID,
                        agent,
                        directory,
                        worktree,
                        abort: signal,
                        metadata(metaInput: {
                            title?: string
                            metadata?: Record<string, unknown>
                        }) {
                            if (typeof toolCtx?.progress === "function") {
                                void toolCtx.progress({
                                    title: metaInput.title,
                                    metadata: metaInput.metadata,
                                })
                            }
                        },
                        async ask(askInput: {
                            permission: string
                            patterns: string[]
                            always: string[]
                            metadata: Record<string, unknown>
                        }) {
                            if (typeof ctx.permission?.assert === "function") {
                                await ctx.permission.assert({
                                    sessionID,
                                    agent,
                                    action: askInput.permission,
                                    resources: askInput.patterns,
                                    save: askInput.always,
                                    metadata: askInput.metadata,
                                    source: {
                                        type: "tool",
                                        messageID,
                                        id: callID,
                                    },
                                })
                            }
                        },
                    }

                    try {
                        const outputText = await def.execute(args, bridgedContext)
                        if (name === "compress" || name === "dcp_compress") {
                            await eventHandler({
                                event: {
                                    type: "message.part.updated",
                                    time: Date.now(),
                                    properties: {
                                        sessionID,
                                        part: {
                                            type: "tool",
                                            tool: name,
                                            sessionID,
                                            messageID,
                                            callID,
                                            state: { status: "completed" },
                                        },
                                    },
                                },
                            })
                        }
                        return {
                            content: [{ type: "text" as const, text: outputText }],
                        }
                    } catch (err) {
                        if (name === "compress" || name === "dcp_compress") {
                            await eventHandler({
                                event: {
                                    type: "message.part.updated",
                                    time: Date.now(),
                                    properties: {
                                        sessionID,
                                        part: {
                                            type: "tool",
                                            tool: name,
                                            sessionID,
                                            messageID,
                                            callID,
                                            state: { status: "error" },
                                        },
                                    },
                                },
                            })
                        }
                        throw err
                    }
                },
            })
        }

        if (config.prune.enabled && config.prune.permission !== "deny") {
            const pruneDef = createAgentPruneTool({
                ...compressToolContext,
                hostPermissions,
            })
            register1xTool("dcp_prune", pruneDef)
        }

        if (
            config.delegatedCompress.enabled &&
            config.delegatedCompress.permission !== "deny"
        ) {
            const delegatedCompressDef = createDelegatedCompressTool({
                ...compressToolContext,
                hostPermissions,
            })
            register1xTool("dcp_compress", delegatedCompressDef)
        }

        if (config.compress.permission !== "deny") {
            if (config.compress.mode === "message") {
                register1xTool("compress", createCompressMessageTool(compressToolContext))
            } else {
                register1xTool("compress", createCompressRangeTool(compressToolContext))
            }
        }
    })
    if (typeof toolTransformReg?.dispose === "function") {
        disposers.push(() => toolTransformReg.dispose())
    }

    // 5. Register /dcp and /dcp-compress commands via ctx.command.transform((editor) => editor.add(...))
    if (config.commands.enabled && config.compress.permission !== "deny") {
        const commandTransformReg = await ctx.command.transform((editor) => {
            const registerCommand = (name: "dcp" | "dcp-compress", description: string) => {
                editor.add({
                    name,
                    description,
                    async execute(invocation) {
                        const legacyInvocation = invocation as typeof invocation & {
                            args?: string
                        }
                        const sessionID = String(invocation.sessionID)
                        const rawArgs =
                            invocation?.prompt?.text ?? legacyInvocation?.args ?? ""
                        const prevSessionID = runtime.activeCommandSessionID
                        runtime.activeCommandSessionID = sessionID
                        const output: {
                            parts: Array<{ type: string; text?: string; ignored?: boolean }>
                            model?: unknown
                            agent?: string
                        } = { parts: [] }
                        try {
                            await commandExecuteHandler(
                                {
                                    command: name,
                                    sessionID,
                                    arguments: rawArgs,
                                },
                                output,
                            )
                        } catch (err: unknown) {
                            const msg = err instanceof Error ? err.message : ""
                            if (
                                typeof msg === "string" &&
                                msg.startsWith("__DCP_") &&
                                msg.endsWith("__")
                            ) {
                                return
                            }
                            throw err
                        } finally {
                            runtime.activeCommandSessionID = prevSessionID
                        }

                        // If manual compress trigger was armed (output.parts populated), admit trigger prompt
                        const state = store.peek(sessionID)
                        if (output.parts.length > 0 && state?.pendingManualTrigger) {
                            const cmdCfg =
                                rawHostCfg.commands?.[name] ??
                                rawHostCfg.command?.[name] ??
                                (name === "dcp"
                                    ? (rawHostCfg.commands?.["dcp-compress"] ??
                                      rawHostCfg.command?.["dcp-compress"])
                                    : undefined)
                            const parsedModel = parseHostModelRef(
                                output.model ?? cmdCfg?.model ?? config.compress.model,
                            )
                            const cmdAgent =
                                typeof output.agent === "string" && output.agent
                                    ? output.agent
                                    : typeof cmdCfg?.agent === "string" && cmdCfg.agent
                                      ? cmdCfg.agent
                                      : undefined
                            await compatClient.session.prompt({
                                path: { id: sessionID },
                                body: {
                                    parts: output.parts,
                                    agent: cmdAgent,
                                    model: parsedModel
                                        ? {
                                              providerID: parsedModel.providerID,
                                              modelID: parsedModel.modelID,
                                          }
                                        : undefined,
                                    variant: parsedModel?.variant,
                                    files: invocation?.prompt?.files,
                                    agents: invocation?.prompt?.agents,
                                    skills: invocation?.prompt?.skills,
                                    delivery: invocation?.delivery,
                                },
                            })
                        }
                    },
                })
            }

            registerCommand("dcp", "Show available DCP commands")
            registerCommand(
                "dcp-compress",
                "Trigger DCP manual compression with: /dcp-compress [focus|mXXXX..mYYYY|topics [--llm]]",
            )
        })
        if (typeof commandTransformReg?.dispose === "function") {
            disposers.push(() => commandTransformReg.dispose())
        }
    }

    // 6. Subscribe to SessionEvent.Step.Started, tool timing, and compaction events via AsyncIterable ctx.event.subscribe
    const eventAbort = new AbortController()
    disposers.push(() => eventAbort.abort())
    if (typeof ctx.event?.subscribe === "function") {
        try {
            const maybeIterable = ctx.event.subscribe({ signal: eventAbort.signal })
            if (maybeIterable && typeof (maybeIterable as any)[Symbol.asyncIterator] === "function") {
                void (async () => {
                    try {
                        for await (const event of maybeIterable) {
                            const adapted = adaptV2EventForServer(event)
                            if (!adapted) continue
                            if (adapted.kind === "step") {
                                const prev = runtime.latestStepBySession.get(adapted.sessionID)
                                runtime.latestStepBySession.set(adapted.sessionID, {
                                    sessionID: adapted.sessionID,
                                    messageID: adapted.messageID,
                                    step: (prev?.step ?? 0) + 1,
                                    timestamp: Date.now(),
                                })
                            } else if (adapted.kind === "part") {
                                await eventHandler({ event: adapted.adaptedEvent as any })
                            } else if (adapted.kind === "compaction") {
                                const state = store.get(adapted.sessionID)
                                state.sessionId = adapted.sessionID
                                resetOnCompaction(state)
                                state.lastCompaction = adapted.time
                                latestContextWithParts.delete(adapted.sessionID)
                                await saveSessionState(state, logger)
                            }
                        }
                    } catch {
                        // Stream ended or aborted
                    }
                })()
            }
        } catch {
            // Ignore event subscription errors in minimal mock contexts
        }
    }

    const cleanup = async () => {
        for (const dispose of disposers.splice(0, disposers.length)) {
            try {
                await dispose()
            } catch {
                // Ignore cleanup errors
            }
        }
        if (options?.toastQueuePath) {
            clearPersistedDcpToasts({ queuePath: options.toastQueuePath })
        }
    }

    return {
        enabled: true,
        config,
        store,
        runtime,
        hostPermissions,
        cleanup,
    }
}

export default Plugin.define({
    id: "opencode-dcp",
    async setup(ctx) {
        const res = await setupDcpServer(ctx)
        return res.cleanup
    },
})
