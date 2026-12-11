import type { SessionStateStore, WithParts } from "./state"
import type { Logger } from "./logger"
import type { PluginConfig } from "./config"
import { assignMessageRefs } from "./message-ids"
import {
    prune,
    stripStaleMetadata,
    syncCompressionBlocks,
} from "./messages"
import { pruneReasoning, pruneToolPayloads } from "./messages/prune"
import {
    applyPendingCompressionDurations,
    buildCompressionTimingKey,
    consumeCompressionStart,
    resolveCompressionDuration,
} from "./compress/timing"
import { filterMessages, filterMessagesInPlace } from "./messages/shape"
import { getLastUserMessage } from "./messages/query"
import {
    handleCompressTopicsCommand,
    handleContextCommand,
    handleDecompressCommand,
    handleHelpCommand,
    handlePruneCommand,
    handleStatsCommand,
    handleUnpruneCommand,
} from "./commands"
import { type HostPermissionSnapshot } from "./host-permissions"
import {
    checkSession,
    ensureSessionInitialized,
    saveSessionState,
    syncToolCache,
} from "./state"
import { takeUnnotifiedPrunedToolIds } from "./state/utils"
import { cacheSystemPromptTokens } from "./ui/utils"
import { sendUnifiedNotification } from "./ui/notification"
import { markPruneOutboundApplication } from "./agent-prune"
import { markDelegatedCompressOutboundApplication } from "./delegated-compress"
import { appendUnifiedDcpNudge, handleOpportunityCommand } from "./unified-nudge"
import { isSelfProtectedDcpTool } from "./protected-patterns"

export function createChatMessageTransformHandler(
    client: any,
    store: SessionStateStore,
    logger: Logger,
    config: PluginConfig,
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
        )
        if (!state) return

        if (state.isSubAgent) {
            syncToolCache(state, config, logger, output.messages)
            const pruneApplicationMarked = markPruneOutboundApplication(state, output.messages)
            if (pruneApplicationMarked) await saveSessionState(state, logger)
            if (config.enabled) {
                pruneToolPayloads(state, output.messages, config)
                pruneReasoning(state, output.messages)
            }
            return
        }

        cacheSystemPromptTokens(state, output.messages)
        assignMessageRefs(state, output.messages)
        syncCompressionBlocks(state, logger, output.messages)
        syncToolCache(state, config, logger, output.messages)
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
        stripStaleMetadata(output.messages)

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
) {
    return async (
        input: { command: string; sessionID: string; arguments: string },
        output: { parts: any[] },
    ) => {
        if (!config.commands.enabled) {
            return
        }

        if (input.command === "dcp") {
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
                ),
            )

            const args = (input.arguments || "").trim().split(/\s+/).filter(Boolean)
            const subcommand = args[0]?.toLowerCase() || ""
            const subArgs = args.slice(1)

            const commandCtx = {
                client,
                state,
                config,
                logger,
                sessionId: input.sessionID,
                messages,
                workingDirectory,
                hostPermissions,
            }

            if (subcommand === "context") {
                await handleContextCommand({
                    ...commandCtx,
                    args: subArgs,
                })
                throw new Error("__DCP_CONTEXT_HANDLED__")
            }

            if (subcommand === "stats") {
                await handleStatsCommand(commandCtx)
                throw new Error("__DCP_STATS_HANDLED__")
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

            if (subcommand === "topics") {
                await handleCompressTopicsCommand({
                    ...commandCtx,
                    args: subArgs,
                })
                throw new Error("__DCP_TOPICS_HANDLED__")
            }

            if (subcommand === "opportunity") {
                await handleOpportunityCommand({
                    ...commandCtx,
                    args: subArgs,
                    workingDirectory,
                })
                throw new Error("__DCP_OPPORTUNITY_HANDLED__")
            }

            if (subcommand === "decompress") {
                await handleDecompressCommand({
                    ...commandCtx,
                    args: subArgs,
                })
                throw new Error("__DCP_DECOMPRESS_HANDLED__")
            }

            await handleHelpCommand(commandCtx)
            throw new Error("__DCP_HELP_HANDLED__")
        }
    }
}

export function createEventHandler(store: SessionStateStore, logger: Logger) {
    return async (input: { event: any }) => {
        const event = input.event
        if (event?.type !== "message.part.updated") return
        const part = event.properties?.part
        if (part?.type !== "tool" || part.tool !== "dcp_compress")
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
    workingDirectory?: string,
) {
    return async (
        input: { tool: string; sessionID: string; callID: string; args?: unknown; agent?: string },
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
        if (isSelfProtectedDcpTool(input.tool)) {
            return
        }
        if (
            !config.prune?.nudge?.enabled &&
            !config.delegatedCompress?.nudge?.enabled &&
            !(config.prune?.subagent?.nudge?.enabled ?? true)
        ) {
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
            )
            if (!state) {
                return
            }

            let targetToolPart: any = null
            for (let i = messages.length - 1; i >= 0; i--) {
                const msg = messages[i]
                const parts = Array.isArray(msg?.parts) ? msg.parts : []
                for (let j = parts.length - 1; j >= 0; j--) {
                    const part = parts[j]
                    if (part?.type === "tool" && part.callID === input.callID) {
                        if ((part.state as any)?.status === "error") {
                            return
                        }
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

            if (!state.isSubAgent) {
                syncCompressionBlocks(state, logger, messages)
            }
            syncToolCache(state, config, logger, messages)

            const sessionRules = sessionResponse?.data?.permission ?? []
            await appendUnifiedDcpNudge({
                client,
                state,
                config,
                logger,
                host: hostPermissions,
                messages,
                sessionRules,
                preferredCallId: input.callID,
                workingDirectory,
                agent: input.agent,
            })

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
