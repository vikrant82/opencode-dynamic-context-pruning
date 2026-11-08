/**
 * DCP Help command handler.
 * Shows available DCP commands and their descriptions.
 */

import type { Logger } from "../logger"
import type { PluginConfig } from "../config"
import type { SessionState, WithParts } from "../state"
import { compressPermission } from "../compress-permission"
import { sendIgnoredMessage } from "../ui/notification"
import { getCurrentParams } from "../token-utils"

export interface HelpCommandContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
}

const TUI_COMMANDS: [string, string][] = [
    ["/dcp context", "Show token usage breakdown for current session"],
    ["/dcp stats", "Show DCP pruning statistics"],
    ["/dcp manual [on|off]", "Toggle manual mode (disables automatic compression nudges)"],
    ["/dcp", "Show this help"],
]

const TOOL_COMMANDS: Record<string, [string, string]> = {
    compress: [
        "/dcp-compress [focus|mXXXX..mYYYY]",
        "Trigger manual compress tool execution (uses compress.model when configured; optionally targets a message range)",
    ],
    topics: [
        "/dcp-compress topics [--llm]",
        "List high-level compressible topics and token counts (instant local default; --llm uses compress.model)",
    ],
    decompress: ["/dcp decompress <bN>", "Restore a compressed block (e.g. /dcp decompress b1)"],
    recompress: ["/dcp recompress <bN>", "Re-apply a user-decompressed block"],
    sweep: [
        "/dcp sweep [count|--all]",
        "Prune all tool outputs since the last user message (or last N tools)",
    ],
    prune: [
        "/dcp prune --older-than <n> [--top-N] [--tools …] [--reasoning] [--tool-arguments] [skip flags] [--dry-run]",
        "Prune old tools; manual mode and all ignore ordinary protections (top-5 + reasoning for all) while all preserves task inputs and outputs even with --tool-arguments. In auto mode, use --top-5 to respect other protections. Arguments stay intact unless explicitly opted in; legacy question/error input scrubs are a separate default effect. Skip flags: --skip-tool-outputs, --skip-subagents, --skip-subagents-inputs, --skip-subagents-outputs. Repeat desired argument/skip flags on apply; they do not restore earlier prunes. Answered [Peer message · ...] envelopes are indexed as peer_message (header preserved)",
    ],
    unprune: ["/dcp unprune [--all]", "Revert manual prune batches"],
}

function getVisibleCommands(state: SessionState, config: PluginConfig): [string, string][] {
    const commands = [...TUI_COMMANDS]

    if (compressPermission(state, config) !== "deny") {
        commands.push(TOOL_COMMANDS.compress)
        commands.push(TOOL_COMMANDS.topics)
        commands.push(TOOL_COMMANDS.decompress)
        commands.push(TOOL_COMMANDS.recompress)
        commands.push(TOOL_COMMANDS.sweep)
        commands.push(TOOL_COMMANDS.prune)
        commands.push(TOOL_COMMANDS.unprune)
    }

    return commands
}

export function formatHelpMessage(state: SessionState, config: PluginConfig): string {
    const commands = getVisibleCommands(state, config)
    const colWidth = Math.max(...commands.map(([cmd]) => cmd.length)) + 4
    const lines: string[] = []

    lines.push("╭─────────────────────────────────────────────────────────────────────────╮")
    lines.push("│                              DCP Commands                               │")
    lines.push("╰─────────────────────────────────────────────────────────────────────────╯")
    lines.push("")
    lines.push(`  ${"Manual mode:".padEnd(colWidth)}${state.manualMode ? "ON" : "OFF"}`)
    lines.push("")
    lines.push("  Open the command palette for DCP modal commands.")
    lines.push("  Use /dcp-compress [focus] when you want DCP to ask the model to run compression.")
    lines.push("")
    for (const [cmd, desc] of commands) {
        lines.push(`  ${cmd.padEnd(colWidth)}${desc}`)
    }
    lines.push("")

    return lines.join("\n")
}

export async function handleHelpCommand(ctx: HelpCommandContext): Promise<void> {
    const { client, state, logger, sessionId, messages } = ctx

    const { config } = ctx
    const message = formatHelpMessage(state, config)

    const params = getCurrentParams(state, messages, logger)
    await sendIgnoredMessage(client, sessionId, message, params, logger)

    logger.info("Help command executed")
}
