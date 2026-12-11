import type { SessionState, ToolStatus, WithParts } from "./index"
import type { Logger } from "../logger"
import { PluginConfig } from "../config"
import { isMessageCompacted } from "./utils"
import {
    countTokens,
    countToolTokens,
    getTokenCalibrationScale,
    isPartMutatedOrCompacted,
    scaleTokenCount,
} from "../token-utils"
import { PRUNED_TOOL_OUTPUT_REPLACEMENT } from "../messages/tool-pruning"
import {
    PEER_MESSAGE_TOOL_NAME,
    isPeerMessageEnvelopePart,
    splitPeerMessageEnvelope,
    isAnsweredPeerMessage,
} from "../messages/query"

const MAX_TOOL_CACHE_SIZE = 1000
const lastSyncedScaleByState = new WeakMap<SessionState, number>()

/**
 * Sync tool parameters from session messages.
 */
export function syncToolCache(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    scaleOverride?: number,
): void {
    try {
        logger.info("Syncing tool parameters from OpenCode messages")

        const scale = scaleOverride ?? getTokenCalibrationScale(messages, state)
        const prevScale = lastSyncedScaleByState.get(state)
        const scaleChanged = prevScale !== undefined && prevScale !== scale
        let turnCounter = 0

        for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
            const msg = messages[messageIndex]
            if (isMessageCompacted(state, msg)) {
                continue
            }

            const parts = Array.isArray(msg.parts) ? msg.parts : []
            const isUserMsg = msg.info?.role === "user"
            const answeredPeer =
                isUserMsg &&
                isAnsweredPeerMessage(messages, messageIndex, {
                    isCompacted: (m) => isMessageCompacted(state, m),
                })

            for (const part of parts) {
                if (part.type === "step-start") {
                    turnCounter++
                    continue
                }

                const turnProtectionEnabled = config.turnProtection.enabled
                const turnProtectionTurns = config.turnProtection.turns
                const isProtectedByTurn =
                    turnProtectionEnabled &&
                    turnProtectionTurns > 0 &&
                    state.currentTurn - turnCounter < turnProtectionTurns

                if (isUserMsg && isPeerMessageEnvelopePart(part)) {
                    if (!answeredPeer) {
                        continue
                    }
                    const existingPeer = state.toolParameters.get(part.id)
                    if (existingPeer) {
                        if (scaleChanged && !isPartMutatedOrCompacted(part)) {
                            const { body } = splitPeerMessageEnvelope(part.text)
                            existingPeer.tokenCount =
                                body === PRUNED_TOOL_OUTPUT_REPLACEMENT
                                    ? 0
                                    : Math.max(
                                          0,
                                          scaleTokenCount(countTokens(body), scale) -
                                              scaleTokenCount(
                                                  countTokens(PRUNED_TOOL_OUTPUT_REPLACEMENT),
                                                  scale,
                                              ),
                                      )
                        }
                        continue
                    }
                    if (isProtectedByTurn) {
                        continue
                    }
                    const { body } = splitPeerMessageEnvelope(part.text)
                    const tokenCount =
                        body === PRUNED_TOOL_OUTPUT_REPLACEMENT
                            ? 0
                            : Math.max(
                                  0,
                                  scaleTokenCount(countTokens(body), scale) -
                                      scaleTokenCount(
                                          countTokens(PRUNED_TOOL_OUTPUT_REPLACEMENT),
                                          scale,
                                      ),
                              )
                    state.toolParameters.set(part.id, {
                        tool: PEER_MESSAGE_TOOL_NAME,
                        parameters: { id: part.id },
                        status: "completed",
                        turn: turnCounter,
                        tokenCount,
                    })
                    logger.info(
                        `Cached peer_message id: ${part.id} (turn ${turnCounter}, ${tokenCount} tokens)`,
                    )
                    continue
                }

                if (part.type !== "tool" || !part.callID) {
                    continue
                }

                const existingTool = state.toolParameters.get(part.callID)
                if (existingTool) {
                    const statusChanged =
                        existingTool.status !== (part.state.status as ToolStatus | undefined)
                    if ((scaleChanged || statusChanged) && !isPartMutatedOrCompacted(part)) {
                        existingTool.tokenCount = countToolTokens(part, scale)
                    }
                    continue
                }

                if (isProtectedByTurn) {
                    continue
                }

                const tokenCount = countToolTokens(part, scale)

                state.toolParameters.set(part.callID, {
                    tool: part.tool,
                    parameters: structuredClone(part.state?.input ?? {}),
                    status: part.state.status as ToolStatus | undefined,
                    error: part.state.status === "error" ? part.state.error : undefined,
                    turn: turnCounter,
                    tokenCount,
                })
                logger.info(
                    `Cached tool id: ${part.callID} (turn ${turnCounter}${tokenCount !== undefined ? `, ${tokenCount} tokens` : ""})`,
                )
            }
        }

        lastSyncedScaleByState.set(state, scale)

        logger.info(
            `Synced cache - size: ${state.toolParameters.size}, currentTurn: ${state.currentTurn}`,
        )
        trimToolParametersCache(state)
    } catch (error) {
        logger.warn("Failed to sync tool parameters from OpenCode", {
            error: error instanceof Error ? error.message : String(error),
        })
    }
}

/**
 * Trim the tool parameters cache to prevent unbounded memory growth.
 * Uses FIFO eviction - removes oldest entries first.
 */
export function trimToolParametersCache(state: SessionState): void {
    if (state.toolParameters.size <= MAX_TOOL_CACHE_SIZE) {
        return
    }

    const keysToRemove = Array.from(state.toolParameters.keys()).slice(
        0,
        state.toolParameters.size - MAX_TOOL_CACHE_SIZE,
    )

    for (const key of keysToRemove) {
        state.toolParameters.delete(key)
    }
}
