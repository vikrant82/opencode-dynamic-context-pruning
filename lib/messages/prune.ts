import type { SessionState, WithParts } from "../state"
import type { Logger } from "../logger"
import type { PluginConfig } from "../config"
import { isMessageCompacted } from "../state/utils"
import { createSyntheticUserMessage, replaceBlockIdsWithBlocked } from "./utils"
import {
    getLastRealUserMessageIndex,
    getLastUserMessage,
    PEER_MESSAGE_TOOL_NAME,
    isPeerMessageEnvelopePart,
    splitPeerMessageEnvelope,
    isAnsweredPeerMessage,
    type PeerMessageEnvelopePart,
} from "./query"
import type { UserMessage } from "@opencode-ai/sdk/v2"
import { deduplicate, purgeErrors, staleTools } from "../strategies"
import { isSelfProtectedDcpTool } from "../protected-patterns"
import { applyToolPruneEffects, PRUNED_TOOL_OUTPUT_REPLACEMENT } from "./tool-pruning"
export {
    PRUNED_TOOL_OUTPUT_REPLACEMENT,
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
    // Run strategies to populate state.prune.tools before pruning
    deduplicate(state, logger, config, messages)
    purgeErrors(state, logger, config, messages)
    staleTools(state, logger, config, messages)

    filterCompressedRanges(state, logger, config, messages)
    // pruneFullTool(state, logger, messages)
    const prunedToolIds = pruneToolPayloads(state, messages)
    pruneReasoning(state, messages)

    return prunedToolIds
}

/** Remove manually selected reasoning blocks from outbound assistant messages only. */
export function pruneReasoning(state: SessionState, messages: WithParts[]): void {
    const lastUserIndex = getLastRealUserMessageIndex(messages)
    if (lastUserIndex < 0) return
    for (let messageIndex = 0; messageIndex < lastUserIndex; messageIndex++) {
        const msg = messages[messageIndex]
        if (msg.info.role !== "assistant" || isMessageCompacted(state, msg)) continue
        msg.parts = msg.parts.filter(
            (part) => part.type !== "reasoning" || !state.prune.reasoning.has((part as any).id),
        )
    }
}

const pruneFullTool = (state: SessionState, logger: Logger, messages: WithParts[]): void => {
    const messagesToRemove: string[] = []

    for (const msg of messages) {
        if (isMessageCompacted(state, msg)) {
            continue
        }

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        const partsToRemove: string[] = []

        for (const part of parts) {
            if (part.type !== "tool") {
                continue
            }
            if (isSelfProtectedDcpTool(part.tool)) continue

            if (!state.prune.tools.has(part.callID)) {
                continue
            }
            if (part.tool !== "edit" && part.tool !== "write") {
                continue
            }

            partsToRemove.push(part.callID)
        }

        if (partsToRemove.length === 0) {
            continue
        }

        msg.parts = parts.filter(
            (part) => part.type !== "tool" || !partsToRemove.includes(part.callID),
        )

        if (msg.parts.length === 0) {
            messagesToRemove.push(msg.info.id)
        }
    }

    if (messagesToRemove.length > 0) {
        const result = messages.filter((msg) => !messagesToRemove.includes(msg.info.id))
        messages.length = 0
        messages.push(...result)
    }
}

const pruneToolPayloads = (state: SessionState, messages: WithParts[]): string[] => {
    const prunedIds = new Set<string>()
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
            if (isSelfProtectedDcpTool(part.tool)) continue
            const defaultPruned = state.prune.tools.has(part.callID)
            const argumentsPruned = state.prune.toolArguments.has(part.callID)
            if (!defaultPruned && !argumentsPruned) continue
            const before = JSON.stringify(part.state)
            applyToolPruneEffects(part, {
                defaultPruned,
                argumentsPruned,
                explicitDefault: state.prune.explicitTools.has(part.callID),
                explicitArguments: state.prune.explicitToolArguments.has(part.callID),
            })
            if (before !== JSON.stringify(part.state)) prunedIds.add(part.callID)
        }
    }
    return [...prunedIds]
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
                    const userInfo = userMessage.info as UserMessage
                    const summaryContent =
                        config.compress.mode === "message"
                            ? replaceBlockIdsWithBlocked(rawSummaryContent)
                            : rawSummaryContent
                    const summarySeed = `${summary.blockId}:${summary.anchorMessageId}`
                    result.push(
                        createSyntheticUserMessage(userMessage, summaryContent, summarySeed),
                    )

                    logger.info("Injected compress summary", {
                        anchorMessageId: msgId,
                        summaryLength: summaryContent.length,
                    })
                    const budgetLimit = config.compress.summaryBudget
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
