import { posix } from "node:path"
import type {
    ArtifactCommandOutcome,
    ArtifactFileOp,
    ArtifactModifiedFile,
    ArtifactPinnedConstraint,
    BlockArtifacts,
    CompressionBlock,
    SessionState,
    WithParts,
} from "../state"
import { isMessageCompacted } from "../state/utils"
import { isMessageWithInfo } from "../messages/shape"
import {
    isIgnoredUserMessage,
    isPeerMessageEnvelopePart,
    isSyntheticInjectedUserMessage,
} from "../messages/query"
import { stripDcpToolReminders } from "../messages/utils"
import { isPatchToolName, isSelfProtectedDcpTool, isShellToolName } from "../protected-patterns"

export const MAX_MODIFIED_FILES = 30
export const MAX_INSPECTED_FILES = 10
export const MAX_SYMBOLS = 15
export const MAX_COMMANDS = 5
export const MAX_CONSTRAINTS = 8
export const MAX_SINGLE_CONSTRAINT_CHARS = 180
export const MAX_CONSTRAINT_CHARS = 800
export const ARTIFACTS_SECTION_HEADING = "### Artifact Trail"
export const CONSTRAINTS_SECTION_HEADING = "### Pinned Human Constraints"

const MAX_COMMAND_TEXT_CHARS = 120
const MAX_SUMMARY_LINE_CHARS = 120
const COMMAND_TAIL_SCAN_LINES = 12
const MIN_CONSTRAINT_QUOTE_CHARS = 12
const MIN_DROP_CLAUSE_CHARS = 16

const PATCH_FILE_HEADER_RE = /^\*\*\* (Add|Update|Delete) File:\s*(.+)$/
const PATCH_MOVE_HEADER_RE = /^\*\*\* Move to:\s*(.+)$/
const NON_ZERO_EXIT_RE =
    /^(?:(?:command|process|shell|child)\s+)?(?:exited(?:\s+with)?\s+code|exit\s+(?:code|status)|returned\s+exit\s+code)\s*[:=]?\s*[1-9]\d*\b/i
const STRONG_VERDICT_LINE_RE =
    /(?:\b\d+\s+(?:passed|failed|passing|failing|errors?|warnings?|skipped)\b|\bFound \d+ errors?\b|^={3,}.*(?:passed|failed|error).*={3,}$|^(?:Tests?|Test Suites?)\s*:.*\d+)/i
const SECONDARY_VERDICT_LINE_RE =
    /(?:\b(?:exit(?:ed)?(?:\s+with)?\s+code|exit\s+status)\s*[:=]?\s*\d+\b|^(?:ℹ\s*)?(?:tests|pass|fail)\s+\d+|^(?:PASS|FAIL|FAILED|OK|SUCCESS|Error|TypeError|SyntaxError|AssertionError|npm ERR!|error TS\d+)\b|^(?:Built|Compiled|Bundled|Done in|Finished)\b)/i
const NON_HUMAN_ENVELOPE_RE =
    /^\s*(?:\[(?:Peer message\b|Dedicated pair\b|Subagent\b|Checkpoint\b|SYSTEM_MESSAGE\b|Compressed conversation section\])|<SYSTEM_MESSAGE>|<(?:subagent|skill_content)\b)/i
const CONSTRAINTS_HEADING_RE = /^###\s+Pinned Human Constraints\s*$/i
const ARTIFACT_OR_CONSTRAINT_HEADING_RE = /^###\s+(?:Pinned Human Constraints|Artifact Trail)\s*$/i
const ANY_HEADING_RE = /^#{1,6}\s+/
const TOP_LEVEL_SECTION_HEADING_RE = /^#{1,3}\s+/
const FENCE_RE = /^\s*(```|~~~)/
const CONSTRAINT_BULLET_RE = /^\s*[-*]\s+\[(m\d{4,})\]\s+(.+)$/i
const MESSAGE_REF_TOKEN_RE = /\bm\d{4,}\b/gi

export interface HumanUserMessageEntry {
    messageRef: string
    messageId: string
    rawText: string
    normalizedText: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readFirstNonEmptyString(
    obj: Record<string, unknown> | undefined,
    keys: readonly string[],
): string | undefined {
    if (!obj) return undefined
    for (const key of keys) {
        const value = obj[key]
        if (typeof value === "string" && value.trim().length > 0) {
            return value.trim()
        }
    }
    return undefined
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function normalizePosixRaw(input: string): string {
    const trimmed = input.trim()
    if (!trimmed) return ""
    let normalized = posix.normalize(trimmed.replaceAll("\\", "/"))
    if (normalized.startsWith("./") && normalized !== ".") {
        normalized = normalized.slice(2)
    }
    if (normalized.length > 1 && normalized.endsWith("/")) {
        normalized = normalized.replace(/\/+$/, "")
    }
    return normalized
}

/**
 * Canonicalize an extracted file path using POSIX separators and relativize
 * workspace-internal paths against `workingDirectory`. Out-of-workspace
 * absolute paths remain verbatim. Pure and side-effect-free.
 */
export function canonicalizeArtifactPath(rawPath: string, workingDirectory?: string): string {
    const normalized = normalizePosixRaw(rawPath)
    if (!normalized) return ""

    if (workingDirectory) {
        const normWorkdir = normalizePosixRaw(workingDirectory)
        if (normWorkdir && normWorkdir !== "." && normWorkdir !== "/") {
            const prefix = `${normWorkdir}/`
            if (normalized.startsWith(prefix)) {
                const relative = normalized.slice(prefix.length)
                return relative.startsWith("./") ? relative.slice(2) : relative
            }
        }
    }

    return normalized
}

/**
 * Parse file mutation headers (`*** Add/Update/Delete File:` and `*** Move to:`)
 * from raw or pre-stubbed patch inputs. Pure and side-effect-free.
 */
export function extractPatchFileOperations(
    patchText: string,
): Array<{ path: string; op: ArtifactFileOp }> {
    if (typeof patchText !== "string" || patchText.length === 0) {
        return []
    }
    const operations: Array<{ path: string; op: ArtifactFileOp }> = []
    for (const rawLine of patchText.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line.startsWith("*** ")) continue
        const fileMatch = PATCH_FILE_HEADER_RE.exec(line)
        if (fileMatch) {
            const kind = fileMatch[1]
            const filePath = fileMatch[2]?.trim()
            if (!filePath) continue
            const op: ArtifactFileOp =
                kind === "Add" ? "write" : kind === "Delete" ? "delete" : "edit"
            operations.push({ path: filePath, op })
            continue
        }
        const moveMatch = PATCH_MOVE_HEADER_RE.exec(line)
        if (moveMatch) {
            const filePath = moveMatch[1]?.trim()
            if (filePath) {
                operations.push({ path: filePath, op: "move" })
            }
        }
    }
    return operations
}

/**
 * Return `true` when `artifacts` is absent or all five artifact arrays are empty.
 */
export function isEmptyBlockArtifacts(artifacts?: BlockArtifacts): boolean {
    if (!artifacts) return true
    return (
        artifacts.modifiedFiles.length === 0 &&
        artifacts.inspectedFiles.length === 0 &&
        artifacts.symbols.length === 0 &&
        artifacts.commands.length === 0 &&
        artifacts.constraints.length === 0
    )
}

function createEmptyBlockArtifacts(): BlockArtifacts {
    return {
        modifiedFiles: [],
        inspectedFiles: [],
        symbols: [],
        commands: [],
        constraints: [],
    }
}

function truncateInline(text: string, maxChars: number): string {
    const collapsed = text.replace(/\s+/g, " ").trim()
    if (collapsed.length <= maxChars) return collapsed
    return `${collapsed.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`
}

function normalizeCommandText(rawCommand: string): string {
    const firstNonEmptyLine = rawCommand
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0)
    if (!firstNonEmptyLine) return ""
    return truncateInline(firstNonEmptyLine, MAX_COMMAND_TEXT_CHARS)
}

function extractCommandSummaryAndStatus(
    status: string | undefined,
    rawOutput: string | undefined,
    rawError: string | undefined,
): { lastStatus: "ok" | "error"; summaryLine?: string } {
    const cleanedOutput = typeof rawOutput === "string" ? stripDcpToolReminders(rawOutput) : ""
    const cleanedError = typeof rawError === "string" ? rawError.trim() : ""
    const text = status === "error" ? cleanedError || cleanedOutput : cleanedOutput || cleanedError

    const lines = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    const tail = lines.slice(-COMMAND_TAIL_SCAN_LINES)

    const nonZeroExitInTail = tail.some((line) => NON_ZERO_EXIT_RE.test(line))
    const lastStatus: "ok" | "error" =
        status === "error" || nonZeroExitInTail ? "error" : "ok"

    let chosen: string | undefined
    for (let i = tail.length - 1; i >= 0; i--) {
        if (STRONG_VERDICT_LINE_RE.test(tail[i]!)) {
            chosen = tail[i]
            break
        }
    }
    if (!chosen) {
        for (let i = tail.length - 1; i >= 0; i--) {
            if (SECONDARY_VERDICT_LINE_RE.test(tail[i]!)) {
                chosen = tail[i]
                break
            }
        }
    }
    if (!chosen && tail.length > 0) {
        chosen = tail[tail.length - 1]
    }

    return {
        lastStatus,
        ...(chosen ? { summaryLine: truncateInline(chosen, MAX_SUMMARY_LINE_CHARS) } : {}),
    }
}

function isInspectionOrSymbolTool(tool: string): {
    isInspection: boolean
    isSymbolTool: boolean
} {
    if (tool === "read") {
        return { isInspection: true, isSymbolTool: false }
    }
    if (
        tool.startsWith("serena_") ||
        tool.startsWith("mcp_serena_") ||
        tool.startsWith("codebase-memory-mcp_") ||
        tool.startsWith("mcp_codebase-memory-mcp_")
    ) {
        return { isInspection: true, isSymbolTool: true }
    }
    return { isInspection: false, isSymbolTool: false }
}

function isPathMentionedInProse(path: string, proseLower: string): boolean {
    if (!proseLower) return false
    const lowerPath = path.toLowerCase()
    if (proseLower.includes(lowerPath)) return true
    const base = posix.basename(lowerPath)
    if (base.length < 3) return false
    const boundaryRe = new RegExp(
        `(?:^|[^a-z0-9_./-])${escapeRegExp(base)}(?:$|[^a-z0-9_-])`,
    )
    return boundaryRe.test(proseLower)
}

interface RawSegmentAccumulator {
    modified: Map<string, { path: string; ops: Set<ArtifactFileOp>; count: number }>
    inspected: Map<string, { path: string; count: number; fromSymbolTool: boolean; lastSeq: number }>
    symbols: Set<string>
    commands: Map<string, ArtifactCommandOutcome>
    seq: number
    hasData: boolean
}

function createSegmentAccumulator(): RawSegmentAccumulator {
    return {
        modified: new Map(),
        inspected: new Map(),
        symbols: new Set(),
        commands: new Map(),
        seq: 0,
        hasData: false,
    }
}

function recordModifiedFile(
    acc: RawSegmentAccumulator,
    canonicalPath: string,
    op: ArtifactFileOp,
): void {
    if (!canonicalPath) return
    const existing = acc.modified.get(canonicalPath)
    if (existing) {
        existing.ops.add(op)
        existing.count += 1
        acc.modified.delete(canonicalPath)
        acc.modified.set(canonicalPath, existing)
    } else {
        acc.modified.set(canonicalPath, {
            path: canonicalPath,
            ops: new Set([op]),
            count: 1,
        })
    }
    acc.hasData = true
}

function flushSegmentAccumulator(
    acc: RawSegmentAccumulator,
    assistantProseLower: string,
): BlockArtifacts | null {
    if (!acc.hasData) return null

    const modifiedFiles: ArtifactModifiedFile[] = [...acc.modified.values()]
        .slice(-MAX_MODIFIED_FILES)
        .map((entry) => ({
            path: entry.path,
            ops: [...entry.ops],
            count: entry.count,
        }))

    const inspectedCandidates = [...acc.inspected.values()]
        .filter((entry) => !acc.modified.has(entry.path))
        .map((entry) => ({
            ...entry,
            relevant: entry.fromSymbolTool || isPathMentionedInProse(entry.path, assistantProseLower),
        }))
        .sort((a, b) => {
            if (a.relevant !== b.relevant) return a.relevant ? -1 : 1
            if (a.count !== b.count) return b.count - a.count
            return b.lastSeq - a.lastSeq
        })
        .slice(0, MAX_INSPECTED_FILES)
        .map((entry) => entry.path)

    const symbols = [...acc.symbols].slice(0, MAX_SYMBOLS)
    const commands = [...acc.commands.values()].slice(-MAX_COMMANDS)

    return {
        modifiedFiles,
        inspectedFiles: inspectedCandidates,
        symbols,
        commands,
        constraints: [],
    }
}

/**
 * Deterministically extract typed `BlockArtifacts` from raw unpruned `WithParts[]`
 * in a range and merge any absorbed blocks that already carry `block.artifacts`.
 * Read-only and side-effect-free; never mutates `messages` or `state`.
 */
export function extractRangeArtifacts(
    messages: WithParts[],
    state: SessionState,
    absorbedBlocks: CompressionBlock[],
    options?: { workingDirectory?: string },
): BlockArtifacts {
    const workingDirectory = options?.workingDirectory
    const typedAbsorbed = absorbedBlocks.filter((block) => !isEmptyBlockArtifacts(block.artifacts))
    const absorbedMessageIds = new Set<string>()
    const blockByFirstIndex = new Map<number, CompressionBlock[]>()
    const unanchoredAbsorbed: CompressionBlock[] = []

    const indexByMessageId = new Map<string, number>()
    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i]
        if (isMessageWithInfo(msg)) {
            indexByMessageId.set(msg.info.id, i)
        }
    }

    const sortedAbsorbed = [...typedAbsorbed].sort(
        (a, b) => a.createdAt - b.createdAt || a.blockId - b.blockId,
    )
    for (const block of sortedAbsorbed) {
        let firstIdx = Number.POSITIVE_INFINITY
        for (const id of block.effectiveMessageIds) {
            absorbedMessageIds.add(id)
            const idx = indexByMessageId.get(id)
            if (idx !== undefined && idx < firstIdx) firstIdx = idx
        }
        for (const id of block.directMessageIds) {
            absorbedMessageIds.add(id)
            const idx = indexByMessageId.get(id)
            if (idx !== undefined && idx < firstIdx) firstIdx = idx
        }
        const anchorIdx = indexByMessageId.get(block.anchorMessageId)
        if (anchorIdx !== undefined && anchorIdx < firstIdx) firstIdx = anchorIdx

        if (Number.isFinite(firstIdx)) {
            const list = blockByFirstIndex.get(firstIdx) ?? []
            list.push(block)
            blockByFirstIndex.set(firstIdx, list)
        } else {
            unanchoredAbsorbed.push(block)
        }
    }

    // Collect assistant prose across all eligible messages in the range for inspected-file relevance.
    const assistantProseChunks: string[] = []
    for (const msg of messages) {
        if (!isMessageWithInfo(msg)) continue
        if (msg.info.role !== "assistant") continue
        if (isMessageCompacted(state, msg)) continue
        if (absorbedMessageIds.has(msg.info.id)) continue
        for (const part of msg.parts ?? []) {
            if (
                part?.type === "text" &&
                !(part as any).ignored &&
                typeof (part as any).text === "string" &&
                (part as any).text.trim().length > 0
            ) {
                assistantProseChunks.push((part as any).text)
            }
        }
    }
    const assistantProseLower = assistantProseChunks.join("\n").toLowerCase()

    const sources: BlockArtifacts[] = []
    for (const block of unanchoredAbsorbed) {
        if (block.artifacts) {
            sources.push(block.artifacts)
        }
    }

    let current = createSegmentAccumulator()
    for (let i = 0; i < messages.length; i++) {
        const anchoredBlocks = blockByFirstIndex.get(i)
        if (anchoredBlocks && anchoredBlocks.length > 0) {
            const flushed = flushSegmentAccumulator(current, assistantProseLower)
            if (flushed) {
                sources.push(flushed)
                current = createSegmentAccumulator()
            }
            for (const block of anchoredBlocks) {
                if (block.artifacts) {
                    sources.push(block.artifacts)
                }
            }
        }

        const msg = messages[i]
        if (!isMessageWithInfo(msg)) continue
        if (isIgnoredUserMessage(msg)) continue
        if (isMessageCompacted(state, msg)) continue
        if (absorbedMessageIds.has(msg.info.id)) continue

        for (const part of msg.parts ?? []) {
            if (part?.type !== "tool" || typeof part.tool !== "string") continue
            if (isSelfProtectedDcpTool(part.tool) || part.tool.startsWith("dcp_")) continue

            const toolName = part.tool
            const toolState = isPlainObject(part.state) ? part.state : undefined
            const status = typeof toolState?.status === "string" ? toolState.status : undefined
            const input = isPlainObject(toolState?.input) ? toolState.input : undefined

            if (toolName === "write" || toolName === "edit") {
                if (status === "error" || status === "pending" || status === "running") continue
                const rawPath = readFirstNonEmptyString(input, ["filePath", "path", "Path"])
                if (rawPath) {
                    recordModifiedFile(
                        current,
                        canonicalizeArtifactPath(rawPath, workingDirectory),
                        toolName,
                    )
                }
                continue
            }

            if (isPatchToolName(toolName)) {
                if (status === "error" || status === "pending" || status === "running") continue
                const patchText = readFirstNonEmptyString(input, ["patchText", "patch"])
                const ops = patchText ? extractPatchFileOperations(patchText) : []
                if (ops.length > 0) {
                    for (const entry of ops) {
                        recordModifiedFile(
                            current,
                            canonicalizeArtifactPath(entry.path, workingDirectory),
                            entry.op,
                        )
                    }
                } else {
                    const fallbackPath = readFirstNonEmptyString(input, [
                        "filePath",
                        "path",
                        "Path",
                    ])
                    if (fallbackPath) {
                        recordModifiedFile(
                            current,
                            canonicalizeArtifactPath(fallbackPath, workingDirectory),
                            "patch",
                        )
                    }
                }
                continue
            }

            const { isInspection, isSymbolTool } = isInspectionOrSymbolTool(toolName)
            if (isInspection) {
                if (status === "error" || status === "pending" || status === "running") continue
                const rawPath = readFirstNonEmptyString(input, [
                    "filePath",
                    "path",
                    "relative_path",
                    "Path",
                ])
                if (rawPath) {
                    const canon = canonicalizeArtifactPath(rawPath, workingDirectory)
                    if (canon) {
                        current.seq += 1
                        const existing = current.inspected.get(canon)
                        if (existing) {
                            existing.count += 1
                            existing.fromSymbolTool = existing.fromSymbolTool || isSymbolTool
                            existing.lastSeq = current.seq
                        } else {
                            current.inspected.set(canon, {
                                path: canon,
                                count: 1,
                                fromSymbolTool: isSymbolTool,
                                lastSeq: current.seq,
                            })
                        }
                        current.hasData = true
                    }
                }
                if (isSymbolTool) {
                    const symbol = readFirstNonEmptyString(input, [
                        "name_path",
                        "name_path_pattern",
                        "qualified_name",
                        "symbol",
                        "function_name",
                    ])
                    if (symbol) {
                        current.symbols.add(symbol)
                        current.hasData = true
                    }
                }
                continue
            }

            if (isShellToolName(toolName)) {
                if (status === "pending" || status === "running") continue
                const rawCommand = readFirstNonEmptyString(input, ["command", "CommandLine"])
                if (!rawCommand) continue
                const normalizedCommand = normalizeCommandText(rawCommand)
                if (!normalizedCommand) continue

                const rawOutput =
                    typeof toolState?.output === "string" ? toolState.output : undefined
                const rawError = typeof toolState?.error === "string" ? toolState.error : undefined
                const { lastStatus, summaryLine } = extractCommandSummaryAndStatus(
                    status,
                    rawOutput,
                    rawError,
                )

                const existing = current.commands.get(normalizedCommand)
                const nextOutcome: ArtifactCommandOutcome = existing
                    ? {
                          command: normalizedCommand,
                          lastStatus,
                          ...(summaryLine !== undefined ? { summaryLine } : {}),
                          failCount: existing.failCount + (lastStatus === "error" ? 1 : 0),
                          runCount: existing.runCount + 1,
                      }
                    : {
                          command: normalizedCommand,
                          lastStatus,
                          ...(summaryLine !== undefined ? { summaryLine } : {}),
                          failCount: lastStatus === "error" ? 1 : 0,
                          runCount: 1,
                      }
                current.commands.delete(normalizedCommand)
                current.commands.set(normalizedCommand, nextOutcome)
                current.hasData = true
            }
        }
    }

    const finalFlushed = flushSegmentAccumulator(current, assistantProseLower)
    if (finalFlushed) {
        sources.push(finalFlushed)
    }

    if (sources.length === 0) {
        return createEmptyBlockArtifacts()
    }
    return mergeBlockArtifacts(sources)
}

function normalizeQuotes(text: string): string {
    return text.replace(/[“”]/g, '"').replace(/[‘’]/g, "'")
}

function unwrapOuterQuotes(text: string): string {
    let result = text.trim()
    const pairs: ReadonlyArray<[string, string]> = [
        ['"', '"'],
        ["“", "”"],
        ["'", "'"],
        ["‘", "’"],
        ["`", "`"],
    ]
    let changed = true
    while (changed && result.length >= 2) {
        changed = false
        for (const [open, close] of pairs) {
            if (result.startsWith(open) && result.endsWith(close)) {
                result = result.slice(open.length, result.length - close.length).trim()
                changed = true
                break
            }
        }
    }
    return result
}

function normalizeForConstraintMatch(text: string): string {
    return normalizeQuotes(text).replace(/\s+/g, " ").trim().toLowerCase()
}

function normalizeQuoteForMatch(text: string): string {
    const cleaned = normalizeQuotes(unwrapOuterQuotes(text))
        .replace(/^[\s"'`.,;:!?—–-]+/, "")
        .replace(/[\s"'`.,;:!?—–-]+$/, "")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase()
    return cleaned
}

function truncateSingleConstraint(text: string, maxChars: number): string {
    const collapsed = text.replace(/\s+/g, " ").trim()
    if (collapsed.length <= maxChars) return collapsed
    const limit = Math.max(0, maxChars - 3)
    const slice = collapsed.slice(0, limit)
    const lastSpace = slice.lastIndexOf(" ")
    const snapped = lastSpace >= Math.floor(limit * 0.6) ? slice.slice(0, lastSpace) : slice
    return `${snapped.trimEnd()}...`
}

function applyConstraintCaps(
    constraints: readonly ArtifactPinnedConstraint[],
): ArtifactPinnedConstraint[] {
    const capped = constraints
        .map((item) => ({
            messageRef: item.messageRef,
            ...(item.messageId ? { messageId: item.messageId } : {}),
            text: truncateSingleConstraint(item.text, MAX_SINGLE_CONSTRAINT_CHARS),
        }))
        .filter((item) => item.text.length > 0)

    const keptReversed: ArtifactPinnedConstraint[] = []
    let totalChars = 0
    for (let i = capped.length - 1; i >= 0; i--) {
        if (keptReversed.length >= MAX_CONSTRAINTS) break
        const item = capped[i]!
        if (totalChars + item.text.length > MAX_CONSTRAINT_CHARS) {
            break
        }
        keptReversed.push(item)
        totalChars += item.text.length
    }
    return keptReversed.reverse()
}

function shouldDropConstraint(
    constraint: ArtifactPinnedConstraint,
    dropRefs: ReadonlySet<string>,
    dropClauses: readonly string[],
): boolean {
    if (dropRefs.has(constraint.messageRef.toLowerCase())) {
        return true
    }
    if (dropClauses.length === 0) return false
    const normalizedText = normalizeQuoteForMatch(constraint.text)
    if (!normalizedText) return false
    for (const clause of dropClauses) {
        if (normalizedText.includes(clause) || clause.includes(normalizedText)) {
            return true
        }
    }
    return false
}

/**
 * Losslessly merge chronological `BlockArtifacts` sources with deterministic
 * noise caps, `inspected -> modified` upgrades, latest command status
 * superseding, conservative `--drop` constraint filtering, and oldest-first
 * constraint eviction. Pure and side-effect-free.
 */
export function mergeBlockArtifacts(
    sources: BlockArtifacts[],
    options?: { drop?: string },
): BlockArtifacts {
    const allModifiedPaths = new Set<string>()
    const modifiedMap = new Map<
        string,
        { path: string; ops: Set<ArtifactFileOp>; count: number }
    >()
    const inspectedSet = new Set<string>()
    const symbolSet = new Set<string>()
    const commandMap = new Map<string, ArtifactCommandOutcome>()
    const constraintList: ArtifactPinnedConstraint[] = []
    const constraintIndexByKey = new Map<string, number>()

    for (const source of sources) {
        if (!source) continue

        for (const file of source.modifiedFiles ?? []) {
            const path = canonicalizeArtifactPath(file.path)
            if (!path) continue
            allModifiedPaths.add(path)
            const existing = modifiedMap.get(path)
            if (existing) {
                for (const op of file.ops) existing.ops.add(op)
                existing.count += file.count
                modifiedMap.delete(path)
                modifiedMap.set(path, existing)
            } else {
                modifiedMap.set(path, {
                    path,
                    ops: new Set(file.ops),
                    count: file.count,
                })
            }
        }

        for (const inspected of source.inspectedFiles ?? []) {
            const path = canonicalizeArtifactPath(inspected)
            if (path) inspectedSet.add(path)
        }

        for (const symbol of source.symbols ?? []) {
            const trimmed = symbol.trim()
            if (trimmed) symbolSet.add(trimmed)
        }

        for (const cmd of source.commands ?? []) {
            const key = cmd.command.trim()
            if (!key) continue
            const existing = commandMap.get(key)
            const merged: ArtifactCommandOutcome = existing
                ? {
                      command: key,
                      lastStatus: cmd.lastStatus,
                      ...(cmd.summaryLine !== undefined ? { summaryLine: cmd.summaryLine } : {}),
                      failCount: existing.failCount + cmd.failCount,
                      runCount: existing.runCount + cmd.runCount,
                  }
                : {
                      command: key,
                      lastStatus: cmd.lastStatus,
                      ...(cmd.summaryLine !== undefined ? { summaryLine: cmd.summaryLine } : {}),
                      failCount: cmd.failCount,
                      runCount: cmd.runCount,
                  }
            commandMap.delete(key)
            commandMap.set(key, merged)
        }

        for (const constraint of source.constraints ?? []) {
            const ref = constraint.messageRef.trim()
            const text = truncateSingleConstraint(constraint.text, MAX_SINGLE_CONSTRAINT_CHARS)
            if (!ref || !text) continue
            const key = `${ref.toLowerCase()}::${normalizeQuoteForMatch(text)}`
            const existingIdx = constraintIndexByKey.get(key)
            if (existingIdx !== undefined) {
                if (!constraintList[existingIdx]!.messageId && constraint.messageId) {
                    constraintList[existingIdx] = {
                        ...constraintList[existingIdx]!,
                        messageId: constraint.messageId,
                    }
                }
            } else {
                constraintIndexByKey.set(key, constraintList.length)
                constraintList.push({
                    messageRef: ref,
                    ...(constraint.messageId ? { messageId: constraint.messageId } : {}),
                    text,
                })
            }
        }
    }

    const modifiedFiles: ArtifactModifiedFile[] = [...modifiedMap.values()]
        .slice(-MAX_MODIFIED_FILES)
        .map((entry) => ({
            path: entry.path,
            ops: [...entry.ops],
            count: entry.count,
        }))

    const inspectedFiles = [...inspectedSet]
        .filter((path) => !allModifiedPaths.has(path))
        .slice(0, MAX_INSPECTED_FILES)

    const symbols = [...symbolSet].slice(0, MAX_SYMBOLS)
    const commands = [...commandMap.values()].slice(-MAX_COMMANDS)

    let filteredConstraints = constraintList
    const rawDrop = options?.drop?.trim()
    if (rawDrop) {
        const dropRefs = new Set<string>()
        let refMatch: RegExpExecArray | null
        const refRegex = new RegExp(MESSAGE_REF_TOKEN_RE)
        while ((refMatch = refRegex.exec(rawDrop)) !== null) {
            dropRefs.add(refMatch[0].toLowerCase())
        }

        const dropClauses = rawDrop
            .split(/[;,|\n]+/)
            .map((segment) => normalizeQuoteForMatch(segment))
            .filter((clause) => clause.length >= MIN_DROP_CLAUSE_CHARS)

        if (dropRefs.size > 0 || dropClauses.length > 0) {
            filteredConstraints = constraintList.filter(
                (constraint) => !shouldDropConstraint(constraint, dropRefs, dropClauses),
            )
        }
    }

    const constraints = applyConstraintCaps(filteredConstraints)

    return {
        modifiedFiles,
        inspectedFiles,
        symbols,
        commands,
        constraints,
    }
}

/**
 * Collect real, non-peer, non-synthetic human `user` messages in `messages`,
 * keyed by their `mNNNN` ref from `state.messageIds.byRawId`. Pure and
 * side-effect-free.
 */
export function collectHumanUserMessagesInRange(
    messages: WithParts[],
    state: SessionState,
): Map<string, HumanUserMessageEntry> {
    const result = new Map<string, HumanUserMessageEntry>()

    for (const msg of messages) {
        if (!isMessageWithInfo(msg)) continue
        if (msg.info.role !== "user") continue
        if (isIgnoredUserMessage(msg)) continue
        if (isMessageCompacted(state, msg)) continue
        if (msg.info.id.startsWith("msg_dcp_summary_")) continue
        if (isSyntheticInjectedUserMessage(msg)) continue

        const parts = Array.isArray(msg.parts) ? msg.parts : []
        if (parts.some((part) => isPeerMessageEnvelopePart(part))) continue

        const textChunks: string[] = []
        let hasNonHumanEnvelope = false
        for (const part of parts) {
            if (part?.type !== "text") continue
            if ((part as any).ignored || (part as any).synthetic === true) continue
            const text = typeof (part as any).text === "string" ? (part as any).text : ""
            if (!text.trim()) continue
            if (NON_HUMAN_ENVELOPE_RE.test(text)) {
                hasNonHumanEnvelope = true
                break
            }
            textChunks.push(text)
        }
        if (hasNonHumanEnvelope || textChunks.length === 0) continue

        const messageRef = state.messageIds.byRawId.get(msg.info.id)
        if (!messageRef) continue

        const rawText = textChunks.join("\n").trim()
        const normalizedText = normalizeForConstraintMatch(rawText)
        if (!normalizedText) continue

        result.set(messageRef.toLowerCase(), {
            messageRef,
            messageId: msg.info.id,
            rawText,
            normalizedText,
        })
    }

    return result
}

/**
 * Extract optional `### Pinned Human Constraints` bullets from one or more LLM
 * outputs and deterministically verify each `[mNNNN]` quote against real human
 * user messages in the range. Unverified or hallucinated lines are dropped
 * silently (fail-closed). Pure and side-effect-free.
 */
export function extractAndVerifyConstraints(
    llmOutputs: string[],
    humanMessages: Map<string, HumanUserMessageEntry>,
): ArtifactPinnedConstraint[] {
    if (llmOutputs.length === 0 || humanMessages.size === 0) {
        return []
    }

    const lookup = new Map<string, HumanUserMessageEntry>()
    for (const [key, entry] of humanMessages.entries()) {
        lookup.set(key.toLowerCase(), entry)
        lookup.set(entry.messageRef.toLowerCase(), entry)
    }

    const verified: ArtifactPinnedConstraint[] = []
    const seen = new Set<string>()

    for (const output of llmOutputs) {
        if (typeof output !== "string" || output.length === 0) continue
        const lines = output.split(/\r?\n/)
        let inConstraintsSection = false
        let inFence = false

        for (const line of lines) {
            if (FENCE_RE.test(line)) {
                inFence = !inFence
                continue
            }
            if (inFence) continue

            if (CONSTRAINTS_HEADING_RE.test(line.trim())) {
                inConstraintsSection = true
                continue
            }
            if (inConstraintsSection && ANY_HEADING_RE.test(line.trim())) {
                inConstraintsSection = false
                continue
            }
            if (!inConstraintsSection) continue

            const match = CONSTRAINT_BULLET_RE.exec(line)
            if (!match) continue

            const ref = match[1]!.toLowerCase()
            const humanEntry = lookup.get(ref)
            if (!humanEntry) continue

            const unwrapped = unwrapOuterQuotes(match[2]!)
            const displayText = unwrapped.replace(/\s+/g, " ").trim()
            const matchQuote = normalizeQuoteForMatch(displayText)
            if (matchQuote.length < MIN_CONSTRAINT_QUOTE_CHARS) continue
            if (!humanEntry.normalizedText.includes(matchQuote)) continue

            const dedupeKey = `${humanEntry.messageRef.toLowerCase()}::${matchQuote}`
            if (seen.has(dedupeKey)) continue
            seen.add(dedupeKey)

            verified.push({
                messageRef: humanEntry.messageRef,
                messageId: humanEntry.messageId,
                text: displayText,
            })
        }
    }

    return applyConstraintCaps(verified)
}

/**
 * Strip canonical or LLM-echoed `### Pinned Human Constraints` and
 * `### Artifact Trail` sections without disturbing surrounding narrative
 * headings or fenced code examples. Pure and side-effect-free.
 */
export function stripRenderedArtifactsFooter(markdown: string): string {
    if (typeof markdown !== "string" || markdown.length === 0) {
        return ""
    }

    const lines = markdown.split(/\r?\n/)
    const kept: string[] = []
    let skipping = false
    let removedAny = false
    let inFence = false

    for (const line of lines) {
        const trimmed = line.trim()
        if (FENCE_RE.test(line)) {
            inFence = !inFence
            if (!skipping) {
                kept.push(line)
            }
            continue
        }
        if (inFence) {
            if (!skipping) {
                kept.push(line)
            }
            continue
        }

        if (ARTIFACT_OR_CONSTRAINT_HEADING_RE.test(trimmed)) {
            skipping = true
            removedAny = true
            continue
        }

        if (skipping) {
            if (TOP_LEVEL_SECTION_HEADING_RE.test(trimmed)) {
                skipping = false
                kept.push(line)
            }
            continue
        }

        kept.push(line)
    }

    const joined = kept.join("\n")
    if (!removedAny) {
        return joined.trim()
    }
    return joined.replace(/\n{3,}/g, "\n\n").trim()
}

function formatCommandManifestEntry(cmd: ArtifactCommandOutcome): string {
    const meta: string[] = [cmd.lastStatus]
    if (cmd.failCount > 0) {
        meta.push(`${cmd.failCount}/${cmd.runCount} failed`)
    } else if (cmd.runCount > 1) {
        meta.push(`${cmd.runCount} runs`)
    }
    const verdict = cmd.summaryLine ? `: ${cmd.summaryLine}` : ""
    return `${cmd.command} [${meta.join(", ")}${verdict}]`
}

/**
 * Format a compact read-only artifact manifest for injection into side-model
 * prompts. Returns `""` when `artifacts` is empty. Pure and side-effect-free.
 */
export function formatPromptArtifactManifest(artifacts?: BlockArtifacts): string {
    if (isEmptyBlockArtifacts(artifacts) || !artifacts) {
        return ""
    }

    const lines: string[] = []
    if (artifacts.modifiedFiles.length > 0) {
        const list = artifacts.modifiedFiles
            .map((file) => `${file.path} (${file.ops.join("+")} x${file.count})`)
            .join(", ")
        lines.push(`Modified (${artifacts.modifiedFiles.length}): ${list}`)
    }
    if (artifacts.inspectedFiles.length > 0) {
        lines.push(
            `Inspected (${artifacts.inspectedFiles.length}): ${artifacts.inspectedFiles.join(", ")}`,
        )
    }
    if (artifacts.symbols.length > 0) {
        lines.push(`Symbols (${artifacts.symbols.length}): ${artifacts.symbols.join(", ")}`)
    }
    if (artifacts.commands.length > 0) {
        const list = artifacts.commands.map(formatCommandManifestEntry).join("; ")
        lines.push(`Commands (${artifacts.commands.length}): ${list}`)
    }
    if (artifacts.constraints.length > 0) {
        const list = artifacts.constraints
            .map((c) => `[${c.messageRef}] "${c.text}"`)
            .join("; ")
        lines.push(`Pinned constraints (${artifacts.constraints.length}): ${list}`)
    }

    return lines.join("\n")
}

function formatCommandFooterBullet(cmd: ArtifactCommandOutcome): string {
    const details: string[] = []
    if (cmd.failCount > 0) {
        details.push(`${cmd.failCount}/${cmd.runCount} failed`)
    } else if (cmd.runCount > 1) {
        details.push(`${cmd.runCount} runs`)
    }
    if (cmd.summaryLine) {
        details.push(cmd.summaryLine)
    }
    const suffix = details.length > 0 ? ` (${details.join("; ")})` : ""
    return `  - \`${cmd.command}\` — ${cmd.lastStatus}${suffix}`
}

/**
 * Deterministically render canonical `### Pinned Human Constraints` and/or
 * `### Artifact Trail` markdown sections. Omits empty categories and returns
 * `""` when `artifacts` is empty. Pure and side-effect-free.
 */
export function renderArtifactsFooter(artifacts?: BlockArtifacts): string {
    if (isEmptyBlockArtifacts(artifacts) || !artifacts) {
        return ""
    }

    const sections: string[] = []

    if (artifacts.constraints.length > 0) {
        const constraintLines = [
            CONSTRAINTS_SECTION_HEADING,
            ...artifacts.constraints.map((c) => `- [${c.messageRef}] "${c.text}"`),
        ]
        sections.push(constraintLines.join("\n"))
    }

    const trailLines: string[] = []
    if (artifacts.modifiedFiles.length > 0) {
        const formatted = artifacts.modifiedFiles
            .map((file) => `\`${file.path}\` (${file.ops.join("+")} x${file.count})`)
            .join(", ")
        trailLines.push(`- Modified: ${formatted}`)
    }
    if (artifacts.inspectedFiles.length > 0) {
        const formatted = artifacts.inspectedFiles.map((file) => `\`${file}\``).join(", ")
        trailLines.push(`- Inspected: ${formatted}`)
    }
    if (artifacts.symbols.length > 0) {
        const formatted = artifacts.symbols.map((symbol) => `\`${symbol}\``).join(", ")
        trailLines.push(`- Symbols: ${formatted}`)
    }
    if (artifacts.commands.length > 0) {
        trailLines.push("- Commands:")
        for (const cmd of artifacts.commands) {
            trailLines.push(formatCommandFooterBullet(cmd))
        }
    }

    if (trailLines.length > 0) {
        sections.push([ARTIFACTS_SECTION_HEADING, ...trailLines].join("\n"))
    }

    return sections.join("\n\n")
}
