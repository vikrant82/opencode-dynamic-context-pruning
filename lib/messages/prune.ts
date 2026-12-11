import type { SessionState, ToolPruneDelta, ToolPruneEffects, WithParts } from "../state"
import type { Logger } from "../logger"
import type { PluginConfig } from "../config"
import { isMessageCompacted } from "../state/utils"
import { commitToolPruneDelta } from "../prune-accounting"
import { getTokenCalibrationScale } from "../token-utils"
import {
    createSyntheticUserMessage,
    isAnthropicAssistantMessage,
    stripDcpToolReminders,
} from "./utils"
import {
    getLastRealUserMessageIndex,
    getLastUserMessage,
    PEER_MESSAGE_TOOL_NAME,
    isPeerMessageEnvelopePart,
    splitPeerMessageEnvelope,
    isAnsweredPeerMessage,
    type PeerMessageEnvelopePart,
} from "./query"
import {
    collectLatestProtectedSkillLoads,
    collectProtectedSkillCallIds,
    isSelfProtectedDcpTool,
    type ProtectedSkillLoad,
} from "../protected-patterns"
import {
    applyToolPruneEffects,
    estimateToolPruneDelta,
    PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT,
    PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "./tool-pruning"
export {
    PRUNED_TOOL_OUTPUT_REPLACEMENT,
    PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT,
    PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
    PRUNED_QUESTION_INPUT_REPLACEMENT,
} from "./tool-pruning"
export {
    PEER_MESSAGE_TOOL_NAME,
    isPeerMessageEnvelopePart,
    splitPeerMessageEnvelope,
    isAnsweredPeerMessage,
    type PeerMessageEnvelopePart,
}

export const prune = (
    state: SessionState,
    logger: Logger,
    config: PluginConfig,
    messages: WithParts[],
): string[] => {
    filterCompressedRanges(state, logger, config, messages)
    const prunedToolIds = pruneToolPayloads(state, messages, config)
    pruneReasoning(state, messages)

    return prunedToolIds
}

/** Remove manually selected reasoning blocks from outbound assistant messages only. */
export function pruneReasoning(state: SessionState, messages: WithParts[]): void {
    const lastUserIndex = getLastRealUserMessageIndex(messages)
    const subagentNonAnthropic = (message: WithParts): boolean =>
        state.isSubAgent && message.info.role === "assistant" && !isAnthropicAssistantMessage(message)
    if (lastUserIndex < 0 && !state.isSubAgent) return
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
        const msg = messages[messageIndex]
        if (msg.info.role !== "assistant" || isMessageCompacted(state, msg)) continue
        if (!subagentNonAnthropic(msg) && (lastUserIndex < 0 || messageIndex >= lastUserIndex)) continue
        msg.parts = msg.parts.filter(
            (part) => part.type !== "reasoning" || !state.prune.reasoning.has((part as any).id),
        )
    }
}

export const pruneToolPayloads = (
    state: SessionState,
    messages: WithParts[],
    config?: PluginConfig,
): string[] => {
    const prunedIds = new Set<string>()
    const protectedSkillCallIds = collectProtectedSkillCallIds(state, config, messages)
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
        const msg = messages[messageIndex]
        if (isMessageCompacted(state, msg)) {
            continue
        }

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        if (msg.info.role === "user") {
            if (
                !isAnsweredPeerMessage(messages, messageIndex, {
                    isCompacted: (m) => isMessageCompacted(state, m),
                })
            ) {
                continue
            }
            for (const part of parts) {
                if (!isPeerMessageEnvelopePart(part)) continue
                if (!state.prune.tools.has(part.id)) continue
                const { headerLine, body } = splitPeerMessageEnvelope(part.text)
                if (body === PRUNED_TOOL_OUTPUT_REPLACEMENT) continue
                part.text = `${headerLine}\n${PRUNED_TOOL_OUTPUT_REPLACEMENT}`
                prunedIds.add(part.id)
            }
            continue
        }

        for (const part of parts) {
            if (part.type !== "tool") {
                continue
            }
            const stripReminder = () => {
                if (
                    part.state?.status !== "completed" ||
                    typeof part.state.output !== "string" ||
                    part.state.output === PRUNED_TOOL_OUTPUT_REPLACEMENT ||
                    !state.prune.strippedReminderCallIds.has(part.callID)
                )
                    return
                const output = stripDcpToolReminders(part.state.output)
                if (output !== part.state.output) {
                    part.state.output = output
                    prunedIds.add(part.callID)
                }
            }
            if (part.tool === "dcp_opportunity") {
                if (
                    !state.prune.tools.has(part.callID) ||
                    part.state?.status !== "completed" ||
                    part.state.output === PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT
                ) {
                    stripReminder()
                    continue
                }
                applyToolPruneEffects(part, {
                    defaultPruned: true,
                    argumentsPruned: false,
                    explicitDefault: false,
                    explicitArguments: false,
                })
                if (part.state.output === PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT) {
                    prunedIds.add(part.callID)
                }
                stripReminder()
                continue
            }
            if (isSelfProtectedDcpTool(part.tool) || protectedSkillCallIds.has(part.callID)) {
                stripReminder()
                continue
            }
            const defaultPruned = state.prune.tools.has(part.callID)
            const argumentsPruned = state.prune.toolArguments.has(part.callID)
            if (!defaultPruned && !argumentsPruned) {
                stripReminder()
                continue
            }
            const before = JSON.stringify(part.state)
            applyToolPruneEffects(part, {
                defaultPruned,
                argumentsPruned,
                explicitDefault: state.prune.explicitTools.has(part.callID),
                explicitArguments: state.prune.explicitToolArguments.has(part.callID),
            })
            if (before !== JSON.stringify(part.state)) prunedIds.add(part.callID)
            stripReminder()
        }
    }
    return [...prunedIds]
}

/**
 * Automatically mark completed `dcp_opportunity` tool calls from strictly earlier
 * messages as superseded when a real cleanup (`dcp_prune`, `/dcp prune`, or
 * `dcp_compress`) commits.
 *
 * - When `executingAssistantMessageId` is present in `messages` at `executingIndex`,
 *   only messages with `messageIndex < executingIndex` are marked so parallel
 *   same-message `dcp_opportunity` calls remain untouched.
 * - When `executingAssistantMessageId` is omitted (e.g. `/dcp prune` slash command)
 *   or not yet present in `messages`, all messages in `messages` are strictly earlier.
 * - Never inflates explicit selector batch counts or emits prune notifications.
 */
export function markSupersededOpportunityCalls(
    state: SessionState,
    messages: WithParts[],
    executingAssistantMessageId?: string,
    scaleOverride?: number,
): string[] {
    if (!Array.isArray(messages) || messages.length === 0) {
        return []
    }
    const executingIndex =
        typeof executingAssistantMessageId === "string" && executingAssistantMessageId.length > 0
            ? messages.findIndex((msg) => msg?.info?.id === executingAssistantMessageId)
            : -1
    const cutoffIndex = executingIndex >= 0 ? executingIndex : messages.length
    if (cutoffIndex <= 0) {
        return []
    }

    let computedScale: number | undefined = scaleOverride
    const markedIds: string[] = []
    const targetEffects: ToolPruneEffects = {
        defaultPruned: true,
        argumentsPruned: false,
        explicitDefault: false,
        explicitArguments: false,
    }

    for (let messageIndex = 0; messageIndex < cutoffIndex; messageIndex++) {
        const msg = messages[messageIndex]
        if (
            !msg ||
            isMessageCompacted(state, msg) ||
            state.inFlightCompress?.messageIds.has(msg.info.id) ||
            msg.info.role !== "assistant"
        ) {
            continue
        }
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (
                !part ||
                part.type !== "tool" ||
                part.tool !== "dcp_opportunity" ||
                typeof part.callID !== "string" ||
                part.callID.length === 0
            ) {
                continue
            }
            if (
                part.state?.status !== "completed" ||
                part.state.output === PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT ||
                state.prune.tools.has(part.callID)
            ) {
                continue
            }
            if (computedScale === undefined) {
                computedScale = getTokenCalibrationScale(messages, state)
            }
            const currentEffects: ToolPruneEffects = {
                defaultPruned: false,
                argumentsPruned: state.prune.toolArguments.has(part.callID),
                explicitDefault: state.prune.explicitTools.has(part.callID),
                explicitArguments: state.prune.explicitToolArguments.has(part.callID),
            }
            const delta: ToolPruneDelta = estimateToolPruneDelta(
                part,
                currentEffects,
                targetEffects,
                computedScale,
            )
            const added = commitToolPruneDelta(state, part.callID, delta, targetEffects)
            if (added.defaultAdded) {
                state.prune.notifiedToolIds.add(part.callID)
                markedIds.push(part.callID)
            }
        }
    }

    return markedIds
}

const filterCompressedRanges = (
    state: SessionState,
    logger: Logger,
    config: PluginConfig,
    messages: WithParts[],
): void => {
    if (
        state.prune.messages.byMessageId.size === 0 &&
        state.prune.messages.activeByAnchorMessageId.size === 0
    ) {
        return
    }

    const protectedSkillsByBlockId = new Map<number, ProtectedSkillLoad[]>()
    const latestProtectedSkillLoads = collectLatestProtectedSkillLoads(
        state,
        config,
        messages,
        PRUNED_TOOL_OUTPUT_REPLACEMENT,
    )
    for (const load of latestProtectedSkillLoads) {
        if (load.activeBlockIds.length === 0) continue
        const cleanSkillOutput = stripDcpToolReminders(load.skillOutputText).trim()
        if (!cleanSkillOutput || cleanSkillOutput === PRUNED_TOOL_OUTPUT_REPLACEMENT) {
            continue
        }
        const owningBlockId = load.activeBlockIds.find((candidateBlockId) => {
            const candidateBlock = state.prune.messages.blocksById.get(candidateBlockId)
            return (
                candidateBlock?.active === true &&
                state.prune.messages.activeByAnchorMessageId.get(candidateBlock.anchorMessageId) ===
                    candidateBlockId
            )
        })
        if (owningBlockId === undefined) continue
        const list = protectedSkillsByBlockId.get(owningBlockId) ?? []
        list.push({ ...load, skillOutputText: cleanSkillOutput })
        protectedSkillsByBlockId.set(owningBlockId, list)
    }

    const result: WithParts[] = []

    let skippedCount = 0
    let includedCount = 0

    for (const msg of messages) {
        const msgId = msg.info.id

        // Check if there's a summary to inject at this anchor point
        const blockId = state.prune.messages.activeByAnchorMessageId.get(msgId)
        const summary =
            blockId !== undefined ? state.prune.messages.blocksById.get(blockId) : undefined
        if (summary) {
            const rawSummaryContent = (summary as { summary?: unknown }).summary
            if (
                summary.active !== true ||
                typeof rawSummaryContent !== "string" ||
                rawSummaryContent.length === 0
            ) {
                logger.warn("Skipping malformed compress summary", {
                    anchorMessageId: msgId,
                    blockId: (summary as { blockId?: unknown }).blockId,
                })
            } else {
                // Find user message for variant and as base for synthetic message
                const msgIndex = messages.indexOf(msg)
                const userMessage = getLastUserMessage(messages, msgIndex)

                if (userMessage) {
                    const summaryContent = rawSummaryContent
                    const summarySeed = `${summary.blockId}:${summary.anchorMessageId}`
                    result.push(
                        createSyntheticUserMessage(userMessage, summaryContent, summarySeed),
                    )
                    const preservedSkills = protectedSkillsByBlockId.get(summary.blockId) ?? []
                    for (const skillLoad of preservedSkills) {
                        result.push(
                            createSyntheticUserMessage(
                                userMessage,
                                skillLoad.skillOutputText,
                                `protected_skill:${skillLoad.skillName}:${skillLoad.sourceId}`,
                            ),
                        )
                    }

                    logger.info("Injected compress summary", {
                        anchorMessageId: msgId,
                        summaryLength: summaryContent.length,
                    })
                    const budgetLimit = config.delegatedCompress.summaryBudget
                    if (budgetLimit > 0) {
                        logger.debug("Summary budget check", {
                            summaryChars: summaryContent.length,
                            budgetChars: budgetLimit,
                            overBudget: summaryContent.length > budgetLimit,
                            overagePercent:
                                summaryContent.length > budgetLimit
                                    ? Math.round(
                                          ((summaryContent.length - budgetLimit) / budgetLimit) *
                                              100,
                                      )
                                    : 0,
                        })
                    }
                } else {
                    logger.warn("No user message found for compress summary", {
                        anchorMessageId: msgId,
                    })
                }
            }
        }

        // Skip messages that are in the prune list
        const pruneEntry = state.prune.messages.byMessageId.get(msgId)
        if (pruneEntry && pruneEntry.activeBlockIds.length > 0) {
            skippedCount++
            continue
        }

        // Normal message, include it
        includedCount++
        result.push(msg)
    }

    logger.debug("filterCompressedRanges", {
        skippedCount,
        includedCount,
        resultSize: result.length,
    })

    // Replace messages array contents
    messages.length = 0
    messages.push(...result)
}
