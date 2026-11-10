/**
 * DCP Stats command handler.
 * Shows pruning statistics for the current session and all-time totals.
 */

import type { Logger } from "../logger"
import type { SessionState, WithParts } from "../state"
import type { PluginConfig } from "../config"
import { sendIgnoredMessage } from "../ui/notification"
import { formatTokenCount } from "../ui/utils"
import { loadAllSessionStats, type AggregatedStats } from "../state/persistence"
import { getCurrentParams } from "../token-utils"
import { getActiveCompressionTargets } from "./compression-targets"
import { collectProtectedSkillCallIds } from "../protected-patterns"

export interface StatsCommandContext {
    client: any
    state: SessionState
    config?: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
}

/** Format read-only signed estimates; tool contributions are subsets of mixed totals.
 * No I/O or mutation; callers supply a consistent snapshot. Legacy totals are not repaired.
 */
export function formatStatsMessage(
    sessionTokens: number,
    sessionSummaryTokens: number,
    sessionTools: number,
    sessionMessages: number,
    sessionDurationMs: number,
    allTime: AggregatedStats,
    toolAccounting?: {
        defaultTokens: number
        argumentTokens: number
        hasArguments: boolean
        hasLegacyEstimates: boolean
    },
): string {
    const lines: string[] = []

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                    DCP Statistics                         │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")
    lines.push("Session estimates (tool reductions + compression):")
    lines.push("─".repeat(60))
    lines.push(
        `  Mixed reduction|summaries: ~${formatTokenCount(sessionTokens)} | ~${formatTokenCount(sessionSummaryTokens)}`,
    )
    lines.push(`  Ratio:            ${formatCompressionRatio(sessionTokens, sessionSummaryTokens)}`)
    lines.push(`  Time:             ${formatCompressionTime(sessionDurationMs)}`)
    lines.push(`  Messages:         ${sessionMessages}`)
    lines.push(`  Tools:            ${sessionTools}`)
    if (toolAccounting) {
        lines.push(
            `  Known estimated net tool-payload reduction: ~${formatTokenCount(toolAccounting.defaultTokens + toolAccounting.argumentTokens)}`,
        )
        if (toolAccounting.hasArguments)
            lines.push(
                `  Explicit argument contribution: ~${formatTokenCount(toolAccounting.argumentTokens)} (included in total)`,
            )
        if (toolAccounting.hasLegacyEstimates)
            lines.push("  Includes legacy/unverified estimates; historical totals retained.")
    }
    lines.push("")
    lines.push("All-time:")
    lines.push("─".repeat(60))
    lines.push(`  Estimated reduction (mixed): ~${formatTokenCount(allTime.totalTokens)}`)
    lines.push(
        `  Known estimated net tool-payload reduction: ~${formatTokenCount((allTime.toolDefaultPruneTokens ?? 0) + (allTime.toolArgumentPruneTokens ?? 0))}`,
    )
    if (allTime.hasArgumentPrunes)
        lines.push(
            `  Explicit argument contribution: ~${formatTokenCount(allTime.toolArgumentPruneTokens)} (included in total)`,
        )
    if (allTime.hasLegacyEstimates)
        lines.push("  Includes legacy/unverified estimates; historical totals retained.")
    lines.push(`  Tools pruned:     ${allTime.totalTools}`)
    lines.push(`  Messages pruned:  ${allTime.totalMessages}`)
    lines.push(`  Sessions:         ${allTime.sessionCount}`)

    return lines.join("\n")
}

function formatCompressionRatio(inputTokens: number, outputTokens: number): string {
    if (inputTokens <= 0) {
        return "0:1"
    }

    if (outputTokens <= 0) {
        return "∞:1"
    }

    const ratio = Math.max(1, Math.round(inputTokens / outputTokens))
    return `${ratio}:1`
}

function formatCompressionTime(ms: number): string {
    const safeMs = Math.max(0, Math.round(ms))
    if (safeMs < 1000) {
        return `${safeMs} ms`
    }

    const totalSeconds = safeMs / 1000
    if (totalSeconds < 60) {
        return `${totalSeconds.toFixed(1)} s`
    }

    const wholeSeconds = Math.floor(totalSeconds)
    const hours = Math.floor(wholeSeconds / 3600)
    const minutes = Math.floor((wholeSeconds % 3600) / 60)
    const seconds = wholeSeconds % 60

    if (hours > 0) {
        return `${hours}h ${minutes}m ${seconds}s`
    }

    return `${minutes}m ${seconds}s`
}

export async function handleStatsCommand(ctx: StatsCommandContext): Promise<void> {
    const { client, state, config, logger, sessionId, messages } = ctx

    const report = await buildStatsReport(state, logger, config, messages)
    const message = formatStatsMessage(
        report.sessionTokens,
        report.sessionSummaryTokens,
        report.sessionTools,
        report.sessionMessages,
        report.sessionDurationMs,
        report.allTime,
        report.toolAccounting,
    )

    const params = getCurrentParams(state, messages, logger)
    await sendIgnoredMessage(client, sessionId, message, params, logger)

    logger.info("Stats command executed", {
        sessionTokens: report.sessionTokens,
        sessionSummaryTokens: report.sessionSummaryTokens,
        sessionTools: report.sessionTools,
        sessionMessages: report.sessionMessages,
        sessionDurationMs: report.sessionDurationMs,
        allTimeTokens: report.allTime.totalTokens,
        allTimeTools: report.allTime.totalTools,
        allTimeMessages: report.allTime.totalMessages,
    })
}

export async function buildStatsReport(
    state: SessionState,
    logger: Logger,
    config?: PluginConfig,
    messages: WithParts[] = [],
) {
    const protectedSkillCallIds = collectProtectedSkillCallIds(state, config, messages)
    const sessionTokens = state.stats.totalPruneTokens
    const sessionSummaryTokens = Array.from(state.prune.messages.blocksById.values()).reduce(
        (total, block) => (block.active ? total + block.summaryTokens : total),
        0,
    )
    const sessionDurationMs = getActiveCompressionTargets(state.prune.messages).reduce(
        (total, target) => total + target.durationMs,
        0,
    )

    const prunedToolIds = new Set<string>(
        [...state.prune.tools.keys(), ...state.prune.toolArguments.keys()].filter(
            (id) => !protectedSkillCallIds.has(id),
        ),
    )
    for (const block of state.prune.messages.blocksById.values()) {
        if (block.active) {
            for (const toolId of block.effectiveToolIds) {
                prunedToolIds.add(toolId)
            }
        }
    }
    const sessionTools = prunedToolIds.size

    let sessionMessages = 0
    for (const entry of state.prune.messages.byMessageId.values()) {
        if (entry.activeBlockIds.length > 0) {
            sessionMessages++
        }
    }

    // All-time stats from storage files
    const allTime = await loadAllSessionStats(logger)

    return {
        sessionTokens,
        sessionSummaryTokens,
        sessionTools,
        sessionMessages,
        sessionDurationMs,
        allTime,
        toolAccounting: {
            defaultTokens: state.stats.toolDefaultPruneTokens,
            argumentTokens: state.stats.toolArgumentPruneTokens,
            hasArguments:
                state.prune.toolArguments.size > 0 || state.stats.toolArgumentPruneTokens !== 0,
            hasLegacyEstimates:
                state.stats.hasLegacyEstimates ||
                [...state.prune.tools.keys()].some((id) => !state.prune.netToolIds.has(id)),
        },
    }
}
