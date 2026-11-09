import type { Plugin } from "@opencode-ai/plugin"
import { getConfig } from "./lib/config"
import { createCompressMessageTool, createCompressRangeTool } from "./lib/compress"
import {
    compressDisabledByOpencode,
    hasExplicitToolPermission,
    resolveDelegatedCompressHostPermission,
    resolvePruneHostPermission,
    type HostPermissionSnapshot,
} from "./lib/host-permissions"
import { Logger } from "./lib/logger"
import { SessionStateStore } from "./lib/state"
import { PromptStore } from "./lib/prompts/store"
import {
    createChatMessageTransformHandler,
    createCommandExecuteHandler,
    createEventHandler,
    createSystemPromptHandler,
    createTextCompleteHandler,
    createToolExecuteAfterHandler,
} from "./lib/hooks"
import { configureClientAuth, isSecureMode } from "./lib/auth"
import { startAutoUpdate } from "./lib/update"
import { createAgentPruneTool } from "./lib/agent-prune"
import { createDelegatedCompressTool } from "./lib/delegated-compress"

declare const __DCP_VERSION__: string

const id = "opencode-dynamic-context-pruning"

const server: Plugin = (async (ctx) => {
    const config = getConfig(ctx)

    if (!config.enabled) {
        return {}
    }

    const logger = new Logger(config.debug)
    const store = new SessionStateStore()
    const prompts = new PromptStore(logger, ctx.directory, config.experimental.customPrompts)
    const hostPermissions: HostPermissionSnapshot = {
        global: undefined,
        agents: {},
        mcpServers: [],
        instructions: [],
        agentPrompts: {},
        seenToolDefinitions: new Map(),
    }

    if (isSecureMode()) {
        configureClientAuth(ctx.client)
        // logger.info("Secure mode detected, configured client authentication")
    }

    logger.info("DCP initialized", {
        version: __DCP_VERSION__,
        strategies: config.strategies,
    })

    startAutoUpdate(ctx, config.autoUpdate)

    const compressToolContext = {
        client: ctx.client,
        stateStore: store,
        logger,
        config,
        prompts,
    }

    return {
        "experimental.chat.system.transform": createSystemPromptHandler(
            store,
            logger,
            config,
            prompts,
            ctx.client,
        ),
        "experimental.chat.messages.transform": createChatMessageTransformHandler(
            ctx.client,
            store,
            logger,
            config,
            prompts,
            hostPermissions,
            ctx.directory,
        ) as any,
        "experimental.text.complete": createTextCompleteHandler(),
        "command.execute.before": createCommandExecuteHandler(
            ctx.client,
            store,
            logger,
            config,
            ctx.directory,
            hostPermissions,
            prompts,
        ),
        "tool.definition": async (input, output) => {
            if (input?.toolID && hostPermissions.seenToolDefinitions) {
                hostPermissions.seenToolDefinitions.set(input.toolID, {
                    description: output?.description ?? "",
                    parameters: output?.parameters ?? {},
                })
            }
        },
        "tool.execute.after": createToolExecuteAfterHandler(
            ctx.client,
            store,
            logger,
            config,
            hostPermissions,
        ),
        event: createEventHandler(store, logger),
        tool: {
            ...(config.prune.enabled &&
                config.prune.permission !== "deny" && {
                    dcp_prune: createAgentPruneTool({ ...compressToolContext, hostPermissions }),
                }),
            ...(config.delegatedCompress.enabled &&
                config.delegatedCompress.permission !== "deny" && {
                    dcp_compress: createDelegatedCompressTool({
                        ...compressToolContext,
                        hostPermissions,
                    }),
                }),
            ...(config.compress.permission !== "deny" && {
                compress:
                    config.compress.mode === "message"
                        ? createCompressMessageTool(compressToolContext)
                        : createCompressRangeTool(compressToolContext),
            }),
        },
        config: async (opencodeConfig) => {
            const preGlobalPrunePermission = resolvePruneHostPermission({
                global: opencodeConfig.permission,
                agents: {},
            })
            if (preGlobalPrunePermission === "deny") config.prune.permission = "deny"
            const preGlobalDelegatedCompressPermission = resolveDelegatedCompressHostPermission({
                global: opencodeConfig.permission,
                agents: {},
            })
            if (preGlobalDelegatedCompressPermission === "deny") {
                config.delegatedCompress.permission = "deny"
            }
            if (
                config.compress.permission !== "deny" &&
                compressDisabledByOpencode(opencodeConfig.permission)
            ) {
                config.compress.permission = "deny"
            }

            if (config.commands.enabled && config.compress.permission !== "deny") {
                opencodeConfig.command ??= {}
                opencodeConfig.command["dcp"] = {
                    ...opencodeConfig.command["dcp"],
                    template: "",
                    description: "Show available DCP commands",
                }
                const existingCompressCommand = opencodeConfig.command["dcp-compress"]
                opencodeConfig.command["dcp-compress"] = {
                    ...existingCompressCommand,
                    template: "",
                    description:
                        "Trigger DCP manual compression with: /dcp-compress [focus|mXXXX..mYYYY|topics [--llm]]",
                    ...(existingCompressCommand?.model ?? config.compress.model
                        ? { model: existingCompressCommand?.model ?? config.compress.model }
                        : {}),
                }
            }

            const toolsToAdd: string[] = []
            if (config.prune.enabled) toolsToAdd.push("dcp_prune")
            if (config.delegatedCompress.enabled) toolsToAdd.push("dcp_compress")
            if (config.compress.permission !== "deny" && !config.experimental.allowSubAgents) {
                toolsToAdd.push("compress")
            }

            if (toolsToAdd.length > 0) {
                const existingPrimaryTools = opencodeConfig.experimental?.primary_tools ?? []
                opencodeConfig.experimental = {
                    ...opencodeConfig.experimental,
                    primary_tools: [...existingPrimaryTools, ...toolsToAdd],
                }
            }

            if (!hasExplicitToolPermission(opencodeConfig.permission, "compress")) {
                const permission = opencodeConfig.permission ?? {}
                opencodeConfig.permission = {
                    ...(typeof permission === "string" ? { "*": permission } : permission),
                    compress: config.compress.permission,
                } as unknown as typeof permission
            }

            if (config.prune.enabled) {
                const permission = opencodeConfig.permission ?? {}
                const existing =
                    typeof permission === "object"
                        ? (permission as Record<string, any>).dcp_prune
                        : undefined
                if (existing && typeof existing === "object") {
                    opencodeConfig.permission = {
                        ...permission,
                        dcp_prune: Object.prototype.hasOwnProperty.call(existing, "*")
                            ? existing
                            : {
                                  "*": preGlobalPrunePermission ?? config.prune.permission,
                                  ...existing,
                              },
                    } as unknown as typeof permission
                } else if (existing === undefined && preGlobalPrunePermission === undefined) {
                    opencodeConfig.permission = {
                        ...(typeof permission === "string" ? { "*": permission } : permission),
                        dcp_prune: config.prune.permission,
                    } as unknown as typeof permission
                } else if (typeof permission === "string") {
                    opencodeConfig.permission = { "*": permission } as unknown as typeof permission
                }
            }
            if (config.delegatedCompress.enabled) {
                const permission = opencodeConfig.permission ?? {}
                const existing =
                    typeof permission === "object"
                        ? (permission as Record<string, any>).dcp_compress
                        : undefined
                if (existing && typeof existing === "object") {
                    opencodeConfig.permission = {
                        ...permission,
                        dcp_compress: Object.prototype.hasOwnProperty.call(existing, "*")
                            ? existing
                            : {
                                  "*":
                                      preGlobalDelegatedCompressPermission ??
                                      config.delegatedCompress.permission,
                                  ...existing,
                              },
                    } as unknown as typeof permission
                } else if (
                    existing === undefined &&
                    preGlobalDelegatedCompressPermission === undefined
                ) {
                    opencodeConfig.permission = {
                        ...(typeof permission === "string" ? { "*": permission } : permission),
                        dcp_compress: config.delegatedCompress.permission,
                    } as unknown as typeof permission
                } else if (typeof permission === "string") {
                    opencodeConfig.permission = { "*": permission } as unknown as typeof permission
                }
            }
            hostPermissions.global = structuredClone(opencodeConfig.permission)
            hostPermissions.agents = Object.fromEntries(
                Object.entries(opencodeConfig.agent ?? {}).map(([name, agent]) => [
                    name,
                    structuredClone(agent?.permission),
                ]),
            )
            hostPermissions.mcpServers = Object.entries(opencodeConfig.mcp ?? {})
                .filter(([, mcpCfg]) => (mcpCfg as any)?.enabled !== false)
                .map(([name]) => name)
            hostPermissions.instructions = Array.isArray((opencodeConfig as any).instructions)
                ? [...(opencodeConfig as any).instructions]
                : []
            hostPermissions.agentPrompts = Object.fromEntries(
                Object.entries(opencodeConfig.agent ?? {})
                    .filter(([, agent]) => typeof (agent as any)?.prompt === "string")
                    .map(([name, agent]) => [name, (agent as any).prompt as string]),
            )
        },
    }
}) satisfies Plugin

export default server
