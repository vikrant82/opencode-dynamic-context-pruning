import type { SessionState, SessionStateStore, WithParts } from "./state"
import type { Logger } from "./logger"
import type { PluginConfig } from "./config"
import { assignMessageRefs } from "./message-ids"
import {
    buildPriorityMap,
    buildToolIdList,
    injectCompressNudges,
    injectExtendedSubAgentResults,
    injectMessageIds,
    prune,
    stripHallucinations,
    stripHallucinationsFromString,
    stripStaleMetadata,
    syncCompressionBlocks,
} from "./messages"
import { renderSystemPrompt, type PromptStore } from "./prompts"
import { buildProtectedToolsExtension } from "./prompts/extensions/system"
import {
    applyPendingCompressionDurations,
    buildCompressionTimingKey,
    consumeCompressionStart,
    resolveCompressionDuration,
} from "./compress/timing"
import { filterMessages, filterMessagesInPlace } from "./messages/shape"
import { getLastUserMessage } from "./messages/query"
import {
    analyzeRawSystemPrompt,
    applyPendingManualTrigger,
    handleCompressTopicsCommand,
    handleContextCommand,
    handleDecompressCommand,
    handleHelpCommand,
    handleManualToggleCommand,
    handleManualTriggerCommand,
    handlePruneCommand,
    handleRecompressCommand,
    handleStatsCommand,
    handleSweepCommand,
    handleUnpruneCommand,
} from "./commands"
import { type HostPermissionSnapshot } from "./host-permissions"
import { compressPermission, syncCompressPermissionState } from "./compress-permission"
import {
    checkSession,
    ensureSessionInitialized,
    loadManualModeSetting,
    saveSessionState,
    syncToolCache,
} from "./state"
import { takeUnnotifiedPrunedToolIds } from "./state/utils"
import { cacheSystemPromptTokens } from "./ui/utils"
import { sendUnifiedNotification } from "./ui/notification"
import { appendPruneNudge, markPruneOutboundApplication } from "./agent-prune"
import {
    appendDelegatedCompressNudge,
    markDelegatedCompressOutboundApplication,
} from "./delegated-compress"
import { isSelfProtectedDcpTool } from "./protected-patterns"
import { countTokens } from "./token-utils"

const INTERNAL_AGENT_SIGNATURES = [
    "You are a title generator",
    "You are a helpful AI assistant tasked with summarizing conversations",
    "You are an anchored context summarization assistant for coding sessions",
    "Summarize what was done in this conversation",
]

export function createSystemPromptHandler(
    store: SessionStateStore,
    logger: Logger,
    config: PluginConfig,
    prompts: PromptStore,
    client?: any,
) {
    return async (
        input: { sessionID?: string; model: { limit: { context: number } } },
        output: { system: string[] },
    ) => {
        let state = input.sessionID ? store.peekInitialized(input.sessionID) : undefined
        if (!state && input.sessionID && client?.session?.messages) {
            try {
                const messagesResponse = await client.session.messages({
                    path: { id: input.sessionID },
                })
                const messages: WithParts[] = messagesResponse.data || messagesResponse || []
                state = await store.ensureInitialized(input.sessionID, (sessionState) =>
                    ensureSessionInitialized(
                        client,
                        sessionState,
                        input.sessionID!,
                        logger,
                        messages,
                        config.manualMode.enabled,
                    ),
                )
            } catch (err: any) {
                logger.warn("Failed to initialize session state for system prompt", {
                    error: err?.message,
                })
            }
        }

        const persistedManualMode = input.sessionID
            ? await loadManualModeSetting(input.sessionID, logger)
            : undefined
        if (
            state &&
            state.manualMode !== "compress-pending" &&
            persistedManualMode !== undefined
        ) {
            state.manualMode = persistedManualMode ? "active" : false
        }

        const isSubAgent = state?.isSubAgent ?? false
        const manualMode = state
            ? !!state.manualMode
            : (persistedManualMode ?? !!config.manualMode.enabled)
        const effectivePermission = state
            ? compressPermission(state, config)
            : config.compress.permission

        if (state && input.model?.limit?.context) {
            state.modelContextLimit = input.model.limit.context
            logger.debug("Cached model context limit", { limit: state.modelContextLimit })
        }

        if (isSubAgent && !config.experimental.allowSubAgents) {
            return
        }

        const preDcpParts = [...output.system]
        const systemText = output.system.join("\n")
        if (INTERNAL_AGENT_SIGNATURES.some((sig) => systemText.includes(sig))) {
            logger.info("Skipping DCP system prompt injection for internal agent")
            return
        }

        if (effectivePermission === "deny") {
            if (state) {
                state.rawSystemPromptTokens = countTokens(systemText)
                state.rawSystemPromptBreakdown = analyzeRawSystemPrompt(preDcpParts, "")
                if (state.sessionId) {
                    saveSessionState(state, logger).catch(() => {})
                }
            }
            return
        }

        prompts.reload()
        const runtimePrompts = prompts.getRuntimePrompts()
        const newPrompt = renderSystemPrompt(
            runtimePrompts,
            buildProtectedToolsExtension(config.compress.protectedTools),
            manualMode,
            isSubAgent && config.experimental.allowSubAgents,
        )
        if (output.system.length > 0) {
            output.system[output.system.length - 1] += "\n\n" + newPrompt
        } else {
            output.system.push(newPrompt)
        }
        if (state) {
            state.rawSystemPromptTokens = countTokens(output.system.join("\n"))
            state.rawSystemPromptBreakdown = analyzeRawSystemPrompt(preDcpParts, newPrompt)
            if (state.sessionId) {
                saveSessionState(state, logger).catch(() => {})
            }
        }
    }
}

export function createChatMessageTransformHandler(
    client: any,
    store: SessionStateStore,
    logger: Logger,
    config: PluginConfig,
    prompts: PromptStore,
    hostPermissions: HostPermissionSnapshot,
    workingDirectory: string,
) {
    return async (input: {}, output: { messages: WithParts[] }) => {
        const receivedMessages = Array.isArray(output.messages) ? output.messages.length : 0
        const messages = filterMessagesInPlace(output.messages)
        if (messages.length !== receivedMessages) {
            logger.warn("Skipping messages with unexpected shape during chat transform", {
                received: receivedMessages,
                usable: messages.length,
            })
        }

        const lastUserMessage = getLastUserMessage(output.messages)
        const sessionId =
            lastUserMessage?.info.sessionID ??
            output.messages.find((message) => message.info?.sessionID)?.info.sessionID
        if (!sessionId) return

        const state = await checkSession(
            client,
            store,
            logger,
            output.messages,
            config.manualMode.enabled,
        )
        if (!state) return

        syncCompressPermissionState(state, config, hostPermissions, output.messages)

        if (state.isSubAgent && !config.experimental.allowSubAgents) {
            return
        }

        stripHallucinations(output.messages)
        cacheSystemPromptTokens(state, output.messages)
        assignMessageRefs(state, output.messages)
        syncCompressionBlocks(state, logger, output.messages)
        syncToolCache(state, config, logger, output.messages)
        buildToolIdList(state, output.messages)
        const pruneApplicationMarked = markPruneOutboundApplication(state, output.messages)
        const compressApplicationMarked = markDelegatedCompressOutboundApplication(
            state,
            output.messages,
        )
        const prunedToolIds = prune(state, logger, config, output.messages)
        if (pruneApplicationMarked || compressApplicationMarked)
            await saveSessionState(state, logger)
        const newPrunedToolIds = takeUnnotifiedPrunedToolIds(state, prunedToolIds)
        if (newPrunedToolIds.length > 0 && state.sessionId) {
            saveSessionState(state, logger).catch((error) => {
                logger.warn("Failed to persist notified tool ids", {
                    error: error instanceof Error ? error.message : String(error),
                })
            })
            await sendUnifiedNotification(
                client,
                logger,
                config,
                state,
                state.sessionId,
                newPrunedToolIds,
                state.toolParameters,
                undefined,
                {},
                workingDirectory,
            )
        }
        await injectExtendedSubAgentResults(
            client,
            state,
            logger,
            output.messages,
            config.experimental.allowSubAgents,
        )
        const compressionPriorities = buildPriorityMap(config, state, output.messages)
        prompts.reload()
        injectCompressNudges(
            state,
            config,
            logger,
            output.messages,
            prompts.getRuntimePrompts(),
            compressionPriorities,
        )
        injectMessageIds(state, config, output.messages, compressionPriorities)
        applyPendingManualTrigger(state, output.messages, logger)
        stripStaleMetadata(output.messages)
        if (config.prune?.enabled || config.delegatedCompress?.enabled) {
            try {
                const session = await client.session.get({ path: { id: sessionId } })
                if (session.data && !session.error) {
                    const sessionRules = session.data.permission ?? []
                    if (config.prune?.enabled) {
                        await appendPruneNudge(
                            state,
                            config,
                            logger,
                            hostPermissions,
                            output.messages,
                            sessionRules,
                        )
                    }
                    if (config.delegatedCompress?.enabled) {
                        await appendDelegatedCompressNudge(
                            state,
                            config,
                            logger,
                            hostPermissions,
                            output.messages,
                            sessionRules,
                        )
                    }
                }
            } catch (error) {
                logger.warn("Skipping DCP nudge: session permissions unavailable", {
                    error: String(error),
                })
            }
        }

        // Session metrics snapshot (debug only)
        logger.debug("Session metrics", {
            messageCount: output.messages.length,
            turn: state.currentTurn,
            prunedTools: state.prune.tools.size,
            totalPruneTokens: state.stats.totalPruneTokens,
            activeCompressionBlocks: state.prune.messages.activeBlockIds.size,
            compressedMessages: state.prune.messages.byMessageId.size,
            toolsCached: state.toolParameters.size,
        })

        if (state.sessionId) {
            await logger.saveContext(state.sessionId, output.messages)
        }
    }
}

export function createCommandExecuteHandler(
    client: any,
    store: SessionStateStore,
    logger: Logger,
    config: PluginConfig,
    workingDirectory: string,
    hostPermissions: HostPermissionSnapshot,
    prompts?: PromptStore,
) {
    return async (
        input: { command: string; sessionID: string; arguments: string },
        output: { parts: any[] },
    ) => {
        if (!config.commands.enabled) {
            return
        }

        if (input.command === "dcp" || input.command === "dcp-compress") {
            const messagesResponse = await client.session.messages({
                path: { id: input.sessionID },
            })
            const messages = filterMessages(messagesResponse.data || messagesResponse)

            const state = await store.ensureInitialized(input.sessionID, (sessionState) =>
                ensureSessionInitialized(
                    client,
                    sessionState,
                    input.sessionID,
                    logger,
                    messages,
                    config.manualMode.enabled,
                ),
            )

            syncCompressPermissionState(state, config, hostPermissions, messages)

            const effectivePermission = compressPermission(state, config)
            if (effectivePermission === "deny") {
                return
            }

            const args = (input.arguments || "").trim().split(/\s+/).filter(Boolean)
            const isCompressCommand = input.command === "dcp-compress"
            const subcommand = isCompressCommand ? "compress" : args[0]?.toLowerCase() || ""
            const subArgs = isCompressCommand ? args : args.slice(1)

            const commandCtx = {
                client,
                state,
                config,
                logger,
                sessionId: input.sessionID,
                messages,
                prompts,
                workingDirectory,
                hostPermissions,
            }

            if (subcommand === "context") {
                await handleContextCommand(commandCtx)
                throw new Error("__DCP_CONTEXT_HANDLED__")
            }

            if (subcommand === "stats") {
                await handleStatsCommand(commandCtx)
                throw new Error("__DCP_STATS_HANDLED__")
            }

            if (subcommand === "sweep") {
                await handleSweepCommand({
                    ...commandCtx,
                    args: subArgs,
                    workingDirectory,
                })
                throw new Error("__DCP_SWEEP_HANDLED__")
            }

            if (subcommand === "prune") {
                await handlePruneCommand({
                    ...commandCtx,
                    args: subArgs,
                    workingDirectory,
                })
                throw new Error("__DCP_PRUNE_HANDLED__")
            }
            if (subcommand === "unprune") {
                await handleUnpruneCommand({
                    ...commandCtx,
                    args: subArgs,
                })
                throw new Error("__DCP_UNPRUNE_HANDLED__")
            }

            if (subcommand === "manual") {
                await handleManualToggleCommand(commandCtx, subArgs[0]?.toLowerCase())
                throw new Error("__DCP_MANUAL_HANDLED__")
            }

            if (subcommand === "topics") {
                await handleCompressTopicsCommand({
                    ...commandCtx,
                    args: subArgs,
                })
                throw new Error("__DCP_TOPICS_HANDLED__")
            }

            if (subcommand === "compress") {
                if (subArgs[0]?.toLowerCase() === "topics") {
                    await handleCompressTopicsCommand({
                        ...commandCtx,
                        args: subArgs.slice(1),
                    })
                    throw new Error("__DCP_TOPICS_HANDLED__")
                }

                const userFocus = subArgs.join(" ").trim()
                const prompt = await handleManualTriggerCommand(commandCtx, "compress", userFocus)
                if (!prompt) {
                    throw new Error("__DCP_MANUAL_TRIGGER_BLOCKED__")
                }

                state.manualMode = "compress-pending"
                state.pendingManualTrigger = {
                    sessionId: input.sessionID,
                    prompt,
                }
                const rawArgs = (input.arguments || "").trim()
                output.parts.length = 0
                output.parts.push({
                    type: "text",
                    text: isCompressCommand
                        ? rawArgs
                            ? `/dcp-compress ${rawArgs}`
                            : "/dcp-compress"
                        : rawArgs
                          ? `/dcp ${rawArgs}`
                          : `/dcp ${subcommand}`,
                })
                return
            }

            if (subcommand === "decompress") {
                await handleDecompressCommand({
                    ...commandCtx,
                    args: subArgs,
                })
                throw new Error("__DCP_DECOMPRESS_HANDLED__")
            }

            if (subcommand === "recompress") {
                await handleRecompressCommand({
                    ...commandCtx,
                    args: subArgs,
                })
                throw new Error("__DCP_RECOMPRESS_HANDLED__")
            }

            await handleHelpCommand(commandCtx)
            throw new Error("__DCP_HELP_HANDLED__")
        }
    }
}

export function createTextCompleteHandler() {
    return async (
        _input: { sessionID: string; messageID: string; partID: string },
        output: { text: string },
    ) => {
        output.text = stripHallucinationsFromString(output.text)
    }
}

export function createEventHandler(store: SessionStateStore, logger: Logger) {
    return async (input: { event: any }) => {
        const event = input.event
        if (event?.type !== "message.part.updated") return
        const part = event.properties?.part
        if (
            part?.type !== "tool" ||
            (part.tool !== "compress" && part.tool !== "dcp_compress")
        )
            return

        const eventSessionId =
            part.sessionID ?? event?.properties?.sessionID ?? event?.properties?.info?.sessionID
        if (typeof eventSessionId !== "string" || !eventSessionId) {
            logger.debug("Skipping compression timing event without session ID")
            return
        }
        const state = store.get(eventSessionId)
        const eventTime =
            typeof event?.time === "number" && Number.isFinite(event.time)
                ? event.time
                : typeof event?.properties?.time === "number" &&
                    Number.isFinite(event.properties.time)
                  ? event.properties.time
                  : undefined

        if (part.state.status === "pending") {
            if (typeof part.callID !== "string" || typeof part.messageID !== "string") {
                return
            }

            const startedAt = eventTime ?? Date.now()
            const key = buildCompressionTimingKey(part.messageID, part.callID)
            if (state.compressionTiming.startsByCallId.has(key)) {
                return
            }
            state.compressionTiming.startsByCallId.set(key, startedAt)
            logger.debug("Recorded compression start", {
                messageID: part.messageID,
                callID: part.callID,
                startedAt,
            })
            return
        }

        if (part.state.status === "completed") {
            if (typeof part.callID !== "string" || typeof part.messageID !== "string") {
                return
            }

            const key = buildCompressionTimingKey(part.messageID, part.callID)
            const start = consumeCompressionStart(state, part.messageID, part.callID)
            const durationMs = resolveCompressionDuration(start, eventTime, part.state.time)
            if (typeof durationMs !== "number") {
                return
            }

            state.compressionTiming.pendingByCallId.set(key, {
                messageId: part.messageID,
                callId: part.callID,
                durationMs,
            })

            const updates = applyPendingCompressionDurations(state)
            if (updates === 0) {
                return
            }

            await saveSessionState(state, logger)

            logger.info("Attached compression time to blocks", {
                messageID: part.messageID,
                callID: part.callID,
                blocks: updates,
                durationMs,
            })
            return
        }

        if (part.state.status === "running") {
            return
        }

        if (typeof part.callID === "string" && typeof part.messageID === "string") {
            state.compressionTiming.startsByCallId.delete(
                buildCompressionTimingKey(part.messageID, part.callID),
            )
        }
    }
}

export function createToolExecuteAfterHandler(
    client: any,
    store: SessionStateStore,
    logger: Logger,
    config: PluginConfig,
    hostPermissions: HostPermissionSnapshot,
) {
    return async (
        input: { tool: string; sessionID: string; callID: string; args?: unknown },
        output: { output: string; metadata?: any },
    ) => {
        if (!config.enabled) {
            return
        }
        if (
            !input ||
            typeof input.sessionID !== "string" ||
            !input.sessionID ||
            typeof input.callID !== "string" ||
            !input.callID ||
            typeof output?.output !== "string"
        ) {
            return
        }
        if (isSelfProtectedDcpTool(input.tool) || input.tool === "compress") {
            return
        }
        if (!config.prune?.nudge?.enabled && !config.delegatedCompress?.nudge?.enabled) {
            return
        }

        try {
            const [messagesResponse, sessionResponse] = await Promise.all([
                client.session.messages({ path: { id: input.sessionID } }),
                client.session.get({ path: { id: input.sessionID } }),
            ])
            const messages = filterMessages(messagesResponse?.data || messagesResponse || [])
            if (messages.length === 0) {
                return
            }

            const state = await checkSession(
                client,
                store,
                logger,
                messages,
                config.manualMode.enabled,
            )
            if (!state || state.isSubAgent) {
                return
            }

            let targetToolPart: any = null
            for (let i = messages.length - 1; i >= 0; i--) {
                const msg = messages[i]
                const parts = Array.isArray(msg?.parts) ? msg.parts : []
                for (let j = parts.length - 1; j >= 0; j--) {
                    const part = parts[j]
                    if (part?.type === "tool" && part.callID === input.callID) {
                        part.state = {
                            status: "completed",
                            input: (part.state as any)?.input ?? (input.args as any) ?? {},
                            output: output.output,
                            title: (part.state as any)?.title ?? input.tool,
                            metadata: (part.state as any)?.metadata ?? {},
                            time: (part.state as any)?.time ?? {
                                start: Date.now(),
                                end: Date.now(),
                            },
                        }
                        targetToolPart = part
                        break
                    }
                }
                if (targetToolPart) break
            }

            if (!targetToolPart) {
                const lastAssistant = messages.findLast((m) => m.info.role === "assistant")
                if (lastAssistant) {
                    targetToolPart = {
                        id: `${lastAssistant.info.id}_tool_${input.callID}`,
                        sessionID: input.sessionID,
                        messageID: lastAssistant.info.id,
                        type: "tool",
                        callID: input.callID,
                        tool: input.tool,
                        state: {
                            status: "completed",
                            input: (input.args as any) ?? {},
                            output: output.output,
                            time: { start: Date.now(), end: Date.now() },
                        },
                    }
                    lastAssistant.parts.push(targetToolPart)
                }
            }

            if (!targetToolPart) {
                return
            }

            syncCompressionBlocks(state, logger, messages)
            syncToolCache(state, config, logger, messages)
            buildToolIdList(state, messages)

            const sessionRules = sessionResponse?.data?.permission ?? []
            if (config.prune?.enabled) {
                await appendPruneNudge(
                    state,
                    config,
                    logger,
                    hostPermissions,
                    messages,
                    sessionRules,
                    input.callID,
                )
            }
            if (config.delegatedCompress?.enabled) {
                await appendDelegatedCompressNudge(
                    state,
                    config,
                    logger,
                    hostPermissions,
                    messages,
                    sessionRules,
                    input.callID,
                )
            }

            if (
                targetToolPart.state?.status === "completed" &&
                typeof targetToolPart.state.output === "string"
            ) {
                output.output = targetToolPart.state.output
            }
        } catch (error) {
            logger.warn("Skipping DCP tool.execute.after reminder", {
                error: String(error),
            })
        }
    }
}
