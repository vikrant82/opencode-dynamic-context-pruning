import { randomUUID, createHash } from "node:crypto"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import type { PermissionRuleset } from "@opencode-ai/sdk/v2"
import type { PluginConfig } from "./config"
import type { Logger } from "./logger"
import {
    checkSession,
    saveSessionState,
    syncToolCache,
    type DelegatedCompressListing,
    type DelegatedCompressListingRow,
    type SessionState,
    type SessionStateStore,
    type WithParts,
} from "./state"
import { isMessageCompacted } from "./state/utils"
import { filterMessages } from "./messages/shape"
import {
    appendReminderToToolPart,
    findAnchorToolPart,
    replayDeliveredToolReminders,
} from "./messages/utils"
import {
    getLastUserMessage,
    isIgnoredUserMessage,
    isPeerMessageEnvelopePart,
    splitPeerMessageEnvelope,
} from "./messages/query"
import { buildToolIdList, syncCompressionBlocks } from "./messages"
import { assignMessageRefs } from "./message-ids"
import { parseIndexSpec } from "./commands/prune"
import {
    buildLocalTopics,
    generateLlmTopics,
    parseConfiguredModel,
    type CompressibleTopicSegment,
    type TurnEntry,
} from "./commands/topics"
import { countTokens, getCurrentParams } from "./token-utils"
import {
    resolveDelegatedCompressHostPermission,
    type HostPermissionSnapshot,
} from "./host-permissions"
import { reportedPrompt } from "./agent-prune"
import {
    buildSearchContext,
    resolveAnchorMessageId,
    resolveBoundaryIds,
    resolveSelection,
} from "./compress/search"
import {
    appendMissingBlockSummaries,
    injectBlockPlaceholders,
    parseBlockPlaceholders,
    validateSummaryPlaceholders,
} from "./compress/range-utils"
import {
    appendProtectedPromptInfo,
    appendProtectedTools,
    appendProtectedUserMessages,
} from "./compress/protected-content"
import {
    allocateBlockId,
    allocateRunId,
    applyCompressionState,
    wrapCompressedSummary,
} from "./compress/state"
import { applyPendingCompressionDurations } from "./compress/timing"
import { deduplicate, purgeErrors, staleTools } from "./strategies"
import { sendCompressNotification } from "./ui/notification"
import type { NotificationEntry } from "./compress/pipeline"
import { buildSummaryBudgetExtension } from "./prompts/extensions/tool"
import type { BoundaryReference, SearchContext, SelectionResolution } from "./compress/types"

export interface DelegatedCompressContext {
    client: any
    stateStore: SessionStateStore
    logger: Logger
    config: PluginConfig
    hostPermissions: HostPermissionSnapshot
}

export type ParsedDelegatedCompressArgs =
    | {
          mode: "topics"
          llm: boolean
      }
    | {
          mode: "rows"
          rows: number[]
          keep: string
          dryRun: boolean
      }
    | {
          mode: "older-than"
          olderThan: number
          keep: string
          dryRun: boolean
      }

const MAX_TOOL_INPUT_CHARS = 600
const MAX_TOOL_OUTPUT_CHARS = 2000
const MAX_REASONING_CHARS = 1200

const hashValue = (value: unknown): string =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex")

function stripInjectedRefs(text: string): string {
    return text
        .replace(/\bm\d{4,}\b/gi, "")
        .replace(/\(\s*\)/g, "")
        .replace(/\s+/g, " ")
        .trim()
}

function truncateText(text: string, maxChars: number): string {
    const trimmed = text.trim()
    if (trimmed.length <= maxChars) return trimmed
    return `${trimmed.slice(0, maxChars)}... [truncated ${trimmed.length - maxChars} chars]`
}

/**
 * Compute a deterministic content + compression/compaction fingerprint for a single message
 * so concurrent message edits or range compressions fail closed without treating automatic
 * or agent tool/reasoning prune marks as staleness.
 */
export function computeMessageFingerprint(msg: WithParts, state: SessionState): string {
    const parts = Array.isArray(msg.parts) ? msg.parts : []
    const partSummaries = parts.map((part: any) => {
        if (!part) return null
        if (part.type === "tool" && part.callID) {
            return {
                type: "tool",
                callID: part.callID,
                tool: part.tool,
                status: part.state?.status,
                input: part.state?.input,
                output: part.state?.output,
                error: part.state?.error,
            }
        }
        if (part.type === "reasoning") {
            return {
                type: "reasoning",
                id: part.id,
                text: part.text,
            }
        }
        if (part.type === "text") {
            return {
                type: "text",
                id: part.id,
                text: part.text,
            }
        }
        return { type: part.type, id: part.id }
    })

    return hashValue({
        id: msg.info.id,
        role: msg.info.role,
        compacted: isMessageCompacted(state, msg),
        activeBlocks: state.prune.messages.byMessageId.get(msg.info.id)?.activeBlockIds ?? [],
        parts: partSummaries,
    })
}

/**
 * Tokenize a single-string CLI-like args string, respecting single and double quotes.
 */
function tokenizeArgs(raw: string): string[] {
    const tokens: string[] = []
    let current = ""
    let quote: '"' | "'" | null = null
    let hasToken = false

    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i]!
        if (quote) {
            if (ch === "\\" && i + 1 < raw.length && (raw[i + 1] === quote || raw[i + 1] === "\\")) {
                current += raw[i + 1]!
                i++
                continue
            }
            if (ch === quote) {
                quote = null
                continue
            }
            current += ch
            continue
        }

        if (ch === '"' || ch === "'") {
            quote = ch
            hasToken = true
            continue
        }

        if (/\s/.test(ch)) {
            if (hasToken) {
                tokens.push(current)
                current = ""
                hasToken = false
            }
            continue
        }

        current += ch
        hasToken = true
    }

    if (quote) {
        throw new Error(`Unterminated ${quote} quote in dcp_compress args`)
    }
    if (hasToken) {
        tokens.push(current)
    }

    return tokens
}

/**
 * Parse and validate `dcp_compress({ args })` grammar.
 */
export function parseDelegatedCompressArgs(
    rawArgs: string,
    protectRecentTurns: number,
): ParsedDelegatedCompressArgs {
    const minOlderThan = Math.max(1, protectRecentTurns)
    const tokens = tokenizeArgs(rawArgs ?? "")
    if (tokens.length === 0) {
        throw new Error(
            'Missing arguments. Usage: "topics [--llm]", "--rows 1,3,5-6 --keep \\"<hint>\\" [--dry-run]", or "--older-than N --keep \\"<hint>\\" [--dry-run]".',
        )
    }

    const first = tokens[0]!.toLowerCase()
    if (first === "help" || first === "--help" || first === "-h") {
        throw new Error(
            `dcp_compress usage:\n` +
                `  topics [--llm]\n` +
                `  --rows <1,3,5-6> --keep "<preservation hint>" [--dry-run]\n` +
                `  --older-than <N> --keep "<preservation hint>" [--dry-run] (N >= ${minOlderThan})`,
        )
    }

    if (first === "topics") {
        let llm = false
        for (let i = 1; i < tokens.length; i++) {
            const tok = tokens[i]!.toLowerCase()
            if (tok === "--llm" || tok === "-l") {
                llm = true
            } else {
                throw new Error(
                    `Unexpected argument "${tokens[i]}" for topics mode. Only "topics [--llm]" is supported.`,
                )
            }
        }
        return { mode: "topics", llm }
    }

    let rowsSpec: string | undefined
    let olderThanRaw: string | undefined
    let keepParts: string[] | undefined
    let dryRun = false

    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i]!
        if (tok === "--dry-run") {
            dryRun = true
            continue
        }
        if (tok === "--rows" || tok.startsWith("--rows=")) {
            const val = tok.startsWith("--rows=") ? tok.slice("--rows=".length) : tokens[++i]
            if (!val || val.startsWith("--")) {
                throw new Error("--rows requires a row specification like 1,3,5-6")
            }
            rowsSpec = val
            continue
        }
        if (tok === "--older-than" || tok.startsWith("--older-than=")) {
            const val = tok.startsWith("--older-than=")
                ? tok.slice("--older-than=".length)
                : tokens[++i]
            if (!val) {
                throw new Error(`--older-than requires an integer >= ${minOlderThan}`)
            }
            olderThanRaw = val
            continue
        }
        if (tok === "--keep" || tok.startsWith("--keep=")) {
            keepParts = []
            if (tok.startsWith("--keep=")) {
                keepParts.push(tok.slice("--keep=".length))
            } else {
                while (i + 1 < tokens.length && !tokens[i + 1]!.startsWith("--")) {
                    keepParts.push(tokens[++i]!)
                }
            }
            continue
        }
        throw new Error(
            `Unknown argument "${tok}". Expected "topics [--llm]", "--rows <spec> --keep \\"<hint>\\" [--dry-run]", or "--older-than <N> --keep \\"<hint>\\" [--dry-run]".`,
        )
    }

    if (rowsSpec !== undefined && olderThanRaw !== undefined) {
        throw new Error("Cannot combine --rows and --older-than in the same call.")
    }
    if (rowsSpec === undefined && olderThanRaw === undefined) {
        throw new Error(
            'Specify either "topics [--llm]", "--rows <spec> --keep \\"<hint>\\"", or "--older-than <N> --keep \\"<hint>\\"".',
        )
    }

    const keep = (keepParts ?? []).join(" ").trim()
    if (!keep) {
        throw new Error(
            '--keep "<hint>" is required and must be non-empty when compressing rows or turns.',
        )
    }

    if (rowsSpec !== undefined) {
        const parsedRows = parseIndexSpec(rowsSpec)
        if (parsedRows.error || !parsedRows.indexes || parsedRows.indexes.length === 0) {
            throw new Error(
                `Invalid --rows "${rowsSpec}": ${parsedRows.error ?? "specify positive row numbers or ranges like 1,3,5-6"}`,
            )
        }
        return {
            mode: "rows",
            rows: parsedRows.indexes,
            keep,
            dryRun,
        }
    }

    if (!/^\d+$/.test(olderThanRaw!)) {
        throw new Error(
            `Invalid --older-than "${olderThanRaw}": must be an integer >= ${minOlderThan} (protectRecentTurns).`,
        )
    }
    const olderThan = Number.parseInt(olderThanRaw!, 10)
    if (!Number.isSafeInteger(olderThan) || olderThan < minOlderThan) {
        throw new Error(
            `--older-than ${olderThan} is below protectRecentTurns (${minOlderThan}); must be >= ${minOlderThan}.`,
        )
    }

    return {
        mode: "older-than",
        olderThan,
        keep,
        dryRun,
    }
}

function formatTopicRowLine(row: DelegatedCompressListingRow): string {
    const toolsText =
        row.topTools.length > 0
            ? row.topTools.map(([name, count]) => (count > 1 ? `${name}x${count}` : name)).join(", ")
            : "none"
    const filesText = row.topFiles.length > 0 ? row.topFiles.join(", ") : "none"
    const cleanTitle = stripInjectedRefs(row.title) || "Conversation segment"
    return `#${row.row} ${cleanTitle} — ${row.messageCount} msgs, ~${row.remainingTokens} tokens, last active ${row.lastActiveTurnsAgo} turns ago, top tools: ${toolsText}, top files: ${filesText}`
}

function buildListingFromTopics(
    state: SessionState,
    messages: WithParts[],
    topics: CompressibleTopicSegment[],
): DelegatedCompressListing {
    const msgById = new Map(messages.map((m) => [m.info.id, m]))
    const rows: DelegatedCompressListingRow[] = topics.map((topic, idx) => {
        const fingerprints: Record<string, string> = {}
        for (const msgId of topic.messageIds) {
            const msg = msgById.get(msgId)
            if (msg) {
                fingerprints[msgId] = computeMessageFingerprint(msg, state)
            }
        }
        return {
            row: idx + 1,
            title: stripInjectedRefs(topic.title) || "Conversation segment",
            ...(topic.summary ? { summary: stripInjectedRefs(topic.summary) } : {}),
            messageIds: [...topic.messageIds],
            startMessageId: topic.startMessageId,
            endMessageId: topic.endMessageId,
            messageCount: topic.messageCount,
            turnCount: topic.turnCount,
            remainingTokens: topic.remainingTokens,
            lastActiveTurnsAgo: topic.lastActiveTurnsAgo,
            topTools: topic.topTools.map(([k, v]) => [k, v]),
            topFiles: [...topic.topFiles],
            fingerprints,
        }
    })

    return {
        id: randomUUID(),
        createdAt: Date.now(),
        compaction: state.lastCompaction,
        rows,
    }
}

interface CandidateUnit {
    orderKey: number
    labelPart: string
    title: string
    messageIds: string[]
    startMessageId: string
    endMessageId: string
    startRawIndex: number
    endRawIndex: number
}

interface MergedRangePlan {
    label: string
    labelIncludesTopic: boolean
    topic: string
    startMessageId: string
    endMessageId: string
    startRef: string
    endRef: string
    startReference: BoundaryReference
    endReference: BoundaryReference
    selection: SelectionResolution
    anchorMessageId: string
    beforeTokens: number
    messageCount: number
    frozen: Map<string, string>
}

function areUnitsContiguousInHistory(
    mode: "rows" | "older-than",
    prev: CandidateUnit,
    curr: CandidateUnit,
    searchContext: SearchContext,
    state: SessionState,
): boolean {
    if (mode === "rows" && curr.orderKey !== prev.orderKey + 1) {
        return false
    }
    if (curr.startRawIndex <= prev.endRawIndex) {
        return true
    }
    for (let idx = prev.endRawIndex + 1; idx < curr.startRawIndex; idx++) {
        const between = searchContext.rawMessages[idx]
        if (!between || isIgnoredUserMessage(between)) {
            continue
        }
        if (between.info.time.created < state.lastCompaction) {
            continue
        }
        const pruneEntry = state.prune.messages.byMessageId.get(between.info.id)
        if (pruneEntry && pruneEntry.activeBlockIds.length > 0) {
            continue
        }
        return false
    }
    return true
}

function shortenTitle(title: string, maxChars: number): string {
    const clean = (stripInjectedRefs(title) || "Conversation segment")
        .replace(/\s+/g, " ")
        .trim()
    if (clean.length <= maxChars) return clean
    const stem = clean
        .slice(0, Math.max(1, maxChars - 3))
        .replace(/\.+\s*$/, "")
        .trimEnd()
    return `${stem || clean.slice(0, Math.max(1, maxChars - 3))}...`
}

function formatMergedLabel(mode: "rows" | "older-than", units: CandidateUnit[]): string {
    if (mode === "rows") {
        const first = units[0]!.orderKey
        const last = units[units.length - 1]!.orderKey
        if (units.length === 1) {
            return `row #${first}`
        }
        const perTitleMax = Math.max(12, Math.min(36, Math.floor(120 / units.length)))
        const shortTitles = units.map((u) => shortenTitle(u.title, perTitleMax))
        return `rows #${first}-${last} (${units.length} topics: ${shortTitles.join("; ")})`
    }
    if (units.length === 1) {
        return units[0]!.labelPart
    }
    return `${units[0]!.labelPart}..${units[units.length - 1]!.labelPart} (${units.length} turns)`
}

function deriveMergedTopic(units: CandidateUnit[]): string {
    if (units.length === 0) return "Delegated compression"
    if (units.length === 1) {
        return shortenTitle(units[0]!.title, 64)
    }
    const rawTitles: string[] = []
    for (const u of units) {
        const clean = (stripInjectedRefs(u.title) || "Conversation segment")
            .replace(/\s+/g, " ")
            .trim()
        if (clean && (rawTitles.length === 0 || rawTitles[rawTitles.length - 1] !== clean)) {
            rawTitles.push(clean)
        }
    }
    if (rawTitles.length === 0) return "Delegated compression"
    if (rawTitles.length === 1) return shortenTitle(rawTitles[0]!, 64)
    const perTitleMax = Math.max(12, Math.min(36, Math.floor(120 / rawTitles.length)))
    return rawTitles.map((t) => shortenTitle(t, perTitleMax)).join("; ")
}

function buildMergedRangePlans(
    mode: "rows" | "older-than",
    units: CandidateUnit[],
    searchContext: SearchContext,
    state: SessionState,
): MergedRangePlan[] {
    if (units.length === 0) return []

    const groups: CandidateUnit[][] = []
    for (const unit of units) {
        const currentGroup = groups[groups.length - 1]
        if (!currentGroup) {
            groups.push([unit])
            continue
        }
        const prev = currentGroup[currentGroup.length - 1]!
        if (areUnitsContiguousInHistory(mode, prev, unit, searchContext, state)) {
            currentGroup.push(unit)
        } else {
            groups.push([unit])
        }
    }

    return groups.map((group) => {
        const first = group[0]!
        const last = group[group.length - 1]!
        const startRef = state.messageIds.byRawId.get(first.startMessageId)
        const endRef = state.messageIds.byRawId.get(last.endMessageId)
        if (!startRef || !endRef) {
            throw new Error("Failed to resolve internal message boundary references for range.")
        }
        const { startReference, endReference } = resolveBoundaryIds(
            searchContext,
            state,
            startRef,
            endRef,
        )
        const selection = resolveSelection(searchContext, startReference, endReference)
        const anchorMessageId = resolveAnchorMessageId(startReference)

        let beforeTokens = 0
        const frozen = new Map<string, string>()
        for (const msgId of selection.messageIds) {
            const rawMsg = searchContext.rawMessagesById.get(msgId)
            if (rawMsg) {
                frozen.set(msgId, computeMessageFingerprint(rawMsg, state))
            }
            const activeEntry = state.prune.messages.byMessageId.get(msgId)
            if (activeEntry && activeEntry.activeBlockIds.length > 0) {
                continue
            }
            beforeTokens += selection.messageTokenById.get(msgId) ?? 0
        }

        return {
            label: formatMergedLabel(mode, group),
            labelIncludesTopic: mode === "rows" && group.length > 1,
            topic: deriveMergedTopic(group),
            startMessageId: first.startMessageId,
            endMessageId: last.endMessageId,
            startRef,
            endRef,
            startReference,
            endReference,
            selection,
            anchorMessageId,
            beforeTokens,
            messageCount: selection.messageIds.length,
            frozen,
        }
    })
}

/**
 * Render plain-text transcript segments for a target range:
 * - [mNNNN] USER / ASSISTANT text
 * - unpruned reasoning (capped)
 * - compact tool calls/results (skipping pruned components and capping huge outputs)
 * - existing active (bN) block summaries inline at their anchor
 */
export function renderRangeTranscriptSegments(
    plan: Pick<MergedRangePlan, "startReference" | "endReference">,
    searchContext: SearchContext,
    state: SessionState,
): Array<{ text: string; tokens: number }> {
    const segments: Array<{ text: string; tokens: number }> = []
    const anchorBlockMap = new Map<string, number[]>()
    for (const [blockId, block] of searchContext.summaryByBlockId.entries()) {
        if (!block.active) continue
        const list = anchorBlockMap.get(block.anchorMessageId) ?? []
        list.push(blockId)
        anchorBlockMap.set(block.anchorMessageId, list)
    }

    for (let idx = plan.startReference.rawIndex; idx <= plan.endReference.rawIndex; idx++) {
        const msg = searchContext.rawMessages[idx]
        if (!msg || isIgnoredUserMessage(msg)) continue

        const anchoredBlocks = anchorBlockMap.get(msg.info.id)
        if (anchoredBlocks && anchoredBlocks.length > 0) {
            for (const blockId of anchoredBlocks) {
                const block = searchContext.summaryByBlockId.get(blockId)
                if (!block) continue
                const blockText = `[Compressed conversation section (b${block.blockId})]\nTopic: ${block.topic}\n${block.summary.trim()}`
                segments.push({ text: blockText, tokens: countTokens(blockText) })
            }
        }

        const pruneEntry = state.prune.messages.byMessageId.get(msg.info.id)
        if (pruneEntry && pruneEntry.activeBlockIds.length > 0) {
            continue
        }

        const ref = state.messageIds.byRawId.get(msg.info.id) ?? msg.info.id
        const roleLabel = msg.info.role === "user" ? "USER" : "ASSISTANT"
        const lines: string[] = [`[${ref}] ${roleLabel}:`]
        const parts = Array.isArray(msg.parts) ? msg.parts : []

        for (const part of parts as any[]) {
            if (!part) continue
            if (part.type === "text" && typeof part.text === "string") {
                if (
                    msg.info.role === "user" &&
                    state.prune.tools.has(part.id) &&
                    isPeerMessageEnvelopePart(part)
                ) {
                    const { headerLine } = splitPeerMessageEnvelope(part.text)
                    lines.push(`${headerLine}\n[pruned peer message body]`)
                } else if (part.text.trim().length > 0) {
                    lines.push(part.text.trim())
                }
                continue
            }

            if (part.type === "reasoning" && typeof part.text === "string") {
                if (state.prune.reasoning.has(part.id)) continue
                const trimmed = part.text.trim()
                if (trimmed.length > 0) {
                    lines.push(`(reasoning) ${truncateText(trimmed, MAX_REASONING_CHARS)}`)
                }
                continue
            }

            if (part.type === "tool") {
                const callID = String(part.callID ?? "")
                const defaultPruned = callID ? state.prune.tools.has(callID) : false
                const argPruned = callID ? state.prune.toolArguments.has(callID) : false
                if (defaultPruned && argPruned) {
                    lines.push(`[tool ${part.tool}: input & output pruned]`)
                    continue
                }
                const status = part.state?.status ?? "completed"
                const inputStr = argPruned
                    ? "[arguments pruned]"
                    : truncateText(JSON.stringify(part.state?.input ?? {}), MAX_TOOL_INPUT_CHARS)
                let outputStr = ""
                if (defaultPruned) {
                    outputStr = "[output pruned]"
                } else if (status === "error") {
                    outputStr = truncateText(
                        String(part.state?.error ?? part.state?.output ?? "error"),
                        MAX_TOOL_OUTPUT_CHARS,
                    )
                } else if (typeof part.state?.output === "string") {
                    outputStr = truncateText(part.state.output, MAX_TOOL_OUTPUT_CHARS)
                }
                lines.push(
                    `[tool ${part.tool} (${status})] input: ${inputStr}${outputStr ? `\nresult: ${outputStr}` : ""}`,
                )
            }
        }

        if (lines.length > 1) {
            const segText = lines.join("\n")
            segments.push({ text: segText, tokens: countTokens(segText) })
        }
    }

    return segments
}

function buildSideSummarizationPrompt(options: {
    transcript: string
    keep: string
    topic: string
    summaryBudget: number
    requiredBlockIds: number[]
    chunkLabel?: string
}): string {
    const budgetExt = buildSummaryBudgetExtension(options.summaryBudget).trim()
    const blockInstruction =
        options.requiredBlockIds.length > 0
            ? `- This range contains existing compressed blocks: ${options.requiredBlockIds.map((id) => `(b${id})`).join(", ")}. Include the exact placeholder token(s) ${options.requiredBlockIds.map((id) => `(b${id})`).join(", ")} in your summary where their content belongs.`
            : ""

    return [
        "You are summarizing a completed section of a coding conversation so it can replace the raw messages in context.",
        options.chunkLabel ? `Segment: ${options.chunkLabel}` : `Topic: ${options.topic}`,
        "",
        `PRESERVATION SELECTION HINT (--keep):`,
        options.keep,
        "",
        "Strict factual & summarization rules:",
        "- The transcript below is the ONLY source of facts. State only what the transcript shows; never add, infer, or reconcile facts from the --keep hint.",
        "- The --keep hint only selects what to preserve and how much detail to retain when present in the transcript; it may mention things outside this range — ignore those rather than connecting them to the transcript.",
        "- If something the --keep hint asks to keep is not in the transcript, omit it silently (no \"not discussed\" or \"not mentioned\" notes).",
        "- Do not equate, alias, or merge distinct names, tools, files, or symbols; preserve them exactly as written in the transcript.",
        "- Capture what was done, key technical findings, decisions/constraints, files created or modified, and errors resolved.",
        "- Be concise, structured, and technical. Output ONLY the replacement summary markdown (no preamble, no surrounding code fences, no meta-commentary).",
        ...(blockInstruction ? [blockInstruction] : []),
        ...(budgetExt ? [budgetExt] : []),
        "",
        "Conversation transcript to summarize:",
        options.transcript,
    ].join("\n")
}

function buildSideMergePrompt(options: {
    chunkSummaries: string[]
    keep: string
    topic: string
    summaryBudget: number
    requiredBlockIds: number[]
}): string {
    const budgetExt = buildSummaryBudgetExtension(options.summaryBudget).trim()
    const blockInstruction =
        options.requiredBlockIds.length > 0
            ? `- Preserve the exact placeholder token(s) ${options.requiredBlockIds.map((id) => `(b${id})`).join(", ")} in the merged summary where their content belongs.`
            : ""

    return [
        "Merge the following chronological partial summaries of a conversation range into one cohesive, non-redundant technical summary.",
        `Topic: ${options.topic}`,
        "",
        `PRESERVATION SELECTION HINT (--keep):`,
        options.keep,
        "",
        "Strict factual & merge rules:",
        "- The partial summaries below are the ONLY source of facts. Combine only the chunk summaries' content; never add, infer, or reconcile facts from the --keep hint.",
        "- The --keep hint only selects what to preserve and how much detail to retain; ignore any hint items absent from the chunk summaries and omit them silently (no \"not discussed\" notes).",
        "- Do not equate, alias, or merge distinct names, tools, files, or symbols; preserve them exactly as written.",
        "- Combine all file paths, architectural decisions, findings, and state changes without duplication.",
        "- Output ONLY the final merged summary markdown (no preamble or meta-commentary).",
        ...(blockInstruction ? [blockInstruction] : []),
        ...(budgetExt ? [budgetExt] : []),
        "",
        "Partial summaries to merge:",
        ...options.chunkSummaries.map((s, idx) => `--- Part ${idx + 1} ---\n${s.trim()}`),
    ].join("\n")
}

async function runEphemeralSidePrompt(options: {
    client: any
    sessionID: string
    resolvedModel: { providerID: string; modelID: string }
    promptText: string
    abortSignal?: AbortSignal
}): Promise<string> {
    if (options.abortSignal?.aborted) {
        throw new Error("Aborted before side-model summarization")
    }
    if (
        typeof options.client?.session?.create !== "function" ||
        typeof options.client?.session?.prompt !== "function"
    ) {
        throw new Error("Session client unavailable for side-model summarization")
    }

    let tempSessionId: string | undefined
    try {
        const created = await options.client.session.create({
            body: {
                parentID: options.sessionID,
                title: "DCP Delegated Compress (ephemeral)",
            },
        })
        tempSessionId = created?.data?.id ?? created?.id
        if (!tempSessionId) {
            throw new Error("Failed to create ephemeral side session")
        }

        if (options.abortSignal?.aborted) {
            throw new Error("Aborted during side-model summarization")
        }

        const promptResponse = await options.client.session.prompt({
            path: { id: tempSessionId },
            body: {
                model: options.resolvedModel,
                tools: {},
                parts: [{ type: "text", text: options.promptText }],
            },
        })

        if (options.abortSignal?.aborted) {
            throw new Error("Aborted after side-model summarization")
        }

        const responseData = promptResponse?.data ?? promptResponse
        const parts = Array.isArray(responseData?.parts) ? responseData.parts : []
        const textOutput = parts
            .filter((p: any) => p?.type === "text" && typeof p.text === "string")
            .map((p: any) => p.text)
            .join("\n")
            .trim()

        if (!textOutput) {
            throw new Error("Side model returned an empty summary")
        }

        return textOutput
    } finally {
        if (tempSessionId && typeof options.client?.session?.delete === "function") {
            await options.client.session.delete({ path: { id: tempSessionId } }).catch(() => {})
        }
    }
}

async function summarizeMergedRange(options: {
    plan: MergedRangePlan
    searchContext: SearchContext
    state: SessionState
    config: PluginConfig
    client: any
    sessionID: string
    resolvedModel: { providerID: string; modelID: string }
    keep: string
    abortSignal?: AbortSignal
}): Promise<string> {
    const segments = renderRangeTranscriptSegments(
        options.plan,
        options.searchContext,
        options.state,
    )
    if (segments.length === 0) {
        throw new Error("Range contains no summarizable content")
    }

    const maxRangeTokens = Math.max(1, options.config.delegatedCompress.maxRangeTokens || 60000)
    const totalTranscriptTokens = segments.reduce((sum, s) => sum + s.tokens, 0)

    if (totalTranscriptTokens <= maxRangeTokens || segments.length === 1) {
        const promptText = buildSideSummarizationPrompt({
            transcript: segments.map((s) => s.text).join("\n\n"),
            keep: options.keep,
            topic: options.plan.topic,
            summaryBudget: options.config.compress.summaryBudget,
            requiredBlockIds: options.plan.selection.requiredBlockIds,
        })
        return runEphemeralSidePrompt({
            client: options.client,
            sessionID: options.sessionID,
            resolvedModel: options.resolvedModel,
            promptText,
            abortSignal: options.abortSignal,
        })
    }

    const chunks: string[] = []
    let currentChunkLines: string[] = []
    let currentChunkTokens = 0

    for (const seg of segments) {
        if (currentChunkLines.length > 0 && currentChunkTokens + seg.tokens > maxRangeTokens) {
            chunks.push(currentChunkLines.join("\n\n"))
            currentChunkLines = [seg.text]
            currentChunkTokens = seg.tokens
        } else {
            currentChunkLines.push(seg.text)
            currentChunkTokens += seg.tokens
        }
    }
    if (currentChunkLines.length > 0) {
        chunks.push(currentChunkLines.join("\n\n"))
    }

    const chunkSummaries: string[] = []
    for (let idx = 0; idx < chunks.length; idx++) {
        const chunkPrompt = buildSideSummarizationPrompt({
            transcript: chunks[idx]!,
            keep: options.keep,
            topic: options.plan.topic,
            summaryBudget: options.config.compress.summaryBudget,
            requiredBlockIds: options.plan.selection.requiredBlockIds,
            chunkLabel: `${options.plan.label} (chunk ${idx + 1} of ${chunks.length})`,
        })
        const chunkSummary = await runEphemeralSidePrompt({
            client: options.client,
            sessionID: options.sessionID,
            resolvedModel: options.resolvedModel,
            promptText: chunkPrompt,
            abortSignal: options.abortSignal,
        })
        chunkSummaries.push(chunkSummary)
    }

    const mergePrompt = buildSideMergePrompt({
        chunkSummaries,
        keep: options.keep,
        topic: options.plan.topic,
        summaryBudget: options.config.compress.summaryBudget,
        requiredBlockIds: options.plan.selection.requiredBlockIds,
    })

    return runEphemeralSidePrompt({
        client: options.client,
        sessionID: options.sessionID,
        resolvedModel: options.resolvedModel,
        promptText: mergePrompt,
        abortSignal: options.abortSignal,
    })
}

async function mapWithConcurrency<T, R>(
    items: T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>,
): Promise<Array<{ status: "fulfilled"; value: R } | { status: "rejected"; reason: any }>> {
    const limit = Math.max(1, concurrency)
    const results = new Array<
        { status: "fulfilled"; value: R } | { status: "rejected"; reason: any }
    >(items.length)
    let nextIndex = 0

    const runWorker = async () => {
        while (true) {
            const current = nextIndex++
            if (current >= items.length) break
            try {
                const value = await worker(items[current]!, current)
                results[current] = { status: "fulfilled", value }
            } catch (error) {
                results[current] = { status: "rejected", reason: error }
            }
        }
    }

    const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker())
    await Promise.all(workers)
    return results
}

function describeDryRun(plans: MergedRangePlan[], keep: string): string {
    const totalMessages = plans.reduce((sum, p) => sum + p.messageCount, 0)
    const totalTokens = plans.reduce((sum, p) => sum + p.beforeTokens, 0)
    return [
        "DCP delegated compress preview (dry-run)",
        `Keep hint: "${keep}"`,
        ...plans.map((p, idx) => {
            const rangeLabel = p.labelIncludesTopic ? p.label : `${p.label} ("${p.topic}")`
            return `${idx + 1}. ${rangeLabel} — ${p.messageCount} msgs, ~${p.beforeTokens} tokens`
        }),
        `Total selected: ${plans.length} range(s), ${totalMessages} msgs, ~${totalTokens} tokens (no side calls or changes applied).`,
    ].join("\n")
}

export function createDelegatedCompressTool(ctx: DelegatedCompressContext): ToolDefinition {
    const minOlderThan = Math.max(1, ctx.config.delegatedCompress?.protectRecentTurns ?? 2)
    return tool({
        description:
            `Delegated out-of-band conversation compression (primary session only). Summarizes selected older topic rows or turns via an ephemeral side model without injecting message IDs into the main prompt or requiring manual mode. Configured permission: ${ctx.config.delegatedCompress?.permission ?? "ask"}. ` +
            `Args grammar (single string): ` +
            `(1) "topics [--llm]" — list compressible topic rows (#N title — msgs, ~tokens, last active K turns ago, top tools, top files) excluding the ${minOlderThan} most recent turn(s), and save the listing for --rows selection; ` +
            `(2) "--rows 1,3,5-6 --keep \\"<what to preserve>\\" [--dry-run]" — summarize rows from the latest topics listing (fails closed if listing is missing or messages changed; adjacent rows merge into one range); ` +
            `(3) "--older-than N --keep \\"<what to preserve>\\" [--dry-run]" — summarize all uncompressed turns with age >= N (requires N >= ${minOlderThan}). ` +
            `--keep "<hint>" is mandatory for all compress actions.`,
        args: { args: tool.schema.string() },
        async execute({ args }, toolCtx) {
            if (
                !ctx.config.delegatedCompress?.enabled ||
                ctx.config.delegatedCompress.permission === "deny"
            ) {
                throw new Error("DCP delegated compress disabled")
            }

            const protectRecentTurns = Math.max(
                1,
                ctx.config.delegatedCompress.protectRecentTurns ?? 2,
            )
            const parsed = parseDelegatedCompressArgs(args, protectRecentTurns)

            const fetch = async () =>
                filterMessages(
                    (await ctx.client.session.messages({ path: { id: toolCtx.sessionID } })).data,
                )
            const messages = await fetch()
            const state = await checkSession(
                ctx.client,
                ctx.stateStore,
                ctx.logger,
                messages,
                ctx.config.manualMode.enabled,
            )
            if (!state || state.sessionId !== toolCtx.sessionID || state.isSubAgent) {
                throw new Error("Session unavailable or subagent delegated compression disabled")
            }

            const pattern = `compress:${randomUUID()}`
            const permitted = async () => {
                const response = await ctx.client.session.get({ path: { id: toolCtx.sessionID } })
                if (!response.data || response.error) {
                    throw new Error("Session permissions unavailable")
                }
                const action = resolveDelegatedCompressHostPermission(
                    ctx.hostPermissions,
                    toolCtx.agent,
                    pattern,
                    response.data.permission ?? [],
                )
                const effective = action ?? ctx.config.delegatedCompress.permission
                if (
                    !ctx.config.delegatedCompress.enabled ||
                    ctx.config.delegatedCompress.permission === "deny" ||
                    effective === "deny" ||
                    (ctx.config.delegatedCompress.permission !== "allow" && effective === "allow")
                ) {
                    throw new Error(
                        `DCP delegated compress requires host ask permission (effective ${effective})`,
                    )
                }
            }
            await permitted()

            assignMessageRefs(state, messages)
            syncCompressionBlocks(state, ctx.logger, messages)
            syncToolCache(state, ctx.config, ctx.logger, messages)
            buildToolIdList(state, messages)
            deduplicate(state, ctx.logger, ctx.config, messages)
            purgeErrors(state, ctx.logger, ctx.config, messages)
            staleTools(state, ctx.logger, ctx.config, messages)

            if (parsed.mode === "topics") {
                const { topics: localTopics, allTurns } = buildLocalTopics(state, messages, {
                    excludeRecentTurns: protectRecentTurns,
                    unscaledTokens: true,
                })
                let topics = localTopics
                let fallbackReason: string | undefined
                if (parsed.llm && allTurns.length > 0) {
                    const llmRes = await generateLlmTopics(
                        {
                            client: ctx.client,
                            state,
                            config: ctx.config,
                            logger: ctx.logger,
                            sessionId: toolCtx.sessionID,
                            messages,
                        },
                        allTurns,
                        localTopics,
                    )
                    topics = llmRes.topics
                    fallbackReason = llmRes.fallbackReason
                }

                const listing = buildListingFromTopics(state, messages, topics)
                state.delegatedCompressListing = listing
                await saveSessionState(state, ctx.logger)

                if (listing.rows.length === 0) {
                    return `No compressible topics available (recent ${protectRecentTurns} turn(s) are protected).`
                }

                const lines = [
                    `DCP compressible topics (${listing.rows.length} row(s), recent ${protectRecentTurns} turn(s) protected):`,
                    ...(fallbackReason ? [`Note: ${ stripInjectedRefs(fallbackReason) }`] : []),
                    ...listing.rows.map(formatTopicRowLine),
                    `Select rows with: dcp_compress({ args: "--rows <1,3,5-6> --keep \\"<what to preserve>\\"" })`,
                ]
                return lines.join("\n")
            }

            const searchContext = buildSearchContext(state, messages)
            let candidateUnits: CandidateUnit[] = []

            if (parsed.mode === "rows") {
                const listing = state.delegatedCompressListing
                if (
                    !listing ||
                    listing.compaction !== state.lastCompaction ||
                    listing.rows.length === 0
                ) {
                    throw new Error(
                        'No active topics listing found; re-run dcp_compress({ args: "topics" }) first.',
                    )
                }

                for (const rowNum of parsed.rows) {
                    if (rowNum < 1 || rowNum > listing.rows.length) {
                        throw new Error(
                            `Row #${rowNum} is out of range (listing has ${listing.rows.length} row(s)); re-run topics.`,
                        )
                    }
                }

                const selectedRows = parsed.rows.map((r) => listing.rows[r - 1]!)
                for (const row of selectedRows) {
                    for (const msgId of row.messageIds) {
                        const msg = searchContext.rawMessagesById.get(msgId)
                        if (!msg || isMessageCompacted(state, msg)) {
                            throw new Error(
                                'Topics listing is stale (messages were compacted or compressed); re-run dcp_compress({ args: "topics" }).',
                            )
                        }
                        const currentFp = computeMessageFingerprint(msg, state)
                        if (currentFp !== row.fingerprints[msgId]) {
                            throw new Error(
                                `Topics listing is stale (row #${row.row} content changed); re-run dcp_compress({ args: "topics" }).`,
                            )
                        }
                    }
                }

                candidateUnits = selectedRows.map((row) => {
                    const startRawIndex = searchContext.rawIndexById.get(row.startMessageId)
                    const endRawIndex = searchContext.rawIndexById.get(row.endMessageId)
                    if (startRawIndex === undefined || endRawIndex === undefined) {
                        throw new Error(
                            `Row #${row.row} boundaries are no longer available; re-run topics.`,
                        )
                    }
                    return {
                        orderKey: row.row,
                        labelPart: `row #${row.row}`,
                        title: row.title,
                        messageIds: row.messageIds,
                        startMessageId: row.startMessageId,
                        endMessageId: row.endMessageId,
                        startRawIndex,
                        endRawIndex,
                    }
                })
            } else {
                const { allTurns } = buildLocalTopics(state, messages, {
                    excludeRecentTurns: protectRecentTurns,
                    unscaledTokens: true,
                })
                const matchingTurns = allTurns.filter((t) => t.turnsAgo >= parsed.olderThan)
                if (matchingTurns.length === 0) {
                    throw new Error(
                        `No uncompressed turns found with age >= ${parsed.olderThan} turns.`,
                    )
                }
                candidateUnits = matchingTurns.map((turn: TurnEntry) => {
                    const startMessageId = turn.messageIds[0]!
                    const endMessageId = turn.messageIds[turn.messageIds.length - 1]!
                    const startRawIndex = searchContext.rawIndexById.get(startMessageId)
                    const endRawIndex = searchContext.rawIndexById.get(endMessageId)
                    if (startRawIndex === undefined || endRawIndex === undefined) {
                        throw new Error("Turn boundaries are unavailable in current messages.")
                    }
                    return {
                        orderKey: turn.turnIndex,
                        labelPart: `turn -${turn.turnsAgo}`,
                        title:
                            turn.peerTask ||
                            turn.subagentTask ||
                            turn.userPromptLine ||
                            "Conversation turn",
                        messageIds: turn.messageIds,
                        startMessageId,
                        endMessageId,
                        startRawIndex,
                        endRawIndex,
                    }
                })
            }

            const mergedPlans = buildMergedRangePlans(
                parsed.mode,
                candidateUnits,
                searchContext,
                state,
            )
            if (mergedPlans.length === 0) {
                throw new Error("No eligible ranges resolved for delegated compression.")
            }

            if (parsed.dryRun) {
                return describeDryRun(mergedPlans, parsed.keep)
            }

            if (state.delegatedCompressEpisode?.pending) {
                throw new Error("A delegated compress approval is already pending")
            }

            const params = getCurrentParams(state, messages, ctx.logger)
            const resolvedModel = parseConfiguredModel(ctx.config.compress.model, params)
            if (!resolvedModel) {
                throw new Error(
                    "No model configured (compress.model) or detected on session for delegated compression.",
                )
            }

            state.delegatedCompressEpisode ??= { compaction: state.lastCompaction }
            state.delegatedCompressEpisode.pending = pattern

            try {
                try {
                    await toolCtx.ask({
                        permission: "dcp_compress",
                        patterns: [pattern],
                        always: [],
                        metadata: {
                            keep: parsed.keep,
                            ranges: mergedPlans.map((p) => ({
                                label: p.label,
                                topic: p.topic,
                                messages: p.messageCount,
                                tokens: p.beforeTokens,
                            })),
                        },
                    })
                } catch (error) {
                    const rejectionNames = [
                        "RejectedError",
                        "CorrectedError",
                        "PermissionRejectedError",
                        "PermissionCorrectedError",
                    ]
                    if (
                        rejectionNames.includes((error as any)?.name) ||
                        rejectionNames.includes((error as any)?._tag)
                    ) {
                        const prompt = reportedPrompt(state, await fetch())
                        state.delegatedCompressEpisode = {
                            baseline: prompt?.tokens,
                            compaction: state.lastCompaction,
                        }
                        await saveSessionState(state, ctx.logger)
                    }
                    throw error
                }

                toolCtx.metadata?.({
                    title: `Delegated Compress (${mergedPlans.length} range${mergedPlans.length === 1 ? "" : "s"})`,
                })

                const concurrency = Math.max(1, ctx.config.delegatedCompress.concurrency || 3)
                const sideResults = await mapWithConcurrency(
                    mergedPlans,
                    concurrency,
                    async (plan) =>
                        summarizeMergedRange({
                            plan,
                            searchContext,
                            state,
                            config: ctx.config,
                            client: ctx.client,
                            sessionID: toolCtx.sessionID,
                            resolvedModel,
                            keep: parsed.keep,
                            abortSignal: toolCtx.abort,
                        }),
                )

                if (toolCtx.abort?.aborted) {
                    throw new Error("Delegated compression aborted")
                }

                const currentMessages = await fetch()
                const currentState = await checkSession(
                    ctx.client,
                    ctx.stateStore,
                    ctx.logger,
                    currentMessages,
                    ctx.config.manualMode.enabled,
                )
                await permitted()
                if (
                    currentState !== state ||
                    state.isSubAgent ||
                    toolCtx.abort?.aborted ||
                    state.delegatedCompressEpisode?.pending !== pattern
                ) {
                    throw new Error("Delegated compress proposal invalidated")
                }

                assignMessageRefs(state, currentMessages)
                syncCompressionBlocks(state, ctx.logger, currentMessages)
                syncToolCache(state, ctx.config, ctx.logger, currentMessages)
                buildToolIdList(state, currentMessages)
                deduplicate(state, ctx.logger, ctx.config, currentMessages)
                purgeErrors(state, ctx.logger, ctx.config, currentMessages)
                staleTools(state, ctx.logger, ctx.config, currentMessages)
                const currentSearchContext = buildSearchContext(state, currentMessages)

                const preparedSuccesses: Array<{
                    plan: MergedRangePlan
                    selection: SelectionResolution
                    anchorMessageId: string
                    startRef: string
                    endRef: string
                    finalSummary: string
                    consumedBlockIds: number[]
                }> = []
                const failureReports: string[] = []

                for (let idx = 0; idx < mergedPlans.length; idx++) {
                    const plan = mergedPlans[idx]!
                    const outcome = sideResults[idx]!
                    if (outcome.status === "rejected") {
                        const errMsg =
                            outcome.reason instanceof Error
                                ? outcome.reason.message
                                : String(outcome.reason)
                        failureReports.push(`${plan.label} → failed (${errMsg})`)
                        continue
                    }

                    let freezeMismatch = false
                    for (const [msgId, expectedFp] of plan.frozen.entries()) {
                        const currentMsg = currentSearchContext.rawMessagesById.get(msgId)
                        if (
                            !currentMsg ||
                            currentMsg.info.time.created < state.lastCompaction ||
                            computeMessageFingerprint(currentMsg, state) !== expectedFp
                        ) {
                            freezeMismatch = true
                            break
                        }
                    }
                    if (freezeMismatch) {
                        failureReports.push(
                            `${plan.label} → skipped (stale: messages changed during summarization)`,
                        )
                        continue
                    }

                    const startRef = state.messageIds.byRawId.get(plan.startMessageId)
                    const endRef = state.messageIds.byRawId.get(plan.endMessageId)
                    if (!startRef || !endRef) {
                        failureReports.push(`${plan.label} → skipped (boundary refs unavailable)`)
                        continue
                    }

                    const { startReference, endReference } = resolveBoundaryIds(
                        currentSearchContext,
                        state,
                        startRef,
                        endRef,
                    )
                    const selection = resolveSelection(
                        currentSearchContext,
                        startReference,
                        endReference,
                    )
                    const anchorMessageId = resolveAnchorMessageId(startReference)

                    const rawSummary = outcome.value
                    const parsedPlaceholders = parseBlockPlaceholders(rawSummary)
                    const missingBlockIds = validateSummaryPlaceholders(
                        parsedPlaceholders,
                        selection.requiredBlockIds,
                        startReference,
                        endReference,
                        currentSearchContext.summaryByBlockId,
                    )
                    const injected = injectBlockPlaceholders(
                        rawSummary,
                        parsedPlaceholders,
                        currentSearchContext.summaryByBlockId,
                        startReference,
                        endReference,
                    )
                    const summaryWithUsers = appendProtectedUserMessages(
                        injected.expandedSummary,
                        selection,
                        currentSearchContext,
                        state,
                        ctx.config.compress.protectUserMessages,
                    )
                    const summaryWithPromptInfo = appendProtectedPromptInfo(
                        summaryWithUsers,
                        selection,
                        currentSearchContext,
                        state,
                        ctx.config.compress.protectTags,
                    )
                    const summaryWithTools = await appendProtectedTools(
                        ctx.client,
                        state,
                        ctx.config.experimental.allowSubAgents,
                        summaryWithPromptInfo,
                        selection,
                        currentSearchContext,
                        ctx.config.compress.protectedTools,
                        ctx.config.protectedFilePatterns,
                    )
                    const completedSummary = appendMissingBlockSummaries(
                        summaryWithTools,
                        missingBlockIds,
                        currentSearchContext.summaryByBlockId,
                        injected.consumedBlockIds,
                    )

                    preparedSuccesses.push({
                        plan,
                        selection,
                        anchorMessageId,
                        startRef,
                        endRef,
                        finalSummary: completedSummary.expandedSummary,
                        consumedBlockIds: completedSummary.consumedBlockIds,
                    })
                }

                const appliedLines: string[] = []
                const notifications: NotificationEntry[] = []
                let totalSavedTokens = 0

                if (preparedSuccesses.length > 0) {
                    const runId = allocateRunId(state)
                    const callId =
                        typeof (toolCtx as unknown as { callID?: unknown }).callID === "string"
                            ? (toolCtx as unknown as { callID: string }).callID
                            : undefined
                    const compressMessageId = currentSearchContext.rawMessagesById.has(
                        toolCtx.messageID,
                    )
                        ? toolCtx.messageID
                        : (currentMessages.at(-1)?.info.id ?? toolCtx.messageID)
                    const batchTopic =
                        preparedSuccesses.length === 1
                            ? preparedSuccesses[0]!.plan.topic
                            : `Delegated Compress (${preparedSuccesses.length} ranges)`

                    for (const item of preparedSuccesses) {
                        const blockId = allocateBlockId(state)
                        const storedSummary = wrapCompressedSummary(blockId, item.finalSummary)
                        const summaryTokens = countTokens(storedSummary)

                        const applied = applyCompressionState(
                            state,
                            {
                                topic: item.plan.topic,
                                batchTopic,
                                startId: item.startRef,
                                endId: item.endRef,
                                mode: "range",
                                runId,
                                compressMessageId,
                                compressCallId: callId,
                                summaryTokens,
                            },
                            item.selection,
                            item.anchorMessageId,
                            blockId,
                            storedSummary,
                            item.consumedBlockIds,
                        )

                        const saved = Math.max(0, applied.compressedTokens - summaryTokens)
                        totalSavedTokens += saved
                        appliedLines.push(
                            `${item.plan.label} → b${blockId}, ~${applied.compressedTokens} → ~${summaryTokens} tokens`,
                        )
                        notifications.push({
                            blockId,
                            runId,
                            summary: item.finalSummary,
                            summaryTokens,
                        })
                    }

                    state.delegatedCompressListing = undefined
                    state.delegatedCompressEpisode = {
                        compaction: state.lastCompaction,
                        awaitingReportAfter: reportedPrompt(state, currentMessages)?.key ?? "",
                        ...(state.delegatedCompressEpisode?.delivered?.length
                            ? { delivered: state.delegatedCompressEpisode.delivered }
                            : {}),
                    }
                    applyPendingCompressionDurations(state)
                    await saveSessionState(state, ctx.logger)

                    const currentParams = getCurrentParams(state, currentMessages, ctx.logger)
                    const sessionMessageIds = currentMessages
                        .filter((msg) => !isIgnoredUserMessage(msg))
                        .map((msg) => msg.info.id)
                    await sendCompressNotification(
                        ctx.client,
                        ctx.logger,
                        ctx.config,
                        state,
                        toolCtx.sessionID,
                        notifications,
                        batchTopic,
                        sessionMessageIds,
                        currentParams,
                    )
                }

                return [
                    ...appliedLines,
                    ...failureReports,
                    `Total saved: ~${totalSavedTokens} tokens (${preparedSuccesses.length} compressed${failureReports.length ? `, ${failureReports.length} failed/skipped` : ""}).`,
                ].join("\n")
            } finally {
                if (state.delegatedCompressEpisode?.pending === pattern) {
                    state.delegatedCompressEpisode.pending = undefined
                }
            }
        },
    })
}

export interface StaleTopicCandidate {
    row: number
    topic: CompressibleTopicSegment
}

/**
 * Identify stale local topic rows whose last turn is >= staleTurns ago AND whose
 * files/tools signature does not overlap the recent window (< staleTurns ago).
 */
export function resolveStaleTopicCandidates(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
): { candidates: StaleTopicCandidate[]; totalTokens: number } {
    const protectRecentTurns = Math.max(1, config.delegatedCompress?.protectRecentTurns ?? 2)
    const staleTurns = Math.max(1, config.delegatedCompress?.nudge?.staleTurns ?? 6)

    assignMessageRefs(state, messages)
    const { topics, allUncompressedTurns } = buildLocalTopics(state, messages, {
        excludeRecentTurns: protectRecentTurns,
        unscaledTokens: true,
    })

    const recentFiles = new Set<string>()
    const recentTools = new Set<string>()
    for (const turn of allUncompressedTurns) {
        if (turn.turnsAgo < staleTurns) {
            for (const f of turn.files) recentFiles.add(f)
            for (const [t] of turn.toolCounts) recentTools.add(t)
        }
    }

    const candidates: StaleTopicCandidate[] = []
    let totalTokens = 0
    topics.forEach((topic, idx) => {
        if (topic.lastActiveTurnsAgo < staleTurns) return
        const hasFileOverlap = topic.topFiles.some((f) => recentFiles.has(f))
        const hasToolOverlap = topic.topTools.some(([t]) => recentTools.has(t))
        if (hasFileOverlap || hasToolOverlap) return
        candidates.push({ row: idx + 1, topic })
        totalTokens += topic.remainingTokens
    })

    return { candidates, totalTokens }
}

/**
 * Deliver a delegated-compress stale-topics opportunity inside a main-session tool result once per growth episode.
 * When `appendPruneNudge` also fires on the same turn, both reminders attach to the same tool result.
 */
export async function appendDelegatedCompressNudge(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    host: HostPermissionSnapshot,
    messages: WithParts[],
    sessionRules: PermissionRuleset = [],
    preferredCallId?: string,
): Promise<void> {
    const dc = config.delegatedCompress
    const n = dc?.nudge
    if (!dc?.enabled || dc.permission === "deny" || !n?.enabled || state.isSubAgent) {
        return
    }

    const user = getLastUserMessage(messages)
    const agent = user?.info.role === "user" ? user.info.agent : undefined
    const hostAction = resolveDelegatedCompressHostPermission(
        host,
        agent,
        `compress:${randomUUID()}`,
        sessionRules,
    )
    const effectiveAction = hostAction ?? dc.permission
    if (
        effectiveAction === "deny" ||
        (dc.permission !== "allow" && effectiveAction === "allow")
    ) {
        return
    }

    replayDeliveredToolReminders(state, messages, state.delegatedCompressEpisode?.delivered)

    const prompt = reportedPrompt(state, messages)
    if (!prompt || !user) return

    state.delegatedCompressEpisode ??= { compaction: state.lastCompaction }
    const episode = state.delegatedCompressEpisode
    if (episode.pending) return
    if (episode.notifiedReportKey === prompt.key) return
    if (episode.awaitingReportAfter !== undefined) {
        if (!episode.appliedHistoryIds || episode.appliedHistoryIds.includes(prompt.messageID)) {
            return
        }
        episode.baseline = prompt.tokens
        delete episode.awaitingReportAfter
        delete episode.appliedHistoryIds
        await saveSessionState(state, logger)
        return
    }

    if (
        prompt.tokens < n.contextThreshold ||
        (episode.baseline !== undefined && prompt.tokens - episode.baseline < n.growthTokens)
    ) {
        return
    }

    const { candidates, totalTokens } = resolveStaleTopicCandidates(state, config, messages)
    if (candidates.length === 0 || totalTokens < n.minStaleTokens) {
        return
    }

    const pruneDeliveredCallId =
        state.pruneEpisode?.notifiedReportKey === prompt.key
            ? state.pruneEpisode.delivered?.at(-1)?.callID
            : undefined
    const anchor = findAnchorToolPart(state, messages, pruneDeliveredCallId ?? preferredCallId)
    if (!anchor) {
        return
    }

    episode.baseline = prompt.tokens
    episode.notifiedReportKey = prompt.key

    const rowsSpec = candidates.map((c) => c.row).join(",")
    const compressLine = `DCP delegated-compress opportunity: ${candidates.length} stale topic(s) (~${totalTokens} tokens, inactive >= ${n.staleTurns} turns). Run dcp_compress({ args: "topics" }) to inspect rows, then dcp_compress({ args: "--rows ${rowsSpec} --keep \\"<what to preserve>\\"" }) to summarize out-of-band.`

    appendReminderToToolPart(anchor, compressLine)
    episode.delivered = [...(episode.delivered ?? []), { callID: anchor.callID, text: compressLine }]

    await saveSessionState(state, logger)
}

/**
 * Record the outbound application boundary for `delegatedCompressEpisode` before awaiting SDK work.
 */
export function markDelegatedCompressOutboundApplication(
    state: SessionState,
    messages: WithParts[],
): boolean {
    const episode = state.delegatedCompressEpisode
    if (episode?.awaitingReportAfter !== undefined && !episode.appliedHistoryIds) {
        episode.appliedHistoryIds = messages.map((m) => m.info.id)
        return true
    }
    return false
}
