/**
 * DCP Help command handler.
 * Shows available DCP commands and their descriptions.
 */

import type { Logger } from "../logger"
import type { PluginConfig } from "../config"
import type { SessionState, WithParts } from "../state"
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

const COMMANDS: [string, string][] = [
    ["/dcp context", "Show token usage breakdown for current session"],
    ["/dcp stats", "Show DCP pruning statistics"],
    [
        "/dcp topics [--llm|--local]",
        "List compressible topics; LLM clustering defaults on with a configured model, --local uses local topics",
    ],
    ["/dcp opportunity [--local|--llm]", "Inspect current compression and pruning opportunities"],
    ["/dcp decompress <bN>", "Restore a compressed block (e.g. /dcp decompress b1)"],
    [
        "/dcp prune --older-than <n> [--top-N] [--tools …] [--reasoning] [--tool-arguments] [skip flags] [--dry-run]",
        "Prune old tools; all ignores ordinary protections (top-5 + reasoning for all) while all preserves task inputs and outputs even with --tool-arguments. Omit all/--tools to respect ordinary protections. Arguments stay intact unless explicitly opted in; legacy question/error input scrubs are a separate default effect. peer_start/peer_send --tool-arguments preserves routing fields while stubbing bulky message payloads as [pruned peer message: <N> chars]. write/edit preserve path/filePath while stubbing bulky file content. Skip flags: --skip-tool-outputs, --skip-subagents, --skip-subagents-inputs, --skip-subagents-outputs. Repeat desired argument/skip flags on apply; they do not restore earlier prunes. Answered [Peer message · ...] envelopes are indexed as peer_message (header preserved)",
    ],
    ["/dcp unprune [--all]", "Revert manual prune batches"],
    ["/dcp", "Show this help"],
]

export function formatHelpMessage(_state: SessionState, _config: PluginConfig): string {
    const colWidth = Math.max(...COMMANDS.map(([cmd]) => cmd.length)) + 4
    const lines: string[] = []

    lines.push("╭─────────────────────────────────────────────────────────────────────────╮")
    lines.push("│                              DCP Commands                               │")
    lines.push("╰─────────────────────────────────────────────────────────────────────────╯")
    lines.push("")
    for (const [cmd, desc] of COMMANDS) {
        lines.push(`  ${cmd.padEnd(colWidth)}${desc}`)
    }
    lines.push("")

    return lines.join("\n")
}

export async function handleHelpCommand(ctx: HelpCommandContext): Promise<void> {
    const { client, state, logger, sessionId, messages, config } = ctx
    const message = formatHelpMessage(state, config)

    const params = getCurrentParams(state, messages, logger)
    await sendIgnoredMessage(client, sessionId, message, params, logger)

    logger.info("Help command executed")
}
