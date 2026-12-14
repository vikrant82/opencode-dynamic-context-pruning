import { randomUUID } from "node:crypto"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import type { z } from "zod"
import type { PluginConfig } from "./config"
import {
    resolveDelegatedCompressHostPermission,
    resolveExplicitRecallPermission,
    resolvePruneHostPermission,
    type HostPermissionSnapshot,
} from "./host-permissions"
import type { Logger } from "./logger"
import { assignMessageRefs } from "./message-ids"
import {
    isIgnoredUserMessage,
    isPeerMessageEnvelopePart,
    resolveSessionAgent,
} from "./messages/query"
import { filterMessages } from "./messages/shape"
import { stripDcpToolReminders } from "./messages/utils"
import { isPatchToolName, isPeerDispatchToolName, isSubagentToolName } from "./protected-patterns"
import { checkSession, type CompressionBlock, type SessionState, type SessionStateStore, type WithParts } from "./state"

export const MAX_RECALL_OUTPUT_CHARS = 12_000
export const MAX_RECALL_LINE_CHARS = 1_000
export const RECALL_CONTEXT_LINES = 2
export const RECALL_MULTI_UNIT_CONTEXT_LINES = 1
export const MAX_MATCH_WINDOWS_PER_ITEM = 8
export const MAX_QUERY_LENGTH = 256
export const MIN_PREFIX_MATCH_LENGTH = 8

const BULKY_INPUT_THRESHOLD_CHARS = 300
const MAX_BREADCRUMB_TARGET_CHARS = 60
const MAX_TOPIC_DISPLAY_CHARS = 60
const MAX_MULTI_UNIT_ITEM_CHARS = 1_800
const MAX_MULTI_UNIT_REF_ITEM_CHARS = 1_000
const MAX_MANIFEST_ITEMS = 25
const MAX_MANIFEST_CHARS = 2_500
const DEFAULT_NEXT_SLICE_LINES = 80
const PATCH_FILE_HEADER_RE = /^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/m
const REFERENCE_DOC_PATH_RE =
    /(?:^|\/)(?:skills\/|\.config\/opencode\/|\.gemini\/config\/|\.agents\/skills\/|(?:SKILL|AGENTS|CLAUDE)\.md$)/i

export type NormalizedRecallRef =
    | { kind: "all" }
    | { kind: "pruned" }
    | { kind: "block"; blockId: string; blockNum: number }
    | { kind: "message"; messageRef: string }
    | { kind: "item"; id: string }

export type ParsedLineRange =
    | { kind: "tail"; count: number }
    | { kind: "span"; start: number; end: number }

export interface LineMatchResult {
    matched: boolean
    matchIndex: number
    matchLength: number
}

export interface CompiledRecallQuery {
    raw: string
    isRegex: boolean
    match(line: string): LineMatchResult
}

export interface RecallIndexItem {
    kind: "tool" | "peer"
    id: string
    messageId: string
    messageRef: string
    tool: string
    breadcrumb: string
    prunedOutput: boolean
    prunedArgs: boolean
    blockId?: number
    order: number
    part: any
}

export interface RecallBlockEntry {
    block: CompressionBlock
    blockRef: string
    messages: WithParts[]
    toolCount: number
    rawChars: number
    order: number
}

export interface RecallIndex {
    postCompactionMessages: WithParts[]
    messageById: Map<string, WithParts>
    messageOrderById: Map<string, number>
    activeBlocks: RecallBlockEntry[]
    allBlocksById: Map<number, CompressionBlock>
    compressedMessageIds: Set<string>
    standalonePrunedItems: RecallIndexItem[]
    allRecallableItemsById: Map<string, RecallIndexItem>
    liveUnprunedCallIds: Set<string>
}

interface NumberedLine {
    lineNo: number
    text: string
}

interface MatchWindow {
    startIdx: number
    endIdx: number
    matchesByIdx: Map<number, LineMatchResult>
}

interface RenderedItemBuffer {
    lines: string[]
    rawChars: number
    rangeNote?: string
}

const BREADCRUMB_KEYS = [
    "filePath",
    "path",
    "Path",
    "relative_path",
    "command",
    "CommandLine",
    "pattern",
    "name_path",
    "name_path_pattern",
    "qualified_name",
    "symbol",
    "query",
    "ref",
    "url",
    "task",
    "peer",
] as const

const BLOCK_REF_NORMALIZE_RE = /^[(\[#]*b([1-9]\d*)(?:[\s—\-:].*)?[)\]]*$/i
const MESSAGE_REF_NORMALIZE_RE = /^[\[(#]*m(\d{1,6})[\])]*$/i

/**
 * Normalize forgiving model-supplied `ref` values into a canonical recall target.
 * Accepts variants such as `"(b1 — Auth refactor)"`, `"B1"`, `"[m4]"`, `"pruned"`,
 * `"all"`, or raw tool/part IDs. Pure and side-effect-free.
 */
export function normalizeRecallRef(raw?: string): NormalizedRecallRef {
    const trimmed = typeof raw === "string" ? raw.trim() : ""
    if (!trimmed || trimmed.toLowerCase() === "all") {
        return { kind: "all" }
    }
    if (trimmed.toLowerCase() === "pruned") {
        return { kind: "pruned" }
    }
    const blockMatch = trimmed.match(BLOCK_REF_NORMALIZE_RE)
    if (blockMatch) {
        const blockNum = Number.parseInt(blockMatch[1]!, 10)
        if (Number.isSafeInteger(blockNum) && blockNum >= 1) {
            return { kind: "block", blockId: `b${blockNum}`, blockNum }
        }
    }
    const msgMatch = trimmed.match(MESSAGE_REF_NORMALIZE_RE)
    if (msgMatch) {
        const msgNum = Number.parseInt(msgMatch[1]!, 10)
        if (Number.isSafeInteger(msgNum) && msgNum >= 1) {
            return { kind: "message", messageRef: `m${String(msgNum).padStart(4, "0")}` }
        }
    }
    return { kind: "item", id: trimmed }
}

/**
 * Parse a 1-based line-range specification (`"start-end"`, `"start-"`, `"N"`, or `"tail:N"`).
 * Invalid specifications return `{ ok: false, error }` with non-throwing usage guidance.
 */
export function parseLineRange(
    raw?: string,
): { ok: true; range?: ParsedLineRange } | { ok: false; error: string } {
    if (raw === undefined || raw === null) {
        return { ok: true, range: undefined }
    }
    const trimmed = String(raw).trim()
    if (!trimmed) {
        return { ok: true, range: undefined }
    }

    const tailMatch = trimmed.match(/^tail:(\d+)$/i)
    if (tailMatch) {
        const count = Number.parseInt(tailMatch[1]!, 10)
        if (Number.isSafeInteger(count) && count >= 1) {
            return { ok: true, range: { kind: "tail", count } }
        }
    }

    const spanMatch = trimmed.match(/^(\d+)-(\d+)$/)
    if (spanMatch) {
        const start = Number.parseInt(spanMatch[1]!, 10)
        const end = Number.parseInt(spanMatch[2]!, 10)
        if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start) {
            return { ok: true, range: { kind: "span", start, end } }
        }
    }

    const openEndMatch = trimmed.match(/^(\d+)-$/)
    if (openEndMatch) {
        const start = Number.parseInt(openEndMatch[1]!, 10)
        if (Number.isSafeInteger(start) && start >= 1) {
            return { ok: true, range: { kind: "span", start, end: Infinity } }
        }
    }

    const singleMatch = trimmed.match(/^(\d+)$/)
    if (singleMatch) {
        const line = Number.parseInt(singleMatch[1]!, 10)
        if (Number.isSafeInteger(line) && line >= 1) {
            return { ok: true, range: { kind: "span", start: line, end: line } }
        }
    }

    return {
        ok: false,
        error: `Invalid lines format "${trimmed}". Use "1-80", "80-", "42", or "tail:40".`,
    }
}

/**
 * Detect nested or overlapping repeating quantifiers (e.g. `(a+)+`, `(\w+)*`, `(a|aa)+`)
 * that can trigger catastrophic backtracking on long log lines.
 */
function hasUnsafeQuantifierNesting(pattern: string): boolean {
    interface GroupFrame {
        hasQuantifier: boolean
        hasAlternation: boolean
        startIdx: number
    }

    const stack: GroupFrame[] = []
    let inCharClass = false

    const readRepeatingQuantifier = (
        startIdx: number,
    ): { isRepeating: boolean; isQuantifier: boolean; nextIdx: number } => {
        if (startIdx >= pattern.length) {
            return { isRepeating: false, isQuantifier: false, nextIdx: startIdx }
        }
        const ch = pattern[startIdx]!
        if (ch === "+" || ch === "*") {
            const lazy = pattern[startIdx + 1] === "?" ? 1 : 0
            return { isRepeating: true, isQuantifier: true, nextIdx: startIdx + 1 + lazy }
        }
        if (ch === "?") {
            const lazy = pattern[startIdx + 1] === "?" ? 1 : 0
            return { isRepeating: false, isQuantifier: true, nextIdx: startIdx + 1 + lazy }
        }
        if (ch === "{") {
            const braceMatch = pattern.slice(startIdx).match(/^\{(\d+)(?:,(\d*))?\}\??/)
            if (braceMatch) {
                const min = Number.parseInt(braceMatch[1]!, 10)
                const hasComma = braceMatch[0].includes(",")
                const max = braceMatch[2] ? Number.parseInt(braceMatch[2], 10) : Infinity
                const isRepeating = hasComma ? max > 1 : min > 1
                return {
                    isRepeating,
                    isQuantifier: true,
                    nextIdx: startIdx + braceMatch[0].length,
                }
            }
        }
        return { isRepeating: false, isQuantifier: false, nextIdx: startIdx }
    }

    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i]!
        if (ch === "\\") {
            i++
            continue
        }
        if (inCharClass) {
            if (ch === "]") {
                inCharClass = false
            }
            continue
        }
        if (ch === "[") {
            inCharClass = true
            continue
        }
        if (ch === "(") {
            stack.push({ hasQuantifier: false, hasAlternation: false, startIdx: i })
            continue
        }
        if (ch === "|") {
            const top = stack[stack.length - 1]
            if (top) {
                top.hasAlternation = true
            }
            continue
        }
        if (ch === ")") {
            const frame = stack.pop()
            if (!frame) continue
            const quant = readRepeatingQuantifier(i + 1)
            if (quant.isRepeating) {
                if (frame.hasQuantifier || frame.hasAlternation) {
                    return true
                }
            }
            const parent = stack[stack.length - 1]
            if (parent) {
                if (frame.hasQuantifier || quant.isRepeating) {
                    parent.hasQuantifier = true
                }
                if (frame.hasAlternation) {
                    parent.hasAlternation = true
                }
            }
            if (quant.isQuantifier) {
                i = quant.nextIdx - 1
            }
            continue
        }
        if (ch === "+" || ch === "*" || ch === "{") {
            const quant = readRepeatingQuantifier(i)
            if (quant.isRepeating) {
                const top = stack[stack.length - 1]
                if (top) {
                    top.hasQuantifier = true
                }
                // Guard against stacked quantifiers on the same atom (e.g. a{1,5}+)
                const chained = readRepeatingQuantifier(quant.nextIdx)
                if (chained.isRepeating) {
                    return true
                }
            }
            if (quant.isQuantifier) {
                i = quant.nextIdx - 1
            }
        }
    }

    return false
}

/**
 * Compile a plain substring or `/pattern/flags` query safely for per-line matching.
 * Enforces `MAX_QUERY_LENGTH`, allowed flags (`i`, `m`, `s`; default `i`), and a static
 * nested-quantifier ReDoS guard. Returns non-throwing guidance on invalid input.
 */
export function compileRecallQuery(
    raw?: string,
): { ok: true; matcher?: CompiledRecallQuery } | { ok: false; error: string } {
    if (raw === undefined || raw === null) {
        return { ok: true, matcher: undefined }
    }
    const trimmed = String(raw).trim()
    if (!trimmed) {
        return { ok: true, matcher: undefined }
    }
    if (trimmed.length > MAX_QUERY_LENGTH) {
        return {
            ok: false,
            error: `Query exceeds maximum length (${trimmed.length}/${MAX_QUERY_LENGTH} chars). Use a shorter plain substring or simpler regex.`,
        }
    }

    if (/^\/\/[a-z]*$/i.test(trimmed)) {
        return {
            ok: false,
            error: "Empty regex pattern. Pass a non-empty plain substring or /pattern/i.",
        }
    }

    const regexMatch = trimmed.match(/^\/((?:[^/\\]|\\.)+)\/([a-z]*)$/s)
    if (regexMatch) {
        const pattern = regexMatch[1]!
        const rawFlags = regexMatch[2]!
        if (/[^ims]/.test(rawFlags)) {
            return {
                ok: false,
                error: `Unsupported regex flags "${rawFlags}". Use only i, m, or s (default: i), or pass a plain substring query.`,
            }
        }
        if (hasUnsafeQuantifierNesting(pattern)) {
            return {
                ok: false,
                error: `Unsafe regex pattern "${trimmed}" (nested or quantified alternation may backtrack excessively). Use a plain substring or simpler regex.`,
            }
        }
        const flags = rawFlags.length > 0 ? [...new Set(rawFlags)].join("") : "i"
        let compiled: RegExp
        try {
            compiled = new RegExp(pattern, flags)
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            return {
                ok: false,
                error: `Invalid regex "${trimmed}" (${msg}). Use a plain substring or fix the regex syntax.`,
            }
        }
        return {
            ok: true,
            matcher: {
                raw: trimmed,
                isRegex: true,
                match(line: string): LineMatchResult {
                    const m = compiled.exec(line)
                    if (!m) {
                        return { matched: false, matchIndex: -1, matchLength: 0 }
                    }
                    return { matched: true, matchIndex: m.index, matchLength: m[0].length }
                },
            },
        }
    }

    const needleLower = trimmed.toLowerCase()
    return {
        ok: true,
        matcher: {
            raw: trimmed,
            isRegex: false,
            match(line: string): LineMatchResult {
                const idx = line.toLowerCase().indexOf(needleLower)
                if (idx < 0) {
                    return { matched: false, matchIndex: -1, matchLength: 0 }
                }
                return { matched: true, matchIndex: idx, matchLength: needleLower.length }
            },
        },
    }
}

function isPreCompactionMessage(state: SessionState, msg: WithParts): boolean {
    const created = msg?.info?.time?.created
    return typeof created === "number" && created < state.lastCompaction
}

function collapseSingleLine(text: string, maxChars: number): string {
    const collapsed = text.replace(/\s+/g, " ").trim()
    if (collapsed.length <= maxChars) return collapsed
    return `${collapsed.slice(0, Math.max(0, maxChars - 3)).replace(/[\s.]+$/, "")}...`
}

function formatToolBreadcrumb(toolName: string, input: unknown): string {
    if (input && typeof input === "object" && !Array.isArray(input)) {
        const record = input as Record<string, unknown>
        if (isPatchToolName(toolName)) {
            const patchStr =
                typeof record.patchText === "string"
                    ? record.patchText
                    : typeof record.patch === "string"
                      ? record.patch
                      : ""
            const headerMatch = patchStr.match(PATCH_FILE_HEADER_RE)
            if (headerMatch?.[1]?.trim()) {
                return `${toolName}(${collapseSingleLine(headerMatch[1], MAX_BREADCRUMB_TARGET_CHARS)})`
            }
        }
        for (const key of BREADCRUMB_KEYS) {
            const val = record[key]
            if (typeof val === "string" && val.trim().length > 0) {
                return `${toolName}(${collapseSingleLine(val, MAX_BREADCRUMB_TARGET_CHARS)})`
            }
        }
        for (const val of Object.values(record)) {
            if (typeof val === "string" && val.trim().length > 0) {
                return `${toolName}(${collapseSingleLine(val, MAX_BREADCRUMB_TARGET_CHARS)})`
            }
        }
    }
    return `${toolName}()`
}

function formatPeerBreadcrumb(rawText: string): string {
    const clean = stripDcpToolReminders(rawText)
    const firstLine =
        clean
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line.length > 0) ?? ""
    return firstLine
        ? `peer_message(${collapseSingleLine(firstLine, MAX_BREADCRUMB_TARGET_CHARS)})`
        : "peer_message()"
}

function serializeRawToolInput(toolName: string, input: unknown): string {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
        return input === undefined ? "" : String(input)
    }
    const record = input as Record<string, unknown>
    if (isPatchToolName(toolName)) {
        if (typeof record.patchText === "string") return record.patchText
        if (typeof record.patch === "string") return record.patch
    }
    if (toolName === "write" && typeof record.content === "string") {
        return record.content
    }
    if (
        toolName === "edit" &&
        (typeof record.oldString === "string" || typeof record.newString === "string")
    ) {
        const sections: string[] = []
        if (typeof record.oldString === "string") {
            sections.push(`--- oldString ---\n${record.oldString}`)
        }
        if (typeof record.newString === "string") {
            sections.push(`+++ newString +++\n${record.newString}`)
        }
        return sections.join("\n")
    }
    if (isPeerDispatchToolName(toolName) && typeof record.message === "string") {
        return record.message
    }
    try {
        return JSON.stringify(input, null, 2)
    } catch {
        return String(input)
    }
}

function extractCleanToolOutput(part: ToolPart): string {
    const toolState = part.state as any
    if (!toolState || typeof toolState !== "object") return ""
    if (toolState.status === "error") {
        const rawErr =
            typeof toolState.error === "string"
                ? toolState.error
                : typeof toolState.output === "string"
                  ? toolState.output
                  : ""
        return stripDcpToolReminders(rawErr)
    }
    if (typeof toolState.output === "string") {
        return stripDcpToolReminders(toolState.output)
    }
    return ""
}

function renderItemBuffer(item: RecallIndexItem): RenderedItemBuffer {
    if (item.kind === "peer") {
        const clean = stripDcpToolReminders(String(item.part?.text ?? ""))
        const text = clean.length > 0 ? clean : "(empty message)"
        return {
            lines: text.split(/\r?\n/),
            rawChars: text.length,
        }
    }

    const part = item.part as ToolPart
    const cleanOutput = extractCleanToolOutput(part)
    const rawInput = serializeRawToolInput(part.tool, (part.state as any)?.input)
    const includeInput =
        item.prunedArgs ||
        (item.blockId !== undefined &&
            (rawInput.length > BULKY_INPUT_THRESHOLD_CHARS ||
                ((isPeerDispatchToolName(part.tool) || isSubagentToolName(part.tool)) &&
                    rawInput.length > 0)))

    if (!includeInput) {
        const text = cleanOutput.length > 0 ? cleanOutput : "(empty output)"
        return {
            lines: text.split(/\r?\n/),
            rawChars: text.length,
        }
    }

    const inputText = rawInput.length > 0 ? rawInput : "(empty input)"
    const outputText = cleanOutput.length > 0 ? cleanOutput : "(empty output)"
    const inputLines = inputText.split(/\r?\n/)
    const outputLines = outputText.split(/\r?\n/)

    const lines = ["### INPUT", ...inputLines, "### OUTPUT", ...outputLines]
    const inputEnd = 1 + inputLines.length
    const outputStart = inputEnd + 1
    const total = lines.length
    return {
        lines,
        rawChars: lines.join("\n").length,
        rangeNote: `[input: L1-L${inputEnd}, output: L${outputStart}-L${total}]`,
    }
}

function findActiveAncestorBlockId(
    blocksById: Map<number, CompressionBlock>,
    blockId: number,
): number | undefined {
    const start = blocksById.get(blockId)
    if (!start || start.active) return undefined

    const queue: number[] = []
    const visited = new Set<number>([blockId])

    const enqueue = (candidateId?: number) => {
        if (
            typeof candidateId === "number" &&
            Number.isInteger(candidateId) &&
            !visited.has(candidateId)
        ) {
            visited.add(candidateId)
            queue.push(candidateId)
        }
    }

    const enqueueParents = (block: CompressionBlock) => {
        for (const parentId of block.parentBlockIds ?? []) {
            enqueue(parentId)
        }
        enqueue(block.deactivatedByBlockId)
        for (const candidate of blocksById.values()) {
            if (candidate.consumedBlockIds?.includes(block.blockId)) {
                enqueue(candidate.blockId)
            }
        }
    }

    enqueueParents(start)

    while (queue.length > 0) {
        const currentId = queue.shift()!
        const current = blocksById.get(currentId)
        if (!current) continue
        if (current.active) {
            return current.blockId
        }
        enqueueParents(current)
    }

    return undefined
}

function computeMessageRawChars(msg: WithParts): number {
    let total = 0
    for (const part of msg.parts ?? []) {
        if (!part) continue
        if (part.type === "text" && typeof part.text === "string" && !(part as any).ignored) {
            total += stripDcpToolReminders(part.text).length
        } else if (part.type === "tool") {
            total += extractCleanToolOutput(part as ToolPart).length
            total += serializeRawToolInput(part.tool, (part.state as any)?.input).length
        }
    }
    return total
}

/**
 * Build a strictly post-compaction, deduplicated recall index over untouched raw
 * session messages and DCP state without mutating `state` or `messages`.
 */
export function buildRecallIndex(state: SessionState, messages: WithParts[]): RecallIndex {
    const postCompactionMessages = messages.filter(
        (msg) =>
            Boolean(msg?.info?.id) &&
            !isIgnoredUserMessage(msg) &&
            !isPreCompactionMessage(state, msg),
    )

    const messageById = new Map<string, WithParts>()
    const messageOrderById = new Map<string, number>()
    for (let i = 0; i < postCompactionMessages.length; i++) {
        const msg = postCompactionMessages[i]!
        messageById.set(msg.info.id, msg)
        messageOrderById.set(msg.info.id, i)
    }

    const allBlocksById = state.prune.messages.blocksById
    const compressedMessageIds = new Set<string>()
    const activeBlockOwnerByMessageId = new Map<string, number>()
    const activeBlocks: RecallBlockEntry[] = []

    for (const block of allBlocksById.values()) {
        if (!block.active) continue
        const effectiveSet = new Set(block.effectiveMessageIds ?? [])
        const blockMessages = postCompactionMessages.filter((msg) => effectiveSet.has(msg.info.id))
        let order = Number.MAX_SAFE_INTEGER
        for (const msg of blockMessages) {
            const idx = messageOrderById.get(msg.info.id)
            if (idx !== undefined && idx < order) order = idx
            compressedMessageIds.add(msg.info.id)
            activeBlockOwnerByMessageId.set(msg.info.id, block.blockId)
        }
        if (order === Number.MAX_SAFE_INTEGER && block.anchorMessageId) {
            const anchorIdx = messageOrderById.get(block.anchorMessageId)
            if (anchorIdx !== undefined) order = anchorIdx
        }

        let toolCount = 0
        let rawChars = 0
        for (const msg of blockMessages) {
            rawChars += computeMessageRawChars(msg)
            for (const part of msg.parts ?? []) {
                if (part?.type === "tool" && part.callID) {
                    toolCount += 1
                }
            }
        }

        activeBlocks.push({
            block,
            blockRef: `b${block.blockId}`,
            messages: blockMessages,
            toolCount,
            rawChars,
            order,
        })
    }

    activeBlocks.sort((a, b) => a.order - b.order || a.block.blockId - b.block.blockId)

    const standalonePrunedItems: RecallIndexItem[] = []
    const allRecallableItemsById = new Map<string, RecallIndexItem>()
    const liveUnprunedCallIds = new Set<string>()

    let itemOrder = 0
    for (const msg of postCompactionMessages) {
        const msgId = msg.info.id
        const msgRef = state.messageIds.byRawId.get(msgId) ?? msgId
        const ownerBlockId = activeBlockOwnerByMessageId.get(msgId)
        const inActiveBlock = compressedMessageIds.has(msgId)

        for (const part of msg.parts ?? []) {
            if (!part) continue

            if (msg.info.role === "user" && part.type === "text" && typeof part.id === "string" && part.id) {
                const prunedPeer = state.prune.tools.has(part.id)
                const isPeer = isPeerMessageEnvelopePart(part)
                if (prunedPeer || (inActiveBlock && isPeer)) {
                    const item: RecallIndexItem = {
                        kind: "peer",
                        id: part.id,
                        messageId: msgId,
                        messageRef: msgRef,
                        tool: "peer_message",
                        breadcrumb: formatPeerBreadcrumb(String(part.text ?? "")),
                        prunedOutput: prunedPeer,
                        prunedArgs: false,
                        ...(ownerBlockId !== undefined ? { blockId: ownerBlockId } : {}),
                        order: itemOrder++,
                        part,
                    }
                    allRecallableItemsById.set(part.id, item)
                    if (!inActiveBlock && prunedPeer) {
                        standalonePrunedItems.push(item)
                    }
                }
                continue
            }

            if (part.type === "tool" && typeof part.callID === "string" && part.callID) {
                const callID = part.callID
                const prunedOutput = state.prune.tools.has(callID)
                const prunedArgs = state.prune.toolArguments.has(callID)
                const isRecallable = inActiveBlock || prunedOutput || prunedArgs

                if (isRecallable) {
                    const item: RecallIndexItem = {
                        kind: "tool",
                        id: callID,
                        messageId: msgId,
                        messageRef: msgRef,
                        tool: part.tool,
                        breadcrumb: formatToolBreadcrumb(part.tool, (part.state as any)?.input),
                        prunedOutput,
                        prunedArgs,
                        ...(ownerBlockId !== undefined ? { blockId: ownerBlockId } : {}),
                        order: itemOrder++,
                        part,
                    }
                    allRecallableItemsById.set(callID, item)
                    // Exclude prior pruned dcp_recall calls from overview/pruned/global search
                    // while keeping them directly recallable by explicit callID.
                    if (!inActiveBlock && (prunedOutput || prunedArgs) && part.tool !== "dcp_recall") {
                        standalonePrunedItems.push(item)
                    }
                } else {
                    liveUnprunedCallIds.add(callID)
                }
            }
        }
    }

    return {
        postCompactionMessages,
        messageById,
        messageOrderById,
        activeBlocks,
        allBlocksById,
        compressedMessageIds,
        standalonePrunedItems,
        allRecallableItemsById,
        liveUnprunedCallIds,
    }
}

function capDisplayLine(line: string, match?: LineMatchResult): string {
    if (line.length <= MAX_RECALL_LINE_CHARS) {
        return line
    }

    const suffix = ` [line truncated: ${line.length} chars]`
    if (match && match.matched && match.matchIndex >= 0) {
        const budget = Math.max(80, MAX_RECALL_LINE_CHARS - suffix.length - 6)
        const matchLen = Math.max(1, match.matchLength)
        const half = Math.floor(Math.max(0, budget - matchLen) / 2)
        let start = Math.max(0, match.matchIndex - half)
        if (start + budget > line.length) {
            start = Math.max(0, line.length - budget)
        }
        if (start > match.matchIndex) {
            start = match.matchIndex
        }
        const end = Math.min(line.length, start + budget)
        const prefixDots = start > 0 ? "..." : ""
        const trailDots = end < line.length ? "..." : ""
        return `${prefixDots}${line.slice(start, end)}${trailDots}${suffix}`
    }

    const headSuffix = `... [line truncated: ${line.length} chars]`
    const keep = Math.max(0, MAX_RECALL_LINE_CHARS - headSuffix.length)
    return `${line.slice(0, keep)}${headSuffix}`
}

function sliceNumberedLines(
    allLines: string[],
    range: ParsedLineRange | undefined,
    rawLinesArg?: string,
): { ok: true; entries: NumberedLine[] } | { ok: false; message: string } {
    const total = allLines.length
    if (!range) {
        return {
            ok: true,
            entries: allLines.map((text, idx) => ({ lineNo: idx + 1, text })),
        }
    }

    let start: number
    let end: number
    if (range.kind === "tail") {
        start = Math.max(1, total - range.count + 1)
        end = total
    } else {
        start = range.start
        end = Math.min(range.end, total)
    }

    if (total === 0 || start > total) {
        const suggestedEnd = Math.min(DEFAULT_NEXT_SLICE_LINES, Math.max(1, total))
        return {
            ok: false,
            message: `Requested line range "${rawLinesArg ?? ""}" is past end of content (${total} line(s)). Try lines="1-${suggestedEnd}" or lines="tail:40".`,
        }
    }

    const entries: NumberedLine[] = []
    for (let lineNo = start; lineNo <= end; lineNo++) {
        entries.push({ lineNo, text: allLines[lineNo - 1]! })
    }
    return { ok: true, entries }
}

function findMergedMatchWindows(
    entries: NumberedLine[],
    matcher: CompiledRecallQuery,
    contextLines = RECALL_CONTEXT_LINES,
): MatchWindow[] {
    const hits: Array<{ idx: number; match: LineMatchResult }> = []
    for (let i = 0; i < entries.length; i++) {
        const res = matcher.match(entries[i]!.text)
        if (res.matched) {
            hits.push({ idx: i, match: res })
        }
    }
    if (hits.length === 0) return []

    const windows: MatchWindow[] = []
    for (const hit of hits) {
        const startIdx = Math.max(0, hit.idx - contextLines)
        const endIdx = Math.min(entries.length - 1, hit.idx + contextLines)
        const prev = windows[windows.length - 1]
        if (prev && startIdx <= prev.endIdx + 1) {
            prev.endIdx = Math.max(prev.endIdx, endIdx)
            prev.matchesByIdx.set(hit.idx, hit.match)
        } else {
            windows.push({
                startIdx,
                endIdx,
                matchesByIdx: new Map([[hit.idx, hit.match]]),
            })
        }
    }
    return windows
}

function enforceHardCap(text: string): string {
    if (text.length <= MAX_RECALL_OUTPUT_CHARS) {
        return text
    }
    const suffix = "\n[truncated at 12,000 chars]"
    return `${text.slice(0, Math.max(0, MAX_RECALL_OUTPUT_CHARS - suffix.length))}${suffix}`
}

function renderBoundedLineList(options: {
    header: string
    entries: NumberedLine[]
    totalLines: number
    rawTotalChars: number
    refLabel?: string
    numberLines: boolean
    trailingHint?: string
    customTruncationFooter?: (shownCount: number, totalCount: number) => string
}): string {
    const {
        header,
        entries,
        totalLines,
        rawTotalChars,
        refLabel,
        numberLines,
        trailingHint,
        customTruncationFooter,
    } = options
    const outputLines: string[] = [header]
    let currentLen = header.length
    let shownBodyChars = 0
    let shownCount = 0
    let lastShownLineNo = 0
    let truncated = false

    // Worst-case continuation footer reservation so we never exceed MAX_RECALL_OUTPUT_CHARS.
    const nextCallPrefix = refLabel
        ? `dcp_recall({ ref: ${JSON.stringify(refLabel)}, lines: "`
        : `dcp_recall({ lines: "`
    const maxFooterReserve = customTruncationFooter
        ? customTruncationFooter(totalLines, totalLines).length + 16
        : `\n[truncated at L${totalLines}/L${totalLines} (${rawTotalChars}/${rawTotalChars} chars) — next: ${nextCallPrefix}${totalLines}-${totalLines + DEFAULT_NEXT_SLICE_LINES}") or pass query="..."]`
              .length + 16

    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!
        const capped = capDisplayLine(entry.text)
        const formatted = numberLines ? `L${entry.lineNo}: ${capped}` : capped
        const isLast = i === entries.length - 1
        // Never drop the final line of a non-truncated list just to reserve space for an optional hint.
        const reserve = isLast ? 0 : maxFooterReserve
        if (currentLen + 1 + formatted.length + reserve > MAX_RECALL_OUTPUT_CHARS) {
            truncated = true
            break
        }
        outputLines.push(formatted)
        currentLen += 1 + formatted.length
        shownBodyChars += entry.text.length + (shownBodyChars > 0 ? 1 : 0)
        shownCount += 1
        lastShownLineNo = entry.lineNo
    }

    if (truncated) {
        if (customTruncationFooter) {
            outputLines.push(customTruncationFooter(shownCount, totalLines))
        } else {
            const nextLine = lastShownLineNo > 0 ? lastShownLineNo + 1 : (entries[0]?.lineNo ?? 1)
            const nextEnd = Math.min(totalLines, nextLine + DEFAULT_NEXT_SLICE_LINES - 1)
            const nextCall = refLabel
                ? `dcp_recall({ ref: ${JSON.stringify(refLabel)}, lines: "${nextLine}-${nextEnd}" })`
                : `dcp_recall({ lines: "${nextLine}-${nextEnd}" })`
            const footer = `[truncated at L${lastShownLineNo}/L${totalLines} (${shownBodyChars}/${rawTotalChars} chars) — next: ${nextCall} or pass query="..."]`
            outputLines.push(footer)
        }
    } else if (trailingHint) {
        if (currentLen + 1 + trailingHint.length <= MAX_RECALL_OUTPUT_CHARS) {
            outputLines.push(trailingHint)
        }
    }

    return enforceHardCap(outputLines.join("\n"))
}

function renderSingleItemQueryResult(options: {
    header: string
    entries: NumberedLine[]
    matcher: CompiledRecallQuery
    refLabel: string
    rawQuery: string
}): string {
    const { header, entries, matcher, refLabel, rawQuery } = options
    const windows = findMergedMatchWindows(entries, matcher)
    if (windows.length === 0) {
        return enforceHardCap(
            `${header}\nNo matches for ${JSON.stringify(rawQuery)}. Call dcp_recall({ ref: ${JSON.stringify(refLabel)}, lines: "1-80" }) or lines="tail:40" to inspect directly.`,
        )
    }

    const buildWindowFooter = (omittedCount: number) =>
        `[truncated at 12,000 chars — ${omittedCount} more match window(s) in ${refLabel}; narrow query or pass lines="start-end"]`
    const partialLineFooter = `[truncated at 12,000 chars — remaining matches in ${refLabel} omitted; narrow query or pass lines="start-end"]`
    const footerReserve =
        Math.max(buildWindowFooter(windows.length).length, partialLineFooter.length) + 1

    const out: string[] = [header]
    let currentLen = header.length
    let omittedWindows = 0
    let partialWindowTruncated = false

    for (let w = 0; w < windows.length; w++) {
        const win = windows[w]!
        const chunkLines: string[] = []
        if (w > 0) chunkLines.push("---")
        for (let idx = win.startIdx; idx <= win.endIdx; idx++) {
            const entry = entries[idx]!
            const match = win.matchesByIdx.get(idx)
            chunkLines.push(`L${entry.lineNo}: ${capDisplayLine(entry.text, match)}`)
        }
        const chunkText = chunkLines.join("\n")
        const isLast = w === windows.length - 1
        const reserve = isLast ? 0 : footerReserve
        if (currentLen + 1 + chunkText.length + reserve <= MAX_RECALL_OUTPUT_CHARS) {
            out.push(chunkText)
            currentLen += 1 + chunkText.length
            continue
        }

        // Fall back to line-by-line fitting inside a dense window so concrete matches are returned.
        const fittedLines: string[] = []
        let lineBudgetLen = currentLen
        for (const line of chunkLines) {
            if (lineBudgetLen + 1 + line.length + footerReserve > MAX_RECALL_OUTPUT_CHARS) {
                break
            }
            fittedLines.push(line)
            lineBudgetLen += 1 + line.length
        }
        if (fittedLines.length > 0 && !(fittedLines.length === 1 && fittedLines[0] === "---")) {
            out.push(fittedLines.join("\n"))
            currentLen = lineBudgetLen
            partialWindowTruncated = true
            omittedWindows = windows.length - w - 1
        } else {
            omittedWindows = windows.length - w
        }
        break
    }

    if (omittedWindows > 0) {
        out.push(buildWindowFooter(omittedWindows))
    } else if (partialWindowTruncated) {
        out.push(partialLineFooter)
    }

    return enforceHardCap(out.join("\n"))
}

type SearchUnitTier = 1 | 2 | 3

interface SearchTargetUnit {
    ref: string
    label: string
    lines: string[]
    tier: SearchUnitTier
}

function classifyToolSearchTier(toolName: string, input: unknown): SearchUnitTier {
    if (isPeerDispatchToolName(toolName) || isSubagentToolName(toolName)) {
        return 1
    }
    if (toolName === "skill") {
        return 3
    }
    if ((toolName === "read" || toolName === "view_file") && input && typeof input === "object") {
        const record = input as Record<string, unknown>
        const targetPath =
            typeof record.filePath === "string"
                ? record.filePath
                : typeof record.path === "string"
                  ? record.path
                  : typeof record.file_path === "string"
                    ? record.file_path
                    : ""
        if (targetPath && REFERENCE_DOC_PATH_RE.test(targetPath)) {
            return 3
        }
    }
    return 2
}

function classifyIndexItemSearchTier(item: RecallIndexItem): SearchUnitTier {
    if (item.kind === "peer") return 1
    return classifyToolSearchTier(item.tool, item.part?.state?.input)
}

function buildMultiUnitSectionLines(
    unit: SearchTargetUnit,
    entries: NumberedLine[],
    windows: MatchWindow[],
    rawQuery: string,
    maxItemChars?: number,
): { lines: string[]; itemCapped: boolean } {
    const shownWindows = windows.slice(0, MAX_MATCH_WINDOWS_PER_ITEM)
    const extraWindows = windows.length - shownWindows.length
    const itemLines: string[] = []
    let itemChars = 0
    let itemCapped = false

    const moreHint = `[... more matches in ${unit.ref} — call dcp_recall({ ref: ${JSON.stringify(unit.ref)}, query: ${JSON.stringify(rawQuery)} })]`
    const hintReserve = moreHint.length + 1

    for (let w = 0; w < shownWindows.length; w++) {
        const win = shownWindows[w]!
        const wLines: string[] = []
        if (w > 0) wLines.push("---")
        for (let idx = win.startIdx; idx <= win.endIdx; idx++) {
            const entry = entries[idx]!
            const match = win.matchesByIdx.get(idx)
            wLines.push(`L${entry.lineNo}: ${capDisplayLine(entry.text, match)}`)
        }
        const wText = wLines.join("\n")
        if (
            maxItemChars === undefined ||
            itemChars + (itemLines.length > 0 ? 1 : 0) + wText.length + (w < shownWindows.length - 1 || extraWindows > 0 ? hintReserve : 0) <= maxItemChars
        ) {
            itemLines.push(...wLines)
            itemChars += (itemLines.length > wLines.length ? 1 : 0) + wText.length
            continue
        }

        // Fit line-by-line within per-item cap so dense windows still show concrete match lines.
        let added = 0
        for (const line of wLines) {
            const sep = itemLines.length > 0 ? 1 : 0
            if (itemChars + sep + line.length + hintReserve > maxItemChars) {
                break
            }
            if (added === 0 && line === "---") {
                continue
            }
            itemLines.push(line)
            itemChars += sep + line.length
            added++
        }
        itemCapped = true
        break
    }

    if (itemCapped) {
        itemLines.push(moreHint)
    } else if (extraWindows > 0) {
        itemLines.push(
            `[+${extraWindows} more matches in ${unit.ref} — call dcp_recall({ ref: ${JSON.stringify(unit.ref)}, query: ${JSON.stringify(rawQuery)} })]`,
        )
    }

    return { lines: itemLines, itemCapped }
}

function executeMultiUnitSearch(options: {
    header: string
    units: SearchTargetUnit[]
    matcher: CompiledRecallQuery
    range?: ParsedLineRange
    rawQuery: string
    emptyHint: string
}): string {
    const { header, units, matcher, range, rawQuery, emptyHint } = options

    const matchedUnits: Array<{
        unit: SearchTargetUnit
        entries: NumberedLine[]
        windows: MatchWindow[]
        hitCount: number
        origIndex: number
    }> = []

    for (let i = 0; i < units.length; i++) {
        const unit = units[i]!
        const sliced = sliceNumberedLines(unit.lines, range)
        if (!sliced.ok) continue
        const windows = findMergedMatchWindows(
            sliced.entries,
            matcher,
            RECALL_MULTI_UNIT_CONTEXT_LINES,
        )
        if (windows.length > 0) {
            const hitCount = windows.reduce((sum, w) => sum + w.matchesByIdx.size, 0)
            matchedUnits.push({ unit, entries: sliced.entries, windows, hitCount, origIndex: i })
        }
    }

    if (matchedUnits.length === 0) {
        return enforceHardCap(
            `No matches for ${JSON.stringify(rawQuery)} ${emptyHint}`,
        )
    }

    // Rank conversation/provenance (Tier 1) > workspace work/evidence (Tier 2) > skill/reference docs (Tier 3),
    // preserving chronological order within each tier.
    matchedUnits.sort((a, b) => a.unit.tier - b.unit.tier || a.origIndex - b.origIndex)

    const out: string[] = [
        `${header} (${matchedUnits.length} matching item(s)):`,
    ]
    let currentLen = out[0]!.length

    // Emit a compact Matches manifest at the top when >= 2 items match so omitted refs stay discoverable.
    if (matchedUnits.length >= 2) {
        const manifestLines: string[] = ["Matches:"]
        let manifestChars = manifestLines[0]!.length
        let listed = 0
        for (let i = 0; i < matchedUnits.length && listed < MAX_MANIFEST_ITEMS; i++) {
            const { unit, hitCount } = matchedUnits[i]!
            const hitWord = hitCount === 1 ? "hit" : "hits"
            const refTag = unit.tier === 3 ? " [ref]" : ""
            const line = `  ${i + 1}. ${unit.label} (${hitCount} ${hitWord})${refTag}`
            const moreReserve = i < matchedUnits.length - 1 ? 45 : 0
            if (listed > 0 && manifestChars + 1 + line.length + moreReserve > MAX_MANIFEST_CHARS) {
                break
            }
            manifestLines.push(line)
            manifestChars += 1 + line.length
            listed++
        }
        const hiddenInManifest = matchedUnits.length - listed
        if (hiddenInManifest > 0) {
            manifestLines.push(`  ... (+${hiddenInManifest} more matching item(s))`)
        }
        const manifestText = manifestLines.join("\n")
        out.push(manifestText)
        currentLen += 1 + manifestText.length
    }

    const buildGlobalFooter = (omittedFull: number, partialRef?: string) => {
        if (partialRef && omittedFull > 0) {
            return `[truncated at 12,000 chars — ${partialRef} cut short and ${omittedFull} more matching item(s) omitted; narrow query or pass a specific ref]`
        }
        if (omittedFull > 0) {
            return `[truncated at 12,000 chars — ${omittedFull} more matching item(s) omitted; narrow query or pass a specific ref]`
        }
        return `[truncated at 12,000 chars — remaining matches in ${partialRef ?? "item"} omitted; narrow query or pass ref=${JSON.stringify(partialRef ?? "")}]`
    }

    const longestRef = matchedUnits.reduce(
        (max, m) => (m.unit.ref.length > max.length ? m.unit.ref : max),
        "",
    )
    const globalFooterReserve =
        Math.max(
            buildGlobalFooter(matchedUnits.length, longestRef).length,
            buildGlobalFooter(0, longestRef).length,
        ) + 1

    // Check if uncapped full sections already fit; only apply per-item char caps when multi-item output overflows.
    const uncappedSections = matchedUnits.map(({ unit, entries, windows }) => {
        const itemHeader = `\n## ${unit.label}`
        const { lines } = buildMultiUnitSectionLines(unit, entries, windows, rawQuery)
        return `${itemHeader}\n${lines.join("\n")}`
    })
    const totalUncappedLen =
        currentLen + uncappedSections.reduce((sum, sec) => sum + 1 + sec.length, 0)
    const applyPerItemCap =
        matchedUnits.length >= 2 && totalUncappedLen > MAX_RECALL_OUTPUT_CHARS

    let omittedFullCount = 0
    let partialRef: string | undefined

    for (let uIdx = 0; uIdx < matchedUnits.length; uIdx++) {
        const { unit, entries, windows } = matchedUnits[uIdx]!
        const itemHeader = `\n## ${unit.label}`
        const perItemBudget = applyPerItemCap
            ? unit.tier === 3
                ? MAX_MULTI_UNIT_REF_ITEM_CHARS
                : MAX_MULTI_UNIT_ITEM_CHARS
            : undefined
        const built = applyPerItemCap
            ? buildMultiUnitSectionLines(unit, entries, windows, rawQuery, perItemBudget)
            : { lines: [], itemCapped: false }
        const fullSection = applyPerItemCap
            ? `${itemHeader}\n${built.lines.join("\n")}`
            : uncappedSections[uIdx]!
        const isLastUnit = uIdx === matchedUnits.length - 1
        const reserve = isLastUnit ? 0 : globalFooterReserve

        if (currentLen + 1 + fullSection.length + reserve <= MAX_RECALL_OUTPUT_CHARS) {
            out.push(fullSection)
            currentLen += 1 + fullSection.length
            continue
        }

        // Try fitting whole windows first, then fall back to line-by-line fitting inside a dense window.
        const shownWindows = windows.slice(0, MAX_MATCH_WINDOWS_PER_ITEM)
        const partialLines: string[] = []
        let partialLen = currentLen + 1 + itemHeader.length
        let fittedWindows = 0
        let fittedPartialLines = false
        for (let w = 0; w < shownWindows.length; w++) {
            const win = shownWindows[w]!
            const wLines: string[] = []
            if (w > 0) wLines.push("---")
            for (let idx = win.startIdx; idx <= win.endIdx; idx++) {
                const entry = entries[idx]!
                const match = win.matchesByIdx.get(idx)
                wLines.push(`L${entry.lineNo}: ${capDisplayLine(entry.text, match)}`)
            }
            const wText = wLines.join("\n")
            if (partialLen + 1 + wText.length + globalFooterReserve <= MAX_RECALL_OUTPUT_CHARS) {
                partialLines.push(wText)
                partialLen += 1 + wText.length
                fittedWindows++
                continue
            }

            const denseLines: string[] = []
            let denseLen = partialLen
            for (const line of wLines) {
                if (denseLen + 1 + line.length + globalFooterReserve > MAX_RECALL_OUTPUT_CHARS) {
                    break
                }
                denseLines.push(line)
                denseLen += 1 + line.length
            }
            if (denseLines.length > 0 && !(denseLines.length === 1 && denseLines[0] === "---")) {
                partialLines.push(denseLines.join("\n"))
                partialLen = denseLen
                fittedPartialLines = true
            }
            break
        }

        if (fittedWindows > 0 || fittedPartialLines) {
            out.push(`${itemHeader}\n${partialLines.join("\n")}`)
            currentLen = partialLen
            omittedFullCount = matchedUnits.length - uIdx - 1
            if (fittedPartialLines || fittedWindows < windows.length) {
                partialRef = unit.ref
            }
        } else {
            omittedFullCount = matchedUnits.length - uIdx
        }
        break
    }

    if (omittedFullCount > 0 || partialRef !== undefined) {
        out.push(buildGlobalFooter(omittedFullCount, partialRef))
    }

    return enforceHardCap(out.join("\n"))
}

function buildMessageTextLines(state: SessionState, msg: WithParts): string[] {
    const parts = Array.isArray(msg.parts) ? msg.parts : []
    const nonSyntheticTexts: string[] = []
    const syntheticTexts: string[] = []
    const toolRefs: string[] = []

    for (const part of parts as any[]) {
        if (!part) continue
        if (part.type === "text" && typeof part.text === "string" && !part.ignored) {
            const clean = stripDcpToolReminders(part.text)
            if (!clean.trim()) continue
            if (part.synthetic === true) {
                syntheticTexts.push(clean)
            } else {
                nonSyntheticTexts.push(clean)
            }
        } else if (part.type === "tool" && part.callID) {
            const crumb = formatToolBreadcrumb(part.tool, part.state?.input)
            toolRefs.push(`[tool: ${part.tool} (${part.callID})] ${crumb}`)
        }
    }

    const chosenTexts = nonSyntheticTexts.length > 0 ? nonSyntheticTexts : syntheticTexts
    const combined = [...chosenTexts, ...toolRefs]
    if (combined.length === 0) {
        const msgRef = state.messageIds.byRawId.get(msg.info.id) ?? msg.info.id
        return [`(${msgRef}: no visible text or tool parts)`]
    }
    return combined.join("\n").split(/\r?\n/)
}

function buildBlockSearchUnits(
    state: SessionState,
    blockRef: string,
    blockMessages: WithParts[],
    allRecallableItemsById: Map<string, RecallIndexItem>,
): SearchTargetUnit[] {
    const units: SearchTargetUnit[] = []
    for (const msg of blockMessages) {
        const msgRef = state.messageIds.byRawId.get(msg.info.id) ?? msg.info.id
        const role = msg.info.role === "user" ? "USER" : "ASSISTANT"
        const textChunks: string[] = []
        const parts = Array.isArray(msg.parts) ? msg.parts : []

        for (const part of parts as any[]) {
            if (!part) continue
            if (part.type === "text" && typeof part.text === "string" && !part.ignored) {
                if (msg.info.role === "user" && isPeerMessageEnvelopePart(part)) {
                    const peerItem = allRecallableItemsById.get(part.id)
                    if (peerItem) {
                        const buf = renderItemBuffer(peerItem)
                        units.push({
                            ref: peerItem.id,
                            label: `${blockRef} | ${peerItem.id} | ${peerItem.breadcrumb}`,
                            lines: buf.lines,
                            tier: 1,
                        })
                    }
                    continue
                }
                const clean = stripDcpToolReminders(part.text)
                if (clean.trim()) {
                    textChunks.push(clean)
                }
            } else if (part.type === "tool" && part.callID) {
                if (part.tool === "dcp_recall") continue
                const item = allRecallableItemsById.get(part.callID)
                if (item) {
                    const buf = renderItemBuffer(item)
                    units.push({
                        ref: item.id,
                        label: `${blockRef} | ${item.id} | ${item.breadcrumb}`,
                        lines: buf.lines,
                        tier: classifyIndexItemSearchTier(item),
                    })
                } else {
                    const fallbackItem: RecallIndexItem = {
                        kind: "tool",
                        id: part.callID,
                        messageId: msg.info.id,
                        messageRef: msgRef,
                        tool: part.tool,
                        breadcrumb: formatToolBreadcrumb(part.tool, part.state?.input),
                        prunedOutput: state.prune.tools.has(part.callID),
                        prunedArgs: state.prune.toolArguments.has(part.callID),
                        order: 0,
                        part,
                    }
                    const buf = renderItemBuffer(fallbackItem)
                    units.push({
                        ref: fallbackItem.id,
                        label: `${blockRef} | ${fallbackItem.id} | ${fallbackItem.breadcrumb}`,
                        lines: buf.lines,
                        tier: classifyIndexItemSearchTier(fallbackItem),
                    })
                }
            }
        }

        if (textChunks.length > 0) {
            units.push({
                ref: msgRef,
                label: `${blockRef} | [${msgRef}] ${role}`,
                lines: textChunks.join("\n").split(/\r?\n/),
                tier: 1,
            })
        }
    }
    return units
}

function buildBlockTranscriptLines(
    state: SessionState,
    blockMessages: WithParts[],
    allRecallableItemsById: Map<string, RecallIndexItem>,
): string[] {
    const lines: string[] = []
    for (const msg of blockMessages) {
        const msgRef = state.messageIds.byRawId.get(msg.info.id) ?? msg.info.id
        const role = msg.info.role === "user" ? "USER" : "ASSISTANT"
        lines.push(`[${msgRef}] ${role}:`)
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        let emittedPart = false

        for (const part of parts as any[]) {
            if (!part) continue
            if (part.type === "text" && typeof part.text === "string" && !part.ignored) {
                const clean = stripDcpToolReminders(part.text)
                if (clean.trim()) {
                    lines.push(...clean.split(/\r?\n/))
                    emittedPart = true
                }
            } else if (part.type === "tool" && part.callID) {
                const existing = allRecallableItemsById.get(part.callID)
                const item: RecallIndexItem = existing ?? {
                    kind: "tool",
                    id: part.callID,
                    messageId: msg.info.id,
                    messageRef: msgRef,
                    tool: part.tool,
                    breadcrumb: formatToolBreadcrumb(part.tool, part.state?.input),
                    prunedOutput: state.prune.tools.has(part.callID),
                    prunedArgs: state.prune.toolArguments.has(part.callID),
                    order: 0,
                    part,
                }
                const buf = renderItemBuffer(item)
                lines.push(`[tool ${item.id} | ${item.breadcrumb}]`)
                lines.push(...buf.lines)
                emittedPart = true
            }
        }

        if (!emittedPart) {
            lines.push("(no text or tool content)")
        }
    }
    return lines
}

function formatPrunedKindTag(item: RecallIndexItem): string {
    if (item.kind === "peer") return "peer"
    if (item.prunedArgs && item.prunedOutput) return "input+output"
    if (item.prunedArgs) return "args"
    return "output"
}

function formatActiveBlocksList(index: RecallIndex): string {
    if (index.activeBlocks.length === 0) return "none"
    return index.activeBlocks.map((entry) => entry.blockRef).join(", ")
}

function renderOverviewIndex(
    index: RecallIndex,
    range: ParsedLineRange | undefined,
    rawLinesArg?: string,
): string {
    if (index.activeBlocks.length === 0 && index.standalonePrunedItems.length === 0) {
        return "No compressed blocks or pruned tool calls in the active post-compaction session.\nNothing is currently hidden by DCP."
    }

    const bodyLines: string[] = []
    if (index.activeBlocks.length > 0) {
        bodyLines.push("Compressed blocks:")
        for (const entry of index.activeBlocks) {
            const topic = collapseSingleLine(entry.block.topic || "(no topic)", MAX_TOPIC_DISPLAY_CHARS)
            bodyLines.push(
                `  ${entry.blockRef} | ${topic} | ${entry.messages.length} msgs, ${entry.toolCount} tools (~${entry.rawChars} chars)`,
            )
        }
    }
    if (index.standalonePrunedItems.length > 0) {
        bodyLines.push("Pruned items:")
        for (const item of index.standalonePrunedItems) {
            const buf = renderItemBuffer(item)
            bodyLines.push(
                `  ${item.id} | ${item.breadcrumb} | ${formatPrunedKindTag(item)} | ${buf.lines.length}L (${buf.rawChars} chars)`,
            )
        }
    }

    const header = `DCP recall index (${index.activeBlocks.length} active block(s), ${index.standalonePrunedItems.length} standalone pruned item(s)):`
    const trailingHint =
        'Examples: dcp_recall({ query: "..." }) to search all; dcp_recall({ ref: "b1" }) for block TOC; dcp_recall({ ref: "<callID>", lines: "1-80" }) or lines="tail:40" to read.'

    const sliced = sliceNumberedLines(bodyLines, range, rawLinesArg)
    if (!sliced.ok) {
        return enforceHardCap(`${header}\n${sliced.message}`)
    }

    return renderBoundedLineList({
        header,
        entries: sliced.entries,
        totalLines: bodyLines.length,
        rawTotalChars: bodyLines.join("\n").length,
        numberLines: Boolean(range),
        trailingHint,
    })
}

function renderPrunedList(
    index: RecallIndex,
    range: ParsedLineRange | undefined,
    rawLinesArg?: string,
): string {
    if (index.standalonePrunedItems.length === 0) {
        const blockHint =
            index.activeBlocks.length > 0
                ? ` (${index.activeBlocks.length} active compressed block(s): ${formatActiveBlocksList(index)} — call dcp_recall({}) or dcp_recall({ ref: "${index.activeBlocks[0]!.blockRef}" }).)`
                : ""
        return enforceHardCap(
            `No standalone pruned items in the active post-compaction session.${blockHint}`,
        )
    }

    const bodyLines = index.standalonePrunedItems.map((item) => {
        const buf = renderItemBuffer(item)
        return `  ${item.id} | ${item.breadcrumb} | ${formatPrunedKindTag(item)} | ${buf.lines.length}L (${buf.rawChars} chars)`
    })
    const header = `DCP pruned items (${index.standalonePrunedItems.length} standalone item(s)):`
    const trailingHint =
        'Pass dcp_recall({ ref: "<callID>", lines: "1-80" }), lines="tail:40", or dcp_recall({ ref: "pruned", query: "..." }).'

    const sliced = sliceNumberedLines(bodyLines, range, rawLinesArg)
    if (!sliced.ok) {
        return enforceHardCap(`${header}\n${sliced.message}`)
    }

    return renderBoundedLineList({
        header,
        entries: sliced.entries,
        totalLines: bodyLines.length,
        rawTotalChars: bodyLines.join("\n").length,
        refLabel: "pruned",
        numberLines: Boolean(range),
        trailingHint,
    })
}

function renderBlockToc(
    state: SessionState,
    block: CompressionBlock,
    blockMessages: WithParts[],
    allRecallableItemsById: Map<string, RecallIndexItem>,
    consolidationNote: string,
): string {
    const blockRef = `b${block.blockId}`
    const tocLines: string[] = []
    let toolCount = 0

    for (const msg of blockMessages) {
        const msgRef = state.messageIds.byRawId.get(msg.info.id) ?? msg.info.id
        const role = msg.info.role
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        const textPieces: string[] = []

        for (const part of parts as any[]) {
            if (
                part?.type === "text" &&
                typeof part.text === "string" &&
                !part.ignored &&
                !(role === "user" && isPeerMessageEnvelopePart(part))
            ) {
                const clean = stripDcpToolReminders(part.text)
                if (clean.trim()) textPieces.push(clean)
            }
        }
        if (textPieces.length > 0) {
            const fullText = textPieces.join("\n")
            const preview = collapseSingleLine(fullText, 80)
            tocLines.push(`[${msgRef}] ${role} (${fullText.length} chars): "${preview}"`)
        } else {
            tocLines.push(`[${msgRef}] ${role}:`)
        }

        for (const part of parts as any[]) {
            if (!part) continue
            if (role === "user" && part.type === "text" && isPeerMessageEnvelopePart(part) && part.id) {
                const item = allRecallableItemsById.get(part.id)
                const clean = stripDcpToolReminders(String(part.text ?? ""))
                const lineCount = clean.split(/\r?\n/).length
                const crumb = item?.breadcrumb ?? formatPeerBreadcrumb(clean)
                tocLines.push(`  - ${part.id} | ${crumb} | ${lineCount}L (${clean.length} chars)`)
            } else if (part.type === "tool" && part.callID) {
                toolCount += 1
                const item = allRecallableItemsById.get(part.callID) ?? {
                    kind: "tool" as const,
                    id: part.callID,
                    messageId: msg.info.id,
                    messageRef: msgRef,
                    tool: part.tool,
                    breadcrumb: formatToolBreadcrumb(part.tool, part.state?.input),
                    prunedOutput: state.prune.tools.has(part.callID),
                    prunedArgs: state.prune.toolArguments.has(part.callID),
                    blockId: block.blockId,
                    order: 0,
                    part,
                }
                const buf = renderItemBuffer(item)
                tocLines.push(
                    `  - ${item.id} | ${item.breadcrumb} | ${buf.lines.length}L (${buf.rawChars} chars)`,
                )
            }
        }
    }

    const topic = collapseSingleLine(block.topic || "(no topic)", MAX_TOPIC_DISPLAY_CHARS)
    const header = `[Recall TOC: ${blockRef} — ${topic}]${consolidationNote} (${blockMessages.length} msgs, ${toolCount} tools)`
    const trailingHint = `Pass query="..." to search inside ${blockRef}, lines="1-80" for transcript, or ref="<callID>" for a specific tool.`

    const entries: NumberedLine[] = tocLines.map((text, idx) => ({ lineNo: idx + 1, text }))
    return renderBoundedLineList({
        header,
        entries,
        totalLines: tocLines.length,
        rawTotalChars: tocLines.join("\n").length,
        refLabel: blockRef,
        numberLines: false,
        trailingHint,
        customTruncationFooter: (shown, total) =>
            `[truncated at 12,000 chars (showing ${shown}/${total} TOC entries) — narrow with dcp_recall({ ref: ${JSON.stringify(blockRef)}, query: "..." }) or pass lines="1-80" for transcript]`,
    })
}

function resolveItemByIdOrPrefix(
    index: RecallIndex,
    id: string,
):
    | { status: "found"; item: RecallIndexItem }
    | { status: "ambiguous"; candidates: RecallIndexItem[] }
    | { status: "live"; callID: string }
    | { status: "missing" } {
    const exact = index.allRecallableItemsById.get(id)
    if (exact) {
        return { status: "found", item: exact }
    }

    if (id.length >= MIN_PREFIX_MATCH_LENGTH) {
        const prefixMatches: RecallIndexItem[] = []
        for (const [candidateId, item] of index.allRecallableItemsById.entries()) {
            if (candidateId.startsWith(id)) {
                prefixMatches.push(item)
            }
        }
        if (prefixMatches.length === 1) {
            return { status: "found", item: prefixMatches[0]! }
        }
        if (prefixMatches.length > 1) {
            return { status: "ambiguous", candidates: prefixMatches }
        }
    }

    if (index.liveUnprunedCallIds.has(id)) {
        return { status: "live", callID: id }
    }
    if (id.length >= MIN_PREFIX_MATCH_LENGTH) {
        const liveMatches = [...index.liveUnprunedCallIds].filter((cid) => cid.startsWith(id))
        if (liveMatches.length === 1) {
            return { status: "live", callID: liveMatches[0]! }
        }
    }

    return { status: "missing" }
}

/**
 * Pure entry point executing all 4 `dcp_recall` modes over an initialized `SessionState`
 * and untouched raw `WithParts[]`. Strictly read-only; never mutates `state` or `messages`,
 * and always guarantees `result.length <= MAX_RECALL_OUTPUT_CHARS`.
 */
export function executeRecallQuery(
    state: SessionState,
    messages: WithParts[],
    args: { ref?: string; query?: string; lines?: string },
): string {
    const parsedLines = parseLineRange(args.lines)
    if (!parsedLines.ok) {
        return enforceHardCap(parsedLines.error)
    }

    const compiledQuery = compileRecallQuery(args.query)
    if (!compiledQuery.ok) {
        return enforceHardCap(compiledQuery.error)
    }

    const target = normalizeRecallRef(args.ref)
    const index = buildRecallIndex(state, messages)
    const range = parsedLines.range
    const matcher = compiledQuery.matcher

    if (target.kind === "all") {
        if (!matcher) {
            return renderOverviewIndex(index, range, args.lines)
        }
        if (index.activeBlocks.length === 0 && index.standalonePrunedItems.length === 0) {
            return "No compressed blocks or pruned tool calls in the active post-compaction session.\nNothing is currently hidden by DCP."
        }
        const units: SearchTargetUnit[] = []
        for (const blockEntry of index.activeBlocks) {
            units.push(
                ...buildBlockSearchUnits(
                    state,
                    blockEntry.blockRef,
                    blockEntry.messages,
                    index.allRecallableItemsById,
                ),
            )
        }
        for (const item of index.standalonePrunedItems) {
            const buf = renderItemBuffer(item)
            units.push({
                ref: item.id,
                label: `pruned | ${item.id} | ${item.breadcrumb}`,
                lines: buf.lines,
                tier: classifyIndexItemSearchTier(item),
            })
        }
        return executeMultiUnitSearch({
            header: `DCP recall search for ${JSON.stringify(matcher.raw)}`,
            units,
            matcher,
            range,
            rawQuery: matcher.raw,
            emptyHint: `across ${index.activeBlocks.length} active block(s) and ${index.standalonePrunedItems.length} standalone pruned item(s). Call dcp_recall({}) to list available refs.`,
        })
    }

    if (target.kind === "pruned") {
        if (!matcher) {
            return renderPrunedList(index, range, args.lines)
        }
        if (index.standalonePrunedItems.length === 0) {
            const blockHint =
                index.activeBlocks.length > 0
                    ? ` (${index.activeBlocks.length} active compressed block(s): ${formatActiveBlocksList(index)} — try omitting ref to search blocks too.)`
                    : ""
            return enforceHardCap(
                `No standalone pruned items in the active post-compaction session.${blockHint}`,
            )
        }
        const units: SearchTargetUnit[] = index.standalonePrunedItems.map((item) => {
            const buf = renderItemBuffer(item)
            return {
                ref: item.id,
                label: `pruned | ${item.id} | ${item.breadcrumb}`,
                lines: buf.lines,
                tier: classifyIndexItemSearchTier(item),
            }
        })
        return executeMultiUnitSearch({
            header: `DCP pruned search for ${JSON.stringify(matcher.raw)}`,
            units,
            matcher,
            range,
            rawQuery: matcher.raw,
            emptyHint: `across ${index.standalonePrunedItems.length} standalone pruned item(s). Try omitting ref to search compressed blocks too, or call dcp_recall({ ref: "pruned" }).`,
        })
    }

    const renderResolvedItemTarget = (itemId: string): string | null => {
        const resolved = resolveItemByIdOrPrefix(index, itemId)
        if (resolved.status === "missing") {
            return null
        }
        if (resolved.status === "live") {
            return `Tool call ${resolved.callID} is not pruned or compressed — its full output is already visible verbatim in your current conversation.`
        }
        if (resolved.status === "ambiguous") {
            const list = resolved.candidates
                .slice(0, 10)
                .map((c) => `  - ${c.id} | ${c.breadcrumb}`)
                .join("\n")
            return enforceHardCap(
                `Ambiguous ref prefix "${itemId}" matches ${resolved.candidates.length} items:\n${list}\nPass a full callID/partID from above.`,
            )
        }

        const item = resolved.item
        const buf = renderItemBuffer(item)
        const blockNote = item.blockId !== undefined ? ` (from b${item.blockId})` : ""
        const rangeNote = buf.rangeNote ? ` ${buf.rangeNote}` : ""
        const header = `[Recall: ${item.id} | ${item.breadcrumb}]${blockNote}${rangeNote} (${buf.lines.length}L, ${buf.rawChars} chars)`
        const sliced = sliceNumberedLines(buf.lines, range, args.lines)
        if (!sliced.ok) {
            return enforceHardCap(`${header}\n${sliced.message}`)
        }
        if (matcher) {
            return renderSingleItemQueryResult({
                header,
                entries: sliced.entries,
                matcher,
                refLabel: item.id,
                rawQuery: matcher.raw,
            })
        }
        return renderBoundedLineList({
            header,
            entries: sliced.entries,
            totalLines: buf.lines.length,
            rawTotalChars: buf.rawChars,
            refLabel: item.id,
            numberLines: true,
        })
    }

    if (target.kind === "block") {
        const block = index.allBlocksById.get(target.blockNum)
        if (!block) {
            const rawTrimmed = typeof args.ref === "string" ? args.ref.trim() : ""
            const fallbackRendered = rawTrimmed ? renderResolvedItemTarget(rawTrimmed) : null
            if (fallbackRendered !== null) {
                return fallbackRendered
            }
            return enforceHardCap(
                `Block ${target.blockId} not found. Active blocks: ${formatActiveBlocksList(index)}. Call dcp_recall({}) to list available refs.`,
            )
        }

        let consolidationNote = ""
        if (!block.active) {
            const activeAncestorId = findActiveAncestorBlockId(index.allBlocksById, target.blockNum)
            if (activeAncestorId === undefined) {
                return `${target.blockId} was decompressed — its original messages are already active in your conversation.`
            }
            consolidationNote = ` (note: ${target.blockId} was consolidated into b${activeAncestorId})`
        }

        const effectiveSet = new Set(block.effectiveMessageIds ?? [])
        const blockMessages = index.postCompactionMessages.filter((msg) =>
            effectiveSet.has(msg.info.id),
        )

        if (!matcher && !range) {
            return renderBlockToc(
                state,
                block,
                blockMessages,
                index.allRecallableItemsById,
                consolidationNote,
            )
        }

        if (range) {
            const transcriptLines = buildBlockTranscriptLines(
                state,
                blockMessages,
                index.allRecallableItemsById,
            )
            const topic = collapseSingleLine(block.topic || "(no topic)", MAX_TOPIC_DISPLAY_CHARS)
            const header = `[Recall transcript: ${target.blockId} — ${topic}]${consolidationNote} (${transcriptLines.length}L)`
            const sliced = sliceNumberedLines(transcriptLines, range, args.lines)
            if (!sliced.ok) {
                return enforceHardCap(`${header}\n${sliced.message}`)
            }
            if (matcher) {
                return renderSingleItemQueryResult({
                    header,
                    entries: sliced.entries,
                    matcher,
                    refLabel: target.blockId,
                    rawQuery: matcher.raw,
                })
            }
            return renderBoundedLineList({
                header,
                entries: sliced.entries,
                totalLines: transcriptLines.length,
                rawTotalChars: transcriptLines.join("\n").length,
                refLabel: target.blockId,
                numberLines: true,
            })
        }

        // query without lines: search across block messages and tools (including pre-pruned tools)
        const units = buildBlockSearchUnits(
            state,
            target.blockId,
            blockMessages,
            index.allRecallableItemsById,
        )
        const topic = collapseSingleLine(block.topic || "(no topic)", MAX_TOPIC_DISPLAY_CHARS)
        return executeMultiUnitSearch({
            header: `DCP recall search in ${target.blockId} (${topic})${consolidationNote} for ${JSON.stringify(matcher!.raw)}`,
            units,
            matcher: matcher!,
            rawQuery: matcher!.raw,
            emptyHint: `in ${target.blockId}. Call dcp_recall({ ref: ${JSON.stringify(target.blockId)} }) for its TOC or pass lines="1-80".`,
        })
    }

    if (target.kind === "message") {
        const rawMsgId = state.messageIds.byRef.get(target.messageRef)
        const msg = rawMsgId ? index.messageById.get(rawMsgId) : undefined
        if (!msg) {
            return enforceHardCap(
                `Message ${target.messageRef} not found in the active post-compaction session. Active blocks: ${formatActiveBlocksList(index)}. Call dcp_recall({}) to list available refs.`,
            )
        }

        const msgLines = buildMessageTextLines(state, msg)
        const header = `[Recall message: ${target.messageRef} (${msg.info.role})] (${msgLines.length}L)`
        const sliced = sliceNumberedLines(msgLines, range, args.lines)
        if (!sliced.ok) {
            return enforceHardCap(`${header}\n${sliced.message}`)
        }
        if (matcher) {
            return renderSingleItemQueryResult({
                header,
                entries: sliced.entries,
                matcher,
                refLabel: target.messageRef,
                rawQuery: matcher.raw,
            })
        }
        return renderBoundedLineList({
            header,
            entries: sliced.entries,
            totalLines: msgLines.length,
            rawTotalChars: msgLines.join("\n").length,
            refLabel: target.messageRef,
            numberLines: true,
        })
    }

    // target.kind === "item"
    const renderedItem = renderResolvedItemTarget(target.id)
    if (renderedItem !== null) {
        return renderedItem
    }
    return enforceHardCap(
        `Unknown ref "${target.id}". Active blocks: ${formatActiveBlocksList(index)}; standalone pruned items: ${index.standalonePrunedItems.length}. Call dcp_recall({}) to list available refs.`,
    )
}

export const DCP_RECALL_DESCRIPTION =
    'Read-only, cache-safe recall of pruned tool calls or compressed (bN) blocks from raw history without rewriting earlier messages. query accepts substring or /regex/ (e.g. /foo|bar/). Examples: {} to list refs; { "query": "AssertionError" } to search all; { "ref": "b1", "query": "pytest" } to search b1; { "ref": "call_...", "lines": "1-80" } or { "ref": "call_...", "lines": "tail:40" } to slice.'

/**
 * Create the strictly read-only, cache-safe `dcp_recall` tool for both primary sessions
 * and subagents. Never calls `toolCtx.ask`, never calls `saveSessionState`, and never
 * mutates `state.prune`, `state.stats`, or outbound messages.
 */
export function createDcpRecallTool(ctx: {
    client: any
    stateStore: SessionStateStore
    logger: Logger
    config: PluginConfig
    hostPermissions: HostPermissionSnapshot
}): ToolDefinition<{
    ref: z.ZodOptional<z.ZodString>
    query: z.ZodOptional<z.ZodString>
    lines: z.ZodOptional<z.ZodString>
}> {
    return tool({
        description: DCP_RECALL_DESCRIPTION,
        args: {
            ref: tool.schema.string().optional(),
            query: tool.schema.string().optional(),
            lines: tool.schema.string().optional(),
        },
        async execute({ ref, query, lines }, toolCtx) {
            const sessionID = toolCtx.sessionID
            const response = await ctx.client.session.messages({ path: { id: sessionID } })
            const messages = filterMessages(response?.data ?? response)
            const state = await checkSession(ctx.client, ctx.stateStore, ctx.logger, messages)
            if (!state || state.sessionId !== sessionID) {
                throw new Error("Session unavailable")
            }

            const sessionResponse = await ctx.client.session.get({ path: { id: sessionID } })
            if (!sessionResponse?.data || sessionResponse.error) {
                throw new Error("Session permissions unavailable")
            }
            const sessionRules = sessionResponse.data.permission ?? []
            const agent = resolveSessionAgent(messages, toolCtx.agent)

            const explicitRecall = resolveExplicitRecallPermission(
                ctx.hostPermissions,
                agent,
                sessionRules,
            )
            if (explicitRecall === "deny") {
                throw new Error("dcp_recall is disabled by permissions.")
            }

            const pruneAction =
                resolvePruneHostPermission(
                    ctx.hostPermissions,
                    agent,
                    `batch:${randomUUID()}`,
                    sessionRules,
                ) ?? ctx.config.prune.permission
            const compressAction = state.isSubAgent
                ? "deny"
                : (resolveDelegatedCompressHostPermission(
                      ctx.hostPermissions,
                      agent,
                      `compress:${randomUUID()}`,
                      sessionRules,
                  ) ?? ctx.config.delegatedCompress.permission)

            const prunePermitted = Boolean(
                ctx.config.prune.enabled &&
                    ctx.config.prune.permission !== "deny" &&
                    pruneAction !== "deny",
            )
            const compressPermitted = Boolean(
                !state.isSubAgent &&
                    ctx.config.delegatedCompress.enabled &&
                    ctx.config.delegatedCompress.permission !== "deny" &&
                    compressAction !== "deny",
            )

            if (explicitRecall !== "allow" && !prunePermitted && !compressPermitted) {
                throw new Error("dcp_recall is disabled by configuration or permissions.")
            }

            assignMessageRefs(state, messages)
            return executeRecallQuery(state, messages, { ref, query, lines })
        },
    })
}
