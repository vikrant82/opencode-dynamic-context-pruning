import type { Logger } from "../logger"
import type { SessionState } from "../state"
import {
    formatPrunedItemsList,
    formatProgressBar,
    formatStatsHeader,
    formatTokenCount,
    getSessionStatsSnapshot,
    formatSessionStatsBlock,
} from "./utils"
import { ToolParameterEntry } from "../state"
import { PluginConfig } from "../config"

export const COMPRESS_TOAST_DURATION_MS = 12000

export type PruneReason = "completion" | "noise" | "extraction"
export const PRUNE_REASON_LABELS: Record<PruneReason, string> = {
    completion: "Task Complete",
    noise: "Noise Removal",
    extraction: "Extraction",
}

export interface CompressionNotificationEntry {
    blockId: number
    runId: number
    summary: string
    summaryTokens: number
}

function buildMinimalMessage(
    state: SessionState,
    reason: PruneReason | undefined,
    pruneToolIds: string[],
): string {
    const reasonSuffix = reason ? ` — ${PRUNE_REASON_LABELS[reason]}` : ""
    const header = formatStatsHeader(
        state.stats.totalPruneTokens - state.prune.pendingToolTokens,
        state.stats.pruneTokenCounter,
    )
    const sessionStats = getSessionStatsSnapshot(state)
    let message = header + reasonSuffix
    message += `\n  This batch: ${pruneToolIds.length} tools pruned`
    message += `\n\n${formatSessionStatsBlock(sessionStats)}`
    return message
}

function buildDetailedMessage(
    state: SessionState,
    reason: PruneReason | undefined,
    pruneToolIds: string[],
    toolMetadata: Map<string, ToolParameterEntry>,
    workingDirectory: string,
): string {
    let message = formatStatsHeader(
        state.stats.totalPruneTokens - state.prune.pendingToolTokens,
        state.stats.pruneTokenCounter,
    )

    if (pruneToolIds.length > 0) {
        const pruneTokenCounterStr = `~${formatTokenCount(state.stats.pruneTokenCounter)}`
        const reasonLabel = reason ? ` — ${PRUNE_REASON_LABELS[reason]}` : ""
        message += `\n\n▣ Pruning (${pruneTokenCounterStr})${reasonLabel}`

        const itemLines = formatPrunedItemsList(pruneToolIds, toolMetadata, workingDirectory)
        message += "\n" + itemLines.join("\n")
    }

    const sessionStats = getSessionStatsSnapshot(state)
    message += `\n\n${formatSessionStatsBlock(sessionStats)}`

    return message.trim()
}

const TOAST_BODY_MAX_LINES = 18
const TOAST_SUMMARY_MAX_CHARS = 600

function truncateToastBody(body: string, maxLines: number = TOAST_BODY_MAX_LINES): string {
    const lines = body.split("\n")
    if (lines.length <= maxLines) {
        return body
    }
    const kept = lines.slice(0, maxLines - 1)
    const remaining = lines.length - maxLines + 1
    return kept.join("\n") + `\n... and ${remaining} more`
}

function truncateToastSummary(summary: string, maxChars: number = TOAST_SUMMARY_MAX_CHARS): string {
    if (summary.length <= maxChars) {
        return summary
    }
    return summary.slice(0, maxChars - 3) + "..."
}

function truncateExtractedSection(
    message: string,
    maxChars: number = TOAST_SUMMARY_MAX_CHARS,
): string {
    const marker = "\n\n▣ Extracted"
    const index = message.indexOf(marker)
    if (index === -1) {
        return message
    }
    const extracted = message.slice(index)
    if (extracted.length <= maxChars) {
        return message
    }
    return message.slice(0, index) + truncateToastSummary(extracted, maxChars)
}

export async function sendUnifiedNotification(
    client: any,
    logger: Logger,
    config: PluginConfig,
    state: SessionState,
    sessionId: string,
    pruneToolIds: string[],
    toolMetadata: Map<string, ToolParameterEntry>,
    reason: PruneReason | undefined,
    params: any,
    workingDirectory: string,
): Promise<boolean> {
    const hasPruned = pruneToolIds.length > 0
    if (!hasPruned) {
        return false
    }

    if (config.pruneNotification === "off") {
        return false
    }

    const message =
        config.pruneNotification === "minimal"
            ? buildMinimalMessage(state, reason, pruneToolIds)
            : buildDetailedMessage(state, reason, pruneToolIds, toolMetadata, workingDirectory)

    if (config.pruneNotificationType === "toast") {
        let toastMessage = truncateExtractedSection(message)
        toastMessage =
            config.pruneNotification === "minimal" ? toastMessage : truncateToastBody(toastMessage)

        await client.tui.showToast({
            body: {
                title: "DCP: Compress Notification",
                message: toastMessage,
                variant: "info",
                duration: 5000,
            },
        })
        return true
    }

    await sendIgnoredMessage(client, sessionId, message, params, logger)
    return true
}

function buildCompressionSummary(
    entries: CompressionNotificationEntry[],
    state: SessionState,
): string {
    if (entries.length === 1) {
        return entries[0]?.summary ?? ""
    }

    return entries
        .map((entry) => {
            const topic =
                state.prune.messages.blocksById.get(entry.blockId)?.topic ?? "(unknown topic)"
            return `### ${topic}\n${entry.summary}`
        })
        .join("\n\n")
}

function getCompressionLabel(entries: CompressionNotificationEntry[]): string {
    const runId = entries[0]?.runId
    if (runId === undefined) {
        return "Compression"
    }

    return `Compression #${runId}`
}

export async function sendCompressNotification(
    client: any,
    logger: Logger,
    config: PluginConfig,
    state: SessionState,
    sessionId: string,
    entries: CompressionNotificationEntry[],
    batchTopic: string | undefined,
    sessionMessageIds: string[],
    params: any,
): Promise<boolean> {
    if (config.pruneNotification === "off") {
        return false
    }

    if (entries.length === 0) {
        return false
    }

    let message: string
    const compressionLabel = getCompressionLabel(entries)
    const summary = buildCompressionSummary(entries, state)
    const summaryTokens = entries.reduce((total, entry) => total + entry.summaryTokens, 0)
    const summaryTokensStr = formatTokenCount(summaryTokens)
    const compressedTokens = entries.reduce((total, entry) => {
        const compressionBlock = state.prune.messages.blocksById.get(entry.blockId)
        if (!compressionBlock) {
            logger.error("Compression block missing for notification", {
                compressionId: entry.blockId,
                sessionId,
            })
            return total
        }

        return total + compressionBlock.compressedTokens
    }, 0)

    const newlyCompressedMessageIds: string[] = []
    const newlyCompressedToolIds: string[] = []
    const seenMessageIds = new Set<string>()
    const seenToolIds = new Set<string>()

    for (const entry of entries) {
        const compressionBlock = state.prune.messages.blocksById.get(entry.blockId)
        if (!compressionBlock) {
            continue
        }

        for (const messageId of compressionBlock.directMessageIds) {
            if (seenMessageIds.has(messageId)) {
                continue
            }
            seenMessageIds.add(messageId)
            newlyCompressedMessageIds.push(messageId)
        }

        for (const toolId of compressionBlock.directToolIds) {
            if (seenToolIds.has(toolId)) {
                continue
            }
            seenToolIds.add(toolId)
            newlyCompressedToolIds.push(toolId)
        }
    }

    const topic =
        batchTopic ??
        (entries.length === 1
            ? (state.prune.messages.blocksById.get(entries[0]?.blockId ?? -1)?.topic ??
              "(unknown topic)")
            : "(unknown topic)")

    const netTokens = Math.max(0, compressedTokens - summaryTokens)
    const reductionPct = compressedTokens > 0 ? Math.round((netTokens / compressedTokens) * 100) : 0
    const rangeLabel = `${entries.length} range${entries.length === 1 ? "" : "s"}`
    const notificationHeader = `▣ DCP | compressed ${rangeLabel}: -${formatTokenCount(compressedTokens, true)} → +${formatTokenCount(summaryTokens, true)} (net -${formatTokenCount(netTokens, true)})`

    const perBlockLines =
        entries.length > 1
            ? entries
                  .map((entry) => {
                      const block = state.prune.messages.blocksById.get(entry.blockId)
                      const blockCompressed = block?.compressedTokens ?? 0
                      return `    b${entry.blockId} ${formatTokenCount(blockCompressed, true)} → ${formatTokenCount(entry.summaryTokens, true)}`
                  })
                  .join("\n")
            : ""

    const sessionStats = getSessionStatsSnapshot(state)

    const uniqueDurations = new Set(
        entries.map((entry) => state.prune.messages.blocksById.get(entry.blockId)?.durationMs ?? 0),
    )
    const singleRun = new Set(entries.map((entry) => entry.runId)).size <= 1
    const totalDurationMs =
        singleRun && uniqueDurations.size === 1
            ? ([...uniqueDurations][0] ?? 0)
            : entries.reduce((total, entry) => {
                  const block = state.prune.messages.blocksById.get(entry.blockId)
                  return total + (block?.durationMs ?? 0)
              }, 0)
    const durationStr =
        totalDurationMs >= 1000 ? `${(totalDurationMs / 1000).toFixed(1)}s` : `${totalDurationMs}ms`

    if (config.pruneNotification === "minimal") {
        message = `${notificationHeader} — ${compressionLabel}`
        message += `\n\n  This compression:`
        message += `\n    -${formatTokenCount(compressedTokens, true)} removed → +${formatTokenCount(summaryTokens, true)} summary = net -${formatTokenCount(netTokens, true)} (${reductionPct}% reduction)`
        if (perBlockLines) {
            message += `\n${perBlockLines}`
        }
        message += `\n    ${newlyCompressedMessageIds.length} messages`
        if (newlyCompressedToolIds.length > 0) {
            message += `, ${newlyCompressedToolIds.length} tools`
        }
        message += ` | ${durationStr}`
        message += `\n\n${formatSessionStatsBlock(sessionStats)}`
    } else {
        message = notificationHeader

        const activePrunedMessages = new Map<string, number>()
        for (const [messageId, entry] of state.prune.messages.byMessageId) {
            if (entry.activeBlockIds.length > 0) {
                activePrunedMessages.set(messageId, entry.tokenCount)
            }
        }
        const progressBar = formatProgressBar(
            sessionMessageIds,
            activePrunedMessages,
            newlyCompressedMessageIds,
            50,
        )
        message += `\n\n${progressBar}`
        message += `\n▣ ${compressionLabel} — "${topic}"`
        message += `\n\n  This compression:`
        message += `\n    -${formatTokenCount(compressedTokens, true)} removed → +${formatTokenCount(summaryTokens, true)} summary = net -${formatTokenCount(netTokens, true)} (${reductionPct}% reduction)`
        if (perBlockLines) {
            message += `\n${perBlockLines}`
        }
        message += `\n    ${newlyCompressedMessageIds.length} messages`
        if (newlyCompressedToolIds.length > 0) {
            message += `, ${newlyCompressedToolIds.length} tools`
        }
        message += ` | ${durationStr}`
        message += `\n\n${formatSessionStatsBlock(sessionStats)}`
        if (config.delegatedCompress.showCompression) {
            message += `\n\n  Summary (~${summaryTokensStr}):\n    ${summary}`
        }
    }

    if (config.pruneNotificationType === "toast") {
        let toastMessage = message
        if (config.delegatedCompress.showCompression) {
            const truncatedSummary = truncateToastSummary(summary)
            if (truncatedSummary !== summary) {
                toastMessage = toastMessage.replace(
                    `\n\n  Summary (~${summaryTokensStr}):\n    ${summary}`,
                    `\n\n  Summary (~${summaryTokensStr}):\n    ${truncatedSummary}`,
                )
            }
        }
        toastMessage =
            config.pruneNotification === "minimal" ? toastMessage : truncateToastBody(toastMessage)

        await client.tui.showToast({
            body: {
                title: "DCP: Compress Notification",
                message: toastMessage,
                variant: "info",
                duration: COMPRESS_TOAST_DURATION_MS,
            },
        })
        return true
    }

    await sendIgnoredMessage(client, sessionId, message, params, logger)
    return true
}

export async function sendIgnoredMessage(
    client: any,
    sessionID: string,
    text: string,
    params: any,
    logger: Logger,
): Promise<void> {
    const agent = params.agent || undefined
    const variant = params.variant || undefined
    const model =
        params.providerId && params.modelId
            ? {
                  providerID: params.providerId,
                  modelID: params.modelId,
              }
            : undefined

    try {
        await client.session.prompt({
            path: {
                id: sessionID,
            },
            body: {
                noReply: true,
                agent: agent,
                model: model,
                variant: variant,
                parts: [
                    {
                        type: "text",
                        text: text,
                        ignored: true,
                    },
                ],
            },
        })
    } catch (error: any) {
        logger.error("Failed to send notification", { error: error.message })
    }
}
