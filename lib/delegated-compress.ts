import { randomUUID, createHash } from "node:crypto"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import type { PermissionRuleset } from "@opencode-ai/sdk/v2"
import type { PluginConfig } from "./config"
import type { Logger } from "./logger"
import {
    checkSession,
    saveSessionState,
    syncToolCache,
    type BlockArtifacts,
    type CompressionBlock,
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
    DCP_REMINDER_MARKER,
    findAnchorToolPart,
    stripDcpToolReminders,
} from "./messages/utils"
import {
    getLastUserMessage,
    resolveSessionAgent,
    isIgnoredUserMessage,
    isPeerMessageEnvelopePart,
    splitPeerMessageEnvelope,
} from "./messages/query"
import { syncCompressionBlocks } from "./messages"
import { markSupersededOpportunityCalls } from "./messages/prune"
import { applyToolPruneEffects } from "./messages/tool-pruning"
import { flushPruneTokenCounter } from "./prune-accounting"
import { assignMessageRefs, formatBlockRef } from "./message-ids"
import { parseIndexSpec } from "./commands/prune"
import {
    buildLocalTopics,
    findActiveTurnStartIndex,
    findLastRealHumanTurnRange,
    generateLlmTopics,
    parseConfiguredModel,
    topicPathsOverlap,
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
    countRemainingMessageTokens,
    resolveAnchorMessageId,
    resolveBoundaryIds,
    resolveSelection,
} from "./compress/search"
import {
    allocateBlockId,
    allocateRunId,
    applyCompressionState,
    wrapCompressedSummary,
} from "./compress/state"
import {
    collectHumanUserMessagesInRange,
    extractAndVerifyConstraints,
    extractPatchFileOperations,
    extractRangeArtifacts,
    formatPromptArtifactManifest,
    isEmptyBlockArtifacts,
    mergeBlockArtifacts,
    renderArtifactsFooter,
    stripRenderedArtifactsFooter,
    type HumanUserMessageEntry,
} from "./compress/artifacts"
import { restoreSummary } from "./compress/range-utils"
import { isPatchToolName } from "./protected-patterns"
import { sendCompressNotification, type CompressionNotificationEntry } from "./ui/notification"
import type { BoundaryReference, SearchContext, SelectionResolution } from "./compress/types"

/**
 * Builds a summary budget instruction appended to the compress prompt.
 * Returns empty string when budget is 0 (disabled) or negative.
 */
function buildSummaryBudgetExtension(
    summaryBudget: number,
    sourceTokens?: number,
    drop?: string,
): string {
    if (!summaryBudget || summaryBudget <= 0) {
        return ""
    }

    const hasDrop = Boolean(drop && drop.trim().length > 0)
    let targetChars = summaryBudget
    let floorRatio = 0.6
    if (summaryBudget >= 4000 && sourceTokens !== undefined && sourceTokens > 0) {
        if (sourceTokens < 3000) {
            targetChars = Math.min(summaryBudget, Math.max(4000, Math.round(summaryBudget * 0.35)))
            floorRatio = 0.5
        } else if (sourceTokens < 10000) {
            targetChars = Math.min(summaryBudget, Math.max(10000, Math.round(summaryBudget * 0.7)))
        }
    }
    if (sourceTokens !== undefined && sourceTokens > 0 && sourceTokens < 3000) {
        const sourceCeilingChars = Math.max(600, Math.round(sourceTokens * 3.2))
        targetChars = Math.min(targetChars, sourceCeilingChars)
        if (targetChars < 2400) {
            return `\n\nSUMMARY SIZE BUDGET
Aim for up to ${hasDrop ? `~${targetChars} characters ceiling` : `approximately ${targetChars} characters`} (scaled for ~${sourceTokens} distilled transcript tokens; configured ceiling ${summaryBudget} chars) (~${Math.round(targetChars / 4)} tokens)${hasDrop ? " — never pad to fill the budget after omitting --drop items" : ""}; keep brief exchanges proportional and never pad beyond the transcript's facts.`
        }
    }
    if (summaryBudget < 4000) {
        if (hasDrop) {
            return `\n\nSUMMARY SIZE BUDGET
Aim for up to ~${targetChars} characters ceiling${targetChars < summaryBudget ? ` (scaled for ~${sourceTokens} distilled transcript tokens; configured ceiling ${summaryBudget} chars)` : ""} (~${Math.round(targetChars / 4)} tokens) — never pad to fill the budget after omitting --drop items. Preserve all --keep items, exact file/symbol anchors, architectural decisions and rationale, verification evidence, and subtle caveats in structured bullet points.`
        }
        return `\n\nSUMMARY SIZE BUDGET
Aim for up to approximately ${targetChars} characters${targetChars < summaryBudget ? ` (scaled for ~${sourceTokens} distilled transcript tokens; configured ceiling ${summaryBudget} chars)` : ""} (~${Math.round(targetChars / 4)} tokens). Use the available budget generously when the range is large or technical: preserve all --keep items, exact file/symbol anchors, architectural decisions and rationale, verification evidence, and subtle caveats in structured bullet points; omit conversational filler and raw code dumps.`
    }

    if (hasDrop) {
        return `\n\nSUMMARY SIZE BUDGET
Aim for up to ~${targetChars} characters ceiling${targetChars < summaryBudget ? ` (scaled for ~${sourceTokens} distilled transcript tokens; configured ceiling ${summaryBudget} chars)` : ""} (~${Math.round(targetChars / 4)} tokens) — never pad to fill the budget after omitting --drop items. Retain full technical fidelity on all --keep items, concrete metrics/counts, exact file/symbol anchors, API/config shapes, architectural decisions and rejected alternatives, review findings and fixes, and subtle caveats, while letting the summary stay as compact as the remaining non-dropped content warrants.`
    }

    const minChars = Math.round(targetChars * floorRatio)
    return `\n\nSUMMARY SIZE BUDGET
Target approximately ${minChars}–${targetChars} characters${targetChars < summaryBudget ? ` (scaled for ~${sourceTokens} distilled transcript tokens; configured ceiling ${summaryBudget} chars)` : ""} (~${Math.round(minChars / 4)}–${Math.round(targetChars / 4)} tokens). Do NOT over-compress dense technical work into telegraphic bullets: retain comprehensive per-section engineering detail — all --keep items, concrete metrics/counts, exact file/symbol anchors, API/config shapes, architectural decisions and rejected alternatives, review findings and fixes, and subtle caveats; omit only conversational filler and raw code dumps.`
}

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
          llm?: boolean
      }
    | {
          mode: "rows"
          rows: number[]
          blockIds?: number[]
          keep: string
          drop?: string
          dryRun: boolean
      }
    | {
          mode: "older-than"
          olderThan: number
          blockIds?: number[]
          keep: string
          drop?: string
          dryRun: boolean
      }
    | {
          mode: "blocks"
          blockIds: number[]
          keep: string
          drop?: string
          dryRun: boolean
      }

const MAX_TOOL_INPUT_CHARS = 600
const MAX_TOOL_OUTPUT_CHARS = 3200
const MAX_TOOL_OUTPUT_HEAD_CHARS = 1400
const MAX_REASONING_CHARS = 1200
const MAX_MERGED_RAW_TOKENS = 35000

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

function truncateTextHeadTail(text: string, maxChars: number, headChars: number): string {
    const trimmed = text.trim()
    if (trimmed.length <= maxChars) return trimmed
    const safeHead = Math.max(0, Math.min(headChars, maxChars))
    const tailChars = Math.max(0, maxChars - safeHead)
    const omitted = trimmed.length - safeHead - tailChars
    const head = trimmed.slice(0, safeHead)
    const tail = tailChars > 0 ? trimmed.slice(trimmed.length - tailChars) : ""
    return `${head}\n... [truncated ${omitted} chars] ...\n${tail}`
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
                output:
                    typeof part.state?.output === "string"
                        ? stripDcpToolReminders(part.state.output)
                        : part.state?.output,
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

export function parseBlockSpec(spec: string): { blockIds?: number[]; error?: string } {
    const trimmed = spec.trim()
    if (!trimmed) {
        return { error: "--blocks requires block IDs or ranges like b1-b10,b12 or 1-10,12" }
    }
    const blockIds = new Set<number>()
    const rawParts = trimmed.split(",")
    for (const rawPart of rawParts) {
        const part = rawPart.trim()
        if (!part) {
            return {
                error: "--blocks contains an empty token (use e.g. b1-b10,b12 or 1-10,12)",
            }
        }
        const rangeMatch = part.match(/^b?(\d+)-b?(\d+)$/i)
        if (rangeMatch) {
            const start = Number.parseInt(rangeMatch[1]!, 10)
            const end = Number.parseInt(rangeMatch[2]!, 10)
            if (
                !Number.isSafeInteger(start) ||
                !Number.isSafeInteger(end) ||
                start < 1 ||
                end < start
            ) {
                return { error: `Invalid block range: ${part}` }
            }
            for (let id = start; id <= end; id++) blockIds.add(id)
            continue
        }
        const singleMatch = part.match(/^b?(\d+)$/i)
        if (singleMatch) {
            const id = Number.parseInt(singleMatch[1]!, 10)
            if (!Number.isSafeInteger(id) || id < 1) {
                return { error: `Block ID must be >= 1: ${part}` }
            }
            blockIds.add(id)
            continue
        }
        return {
            error: `Invalid block spec: ${part} (use block IDs or ranges like b1-b10,b12 or 1-10,12)`,
        }
    }
    return { blockIds: [...blockIds].sort((a, b) => a - b) }
}

function formatCompactBlockSpec(blockIds: number[]): string {
    const sorted = [...new Set(blockIds.filter((id) => Number.isInteger(id) && id > 0))].sort(
        (a, b) => a - b,
    )
    const ranges: string[] = []
    for (let i = 0; i < sorted.length; i++) {
        const start = sorted[i]!
        let end = start
        while (i + 1 < sorted.length && sorted[i + 1] === end + 1) end = sorted[++i]!
        ranges.push(
            start === end ? formatBlockRef(start) : `${formatBlockRef(start)}-${formatBlockRef(end)}`,
        )
    }
    return ranges.join(",")
}

/**
 * Parse and validate `dcp_compress({ args })` grammar.
 */
export function parseDelegatedCompressArgs(
    rawArgs: string,
    _protectRecentTurns: number,
): ParsedDelegatedCompressArgs {
    const minOlderThan = 1
    const tokens = tokenizeArgs(rawArgs ?? "")
    if (tokens.length === 0) {
        throw new Error(
            'Missing arguments. Usage: "topics [--llm|--local]", "--rows 1,3,5-6 [--blocks b1-b10,b12] --keep \\"<hint>\\" [--drop \\"<hint>\\"] [--dry-run]", "--blocks b1-b10,b12 --keep \\"<hint>\\" [--drop \\"<hint>\\"] [--dry-run]", or "--older-than N [--blocks b1-b10,b12] --keep \\"<hint>\\" [--drop \\"<hint>\\"] [--dry-run]".',
        )
    }

    const first = tokens[0]!.toLowerCase()
    if (first === "help" || first === "--help" || first === "-h") {
        throw new Error(
            `dcp_compress usage:\n` +
                `  topics [--llm|--local]\n` +
                `  --rows <1,3,5-6> [--blocks <b1-b10,b12>] --keep "<preservation hint>" [--drop "<omission hint>"] [--dry-run]\n` +
                `  --blocks <b1-b10,b12> --keep "<preservation hint>" [--drop "<omission hint>"] [--dry-run]\n` +
                `  --older-than <N> [--blocks <b1-b10,b12>] --keep "<preservation hint>" [--drop "<omission hint>"] [--dry-run] (N >= ${minOlderThan})`,
        )
    }

    if (first === "topics") {
        let llm: boolean | undefined
        for (let i = 1; i < tokens.length; i++) {
            const tok = tokens[i]!.toLowerCase()
            if (tok === "--llm" || tok === "-l") {
                llm = true
            } else if (tok === "--local" || tok === "--no-llm") {
                llm = false
            } else {
                throw new Error(
                    `Unexpected argument "${tokens[i]}" for topics mode. Only "topics [--llm|--local]" is supported.`,
                )
            }
        }
        return { mode: "topics", llm }
    }

    let rowsSpec: string | undefined
    let blocksSpec: string | undefined
    let olderThanRaw: string | undefined
    let keepParts: string[] | undefined
    let dropParts: string[] | undefined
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
        if (tok === "--blocks" || tok.startsWith("--blocks=")) {
            const val = tok.startsWith("--blocks=") ? tok.slice("--blocks=".length) : tokens[++i]
            if (!val || val.startsWith("--")) {
                throw new Error("--blocks requires a block specification like b1-b10,b12 or 1-10")
            }
            blocksSpec = val
            continue
        }
        if (tok === "--older-than" || tok.startsWith("--older-than=")) {
            const val = tok.startsWith("--older-than=")
                ? tok.slice("--older-than=".length)
                : tokens[++i]
            if (!val || val.startsWith("--")) {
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
        if (tok === "--drop" || tok.startsWith("--drop=")) {
            dropParts = []
            if (tok.startsWith("--drop=")) {
                dropParts.push(tok.slice("--drop=".length))
            } else {
                if (i + 1 >= tokens.length || tokens[i + 1]!.startsWith("--")) {
                    throw new Error('--drop requires an omission hint like --drop "<what to omit>"')
                }
                while (i + 1 < tokens.length && !tokens[i + 1]!.startsWith("--")) {
                    dropParts.push(tokens[++i]!)
                }
            }
            continue
        }
        throw new Error(
            `Unknown argument "${tok}". Expected "topics [--llm|--local]", "--rows <spec> [--blocks <spec>] --keep \\"<hint>\\" [--drop \\"<hint>\\"] [--dry-run]", "--blocks <spec> --keep \\"<hint>\\" [--drop \\"<hint>\\"] [--dry-run]", or "--older-than <N> [--blocks <spec>] --keep \\"<hint>\\" [--drop \\"<hint>\\"] [--dry-run]".`,
        )
    }

    if (rowsSpec !== undefined && olderThanRaw !== undefined) {
        throw new Error("Cannot combine --rows and --older-than in the same call.")
    }
    if (rowsSpec === undefined && blocksSpec === undefined && olderThanRaw === undefined) {
        throw new Error(
            'Specify either "topics [--llm|--local]", "--rows <spec> [--blocks <spec>] --keep \\"<hint>\\" [--drop \\"<hint>\\"]", "--blocks <spec> --keep \\"<hint>\\" [--drop \\"<hint>\\"]", or "--older-than <N> [--blocks <spec>] --keep \\"<hint>\\" [--drop \\"<hint>\\"]".',
        )
    }

    const keep = (keepParts ?? []).join(" ").trim()
    if (!keep) {
        throw new Error(
            '--keep "<hint>" is required and must be non-empty when compressing rows, blocks, or turns.',
        )
    }
    const drop = dropParts ? dropParts.join(" ").trim() || undefined : undefined

    let parsedBlockIds: number[] | undefined
    if (blocksSpec !== undefined) {
        const parsedBlocks = parseBlockSpec(blocksSpec)
        if (parsedBlocks.error || !parsedBlocks.blockIds || parsedBlocks.blockIds.length === 0) {
            throw new Error(
                `Invalid --blocks "${blocksSpec}": ${parsedBlocks.error ?? "specify block IDs or ranges like b1-b10,b12"}`,
            )
        }
        parsedBlockIds = parsedBlocks.blockIds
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
            ...(parsedBlockIds ? { blockIds: parsedBlockIds } : {}),
            keep,
            ...(drop ? { drop } : {}),
            dryRun,
        }
    }

    if (olderThanRaw !== undefined) {
        if (!/^\d+$/.test(olderThanRaw)) {
            throw new Error(
                `Invalid --older-than "${olderThanRaw}": must be an integer >= ${minOlderThan}.`,
            )
        }
        const olderThan = Number.parseInt(olderThanRaw, 10)
        if (!Number.isSafeInteger(olderThan) || olderThan < minOlderThan) {
            throw new Error(
                `Invalid --older-than "${olderThanRaw}": must be an integer >= ${minOlderThan}.`,
            )
        }

        return {
            mode: "older-than",
            olderThan,
            ...(parsedBlockIds ? { blockIds: parsedBlockIds } : {}),
            keep,
            ...(drop ? { drop } : {}),
            dryRun,
        }
    }

    return {
        mode: "blocks",
        blockIds: parsedBlockIds!,
        keep,
        ...(drop ? { drop } : {}),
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
    return `#${row.row} ${cleanTitle} — ${row.messageCount} msgs, ~${row.remainingTokens} tokens, last active ${row.lastActiveTurnsAgo} turns ago, top tools: ${toolsText}, top files: ${filesText}${row.summary ? `\n  Summary: ${stripInjectedRefs(row.summary)}` : ""}`
}

export function buildListingFromTopics(
    state: SessionState,
    messages: WithParts[],
    topics: CompressibleTopicSegment[],
    options?: { clusteredByLlm?: boolean },
): DelegatedCompressListing {
    const msgById = new Map(messages.map((m) => [m.info.id, m]))
    const rows: DelegatedCompressListingRow[] = topics.map((topic, idx) => {
        const fingerprints: Record<string, string> = {}
        let remainingTokens = 0
        for (const msgId of topic.messageIds) {
            const msg = msgById.get(msgId)
            if (msg) {
                fingerprints[msgId] = computeMessageFingerprint(msg, state)
                remainingTokens += countRemainingMessageTokens(msg, state)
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
            remainingTokens,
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
        clusteredByLlm: Boolean(options?.clusteredByLlm),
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
    unitTokens: number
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
    isBlockConsolidation?: boolean
    consolidatedBlockIds?: number[]
    frozenBlockHashes?: Map<number, string>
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
            // Separate listed rows must not implicitly consume an unlisted block.
            if (mode === "rows") return false
            continue
        }
        return false
    }
    return true
}

function shouldMergeContiguousUnits(
    mode: "rows" | "older-than",
    currentGroup: CandidateUnit[],
    unit: CandidateUnit,
    clusteredByLlm: boolean | undefined,
): boolean {
    const groupTokens = currentGroup.reduce((sum, item) => sum + item.unitTokens, 0)
    const combined = groupTokens + unit.unitTokens
    if (mode === "rows" && clusteredByLlm) {
        return (
            currentGroup.every((item) => item.unitTokens < 8000) &&
            unit.unitTokens < 8000 &&
            combined <= 14000
        )
    }
    return combined <= MAX_MERGED_RAW_TOKENS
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

function formatCompactRowSpec(rows: number[]): string {
    const sorted = [...new Set(rows.filter((row) => Number.isInteger(row) && row > 0))].sort(
        (a, b) => a - b,
    )
    const ranges: string[] = []
    for (let i = 0; i < sorted.length; i++) {
        const start = sorted[i]!
        let end = start
        while (i + 1 < sorted.length && sorted[i + 1] === end + 1) end = sorted[++i]!
        ranges.push(start === end ? String(start) : `${start}-${end}`)
    }
    return ranges.join(",")
}

function buildMergedRangePlans(
    mode: "rows" | "older-than",
    units: CandidateUnit[],
    searchContext: SearchContext,
    state: SessionState,
    options?: {
        clusteredByLlm?: boolean
        humanTurn?: { startIndex: number; endIndex: number } | null
    },
): MergedRangePlan[] {
    if (units.length === 0) return []

    const humanTurn = options?.humanTurn ?? null
    const groups: CandidateUnit[][] = []
    for (const unit of [...units].sort((a, b) => a.startRawIndex - b.startRawIndex)) {
        const currentGroup = groups[groups.length - 1]
        if (!currentGroup) {
            groups.push([unit])
            continue
        }
        const prev = currentGroup[currentGroup.length - 1]!
        const furthestEnd = currentGroup.reduce(
            (furthest, item) => Math.max(furthest, item.endRawIndex),
            prev.endRawIndex,
        )
        const spansAcrossHumanTurn =
            humanTurn !== null &&
            (prev.endRawIndex < humanTurn.startIndex ||
                furthestEnd < humanTurn.startIndex) &&
            unit.startRawIndex > humanTurn.endIndex
        if (
            !spansAcrossHumanTurn &&
            (unit.startRawIndex <= furthestEnd ||
                (areUnitsContiguousInHistory(mode, prev, unit, searchContext, state) &&
                    shouldMergeContiguousUnits(mode, currentGroup, unit, options?.clusteredByLlm)))
        ) {
            currentGroup.push(unit)
        } else {
            groups.push([unit])
        }
    }

    return groups.map((group) => {
        const first = group[0]!
        const last = group.reduce((furthest, item) =>
            item.endRawIndex > furthest.endRawIndex ? item : furthest,
        )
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
    pruneSnapshot: { tools: Set<string>; toolArguments: Set<string>; reasoning: Set<string> } = {
        tools: new Set(state.prune.tools.keys()),
        toolArguments: new Set(state.prune.toolArguments.keys()),
        reasoning: new Set(state.prune.reasoning.keys()),
    },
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
                const rawRestoredBody = restoreSummary(block.summary).trim()
                const restoredBody = block.artifacts
                    ? stripRenderedArtifactsFooter(rawRestoredBody)
                    : rawRestoredBody
                const blockText = `[Compressed conversation section (b${block.blockId})]\nTopic: ${block.topic}${restoredBody ? `\n${restoredBody}` : ""}`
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
                    pruneSnapshot.tools.has(part.id) &&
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
                if (pruneSnapshot.reasoning.has(part.id)) continue
                const trimmed = part.text.trim()
                if (trimmed.length > 0) {
                    lines.push(`(reasoning) ${truncateText(trimmed, MAX_REASONING_CHARS)}`)
                }
                continue
            }

            if (part.type === "tool") {
                const callID = String(part.callID ?? "")
                const defaultPruned = callID ? pruneSnapshot.tools.has(callID) : false
                const argPruned = callID ? pruneSnapshot.toolArguments.has(callID) : false
                const status = part.state?.status ?? "completed"
                const effectivePart = structuredClone(part)
                if (argPruned || (defaultPruned && status === "error")) {
                    applyToolPruneEffects(effectivePart, {
                        defaultPruned,
                        argumentsPruned: argPruned,
                        explicitDefault: defaultPruned,
                        explicitArguments: argPruned,
                    })
                }
                const effectiveInput = effectivePart.state?.input
                const retainedInput =
                    effectiveInput &&
                    typeof effectiveInput === "object" &&
                    !Array.isArray(effectiveInput) &&
                    Object.keys(effectiveInput).length > 0
                if (defaultPruned && argPruned && !retainedInput) {
                    lines.push(`[tool ${part.tool}: input & output pruned]`)
                    continue
                }
                const rawInputJson = JSON.stringify(effectiveInput ?? {})
                let inputStr: string
                if (argPruned && !retainedInput) {
                    inputStr = "[arguments pruned]"
                } else if (isPatchToolName(part.tool) && rawInputJson.length > MAX_TOOL_INPUT_CHARS) {
                    const patchText =
                        typeof (effectiveInput as any)?.patchText === "string"
                            ? (effectiveInput as any).patchText
                            : typeof (effectiveInput as any)?.patch === "string"
                              ? (effectiveInput as any).patch
                              : ""
                    const patchOps = patchText ? extractPatchFileOperations(patchText) : []
                    const uniquePaths = [...new Set(patchOps.map((entry) => entry.path))]
                    const headerPrefix =
                        uniquePaths.length > 0 ? `[patch files: ${uniquePaths.join(", ")}] ` : ""
                    inputStr = `${headerPrefix}${truncateText(rawInputJson, MAX_TOOL_INPUT_CHARS)}`
                } else {
                    inputStr = truncateText(rawInputJson, MAX_TOOL_INPUT_CHARS)
                }
                let outputStr = ""
                if (defaultPruned) {
                    outputStr = "[output pruned]"
                } else if (status === "error") {
                    outputStr = truncateTextHeadTail(
                        String(part.state?.error ?? part.state?.output ?? "error"),
                        MAX_TOOL_OUTPUT_CHARS,
                        MAX_TOOL_OUTPUT_HEAD_CHARS,
                    )
                } else if (typeof part.state?.output === "string") {
                    outputStr = truncateTextHeadTail(
                        stripDcpToolReminders(part.state.output),
                        MAX_TOOL_OUTPUT_CHARS,
                        MAX_TOOL_OUTPUT_HEAD_CHARS,
                    )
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
    drop?: string
    topic: string
    summaryBudget: number
    sourceTokens?: number
    requiredBlockIds: number[]
    chunkLabel?: string
    artifactManifest?: string
    hasHumanTurns?: boolean
}): string {
    const drop = options.drop?.trim() || undefined
    const artifactManifest = options.artifactManifest?.trim() || undefined
    const budgetExt = buildSummaryBudgetExtension(
        options.summaryBudget,
        options.sourceTokens,
        drop,
    ).trim()
    const blockInstruction =
        options.requiredBlockIds.length > 0
            ? `- This range contains existing compressed block(s): ${options.requiredBlockIds.map((id) => `(b${id})`).join(", ")}. Merge the absorbed content and surrounding turns into one coherent structure, with a single current-state / next-steps section (as of the end of this range) where later facts supersede earlier ones; do not paste old block headings inline or keep conflicting current-state sections.`
            : ""

    return [
        "You are summarizing a completed section of a coding conversation so it can replace the raw messages in context.",
        options.chunkLabel ? `Segment: ${options.chunkLabel}` : `Topic: ${options.topic}`,
        "",
        `PRESERVATION SELECTION HINT (--keep):`,
        options.keep,
        "",
        ...(drop ? [`EXCLUSION / OMISSION HINT (--drop):`, drop, ""] : []),
        ...(artifactManifest
            ? [
                  "VERIFIED ARTIFACTS IN THIS RANGE (attached automatically — do NOT mechanically re-list every file/command):",
                  artifactManifest,
                  "",
              ]
            : []),
        "Strict factual & summarization rules:",
        "- The transcript below is the ONLY source of facts. State only what the transcript shows; never add, infer, or reconcile facts from the --keep hint.",
        "- The --keep hint only selects what to preserve and how much detail to retain when present in the transcript; it may mention things outside this range — ignore those rather than connecting them to the transcript.",
        "- If something the --keep hint asks to keep is not in the transcript, omit it silently (no \"not discussed\" or \"not mentioned\" notes).",
        ...(drop
            ? [
                  "- Omit all scaffolding, exploratory dead ends, verbose chatter, or details matching the --drop hint completely (without noting their omission), unless a minimal reference is strictly required to keep a --keep item coherent.",
              ]
            : []),
        "- Do not equate, alias, or merge distinct names, tools, files, or symbols; preserve them exactly as written in the transcript.",
        "- Copy file paths, directory names, session/call/commit IDs, hashes, and random path segments character-for-character from the source; never retype from memory, abbreviate, or transpose characters.",
        "- Preserve temporal ordering, sequence, and causal relationships stated in the transcript between preserved events, runs, and artifacts (especially any relationships or orderings named in --keep, e.g., \"run X started before Edits 1–3\") rather than flattening chronology when grouping by topic.",
        "- Capture what was done, key technical findings, decisions/constraints, files created or modified, and errors resolved.",
        ...(artifactManifest
            ? [
                  "- The verified artifact trail above is attached automatically to the final block; do NOT mechanically re-list every file or command — spend your narrative budget on decisions, rationale, root causes, contracts, and open items.",
              ]
            : []),
        ...(options.hasHumanTurns
            ? [
                  '- If any `[mNNNN] USER:` turn states a durable standing constraint, scope boundary, or prohibition, add an optional `### Pinned Human Constraints` section quoting each verbatim as `- [mNNNN] "<exact quote>"`; omit the section if none exist.',
              ]
            : []),
        '- Phrase any in-progress, pending, blocker, or next-step items strictly as "as of the end of this range" rather than as current/live status, so they do not read as still pending in later turns.',
        "- Be structured, specific, and technical: prioritize complete fidelity on all --keep items, exact file/symbol anchors, decisions and rationale, test counts, and subtle caveats. Output ONLY the replacement summary markdown (no preamble, no surrounding code fences, no meta-commentary).",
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
    drop?: string
    topic: string
    summaryBudget: number
    sourceTokens?: number
    requiredBlockIds: number[]
    artifactManifest?: string
    hasHumanTurns?: boolean
}): string {
    const drop = options.drop?.trim() || undefined
    const artifactManifest = options.artifactManifest?.trim() || undefined
    const budgetExt = buildSummaryBudgetExtension(
        options.summaryBudget,
        options.sourceTokens,
        drop,
    ).trim()
    const blockInstruction =
        options.requiredBlockIds.length > 0
            ? `- This range absorbs existing compressed block(s): ${options.requiredBlockIds.map((id) => `(b${id})`).join(", ")}. Merge their absorbed content with the surrounding turns into one coherent structure where later facts supersede earlier ones; do not paste old block headings inline.`
            : ""

    return [
        "Merge the following chronological partial summaries of a conversation range into one cohesive, non-redundant technical summary.",
        `Topic: ${options.topic}`,
        "",
        `PRESERVATION SELECTION HINT (--keep):`,
        options.keep,
        "",
        ...(drop ? [`EXCLUSION / OMISSION HINT (--drop):`, drop, ""] : []),
        ...(artifactManifest
            ? [
                  "VERIFIED ARTIFACTS IN THIS RANGE (attached automatically — do NOT mechanically re-list every file/command):",
                  artifactManifest,
                  "",
              ]
            : []),
        "Strict factual & merge rules:",
        "- The partial summaries below are the ONLY source of facts. Combine only the chunk summaries' content; never add, infer, or reconcile facts from the --keep hint.",
        "- The --keep hint only selects what to preserve and how much detail to retain; ignore any hint items absent from the chunk summaries and omit them silently (no \"not discussed\" notes).",
        ...(drop
            ? [
                  "- Omit all scaffolding, intermediate noise, or details matching the --drop hint completely (without noting their omission), unless strictly required to keep a --keep item coherent.",
              ]
            : []),
        "- Do not equate, alias, or merge distinct names, tools, files, or symbols; preserve them exactly as written.",
        "- Copy file paths, directory names, session/call/commit IDs, hashes, and random path segments character-for-character from the source; never retype from memory, abbreviate, or transpose characters.",
        "- Preserve temporal ordering, sequence, and causal relationships across and within the chronological partial summaries between preserved events, runs, and artifacts (especially any relationships or orderings named in --keep, e.g., \"run X started before Edits 1–3\") rather than flattening chronology when grouping by topic.",
        "- Combine all file paths, architectural decisions, findings, and state changes into one coherent structure without duplicate headings, with a single current-state / next-steps section where later facts supersede earlier ones.",
        ...(artifactManifest
            ? [
                  "- The verified artifact trail above is attached automatically to the final block; do NOT mechanically re-list every file or command — focus narrative prose on decisions, rationale, root causes, contracts, and open items.",
              ]
            : []),
        ...(options.hasHumanTurns
            ? [
                  '- If any partial summary includes a `### Pinned Human Constraints` section quoting `[mNNNN]` human turns verbatim (`- [mNNNN] "<exact quote>"`), preserve those bullets; omit the section if none exist.',
              ]
            : []),
        '- Phrase any in-progress, pending, blocker, or next-step items strictly as "as of the end of this range" rather than as current/live status.',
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
            ...(options.abortSignal ? { signal: options.abortSignal } : {}),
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

function computeBlockConsolidationHash(block: CompressionBlock): string {
    return hashValue({
        blockId: block.blockId,
        active: block.active,
        anchorMessageId: block.anchorMessageId,
        summary: block.summary,
        effectiveMessageIds: block.effectiveMessageIds,
        artifacts: block.artifacts,
    })
}

function deriveBlockRunTopic(blocks: CompressionBlock[]): string {
    if (blocks.length === 0) return "Consolidated blocks"
    if (blocks.length === 1) {
        return shortenTitle(blocks[0]!.topic || formatBlockRef(blocks[0]!.blockId), 64)
    }
    const rawTopics: string[] = []
    for (const block of blocks) {
        const clean = (stripInjectedRefs(block.topic || "") || formatBlockRef(block.blockId))
            .replace(/\s+/g, " ")
            .trim()
        if (clean && (rawTopics.length === 0 || rawTopics[rawTopics.length - 1] !== clean)) {
            rawTopics.push(clean)
        }
    }
    if (rawTopics.length === 0) {
        return `Consolidated ${formatCompactBlockSpec(blocks.map((b) => b.blockId))}`
    }
    if (rawTopics.length === 1) return shortenTitle(rawTopics[0]!, 64)
    const perTopicMax = Math.max(12, Math.min(36, Math.floor(120 / rawTopics.length)))
    return rawTopics.map((t) => shortenTitle(t, perTopicMax)).join("; ")
}

function buildBlockConsolidationPlans(
    selectedBlockIds: number[],
    searchContext: SearchContext,
    state: SessionState,
): MergedRangePlan[] {
    const messagesState = state.prune.messages
    const missingOrInactive: number[] = []
    for (const id of selectedBlockIds) {
        const block = messagesState.blocksById.get(id)
        if (
            !block ||
            !block.active ||
            !messagesState.activeBlockIds.has(id) ||
            searchContext.rawIndexById.get(block.anchorMessageId) === undefined
        ) {
            missingOrInactive.push(id)
        }
    }
    if (missingOrInactive.length > 0) {
        const activeList = Array.from(messagesState.activeBlockIds)
            .sort((a, b) => a - b)
            .map((id) => formatBlockRef(id))
            .join(", ")
        throw new Error(
            `Block(s) ${missingOrInactive.map((id) => formatBlockRef(id)).join(", ")} are missing or not currently active. Active blocks: ${activeList || "none"}.`,
        )
    }

    const allActiveBlocks = Array.from(messagesState.activeBlockIds)
        .map((id) => messagesState.blocksById.get(id))
        .filter((b): b is CompressionBlock => Boolean(b && b.active))
        .map((b) => {
            const anchorIndex = searchContext.rawIndexById.get(b.anchorMessageId) ?? -1
            let maxIndex = anchorIndex
            for (const msgId of b.effectiveMessageIds) {
                const idx = searchContext.rawIndexById.get(msgId)
                if (idx !== undefined && idx > maxIndex) {
                    maxIndex = idx
                }
            }
            return { block: b, anchorIndex, maxIndex }
        })
        .filter((item) => item.anchorIndex >= 0)
        .sort((a, b) => a.anchorIndex - b.anchorIndex || a.block.blockId - b.block.blockId)

    const selectedSet = new Set(selectedBlockIds)
    const runs: Array<typeof allActiveBlocks> = []
    let currentRun: typeof allActiveBlocks = []

    for (const item of allActiveBlocks) {
        if (!selectedSet.has(item.block.blockId)) {
            if (currentRun.length > 0) {
                runs.push(currentRun)
                currentRun = []
            }
            continue
        }
        if (currentRun.length === 0) {
            currentRun.push(item)
            continue
        }
        const prevMaxIndex = currentRun.reduce((max, entry) => Math.max(max, entry.maxIndex), -1)
        let hasUncompressedGap = false
        for (let idx = prevMaxIndex + 1; idx < item.anchorIndex; idx++) {
            const between = searchContext.rawMessages[idx]
            if (!between || isIgnoredUserMessage(between)) continue
            if (between.info.time.created < state.lastCompaction) continue
            const entry = messagesState.byMessageId.get(between.info.id)
            if (!entry || entry.activeBlockIds.length === 0) {
                hasUncompressedGap = true
                break
            }
        }
        if (hasUncompressedGap) {
            runs.push(currentRun)
            currentRun = [item]
        } else {
            currentRun.push(item)
        }
    }
    if (currentRun.length > 0) {
        runs.push(currentRun)
    }

    return runs.map((run) => {
        const blocks = run.map((item) => item.block)
        const first = run[0]!
        const last = run[run.length - 1]!
        const consumedIds = blocks.map((b) => b.blockId)
        const messageIdsSet = new Set<string>()
        const toolIdsSet = new Set<string>()
        const messageTokenById = new Map<string, number>()
        const frozenBlockHashes = new Map<number, string>()
        let beforeTokens = 0

        for (const block of blocks) {
            frozenBlockHashes.set(block.blockId, computeBlockConsolidationHash(block))
            beforeTokens +=
                block.summaryTokens > 0 ? block.summaryTokens : countTokens(block.summary || "")
            for (const msgId of block.effectiveMessageIds) {
                if (!messageIdsSet.has(msgId)) {
                    messageIdsSet.add(msgId)
                    const entry = messagesState.byMessageId.get(msgId)
                    if (entry) {
                        messageTokenById.set(msgId, entry.tokenCount)
                    }
                }
            }
            for (const toolId of block.effectiveToolIds) {
                toolIdsSet.add(toolId)
            }
        }

        const startReference: BoundaryReference = {
            kind: "compressed-block",
            rawIndex: first.anchorIndex,
            blockId: first.block.blockId,
            anchorMessageId: first.block.anchorMessageId,
        }
        const endReference: BoundaryReference = {
            kind: "compressed-block",
            rawIndex: last.anchorIndex,
            blockId: last.block.blockId,
            anchorMessageId: last.block.anchorMessageId,
        }

        return {
            label: `blocks ${formatCompactBlockSpec(consumedIds)}`,
            labelIncludesTopic: false,
            topic: deriveBlockRunTopic(blocks),
            startMessageId: first.block.anchorMessageId,
            endMessageId: last.block.anchorMessageId,
            startRef: first.block.startId || formatBlockRef(first.block.blockId),
            endRef: last.block.endId || formatBlockRef(last.block.blockId),
            startReference,
            endReference,
            selection: {
                startReference,
                endReference,
                messageIds: [...messageIdsSet],
                messageTokenById,
                toolIds: [...toolIdsSet],
                requiredBlockIds: consumedIds,
            },
            anchorMessageId: first.block.anchorMessageId,
            beforeTokens,
            messageCount: messageIdsSet.size,
            frozen: new Map<string, string>(),
            isBlockConsolidation: true,
            consolidatedBlockIds: consumedIds,
            frozenBlockHashes,
        }
    })
}

function renderBlockConsolidationSegments(
    blockIds: number[],
    state: SessionState,
): Array<{ text: string; tokens: number }> {
    const segments: Array<{ text: string; tokens: number }> = []
    for (const blockId of blockIds) {
        const block = state.prune.messages.blocksById.get(blockId)
        if (!block || !block.active) continue
        const rawRestoredBody = restoreSummary(block.summary).trim()
        const restoredBody = block.artifacts
            ? stripRenderedArtifactsFooter(rawRestoredBody)
            : rawRestoredBody
        const blockText = `[Compressed conversation section (b${block.blockId})]\nTopic: ${block.topic}${restoredBody ? `\n${restoredBody}` : ""}`
        segments.push({ text: blockText, tokens: countTokens(blockText) })
    }
    return segments
}

interface SummarizedRangeResult {
    finalSummary: string
    artifacts?: BlockArtifacts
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
    drop?: string
    workingDirectory?: string
    abortSignal?: AbortSignal
    runLimited: <T>(fn: () => Promise<T>, laneKey?: number) => Promise<T>
    planIndex: number
    pruneSnapshot: { tools: Set<string>; toolArguments: Set<string>; reasoning: Set<string> }
}): Promise<SummarizedRangeResult> {
    const segments = options.plan.isBlockConsolidation
        ? renderBlockConsolidationSegments(options.plan.consolidatedBlockIds ?? [], options.state)
        : renderRangeTranscriptSegments(
              options.plan,
              options.searchContext,
              options.state,
              options.pruneSnapshot,
          )
    if (segments.length === 0) {
        throw new Error("Range contains no summarizable content")
    }

    let preArtifacts: BlockArtifacts
    let humanMessages: Map<string, HumanUserMessageEntry>
    if (options.plan.isBlockConsolidation) {
        const consolidatedBlocks = (options.plan.consolidatedBlockIds ?? [])
            .map((id) => options.state.prune.messages.blocksById.get(id))
            .filter((b): b is CompressionBlock => Boolean(b && b.active))
        const sourceArtifacts = consolidatedBlocks
            .map((b) => b.artifacts)
            .filter((a): a is BlockArtifacts => Boolean(a))
        preArtifacts = mergeBlockArtifacts(sourceArtifacts, { drop: options.drop })
        humanMessages = new Map()
    } else {
        const rangeMessages = options.searchContext.rawMessages.slice(
            options.plan.startReference.rawIndex,
            options.plan.endReference.rawIndex + 1,
        )
        const absorbedBlocks = options.plan.selection.requiredBlockIds
            .map((id) => options.state.prune.messages.blocksById.get(id))
            .filter((b): b is CompressionBlock => Boolean(b))
        const rawPreArtifacts = extractRangeArtifacts(rangeMessages, options.state, absorbedBlocks, {
            workingDirectory: options.workingDirectory,
        })
        preArtifacts = options.drop
            ? mergeBlockArtifacts([rawPreArtifacts], { drop: options.drop })
            : rawPreArtifacts
        humanMessages = collectHumanUserMessagesInRange(rangeMessages, options.state)
    }

    const artifactManifest = formatPromptArtifactManifest(preArtifacts)
    const hasHumanTurns = humanMessages.size > 0

    const maxRangeTokens = Math.max(1, options.config.delegatedCompress.maxRangeTokens || 60000)
    const totalTranscriptTokens = segments.reduce((sum, s) => sum + s.tokens, 0)

    let rawOutputs: string[]
    let finalRawNarrative: string

    if (totalTranscriptTokens <= maxRangeTokens || segments.length === 1) {
        const promptText = buildSideSummarizationPrompt({
            transcript: segments.map((s) => s.text).join("\n\n"),
            keep: options.keep,
            drop: options.drop,
            topic: options.plan.topic,
            summaryBudget: options.config.delegatedCompress.summaryBudget,
            sourceTokens: totalTranscriptTokens,
            requiredBlockIds: options.plan.selection.requiredBlockIds,
            artifactManifest,
            hasHumanTurns,
        })
        const singleOutput = await options.runLimited(
            () =>
                runEphemeralSidePrompt({
                    client: options.client,
                    sessionID: options.sessionID,
                    resolvedModel: options.resolvedModel,
                    promptText,
                    abortSignal: options.abortSignal,
                }),
            options.planIndex,
        )
        rawOutputs = [singleOutput]
        finalRawNarrative = singleOutput
    } else {
        const chunks: Array<{ text: string; tokens: number }> = []
        let currentChunkLines: string[] = []
        let currentChunkTokens = 0

        for (const seg of segments) {
            if (currentChunkLines.length > 0 && currentChunkTokens + seg.tokens > maxRangeTokens) {
                chunks.push({ text: currentChunkLines.join("\n\n"), tokens: currentChunkTokens })
                currentChunkLines = [seg.text]
                currentChunkTokens = seg.tokens
            } else {
                currentChunkLines.push(seg.text)
                currentChunkTokens += seg.tokens
            }
        }
        if (currentChunkLines.length > 0) {
            chunks.push({ text: currentChunkLines.join("\n\n"), tokens: currentChunkTokens })
        }

        const chunkResults = await mapWithConcurrency(
            chunks,
            chunks.length,
            async (chunk, idx) => {
                const chunkPrompt = buildSideSummarizationPrompt({
                    transcript: chunk.text,
                    keep: options.keep,
                    drop: options.drop,
                    topic: options.plan.topic,
                    summaryBudget: options.config.delegatedCompress.summaryBudget,
                    sourceTokens: chunk.tokens,
                    requiredBlockIds: options.plan.selection.requiredBlockIds,
                    chunkLabel: `${options.plan.label} (chunk ${idx + 1} of ${chunks.length})`,
                    artifactManifest,
                    hasHumanTurns,
                })
                return options.runLimited(
                    () =>
                        runEphemeralSidePrompt({
                            client: options.client,
                            sessionID: options.sessionID,
                            resolvedModel: options.resolvedModel,
                            promptText: chunkPrompt,
                            abortSignal: options.abortSignal,
                        }),
                    options.planIndex,
                )
            },
        )
        const chunkSummaries: string[] = []
        for (const result of chunkResults) {
            if (result.status === "rejected") throw result.reason
            chunkSummaries.push(result.value)
        }

        const mergePrompt = buildSideMergePrompt({
            chunkSummaries,
            keep: options.keep,
            drop: options.drop,
            topic: options.plan.topic,
            summaryBudget: options.config.delegatedCompress.summaryBudget,
            sourceTokens: totalTranscriptTokens,
            requiredBlockIds: options.plan.selection.requiredBlockIds,
            artifactManifest,
            hasHumanTurns,
        })

        const mergedOutput = await options.runLimited(
            () =>
                runEphemeralSidePrompt({
                    client: options.client,
                    sessionID: options.sessionID,
                    resolvedModel: options.resolvedModel,
                    promptText: mergePrompt,
                    abortSignal: options.abortSignal,
                }),
            options.planIndex,
        )
        rawOutputs = [...chunkSummaries, mergedOutput]
        finalRawNarrative = mergedOutput
    }

    const verifiedConstraints = extractAndVerifyConstraints(rawOutputs, humanMessages)
    const finalArtifacts = mergeBlockArtifacts(
        [
            preArtifacts,
            {
                modifiedFiles: [],
                inspectedFiles: [],
                symbols: [],
                commands: [],
                constraints: verifiedConstraints,
            },
        ],
        { drop: options.drop },
    )
    const cleanNarrative = stripRenderedArtifactsFooter(finalRawNarrative)
    const footer = renderArtifactsFooter(finalArtifacts)
    const combinedBody = footer
        ? cleanNarrative
            ? `${cleanNarrative}\n\n${footer}`
            : footer
        : cleanNarrative

    return {
        finalSummary: combinedBody,
        artifacts: isEmptyBlockArtifacts(finalArtifacts) ? undefined : finalArtifacts,
    }
}

function createConcurrencyLimiter(
    limit: number,
): <T>(fn: () => Promise<T>, laneKey?: number) => Promise<T> {
    const capacity = Math.max(1, limit)
    let active = 0
    let lastLaneIndex = -1
    const laneIndices = new Map<number, number>()
    const lanes: Array<{ waiting: Array<() => void>; head: number }> = []
    return async <T>(fn: () => Promise<T>, laneKey = 0): Promise<T> => {
        let laneIndex = laneIndices.get(laneKey)
        if (laneIndex === undefined) {
            laneIndex = lanes.length
            laneIndices.set(laneKey, laneIndex)
            lanes.push({ waiting: [], head: 0 })
        }
        await new Promise<void>((resolve) => {
            if (active < capacity) {
                active++
                lastLaneIndex = laneIndex
                resolve()
            } else {
                lanes[laneIndex].waiting.push(resolve)
            }
        })
        try {
            return await fn()
        } finally {
            // Transfer the slot to the next nonempty lane without changing active.
            let next: (() => void) | undefined
            for (let offset = 1; offset <= lanes.length; offset++) {
                const index = (lastLaneIndex + offset) % lanes.length
                const lane = lanes[index]!
                if (lane.head >= lane.waiting.length) continue
                next = lane.waiting[lane.head++]
                if (lane.head === lane.waiting.length) {
                    lane.waiting = []
                    lane.head = 0
                }
                lastLaneIndex = index
                break
            }
            if (next) next()
            else active--
        }
    }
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

function describeDryRun(plans: MergedRangePlan[], keep: string, drop?: string): string {
    const totalMessages = plans.reduce((sum, p) => sum + p.messageCount, 0)
    const totalTokens = plans.reduce((sum, p) => sum + p.beforeTokens, 0)
    return [
        "DCP delegated compress preview (dry-run)",
        `Keep hint: "${keep}"`,
        ...(drop ? [`Drop hint: "${drop}"`] : []),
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
            `Out-of-band conversation compression (primary only). Permission: ${ctx.config.delegatedCompress?.permission ?? "ask"}. ` +
            `Args: (1) "topics [--llm|--local]" — list compressible rows (excl. recent ${minOlderThan} turn(s)) for --rows; ` +
            `(2) "--rows 1,3,5-6 --keep \\"<preserve>\\" [--drop \\"<omit>\\"] [--dry-run]" — summarize listed rows (new tail turns do not invalidate older rows; fails if a selected row changed; skip rows needed verbatim); ` +
            `(3) "--blocks b1-b10,b12 --keep \\"<preserve>\\" [--drop \\"<omit>\\"] [--dry-run]" — consolidate active bN blocks (combinable with --rows or --older-than); ` +
            `(4) "--older-than N --keep \\"<preserve>\\" [--drop \\"<omit>\\"] [--dry-run]" (N >= 1). ` +
            `--keep is mandatory. Parallel safety: emit dcp_compress and dcp_prune in the same assistant response, never dcp_prune in an earlier turn before dcp_compress.`,
        args: { args: tool.schema.string() },
        async execute({ args }, toolCtx) {
            const callStartedAt = Date.now()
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

            // Install before any await so a sibling prune can wait for the frozen selection.
            const barrierState =
                parsed.mode !== "topics" && !parsed.dryRun
                    ? ctx.stateStore.get(toolCtx.sessionID)
                    : undefined
            let releaseInit = () => {}
            let flight: NonNullable<SessionState["inFlightCompress"]> | undefined
            if (barrierState) {
                if (barrierState.inFlightCompress) {
                    throw new Error("A delegated compress approval is already pending")
                }
                const initPromise = new Promise<void>((resolve) => {
                    releaseInit = resolve
                })
                flight = { initPromise, messageIds: new Set(), toolIds: new Set() }
                barrierState.inFlightCompress = flight
            }
            try {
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
                )
                if (!state || state.sessionId !== toolCtx.sessionID || state.isSubAgent) {
                    throw new Error("Session unavailable or subagent delegated compression disabled")
                }
                if (flight && state.inFlightCompress !== flight) {
                    throw new Error("Delegated compress proposal invalidated")
                }
                const preCompressPruneSnapshot = {
                    tools: new Set(state.prune.tools.keys()),
                    toolArguments: new Set(state.prune.toolArguments.keys()),
                    reasoning: new Set(state.prune.reasoning.keys()),
                }

                const pattern = `compress:${randomUUID()}`
                const permitted = async () => {
                    const response = await ctx.client.session.get({ path: { id: toolCtx.sessionID } })
                    if (!response.data || response.error) {
                        throw new Error("Session permissions unavailable")
                    }
                    const action = resolveDelegatedCompressHostPermission(
                        ctx.hostPermissions,
                        resolveSessionAgent(messages, toolCtx.agent),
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

                if (parsed.mode === "topics") {
                    const { topics: localTopics, allTurns } = buildLocalTopics(state, messages, {
                        excludeRecentTurns: protectRecentTurns,
                        unscaledTokens: true,
                    })
                    let topics = localTopics
                    let fallbackReason: string | undefined
                    const useLlm = parsed.llm ?? Boolean(ctx.config.delegatedCompress.llmTopics ?? true)
                    if (
                        useLlm &&
                        allTurns.length > 0
                    ) {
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

                    const listing = buildListingFromTopics(state, messages, topics, {
                        clusteredByLlm: useLlm && !fallbackReason,
                    })
                    state.delegatedCompressListing = listing
                    await saveSessionState(state, ctx.logger)

                    if (listing.rows.length === 0) {
                        return `No compressible topics available (recent ${protectRecentTurns} turn(s) are protected).`
                    }

                    const lines = [
                        `DCP compressible topics (${listing.rows.length} row(s), recent ${protectRecentTurns} turn(s) protected):`,
                        ...(fallbackReason ? [`Note: ${ stripInjectedRefs(fallbackReason) }`] : []),
                        ...listing.rows.map(formatTopicRowLine),
                        `Select rows with: dcp_compress({ args: "--rows <1,3,5-6> --keep \\"<what to preserve>\\" [--drop \\"<what to omit>\\"]" })`,
                    ]
                    return lines.join("\n")
                }

                const searchContext = buildSearchContext(state, messages)
                const humanTurn = findLastRealHumanTurnRange(messages)
                const activeUserIndex = findActiveTurnStartIndex(messages)
                let candidateUnits: CandidateUnit[] = []
                let blockPlans: MergedRangePlan[] = []
                let rangePlans: MergedRangePlan[] = []

                if (parsed.mode === "blocks") {
                    blockPlans = buildBlockConsolidationPlans(
                        parsed.blockIds,
                        searchContext,
                        state,
                    )
                } else {
                    if (parsed.blockIds && parsed.blockIds.length > 0) {
                        blockPlans = buildBlockConsolidationPlans(
                            parsed.blockIds,
                            searchContext,
                            state,
                        )
                    }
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

                    const isRowCompressibleNow = (
                        candidateRow: DelegatedCompressListingRow,
                    ): boolean => {
                        const sIdx = searchContext.rawIndexById.get(candidateRow.startMessageId)
                        const eIdx = searchContext.rawIndexById.get(candidateRow.endMessageId)
                        if (sIdx === undefined || eIdx === undefined) return false
                        if (
                            humanTurn !== null &&
                            sIdx <= humanTurn.endIndex &&
                            eIdx >= humanTurn.startIndex
                        ) {
                            return false
                        }
                        if (activeUserIndex >= 0 && eIdx >= activeUserIndex) {
                            return false
                        }
                        return true
                    }

                    const suggestRowsWithout = (
                        offendingRowNum: number,
                        waitSuffix = "",
                    ): string => {
                        const remainingSelected = parsed.rows.filter((r) => {
                            if (r === offendingRowNum) return false
                            const item = listing.rows[r - 1]
                            return Boolean(item && isRowCompressibleNow(item))
                        })
                        if (remainingSelected.length > 0) {
                            return `retry with --rows ${formatCompactRowSpec(remainingSelected)} (excluding row #${offendingRowNum})${waitSuffix}.`
                        }
                        const eligibleListingRows = listing.rows
                            .filter(
                                (item) =>
                                    item.row !== offendingRowNum && isRowCompressibleNow(item),
                            )
                            .map((item) => item.row)
                        if (eligibleListingRows.length > 0) {
                            return `use --rows ${formatCompactRowSpec(eligibleListingRows)} (excluding row #${offendingRowNum})${waitSuffix}.`
                        }
                        return `exclude row #${offendingRowNum}${waitSuffix || " (no other rows in the current listing are compressible yet)"}.`
                    }

                    candidateUnits = selectedRows.map((row) => {
                        const startRawIndex = searchContext.rawIndexById.get(row.startMessageId)
                        const endRawIndex = searchContext.rawIndexById.get(row.endMessageId)
                        if (startRawIndex === undefined || endRawIndex === undefined) {
                            throw new Error(
                                `Row #${row.row} boundaries are no longer available; re-run topics.`,
                            )
                        }
                        if (
                            humanTurn !== null &&
                            startRawIndex <= humanTurn.endIndex &&
                            endRawIndex >= humanTurn.startIndex
                        ) {
                            throw new Error(
                                `Row #${row.row} overlaps the active human turn and cannot be compressed; ${suggestRowsWithout(row.row, " or wait for a new human prompt")}`,
                            )
                        }
                        if (activeUserIndex >= 0 && endRawIndex >= activeUserIndex) {
                            throw new Error(
                                `Row #${row.row} includes the active turn (turnsAgo === 0) and cannot be compressed; ${suggestRowsWithout(row.row)}`,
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
                            unitTokens: row.remainingTokens,
                        }
                    })
                } else {
                    const { allTurns } = buildLocalTopics(state, messages, {
                        excludeRecentTurns: Math.min(protectRecentTurns, parsed.olderThan),
                        unscaledTokens: true,
                    })
                    const matchingTurns = allTurns.filter((turn) => {
                        if (turn.turnsAgo < parsed.olderThan) return false
                        const startId = turn.messageIds[0]
                        const endId = turn.messageIds[turn.messageIds.length - 1]
                        const startRawIndex = startId
                            ? searchContext.rawIndexById.get(startId)
                            : undefined
                        const endRawIndex = endId
                            ? searchContext.rawIndexById.get(endId)
                            : undefined
                        if (startRawIndex === undefined || endRawIndex === undefined) {
                            return false
                        }
                        if (
                            humanTurn !== null &&
                            startRawIndex <= humanTurn.endIndex &&
                            endRawIndex >= humanTurn.startIndex
                        ) {
                            return false
                        }
                        if (activeUserIndex >= 0 && endRawIndex >= activeUserIndex) {
                            return false
                        }
                        return true
                    })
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
                            unitTokens: turn.remainingTokens,
                        }
                    })
                }

                    rangePlans = buildMergedRangePlans(
                        parsed.mode,
                        candidateUnits,
                        searchContext,
                        state,
                        {
                            clusteredByLlm: state.delegatedCompressListing?.clusteredByLlm,
                            humanTurn,
                        },
                    )
                }
                if (blockPlans.length > 0 && rangePlans.length > 0) {
                    const blockMsgIds = new Set<string>()
                    const blockConsumedIds = new Set<number>()
                    for (const bp of blockPlans) {
                        for (const id of bp.selection.messageIds) blockMsgIds.add(id)
                        for (const bid of bp.consolidatedBlockIds ?? []) blockConsumedIds.add(bid)
                    }
                    for (const rp of rangePlans) {
                        const overlappingBlock = rp.selection.requiredBlockIds.find((bid) =>
                            blockConsumedIds.has(bid),
                        )
                        if (overlappingBlock !== undefined) {
                            throw new Error(
                                `Cannot combine --blocks ${formatBlockRef(overlappingBlock)} with ${rp.label}: range already includes ${formatBlockRef(overlappingBlock)}.`,
                            )
                        }
                        const overlappingMsg = rp.selection.messageIds.find((id) =>
                            blockMsgIds.has(id),
                        )
                        if (overlappingMsg !== undefined) {
                            throw new Error(
                                `Cannot combine --blocks with ${rp.label}: selected messages overlap an already-compressed block.`,
                            )
                        }
                    }
                }
                const mergedPlans = [...blockPlans, ...rangePlans].sort(
                    (a, b) => a.startReference.rawIndex - b.startReference.rawIndex,
                )
                if (mergedPlans.length === 0) {
                    throw new Error("No eligible ranges resolved for delegated compression.")
                }

                if (flight) {
                    for (const plan of mergedPlans) {
                        for (const id of plan.selection.messageIds) flight.messageIds.add(id)
                        for (const id of plan.selection.toolIds) flight.toolIds.add(id)
                    }
                    for (const message of messages) {
                        if (!flight.messageIds.has(message.info.id)) continue
                        for (const part of message.parts ?? []) {
                            if (isPeerMessageEnvelopePart(part)) flight.toolIds.add(part.id)
                        }
                    }
                    releaseInit()
                }

                if (parsed.dryRun) {
                    return describeDryRun(mergedPlans, parsed.keep, parsed.drop)
                }

                if (state.delegatedCompressEpisode?.pending) {
                    throw new Error("A delegated compress approval is already pending")
                }

                const params = getCurrentParams(state, messages, ctx.logger)
                const resolvedModel = parseConfiguredModel(ctx.config.delegatedCompress.model, params)
                if (!resolvedModel) {
                    throw new Error(
                        "No model configured (delegatedCompress.model) or detected on session for delegated compression.",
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
                                ...(parsed.drop ? { drop: parsed.drop } : {}),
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

                    const workingDirectory = toolCtx.worktree || toolCtx.directory
                    const concurrency = Math.max(1, ctx.config.delegatedCompress.concurrency || 3)
                    const runLimited = createConcurrencyLimiter(concurrency)
                    const sideResults = await mapWithConcurrency(
                        mergedPlans,
                        mergedPlans.length,
                        async (plan, planIndex) =>
                            summarizeMergedRange({
                                plan,
                                planIndex,
                                searchContext,
                                state,
                                config: ctx.config,
                                client: ctx.client,
                                sessionID: toolCtx.sessionID,
                                resolvedModel,
                                keep: parsed.keep,
                                drop: parsed.drop,
                                workingDirectory,
                                abortSignal: toolCtx.abort,
                                runLimited,
                                pruneSnapshot: preCompressPruneSnapshot,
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
                    const currentSearchContext = buildSearchContext(state, currentMessages)

                    const preparedSuccesses: Array<{
                        plan: MergedRangePlan
                        selection: SelectionResolution
                        anchorMessageId: string
                        startRef: string
                        endRef: string
                        finalSummary: string
                        artifacts?: BlockArtifacts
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

                        if (plan.isBlockConsolidation) {
                            let blockFreezeMismatch = false
                            for (const [blockId, expectedHash] of (
                                plan.frozenBlockHashes ?? new Map()
                            ).entries()) {
                                const currentBlock = state.prune.messages.blocksById.get(blockId)
                                if (
                                    !currentBlock ||
                                    !currentBlock.active ||
                                    !state.prune.messages.activeBlockIds.has(blockId) ||
                                    computeBlockConsolidationHash(currentBlock) !== expectedHash
                                ) {
                                    blockFreezeMismatch = true
                                    break
                                }
                            }
                            if (
                                blockFreezeMismatch ||
                                !currentSearchContext.rawIndexById.has(plan.anchorMessageId)
                            ) {
                                failureReports.push(
                                    `${plan.label} → skipped (stale: block(s) changed during summarization)`,
                                )
                                continue
                            }
                            preparedSuccesses.push({
                                plan,
                                selection: plan.selection,
                                anchorMessageId: plan.anchorMessageId,
                                startRef: plan.startRef,
                                endRef: plan.endRef,
                                finalSummary: outcome.value.finalSummary,
                                artifacts: outcome.value.artifacts,
                                consumedBlockIds: [...(plan.consolidatedBlockIds ?? [])],
                            })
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

                        const finalSummary = outcome.value.finalSummary
                        const artifacts = outcome.value.artifacts
                        const consumedBlockIds = Array.from(new Set(selection.requiredBlockIds))

                        preparedSuccesses.push({
                            plan,
                            selection,
                            anchorMessageId,
                            startRef,
                            endRef,
                            finalSummary,
                            artifacts,
                            consumedBlockIds,
                        })
                    }

                    const appliedLines: string[] = []
                    const createdBlockRefs: string[] = []
                    const notifications: CompressionNotificationEntry[] = []
                    let totalSavedTokens = 0

                    if (preparedSuccesses.length > 0) {
                        const runId = allocateRunId(state)
                        const compressMessageId = currentSearchContext.rawMessagesById.has(
                            toolCtx.messageID,
                        )
                            ? toolCtx.messageID
                            : (currentMessages.at(-1)?.info.id ?? toolCtx.messageID)
                        const batchTopic =
                            preparedSuccesses.length === 1
                                ? preparedSuccesses[0]!.plan.topic
                                : `Delegated Compress (${preparedSuccesses.length} ranges)`
                        const callDurationMs = Math.max(1, Date.now() - callStartedAt)

                        for (const item of preparedSuccesses) {
                            const blockId = allocateBlockId(state)
                            const storedSummary = wrapCompressedSummary(
                                blockId,
                                item.finalSummary,
                                item.plan.topic,
                            )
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
                                    summaryTokens,
                                    ...(item.artifacts ? { artifacts: item.artifacts } : {}),
                                },
                                item.selection,
                                item.anchorMessageId,
                                blockId,
                                storedSummary,
                                item.consumedBlockIds,
                            )
                            const createdBlock = state.prune.messages.blocksById.get(blockId)
                            if (createdBlock) {
                                createdBlock.durationMs = callDurationMs
                            }

                            const beforeTokensDisplay = item.plan.isBlockConsolidation
                                ? item.plan.beforeTokens
                                : applied.compressedTokens
                            const saved = Math.max(0, beforeTokensDisplay - summaryTokens)
                            totalSavedTokens += saved
                            createdBlockRefs.push(`b${blockId}`)
                            appliedLines.push(
                                `${item.plan.label} → b${blockId}, ~${beforeTokensDisplay} → ~${summaryTokens} tokens`,
                            )
                            notifications.push({
                                blockId,
                                runId,
                                summary: item.finalSummary,
                                summaryTokens,
                            })
                        }

                        const supersededOpportunityIds = markSupersededOpportunityCalls(
                            state,
                            currentMessages,
                            toolCtx.messageID,
                        )
                        if (supersededOpportunityIds.length > 0) {
                            flushPruneTokenCounter(state)
                        }
                        for (const message of currentMessages) {
                            for (const part of message.parts ?? []) {
                                if (
                                    part.type === "tool" &&
                                    part.state?.status === "completed" &&
                                    typeof part.state.output === "string" &&
                                    part.state.output.includes(DCP_REMINDER_MARKER)
                                ) {
                                    state.prune.strippedReminderCallIds.add(part.callID)
                                }
                            }
                        }
                        if (failureReports.length === 0) {
                            state.delegatedCompressListing = undefined
                        }
                        state.delegatedCompressEpisode = {
                            compaction: state.lastCompaction,
                            awaitingReportAfter: reportedPrompt(state, currentMessages)?.key ?? "",
                        }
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
                        ...(createdBlockRefs.length > 0
                            ? [
                                  `Replacement block(s) (${createdBlockRefs.join(", ")}) are now active in-place earlier in your context under "[Compressed conversation section] (bN — <topic>)".`,
                              ]
                            : []),
                        ...(failureReports.length > 0 && state.delegatedCompressListing
                            ? [
                                  "Saved topics listing was preserved for uncommitted rows; you can retry failed row(s) directly with --rows without re-running topics.",
                              ]
                            : []),
                    ].join("\n")
                } finally {
                    if (state.delegatedCompressEpisode?.pending === pattern) {
                        state.delegatedCompressEpisode.pending = undefined
                    }
                }
            } finally {
                releaseInit()
                if (barrierState && barrierState.inFlightCompress === flight) {
                    barrierState.inFlightCompress = undefined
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
 * normalized file paths do not overlap the recent window (< staleTurns ago).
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
        unscaledTokens: false,
    })

    const recentFiles = new Set<string>()
    for (const turn of allUncompressedTurns) {
        if (turn.turnsAgo < staleTurns) {
            for (const f of turn.normalizedFiles) recentFiles.add(f)
        }
    }

    const candidates: StaleTopicCandidate[] = []
    let totalTokens = 0
    topics.forEach((topic, idx) => {
        if (topic.lastActiveTurnsAgo < staleTurns) return
        const hasFileOverlap = (topic.normalizedFiles ?? []).some((f) =>
            [...recentFiles].some((recent) => topicPathsOverlap(f, recent)),
        )
        if (hasFileOverlap) return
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
    const agent = resolveSessionAgent(messages)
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

    const anchor = findAnchorToolPart(state, messages, preferredCallId)
    if (!anchor) {
        return
    }

    episode.baseline = prompt.tokens
    episode.notifiedReportKey = prompt.key

    const rowsSpec = candidates.map((c) => c.row).join(",")
    const compressLine = `DCP delegated-compress opportunity: ${candidates.length} stale topic(s) (~${totalTokens} tokens, inactive >= ${n.staleTurns} turns). Run dcp_compress({ args: "topics" }) to inspect rows, then dcp_compress({ args: "--rows ${rowsSpec} --keep \\"<what to preserve>\\"" }) to summarize out-of-band.`

    appendReminderToToolPart(anchor, compressLine)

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
