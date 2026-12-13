/**
 * DCP Prune/Unprune command handlers.
 * On-demand, LLM-free pruning of old tool outputs with batch-aware undo.
 *
 * Usage:
 *   /dcp prune --older-than 150 [--tools serena_*,codebase-memory-*] [--dry-run]
 *   /dcp prune --older-than 1 --top-5
 *   /dcp prune --older-than 1 --indexes 1,3-5
 *   /dcp unprune [--all]
 */
import type { Logger } from "../logger"
import type {
    SessionState,
    ToolParameterEntry,
    WithParts,
    ToolPruneDelta,
    ToolPruneEffects,
    PruneRowsSpec,
} from "../state"
import type { PluginConfig } from "../config"
import {
    canonicalizeToolName,
    collectProtectedSkillCallIds,
    isBreadcrumbInputTool,
    isSelfProtectedDcpTool,
    isSubagentToolName,
    isToolNameProtected,
    getFilePathsFromParameters,
    isFilePathProtected,
} from "../protected-patterns"
import { sendIgnoredMessage } from "../ui/notification"
import { getCurrentParams } from "../token-utils"
import { saveSessionState } from "../state/persistence"
import {
    flushPruneTokenCounter,
    commitReasoningPruneTokens,
    commitToolPruneDelta,
    undoToolPruneBatch,
    adjustOtherPruneTokens,
} from "../prune-accounting"
import {
    applyToolPruneEffects,
    estimateToolPruneDelta,
    PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "../messages/tool-pruning"
import { markSupersededOpportunityCalls } from "../messages/prune"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import { syncToolCache } from "../state/tool-cache"
import { isMessageCompacted } from "../state/utils"
import {
    getLastRealUserMessageIndex,
    isIgnoredUserMessage,
    PEER_MESSAGE_TOOL_NAME,
    isPeerMessageEnvelopePart,
    splitPeerMessageEnvelope,
    isAnsweredPeerMessage,
    type PeerMessageEnvelopePart,
} from "../messages/query"
import { countTokens, getTokenCalibrationScale, scaleTokenCount } from "../token-utils"
import { isAnthropicAssistantMessage } from "../messages/utils"

export interface PruneCommandContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
    args: string[]
    workingDirectory: string
    /** Internal selection preview used by the `all` alias. */
    pruneAllSelection?: boolean
    /** The all alias must never persist its internal selection preview. */
    suppressPrunePreview?: boolean
}

export interface UnpruneCommandContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
    args: string[]
}

export interface PruneCandidate {
    id: string
    entry: ToolParameterEntry
}

export interface PruneSkips {
    protected: number
    builtinSkip: number
    compressed: number
    alreadyPruned: number
}

export interface PruneResolution {
    candidates: PruneCandidate[]
    /** Request-local IDs with real baseline work wholly suppressed by exclusions. */
    excludedToolIds?: Set<string>
    skips: PruneSkips
    globMatched: number
    youngestEligibleAge: number | null
}

export type { PruneRowsSpec }

export interface PruneResolutionOptions extends Partial<ToolPruneExclusions> {
    olderThan: number
    toolGlobs?: string[]
    toolArguments?: boolean
    excludeActiveTurnPeerMessages?: boolean
    workingDirectory?: string
    allowedMessageIds?: ReadonlySet<string>
}

export function resolveListingUnlistedMessages(
    state: SessionState,
    messages: WithParts[],
    listing: SessionState["delegatedCompressListing"] = state.delegatedCompressListing,
): WithParts[] {
    const listedIds = new Set((listing?.rows ?? []).flatMap((r) => r.messageIds))
    let maxListedIndex = -1
    if (listedIds.size > 0) {
        for (let idx = 0; idx < messages.length; idx++) {
            if (listedIds.has(messages[idx]!.info.id)) {
                maxListedIndex = idx
            }
        }
    }
    if (maxListedIndex < 0) return []
    return messages
        .slice(0, maxListedIndex + 1)
        .filter(
            (msg) =>
                !listedIds.has(msg.info.id) &&
                msg.info.time.created >= state.lastCompaction &&
                !msg.info.id.startsWith("msg_dcp_summary_") &&
                !isMessageCompacted(state, msg) &&
                !isIgnoredUserMessage(msg),
        )
}

export function resolveListingTailMessages(
    state: SessionState,
    messages: WithParts[],
    listing: SessionState["delegatedCompressListing"] = state.delegatedCompressListing,
): WithParts[] {
    const listedIds = new Set((listing?.rows ?? []).flatMap((r) => r.messageIds))
    let maxListedIndex = -1
    if (listedIds.size > 0) {
        for (let idx = 0; idx < messages.length; idx++) {
            if (listedIds.has(messages[idx]!.info.id)) {
                maxListedIndex = idx
            }
        }
    }
    return messages
        .slice(maxListedIndex + 1)
        .filter(
            (msg) =>
                msg.info.time.created >= state.lastCompaction &&
                !msg.info.id.startsWith("msg_dcp_summary_") &&
                !isMessageCompacted(state, msg) &&
                !isIgnoredUserMessage(msg),
        )
}

export function resolvePruneRowsMessageIds(
    state: SessionState,
    messages: WithParts[],
    rowsSpec: PruneRowsSpec,
    listing: SessionState["delegatedCompressListing"] = state.delegatedCompressListing,
): Set<string> {
    if (!listing || listing.compaction !== state.lastCompaction) {
        throw new Error(
            'No active topics listing found for --rows; run dcp_opportunity or dcp_compress({ args: "topics" }) first, or omit --rows.',
        )
    }
    for (const r of rowsSpec.rows) {
        if (!Number.isInteger(r) || r < 1 || r > listing.rows.length) {
            throw new Error(
                `Row #${r} is out of range (listing has ${listing.rows.length} row(s)).`,
            )
        }
    }
    const allowedMessageIds = new Set<string>()
    for (const r of rowsSpec.rows) {
        for (const id of listing.rows[r - 1]!.messageIds) {
            allowedMessageIds.add(id)
        }
    }
    if (rowsSpec.includeUnlisted) {
        for (const msg of resolveListingUnlistedMessages(state, messages, listing)) {
            allowedMessageIds.add(msg.info.id)
        }
    }
    if (rowsSpec.includeTail) {
        for (const msg of resolveListingTailMessages(state, messages, listing)) {
            allowedMessageIds.add(msg.info.id)
        }
    }
    return allowedMessageIds
}

const BUILTIN_SKIP_TOOLS = new Set(["question", "edit", "write"])

export function collectCoveredToolIds(state: SessionState, messages: WithParts[]): Set<string> {
    const covered = new Set<string>()
    for (const msg of messages) {
        const entry = state.prune.messages.byMessageId.get(msg.info.id)
        if (!entry || entry.activeBlockIds.length === 0) {
            continue
        }
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type === "tool" && part.callID) {
                covered.add(part.callID)
            } else if (msg.info.role === "user" && isPeerMessageEnvelopePart(part)) {
                covered.add(part.id)
            }
        }
    }
    return covered
}

/**
 * Resolve request eligibility without mutating marks or source history. Synchronous;
 * exclusions classify real new effects without tokenization. Effect-copy errors propagate.
 */
export function resolvePruneCandidates(
    state: SessionState,
    config: PluginConfig,
    messages: WithParts[],
    options: PruneResolutionOptions,
): PruneResolution {
    const explicit = !!options.toolGlobs && options.toolGlobs.length > 0
    const covered = collectCoveredToolIds(state, messages)
    const inFlightCovered = new Set<string>()
    if (state.inFlightCompress) {
        for (const id of state.inFlightCompress.toolIds) inFlightCovered.add(id)
        for (const msg of messages) {
            if (!state.inFlightCompress.messageIds.has(msg.info.id)) continue
            for (const part of msg.parts ?? []) {
                if (part.type === "tool" && part.callID) inFlightCovered.add(part.callID)
                else if (isPeerMessageEnvelopePart(part)) inFlightCovered.add(part.id)
            }
        }
    }
    const skips: PruneSkips = { protected: 0, builtinSkip: 0, compressed: 0, alreadyPruned: 0 }
    const candidates: PruneCandidate[] = []
    const hasExclusions =
        options.skipToolOutputs ||
        options.skipSubagents ||
        options.skipSubagentsInputs ||
        options.skipSubagentsOutputs
    const parts = collectToolPruneParts(state, messages, options.excludeActiveTurnPeerMessages)
    let partMessageIds: Map<string, string> | undefined
    if (options.allowedMessageIds) {
        partMessageIds = new Map<string, string>()
        for (const msg of messages) {
            for (const part of msg.parts ?? []) {
                if (part.type === "tool" && part.callID) {
                    partMessageIds.set(part.callID, msg.info.id)
                } else if (msg.info.role === "user" && isPeerMessageEnvelopePart(part)) {
                    partMessageIds.set(part.id, msg.info.id)
                }
            }
        }
    }
    const protectedSkillCallIds = collectProtectedSkillCallIds(state, config, messages)
    const excludedToolIds = new Set<string>()
    let globMatched = 0
    let youngestEligibleAge: number | null = null
    for (const [id, entry] of state.toolParameters) {
        if (isSelfProtectedDcpTool(entry.tool) || protectedSkillCallIds.has(id)) continue
        if (entry.tool === PEER_MESSAGE_TOOL_NAME && !parts.has(id)) continue
        if (options.allowedMessageIds) {
            const msgId = partMessageIds?.get(id)
            if (!msgId || !options.allowedMessageIds.has(msgId)) continue
        }
        const age = state.currentTurn - entry.turn
        if (age < options.olderThan) {
            continue
        }
        if (entry.status !== "completed" && entry.status !== "error") {
            continue
        }
        if (youngestEligibleAge === null || age < youngestEligibleAge) {
            youngestEligibleAge = age
        }
        if (explicit) {
            if (!isToolNameProtected(entry.tool, options.toolGlobs!)) {
                continue
            }
            globMatched++
        }
        if (inFlightCovered.has(id)) {
            skips.compressed++
            continue
        }
        if (!explicit) {
            // Existing prunes take precedence in skip reporting over protection categories.
            if (
                state.prune.tools.has(id) &&
                (!options.toolArguments ||
                    state.prune.toolArguments.has(id) ||
                    isBreadcrumbInputTool(entry.tool))
            ) {
                skips.alreadyPruned++
                continue
            }
            if (BUILTIN_SKIP_TOOLS.has(entry.tool)) {
                skips.builtinSkip++
                continue
            }
            if (isToolNameProtected(entry.tool, config.commands.protectedTools)) {
                skips.protected++
                continue
            }
            if (config.protectedFilePatterns.length > 0) {
                const part = parts.get(id)
                const partInput =
                    part && !isPeerMessageEnvelopePart(part) ? part.state?.input : undefined
                const filePaths = [
                    ...new Set([
                        ...getFilePathsFromParameters(entry.tool, partInput),
                        ...getFilePathsFromParameters(entry.tool, entry.parameters),
                    ]),
                ]
                if (
                    isFilePathProtected(
                        filePaths,
                        config.protectedFilePatterns,
                        options.workingDirectory,
                    )
                ) {
                    skips.protected++
                    continue
                }
            }
        }
        if (covered.has(id)) {
            skips.compressed++
            continue
        }
        if (
            explicit &&
            state.prune.tools.has(id) &&
            (!options.toolArguments ||
                state.prune.toolArguments.has(id) ||
                isBreadcrumbInputTool(entry.tool))
        ) {
            skips.alreadyPruned++
            continue
        }
        const partForStatus = parts.get(id)
        const effectiveStatus =
            partForStatus && !isPeerMessageEnvelopePart(partForStatus)
                ? (partForStatus.state?.status ?? entry.status)
                : entry.status
        if (isBreadcrumbInputTool(entry.tool) && effectiveStatus === "error") {
            continue
        }
        if (hasExclusions) {
            const part = parts.get(id)
            if (!part || !isPrunablePart(part))
                continue
            const current = currentToolPruneEffects(state, id)
            const target = resolveToolPruneTarget(
                part,
                current,
                !!options.toolArguments,
                explicit,
                options,
            )
            if (!hasNewToolPruneEffects(part, current, target)) {
                const baseline = resolveToolPruneTarget(
                    part,
                    current,
                    !!options.toolArguments,
                    explicit,
                    {},
                )
                if (hasNewToolPruneEffects(part, current, baseline)) excludedToolIds.add(id)
                continue
            }
        }
        candidates.push({ id, entry })
    }
    return {
        candidates,
        skips,
        globMatched,
        youngestEligibleAge,
        ...(excludedToolIds.size ? { excludedToolIds } : {}),
    }
}

export const MAX_PRUNE_BATCHES = 20

export interface ParsedPruneArgs {
    toolArguments: boolean
    skipToolOutputs: boolean
    skipSubagents: boolean
    skipSubagentsInputs: boolean
    skipSubagentsOutputs: boolean
    olderThan?: number
    toolGlobs?: string[]
    rowsSpec?: PruneRowsSpec
    indexes?: number[]
    topN?: number
    reasoning?: boolean
    dryRun: boolean
    error?: string
}

export type ToolPruneExclusions = Pick<
    ParsedPruneArgs,
    "skipToolOutputs" | "skipSubagents" | "skipSubagentsInputs" | "skipSubagentsOutputs"
>

export interface ToolGroup {
    tool: string
    count: number
    tokens: number
    ids: string[]
}

export interface ReasoningCandidate {
    id: string
    tokenCount: number
    providerReported: boolean
}

function reasoningStepIsComplete(parts: any[], partIndex: number, laterAssistantMessage: boolean): boolean {
    return (
        laterAssistantMessage ||
        parts.slice(partIndex + 1).some(
            (part) => part.type === "step-finish" || part.type === "step-start",
        )
    )
}

/** Resolve old reasoning blocks without touching active assistant/tool-loop context. */
export function resolveReasoningCandidates(
    state: SessionState,
    messages: WithParts[],
    olderThan: number,
    scaleOverride?: number,
    allowedMessageIds?: ReadonlySet<string>,
): ReasoningCandidate[] {
    const lastUserIndex = getLastRealUserMessageIndex(messages)
    if (lastUserIndex < 0 && !state.isSubAgent) return []

    const scale = scaleOverride ?? getTokenCalibrationScale(messages, state)
    let turnCounter = 0
    const candidates: ReasoningCandidate[] = []
    let prefixBlocked = false
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
        const msg = messages[messageIndex]
        if (isMessageCompacted(state, msg)) continue
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        const subagentNonAnthropic = state.isSubAgent && !isAnthropicAssistantMessage(msg)
        const laterAssistantMessage = subagentNonAnthropic && messages
            .slice(messageIndex + 1)
            .some((later) => later.info.role === "assistant" && !isMessageCompacted(state, later))
        const partTurns = new Map<number, number>()
        const stepReasoning: number[] = []
        const finishTokens = new Map<number, number>()
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i] as any
            if (part.type === "step-start") {
                turnCounter++
                stepReasoning.length = 0
            } else if (part.type === "reasoning") {
                partTurns.set(i, turnCounter)
                stepReasoning.push(i)
            } else if (part.type === "step-finish") {
                const tokens = Number(part.tokens?.reasoning ?? 0)
                if (tokens > 0 && stepReasoning.length > 0) {
                    stepReasoning.forEach((partIndex, index) => {
                        finishTokens.set(
                            partIndex,
                            Math.floor(tokens / stepReasoning.length) +
                                (index < tokens % stepReasoning.length ? 1 : 0),
                        )
                    })
                }
                stepReasoning.length = 0
            }
        }
        if (
            msg.info.role !== "assistant" ||
            (!subagentNonAnthropic && (lastUserIndex < 0 || messageIndex >= lastUserIndex)) ||
            prefixBlocked ||
            state.inFlightCompress?.messageIds.has(msg.info.id)
        )
            continue
        // An open step has no step-finish token count; it uses text fallback below.
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i] as any
            if (part.type !== "reasoning" || typeof part.id !== "string") continue
            if (state.prune.reasoning.has(part.id)) continue
            const effectiveOlderThan = subagentNonAnthropic ? Math.max(1, olderThan) : olderThan
            if (state.currentTurn - (partTurns.get(i) ?? 0) < effectiveOlderThan) {
                prefixBlocked = true
                break
            }
            if (subagentNonAnthropic && !reasoningStepIsComplete(parts as any[], i, laterAssistantMessage))
                continue
            if (allowedMessageIds && !allowedMessageIds.has(msg.info.id)) continue
            candidates.push({
                id: part.id,
                tokenCount: finishTokens.has(i)
                    ? finishTokens.get(i)!
                    : scaleTokenCount(countTokens(part.text ?? ""), scale),
                providerReported: finishTokens.has(i),
            })
        }
    }
    return candidates
}

/** Resolve eligible old reasoning IDs without tokenizing text parts. */
export function resolveEligibleReasoningIds(
    state: SessionState,
    messages: WithParts[],
    olderThan: number,
    allowedMessageIds?: ReadonlySet<string>,
): Set<string> {
    const lastUserIndex = getLastRealUserMessageIndex(messages)
    const eligible = new Set<string>()
    if (lastUserIndex < 0 && !state.isSubAgent) return eligible

    let turnCounter = 0
    let prefixBlocked = false
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
        const msg = messages[messageIndex]
        if (isMessageCompacted(state, msg)) continue
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        const subagentNonAnthropic = state.isSubAgent && !isAnthropicAssistantMessage(msg)
        const laterAssistantMessage = subagentNonAnthropic && messages
            .slice(messageIndex + 1)
            .some((later) => later.info.role === "assistant" && !isMessageCompacted(state, later))
        const partTurns = new Map<number, number>()
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i] as any
            if (part.type === "step-start") {
                turnCounter++
            } else if (part.type === "reasoning") {
                partTurns.set(i, turnCounter)
            }
        }
        if (
            msg.info.role !== "assistant" ||
            (!subagentNonAnthropic && (lastUserIndex < 0 || messageIndex >= lastUserIndex)) ||
            prefixBlocked ||
            state.inFlightCompress?.messageIds.has(msg.info.id)
        )
            continue
        for (let i = 0; i < parts.length; i++) {
            const part = parts[i] as any
            if (part.type !== "reasoning" || typeof part.id !== "string") continue
            if (state.prune.reasoning.has(part.id)) continue
            const effectiveOlderThan = subagentNonAnthropic ? Math.max(1, olderThan) : olderThan
            if (state.currentTurn - (partTurns.get(i) ?? 0) < effectiveOlderThan) {
                prefixBlocked = true
                break
            }
            if (subagentNonAnthropic && !reasoningStepIsComplete(parts as any[], i, laterAssistantMessage))
                continue
            if (allowedMessageIds && !allowedMessageIds.has(msg.info.id)) continue
            eligible.add(part.id)
        }
    }
    return eligible
}

export function reasoningSourceLabel(candidates: ReasoningCandidate[]): string {
    const reported = candidates.filter((candidate) => candidate.providerReported).length
    const estimated = candidates.length - reported
    if (reported === 0) return "estimated"
    if (estimated === 0) return "provider-reported"
    return `${reported} provider-reported + ${estimated} estimated`
}

function isValidPruneRowsSpec(value: unknown): value is PruneRowsSpec {
    if (!value || typeof value !== "object") return false
    const spec = value as PruneRowsSpec
    return (
        Array.isArray(spec.rows) &&
        spec.rows.every((row) => Number.isSafeInteger(row) && row >= 1) &&
        typeof spec.includeTail === "boolean" &&
        (spec.includeUnlisted === undefined || typeof spec.includeUnlisted === "boolean")
    )
}

function sameRowsSpec(a?: PruneRowsSpec, b?: PruneRowsSpec): boolean {
    if (!a && !b) return true
    if (!a || !b) return false
    return (
        a.includeTail === b.includeTail &&
        Boolean(a.includeUnlisted) === Boolean(b.includeUnlisted) &&
        a.rows.length === b.rows.length &&
        a.rows.every((row, index) => row === b.rows[index])
    )
}

function isValidPrunePreview(
    value: unknown,
): value is NonNullable<SessionState["prune"]["preview"]> {
    if (!value || typeof value !== "object") return false
    const preview = value as SessionState["prune"]["preview"]
    return (
        preview !== null &&
        Number.isSafeInteger(preview.olderThan) &&
        preview.olderThan > 0 &&
        (preview.toolGlobs === undefined ||
            (Array.isArray(preview.toolGlobs) &&
                preview.toolGlobs.every((glob) => typeof glob === "string"))) &&
        (preview.rowsSpec === undefined || isValidPruneRowsSpec(preview.rowsSpec)) &&
        (preview.listingId === undefined || typeof preview.listingId === "string") &&
        Array.isArray(preview.groups) &&
        preview.groups.every(
            (group) =>
                !!group &&
                typeof group.tool === "string" &&
                Array.isArray(group.ids) &&
                group.ids.every((id) => typeof id === "string"),
        )
    )
}

export function parseIndexSpec(spec: string): { indexes?: number[]; error?: string } {
    const indexes = new Set<number>()
    const parts = spec
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    if (parts.length === 0) {
        return { error: "--indexes requires values like 1,2,3 or 1-5" }
    }
    for (const part of parts) {
        const rangeMatch = part.match(/^(\d+)-(\d+)$/)
        if (rangeMatch) {
            const start = parseInt(rangeMatch[1], 10)
            const end = parseInt(rangeMatch[2], 10)
            if (
                !Number.isSafeInteger(start) ||
                !Number.isSafeInteger(end) ||
                start < 1 ||
                end < start
            ) {
                return { error: `Invalid index range: ${part}` }
            }
            for (let i = start; i <= end; i++) indexes.add(i)
        } else if (/^\d+$/.test(part)) {
            const n = parseInt(part, 10)
            if (!Number.isSafeInteger(n) || n < 1) {
                return { error: `Index must be >= 1: ${part}` }
            }
            indexes.add(n)
        } else {
            return { error: `Invalid index spec: ${part} (use numbers or ranges like 1-5)` }
        }
    }
    return { indexes: [...indexes].sort((a, b) => a - b) }
}

export function parseRowsSpec(spec: string): { rowsSpec?: PruneRowsSpec; error?: string } {
    const trimmed = spec.trim()
    if (!trimmed) {
        return {
            error: "--rows requires row numbers, ranges, unlisted, or tail (e.g. 2, 2-4, 4,tail, unlisted,tail)",
        }
    }
    const rowSet = new Set<number>()
    let includeTail = false
    let includeUnlisted = false
    const parts = spec.split(",")
    for (const rawPart of parts) {
        const part = rawPart.trim()
        if (!part) {
            return {
                error: "--rows contains an empty token (use e.g. 2, 2-4, 4,tail, unlisted, or tail)",
            }
        }
        const lower = part.toLowerCase()
        if (lower === "tail") {
            includeTail = true
            continue
        }
        if (lower === "unlisted") {
            includeUnlisted = true
            continue
        }
        const rangeMatch = part.match(/^(\d+)-(\d+)$/)
        if (rangeMatch) {
            const start = parseInt(rangeMatch[1]!, 10)
            const end = parseInt(rangeMatch[2]!, 10)
            if (
                !Number.isSafeInteger(start) ||
                !Number.isSafeInteger(end) ||
                start < 1 ||
                end < start
            ) {
                return { error: `Invalid --rows range: ${part}` }
            }
            for (let r = start; r <= end; r++) rowSet.add(r)
        } else if (/^\d+$/.test(part)) {
            const n = parseInt(part, 10)
            if (!Number.isSafeInteger(n) || n < 1) {
                return { error: `Row number must be >= 1: ${part}` }
            }
            rowSet.add(n)
        } else {
            return {
                error: `Invalid --rows spec: ${part} (use positive numbers, ranges like 2-4, unlisted, or tail)`,
            }
        }
    }
    return {
        rowsSpec: {
            rows: [...rowSet].sort((a, b) => a - b),
            includeTail,
            ...(includeUnlisted ? { includeUnlisted: true } : {}),
        },
    }
}

export function parsePruneArgs(args: string[]): ParsedPruneArgs {
    const defaults: ParsedPruneArgs = {
        dryRun: false,
        toolArguments: false,
        skipToolOutputs: false,
        skipSubagents: false,
        skipSubagentsInputs: false,
        skipSubagentsOutputs: false,
    }
    const parsed = { ...defaults }
    for (let i = 0; i < args.length; i++) {
        const arg = args[i]
        if (arg === "--older-than") {
            const raw = args[++i]
            const value = raw !== undefined ? Number(raw) : NaN
            if (!Number.isInteger(value) || value < 1) {
                return {
                    ...defaults,
                    error: "--older-than requires a positive integer (LLM steps)",
                }
            }
            parsed.olderThan = value
        } else if (arg === "--tools") {
            const raw = args[++i]
            if (!raw) {
                return {
                    ...defaults,
                    error: "--tools requires comma-separated tool globs",
                }
            }
            const globs = raw
                .split(",")
                .map((g) => g.trim())
                .filter(Boolean)
            if (globs.length === 0) {
                return {
                    ...defaults,
                    error: "--tools requires comma-separated tool globs",
                }
            }
            parsed.toolGlobs = globs
        } else if (arg === "--rows") {
            const raw = args[++i]
            if (raw === undefined) {
                return {
                    ...defaults,
                    error: "--rows requires row numbers, ranges, or tail (e.g. 2, 2-4, 4,tail)",
                }
            }
            const spec = parseRowsSpec(raw)
            if (spec.error) {
                return { ...defaults, error: spec.error }
            }
            parsed.rowsSpec = spec.rowsSpec
        } else if (arg === "--indexes") {
            const raw = args[++i]
            if (!raw) {
                return {
                    ...defaults,
                    error: "--indexes requires values like 1,2,3 or 1-5",
                }
            }
            const spec = parseIndexSpec(raw)
            if (spec.error) {
                return { ...defaults, error: spec.error }
            }
            parsed.indexes = spec.indexes
        } else if (arg.startsWith("--top-")) {
            const rawTop = arg.slice("--top-".length)
            const topN = /^\d+$/.test(rawTop) ? Number(rawTop) : NaN
            if (!Number.isSafeInteger(topN) || topN < 1) {
                return {
                    ...defaults,
                    error: "--top-N requires a positive integer",
                }
            }
            parsed.topN = topN
        } else if (arg === "--dry-run") {
            parsed.dryRun = true
        } else if (arg === "--reasoning") {
            parsed.reasoning = true
        } else if (arg === "--tool-arguments") {
            parsed.toolArguments = true
        } else if (arg === "--skip-tool-outputs") {
            parsed.skipToolOutputs = true
        } else if (arg === "--skip-subagents") {
            parsed.skipSubagents = true
        } else if (arg === "--skip-subagents-inputs") {
            parsed.skipSubagentsInputs = true
        } else if (arg === "--skip-subagents-outputs") {
            parsed.skipSubagentsOutputs = true
        } else {
            return { ...defaults, error: `Unknown option: ${arg}` }
        }
    }
    if (parsed.olderThan === undefined) {
        return { ...parsed, error: "Missing required --older-than <steps>" }
    }
    if (parsed.indexes && parsed.topN !== undefined) {
        return { ...parsed, error: "--indexes and --top-N are mutually exclusive" }
    }
    return parsed
}

const PRUNE_USAGE = [
    "Usage: /dcp prune --older-than <steps> [--rows <spec>] [--tools <globs>] [--reasoning] [--tool-arguments] [skip flags] [--indexes <list> | --top-N] [--dry-run]",
    "",
    "  --older-than <steps>  Prune completed/errored tool outputs aged ≥ <steps> LLM steps",
    "  --rows <spec>         Scope pruning to active topic listing rows / unlisted / tail (e.g. 2, 2-4, 4,tail, unlisted,tail)",
    "  --tools <globs>       Comma-separated tool-name globs; explicit selection overrides protection",
    "  --indexes <list>      Select rows from the last matching dry-run preview (e.g. 1,3-5)",
    "  --top-N               Select the preview's top N rows (e.g. --top-5)",
    "  --reasoning           Also remove all eligible old reasoning parts (oldest-first)",
    "  --tool-arguments      Explicitly remove whole arguments of selected, non-excluded calls",
    "  --skip-tool-outputs   Keep results and disable legacy default question/error input scrubs",
    "  --skip-subagents      Keep both task inputs and outputs; equivalent to both narrower skips",
    "  --skip-subagents-inputs Keep task briefs, including errored-task input strings",
    "  --skip-subagents-outputs Keep task findings; argument removal still requires opt-in",
    "                        Repeat argument and skip flags on apply; previews do not enable them",
    "  --dry-run             List candidates + estimated savings without pruning",
    "",
    "  Preview first with --dry-run and the same --older-than; --tools may be omitted on apply.",
    "  --indexes and --top-N are mutually exclusive; both compose with --tools.",
    "  Outputs are pruned by default; whole arguments are not. Skip flags win and do not restore earlier prunes.",
    "  /dcp prune all ignores ordinary protections but preserves task inputs and outputs, even with --tool-arguments.",
    "  Omit all/--tools to respect ordinary protections.",
    "  To deliberately prune tasks, use --tools task without all. Use --older-than N --top-5 to select the top 5 groups.",
    "  Answered inbound [Peer message · ...] envelopes are indexed as tool group peer_message (header line preserved on prune).",
    "  peer_start/peer_send --tool-arguments preserves routing fields while stubbing bulky message payloads as [pruned peer message: <N> chars].",
    "  write/edit --tool-arguments preserve path/filePath while stubbing bulky file content.",
    "  Reasoning stays eligible only before the latest user message; unprune cannot restore it.",
    "  Reasoning estimates use positive step-finish provider tokens split across that step's parts; zero/missing counts use text estimates.",
    "",
    "Example: /dcp prune --older-than 150 --tools serena_*,codebase-memory-* --dry-run",
    "Example: /dcp prune --older-than 1 --top-5",
    "Example: /dcp prune --older-than 1 --tools peer_message --dry-run",
    "Example: /dcp prune --older-than 1 --indexes 1,3-5",
    "Example: /dcp prune --older-than 1 --tools * --tool-arguments --skip-tool-outputs --dry-run",
    "Example: /dcp prune --older-than 1 --tools * --tool-arguments --skip-subagents-inputs --dry-run",
].join("\n")

function boxLines(title: string): string[] {
    return [
        "╭───────────────────────────────────────────────────────────╮",
        `│${title.padEnd(59)}│`,
        "╰───────────────────────────────────────────────────────────╯",
        "",
    ]
}

export function buildOrderedGroups(candidates: PruneCandidate[]): ToolGroup[] {
    const groups = new Map<string, ToolGroup>()
    for (const { id, entry } of candidates) {
        const group = groups.get(entry.tool) ?? { tool: entry.tool, count: 0, tokens: 0, ids: [] }
        group.count += 1
        group.tokens += entry.tokenCount ?? 0
        group.ids.push(id)
        groups.set(entry.tool, group)
    }
    return [...groups.values()].sort(
        (a, b) => b.tokens - a.tokens || (a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0),
    )
}

export function selectGroupsByIndex(groups: ToolGroup[], indexes: number[]): ToolGroup[] {
    const selected: ToolGroup[] = []
    for (const idx of indexes) {
        if (idx >= 1 && idx <= groups.length) {
            selected.push(groups[idx - 1])
        }
    }
    return selected
}

type PrunablePart = ToolPart | PeerMessageEnvelopePart

type RequestToolPruneEstimate = {
    state: unknown
    tool: string
    scale: number
    deltas: Map<string, ToolPruneDelta>
}
type RequestToolPruneEstimateMemo = WeakMap<object, RequestToolPruneEstimate>

function isPrunablePart(part: PrunablePart): boolean {
    if (isPeerMessageEnvelopePart(part)) return true
    return (
        part.type === "tool" &&
        !isSelfProtectedDcpTool(part.tool) &&
        (part.state.status === "completed" || part.state.status === "error")
    )
}

function collectToolPruneParts(
    state: SessionState,
    messages: WithParts[],
    excludeActiveTurnPeerMessages = false,
): Map<string, PrunablePart> {
    const parts = new Map<string, PrunablePart>()
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
        const message = messages[messageIndex]
        if (isMessageCompacted(state, message)) continue
        if (message.info.role === "user") {
            if (
                !isAnsweredPeerMessage(messages, messageIndex, {
                    isCompacted: (m) => isMessageCompacted(state, m),
                    excludeActiveTurn: excludeActiveTurnPeerMessages,
                })
            ) {
                continue
            }
            for (const part of message.parts) {
                if (isPeerMessageEnvelopePart(part)) parts.set(part.id, part)
            }
            continue
        }
        for (const part of message.parts) if (part.type === "tool") parts.set(part.callID, part)
    }
    return parts
}

export function currentToolPruneEffects(state: SessionState, id: string): ToolPruneEffects {
    return {
        defaultPruned: state.prune.tools.has(id),
        argumentsPruned: state.prune.toolArguments.has(id),
        explicitDefault: state.prune.explicitTools.has(id),
        explicitArguments: state.prune.explicitToolArguments.has(id),
    }
}

export function resolveToolPruneTarget(
    part: PrunablePart,
    current: ToolPruneEffects,
    toolArguments: boolean,
    explicit: boolean,
    exclusions: Partial<ToolPruneExclusions>,
): ToolPruneEffects {
    if (isPeerMessageEnvelopePart(part)) {
        const { body } = splitPeerMessageEnvelope(part.text)
        const addDefault =
            !current.defaultPruned &&
            !exclusions.skipToolOutputs &&
            body !== PRUNED_TOOL_OUTPUT_REPLACEMENT
        return {
            defaultPruned: current.defaultPruned || addDefault,
            argumentsPruned: false,
            explicitDefault: current.explicitDefault || (addDefault && explicit),
            explicitArguments: false,
        }
    }
    const task = isSubagentToolName(part.tool)
    const breadcrumb = isBreadcrumbInputTool(part.tool)
    const skipTaskInputs = task && (exclusions.skipSubagents || exclusions.skipSubagentsInputs)
    const skipDefaults =
        exclusions.skipToolOutputs ||
        (task && (exclusions.skipSubagents || exclusions.skipSubagentsOutputs)) ||
        ((skipTaskInputs || breadcrumb) && part.state.status === "error")
    const hostCleared = part.state.status === "completed" && !!part.state.time?.compacted
    const addDefault =
        !current.defaultPruned &&
        !skipDefaults &&
        (!hostCleared || (part.tool === "question" && part.state.input?.questions !== undefined))
    const addArguments =
        !current.argumentsPruned &&
        toolArguments &&
        !skipTaskInputs &&
        !breadcrumb
    return {
        defaultPruned: current.defaultPruned || addDefault,
        argumentsPruned: current.argumentsPruned || addArguments,
        explicitDefault: current.explicitDefault || (addDefault && explicit),
        explicitArguments: current.explicitArguments || (addArguments && explicit),
    }
}

// Classification needs real semantic effects, not a baseline token estimate for
// content this request will retain. Copies also keep source history read-only.
function hasNewToolPruneEffects(
    part: PrunablePart,
    current: ToolPruneEffects,
    target: ToolPruneEffects,
): boolean {
    if (effectFlagsKey(current, current) === effectFlagsKey(current, target)) return false
    if (isPeerMessageEnvelopePart(part)) {
        const { body } = splitPeerMessageEnvelope(part.text)
        return (
            !current.defaultPruned &&
            target.defaultPruned &&
            body !== PRUNED_TOOL_OUTPUT_REPLACEMENT
        )
    }
    const effective = structuredClone(part)
    applyToolPruneEffects(effective, current)
    const before = JSON.stringify(effective.state)
    applyToolPruneEffects(effective, target)
    return before !== JSON.stringify(effective.state)
}

function effectFlagsKey(current: ToolPruneEffects, target: ToolPruneEffects): string {
    return [
        current.defaultPruned,
        current.argumentsPruned,
        current.explicitDefault,
        current.explicitArguments,
        target.defaultPruned,
        target.argumentsPruned,
        target.explicitDefault,
        target.explicitArguments,
    ]
        .map((enabled) => (enabled ? "1" : "0"))
        .join("")
}

function estimatePeerMessagePruneDelta(
    part: PeerMessageEnvelopePart,
    current: ToolPruneEffects,
    target: ToolPruneEffects,
    scale: number = 1,
): ToolPruneDelta {
    const { body } = splitPeerMessageEnvelope(part.text)
    const defaultChanged =
        !current.defaultPruned &&
        target.defaultPruned &&
        body !== PRUNED_TOOL_OUTPUT_REPLACEMENT
    const defaultTokens = defaultChanged
        ? Math.max(
              0,
              scaleTokenCount(countTokens(body), scale) -
                  scaleTokenCount(countTokens(PRUNED_TOOL_OUTPUT_REPLACEMENT), scale),
          )
        : 0
    return {
        defaultTokens,
        argumentTokens: 0,
        totalTokens: defaultTokens,
        defaultChanged,
        argumentsChanged: false,
    }
}

export function cachedToolPruneDelta(
    part: PrunablePart,
    current: ToolPruneEffects,
    target: ToolPruneEffects,
    memo?: RequestToolPruneEstimateMemo,
    scale: number = 1,
): ToolPruneDelta {
    if (isPeerMessageEnvelopePart(part)) {
        return estimatePeerMessagePruneDelta(part, current, target, scale)
    }
    if (!memo) return estimateToolPruneDelta(part, current, target, scale)

    let estimate = memo.get(part)
    if (
        !estimate ||
        estimate.state !== part.state ||
        estimate.tool !== part.tool ||
        estimate.scale !== scale
    ) {
        estimate = { state: part.state, tool: part.tool, scale, deltas: new Map() }
        memo.set(part, estimate)
    }
    const key = effectFlagsKey(current, target)
    const cached = estimate.deltas.get(key)
    if (cached) return cached

    const delta = estimateToolPruneDelta(part, current, target, scale)
    estimate.deltas.set(key, delta)
    return delta
}

/**
 * Resolve additive component work from actual source parts, preserving cache/rank
 * weights. Read-only and synchronous; missing/active/compacted-history calls cannot
 * acquire marks. Estimation errors propagate without committing state.
 */
export function resolveToolPruneWork(
    state: SessionState,
    messages: WithParts[],
    candidates: PruneCandidate[],
    toolArguments: boolean,
    explicit: boolean,
    exclusions: Partial<ToolPruneExclusions> & { excludeActiveTurnPeerMessages?: boolean } = {},
    protectedSkillCallIds?: ReadonlySet<string>,
    scaleOverride?: number,
) {
    return resolveToolPruneWorkWithMemo(
        state,
        messages,
        candidates,
        toolArguments,
        explicit,
        exclusions,
        undefined,
        protectedSkillCallIds,
        scaleOverride,
    )
}

/**
 * Request-local reuse is safe only for synchronous planning passes: callers create
 * the WeakMap inside one manual-command invocation, and do not mutate source parts
 * or prune marks between resolver passes. State/tool references and every effect
 * flag must still match before a computed delta is reused.
 */
function resolveToolPruneWorkWithMemo(
    state: SessionState,
    messages: WithParts[],
    candidates: PruneCandidate[],
    toolArguments: boolean,
    explicit: boolean,
    exclusions: Partial<ToolPruneExclusions> & { excludeActiveTurnPeerMessages?: boolean },
    memo?: RequestToolPruneEstimateMemo,
    protectedSkillCallIds: ReadonlySet<string> = collectProtectedSkillCallIds(
        state,
        undefined,
        messages,
    ),
    scaleOverride?: number,
) {
    const scale = scaleOverride ?? getTokenCalibrationScale(messages, state)
    const parts = collectToolPruneParts(
        state,
        messages,
        exclusions.excludeActiveTurnPeerMessages,
    )
    return candidates.flatMap((candidate) => {
        if (protectedSkillCallIds.has(candidate.id)) return []
        const part = parts.get(candidate.id)
        if (!part || !isPrunablePart(part)) return []
        const current = currentToolPruneEffects(state, candidate.id)
        const target = resolveToolPruneTarget(part, current, toolArguments, explicit, exclusions)
        if (effectFlagsKey(current, current) === effectFlagsKey(current, target)) return []
        const delta = cachedToolPruneDelta(part, current, target, memo, scale)
        return delta.defaultChanged || delta.argumentsChanged
            ? [{ ...candidate, part, current, target, delta }]
            : []
    })
}

function skipSummary(skips: PruneSkips, explicit: boolean): string[] {
    const parts: string[] = []
    if (skips.compressed > 0) parts.push(`${skips.compressed} already inside compression blocks`)
    if (skips.alreadyPruned > 0) parts.push(`${skips.alreadyPruned} already pruned`)
    if (!explicit) {
        if (skips.protected > 0) parts.push(`${skips.protected} protected`)
        if (skips.builtinSkip > 0) parts.push(`${skips.builtinSkip} question/edit/write`)
    }
    return parts
}

function formatDryRunMessage(
    resolution: PruneResolution,
    parsed: ParsedPruneArgs,
    totalTokens: number,
    groups: ToolGroup[],
    selectedIndexes: Set<number> | null,
    reasoningCandidates: ReasoningCandidate[],
    reasoningTokens: number,
    targetTools: boolean,
    allSelection: boolean,
    toolEstimates?: { defaultTokens: number; argumentTokens: number },
): string {
    const lines = boxLines(
        allSelection
            ? "             DCP Prune (all) — selection"
            : "                 DCP Prune (dry-run)",
    )
    if (!targetTools) {
        lines.push("Tools: not selected (add --tools, --top-N, or use /dcp prune all)")
    } else {
        lines.push(
            `Eligible: ${resolution.candidates.length} tool(s) older than ${parsed.olderThan} steps`,
        )
        groups.forEach((group, i) => {
            const idx = i + 1
            const marker = selectedIndexes?.has(idx) ? " ←" : ""
            lines.push(
                `  ${String(idx).padStart(2)}  ${group.tool.padEnd(24)} ×${String(group.count).padStart(3)}   ~${group.tokens.toLocaleString()} tok${marker}`,
            )
        })
        const parts = skipSummary(resolution.skips, !!parsed.toolGlobs)
        if (parts.length > 0) {
            lines.push(`  Skipped: ${parts.join(", ")}`)
        }
        lines.push(
            `  Estimated savings: ~${totalTokens.toLocaleString()} tokens (net tool-payload reduction)`,
        )
        if (parsed.toolArguments && toolEstimates) {
            lines.push(
                `  Default reduction: ${toolEstimates.defaultTokens.toLocaleString()}; additional arguments: ${toolEstimates.argumentTokens.toLocaleString()} tokens (included in total).`,
            )
        }
    }
    lines.push(
        reasoningCandidates.length === 0
            ? `  Reasoning: no eligible parts older than ${parsed.olderThan} steps${parsed.reasoning ? " — selected" : " — add --reasoning to select"}`
            : `  Reasoning potential: ${reasoningCandidates.length} part(s), ~${reasoningTokens.toLocaleString()} tok (${reasoningSourceLabel(reasoningCandidates)})${parsed.reasoning ? " — selected" : " — not selected; add --reasoning"}`,
    )
    lines.push("  Reasoning only saves context on models that keep prior-turn reasoning.")
    lines.push("")
    if (!allSelection) {
        lines.push(
            targetTools
                ? "Run without --dry-run to apply · /dcp unprune reverts the batch"
                : "Run without --dry-run to apply · reasoning pruning is one-way",
        )
    }
    return lines.join("\n")
}

function formatCommitMessage(
    count: number,
    batchId: number | undefined,
    totalTokens: number,
    reasoningCount: number,
    reasoningTokens: number,
    reasoningCandidates: ReasoningCandidate[],
    toolEstimates?: { defaultTokens: number; argumentTokens: number },
    eligibleReasoningCandidates: ReasoningCandidate[] = [],
    eligibleReasoningTokens = 0,
): string {
    const lines = boxLines("                      DCP Prune")
    if (batchId !== undefined) {
        lines.push(
            `Pruned ${count} tool(s) — batch #${batchId}, ~${totalTokens.toLocaleString()} tokens, effective on next request`,
        )
        lines.push("Estimated net tool-payload reduction; not measured prompt or billing savings.")
        if (toolEstimates) {
            lines.push(
                `Default reduction: ${toolEstimates.defaultTokens.toLocaleString()}; additional arguments: ${toolEstimates.argumentTokens.toLocaleString()} tokens (included in total).`,
            )
        }
    }
    if (reasoningCount > 0) {
        lines.push(
            `Pruned ${reasoningCount} reasoning part(s), ~${reasoningTokens.toLocaleString()} tokens (${reasoningSourceLabel(reasoningCandidates)})`,
        )
        lines.push(
            "Estimated reasoning reduction (not included in tool savings, and not measured prompt or billing savings).",
        )
        lines.push("Reasoning pruning is one-way; /dcp unprune cannot restore it.")
    } else if (eligibleReasoningCandidates.length > 0) {
        lines.push(
            `Eligible reasoning separately: ${eligibleReasoningCandidates.length} part(s), ~${eligibleReasoningTokens.toLocaleString()} tokens (${reasoningSourceLabel(eligibleReasoningCandidates)}; estimated, not pruned — add --reasoning; not included in tool savings, not measured prompt or billing savings)`,
        )
    }
    if (batchId !== undefined) {
        lines.push(
            "/dcp unprune = revert this batch · /dcp unprune --all = revert all manual prunes",
        )
    }
    return lines.join("\n")
}

function formatNoCandidatesMessage(
    state: SessionState,
    resolution: PruneResolution,
    parsed: ParsedPruneArgs,
): string {
    const lines = boxLines("                      DCP Prune")
    if (state.currentTurn < parsed.olderThan!) {
        lines.push(
            `No candidates yet: session is only ${state.currentTurn} steps old (need ≥ ${parsed.olderThan}).`,
        )
        return lines.join("\n")
    }
    if (parsed.toolGlobs && resolution.globMatched === 0) {
        lines.push(`No tools matched: ${parsed.toolGlobs.join(", ")}`)
        return lines.join("\n")
    }
    lines.push("Nothing to prune.")
    const parts = skipSummary(resolution.skips, !!parsed.toolGlobs)
    if (parts.length > 0) {
        lines.push(`Skipped: ${parts.join(", ")}`)
    }
    return lines.join("\n")
}

export async function handlePruneCommand(ctx: PruneCommandContext): Promise<void> {
    const { client, state, config, logger, sessionId, messages, args } = ctx
    const params = getCurrentParams(state, messages, logger)
    if (args[0]?.toLowerCase() === "all") {
        const options = args.slice(1)
        if (options.includes("--indexes")) {
            await sendIgnoredMessage(
                client,
                sessionId,
                "/dcp prune all does not accept --indexes; use --top-N",
                params,
                logger,
            )
            return
        }
        const allArgs = [
            ...(options.includes("--older-than") ? [] : ["--older-than", "1"]),
            ...(options.some((arg) => arg.startsWith("--top-")) ? [] : ["--top-5"]),
            ...(options.includes("--tools") ? [] : ["--tools", "*"]),
            "--reasoning",
            ...options,
            "--skip-subagents",
        ]
        const allDryRun = allArgs.includes("--dry-run")
        const runArgs = allArgs.filter((arg) => arg !== "--dry-run")
        await handlePruneCommand({
            ...ctx,
            pruneAllSelection: !allDryRun,
            suppressPrunePreview: true,
            args: allDryRun ? allArgs : [...runArgs, "--dry-run"],
        })
        if (!allDryRun) await handlePruneCommand({ ...ctx, args: runArgs })
        return
    }
    const parsed = parsePruneArgs(args)
    if (parsed.error) {
        await sendIgnoredMessage(
            client,
            sessionId,
            `${parsed.error}\n\n${PRUNE_USAGE}`,
            params,
            logger,
        )
        return
    }
    let allowedMessageIds: Set<string> | undefined
    if (parsed.rowsSpec) {
        try {
            allowedMessageIds = resolvePruneRowsMessageIds(state, messages, parsed.rowsSpec)
        } catch (err: any) {
            await sendIgnoredMessage(
                client,
                sessionId,
                err?.message ?? String(err),
                params,
                logger,
            )
            return
        }
    }
    const scale = getTokenCalibrationScale(messages, state)
    syncToolCache(state, config, logger, messages, scale)
    // Reusable planning passes are synchronous and finish before any await or
    // prune-state commit; later command invocations receive a fresh map.
    const estimateMemo: RequestToolPruneEstimateMemo = new WeakMap()
    const protectedSkillCallIds = collectProtectedSkillCallIds(state, config, messages)
    const resolution = resolvePruneCandidates(state, config, messages, {
        ...parsed,
        olderThan: parsed.olderThan!,
        toolGlobs: parsed.toolGlobs,
        toolArguments: parsed.toolArguments,
        workingDirectory: ctx.workingDirectory,
        allowedMessageIds,
    })
    const hasIndexSelection = parsed.indexes !== undefined || parsed.topN !== undefined
    const targetTools = !!parsed.toolGlobs || hasIndexSelection || !parsed.reasoning
    const toolWork = resolveToolPruneWorkWithMemo(
        state,
        messages,
        targetTools ? resolution.candidates : [],
        parsed.toolArguments,
        !!parsed.toolGlobs,
        parsed,
        estimateMemo,
        protectedSkillCallIds,
        scale,
    )
    const toolCandidates: PruneCandidate[] = toolWork
    const workById = new Map(toolWork.map((item) => [item.id, item]))
    const reasoningCandidates = resolveReasoningCandidates(
        state,
        messages,
        parsed.olderThan!,
        scale,
        allowedMessageIds,
    )
    const reasoningTokens = reasoningCandidates.reduce((sum, item) => sum + item.tokenCount, 0)
    // Sort by the original cache weights before replacing displayed estimates.
    const groups = buildOrderedGroups(toolCandidates).map((group) => ({
        ...group,
        tokens: group.ids.reduce((sum, id) => sum + workById.get(id)!.delta.totalTokens, 0),
    }))
    let effectiveCandidates = toolCandidates
    let selectedIndexSet: Set<number> | null = null

    if (parsed.dryRun) {
        if (hasIndexSelection) {
            const indexes =
                parsed.topN !== undefined
                    ? Array.from({ length: Math.min(parsed.topN, groups.length) }, (_, i) => i + 1)
                    : parsed.indexes!
            const outOfRange = indexes.filter((i) => i > groups.length)
            if (outOfRange.length > 0) {
                const message = `Index ${outOfRange.join(", ")} out of range (only ${groups.length} group(s) eligible)`
                await sendIgnoredMessage(client, sessionId, message, params, logger)
                return
            }
            selectedIndexSet = new Set(indexes)
            const selectedIds = new Set(selectGroupsByIndex(groups, indexes).flatMap((g) => g.ids))
            effectiveCandidates = toolCandidates.filter((c) => selectedIds.has(c.id))
        }
        if (toolCandidates.length === 0 && reasoningCandidates.length === 0) {
            if (!targetTools) {
                const message = formatDryRunMessage(
                    { ...resolution, candidates: [] },
                    parsed,
                    0,
                    [],
                    selectedIndexSet,
                    reasoningCandidates,
                    reasoningTokens,
                    false,
                    !!ctx.pruneAllSelection,
                )
                await sendIgnoredMessage(client, sessionId, message, params, logger)
                return
            }
            if (!ctx.suppressPrunePreview) {
                const normalizedRowsSpec: PruneRowsSpec | undefined = parsed.rowsSpec
                    ? {
                          rows: [...parsed.rowsSpec.rows],
                          includeTail: parsed.rowsSpec.includeTail,
                          ...(parsed.rowsSpec.includeUnlisted ? { includeUnlisted: true } : {}),
                      }
                    : undefined
                state.prune.preview = {
                    olderThan: parsed.olderThan!,
                    toolGlobs: parsed.toolGlobs,
                    ...(normalizedRowsSpec ? { rowsSpec: normalizedRowsSpec } : {}),
                    ...(parsed.rowsSpec && state.delegatedCompressListing?.id
                        ? { listingId: state.delegatedCompressListing.id }
                        : {}),
                    toolArguments: parsed.toolArguments,
                    groups: [],
                }
                try {
                    await saveSessionState(state, logger)
                } catch (err: any) {
                    logger.error("Failed to persist prune preview", { error: err?.message })
                }
            }
            const message = `Nothing to prune: no eligible tools or reasoning parts.\n${formatNoCandidatesMessage(state, { ...resolution, candidates: toolCandidates }, parsed)}\n  Reasoning: no eligible parts older than ${parsed.olderThan} steps${parsed.reasoning ? " — selected" : " — add --reasoning to select"}\n  Reasoning only saves context on models that keep prior-turn reasoning.`
            await sendIgnoredMessage(client, sessionId, message, params, logger)
            logger.info("Prune command: no candidates", { skips: resolution.skips })
            return
        }
        const candidateIds = effectiveCandidates.map((c) => c.id)
        const work = resolveToolPruneWorkWithMemo(
            state,
            messages,
            effectiveCandidates,
            parsed.toolArguments,
            !!parsed.toolGlobs,
            parsed,
            estimateMemo,
            protectedSkillCallIds,
            scale,
        )
        const totalTokens = work.reduce((sum, item) => sum + item.delta.totalTokens, 0)
        const message = formatDryRunMessage(
            { ...resolution, candidates: toolCandidates },
            parsed,
            totalTokens,
            groups,
            selectedIndexSet,
            reasoningCandidates,
            reasoningTokens,
            targetTools,
            !!ctx.pruneAllSelection,
            {
                defaultTokens: work.reduce((sum, item) => sum + item.delta.defaultTokens, 0),
                argumentTokens: work.reduce((sum, item) => sum + item.delta.argumentTokens, 0),
            },
        )
        await sendIgnoredMessage(client, sessionId, message, params, logger)
        if (!ctx.pruneAllSelection) {
            const normalizedRowsSpec: PruneRowsSpec | undefined = parsed.rowsSpec
                ? {
                      rows: [...parsed.rowsSpec.rows],
                      includeTail: parsed.rowsSpec.includeTail,
                      ...(parsed.rowsSpec.includeUnlisted ? { includeUnlisted: true } : {}),
                  }
                : undefined
            state.prune.preview = {
                olderThan: parsed.olderThan!,
                toolGlobs: parsed.toolGlobs ? [...parsed.toolGlobs] : undefined,
                ...(normalizedRowsSpec ? { rowsSpec: normalizedRowsSpec } : {}),
                ...(parsed.rowsSpec && state.delegatedCompressListing?.id
                    ? { listingId: state.delegatedCompressListing.id }
                    : {}),
                groups: groups.map(({ tool, ids }) => ({ tool, ids: [...ids] })),
                toolArguments: parsed.toolArguments,
            }
            try {
                await saveSessionState(state, logger)
            } catch (err: any) {
                logger.error("Failed to persist prune preview", { error: err?.message })
            }
        }
        logger.info("Prune command: dry-run", { candidates: candidateIds.length, totalTokens })
        return
    }

    let selectedSnapshotIds: string[] | null = null
    let effectiveToolGlobs: string[] | undefined = parsed.toolGlobs
    if (hasIndexSelection) {
        const preview = isValidPrunePreview(state.prune.preview) ? state.prune.preview : null
        // When using index selectors, --tools is optional: the preview already encodes the
        // tool filtering. If the user omits --tools, inherit the preview's globs.
        if (parsed.toolGlobs === undefined && preview?.toolGlobs !== undefined) {
            effectiveToolGlobs = preview.toolGlobs
        }
        if (!preview && parsed.indexes !== undefined) {
            await sendIgnoredMessage(
                client,
                sessionId,
                "No saved prune preview for this session. Run --dry-run again before --indexes.",
                params,
                logger,
            )
            return
        }
        const sameGlobs =
            parsed.toolGlobs === undefined ||
            (!!preview &&
                preview.toolGlobs !== undefined &&
                preview.toolGlobs.length === parsed.toolGlobs.length &&
                preview.toolGlobs.every(
                    (glob, index) =>
                        canonicalizeToolName(glob) ===
                        canonicalizeToolName(parsed.toolGlobs![index]),
                ))
        const sameRows =
            sameRowsSpec(preview?.rowsSpec, parsed.rowsSpec) &&
            (parsed.rowsSpec === undefined ||
                (preview?.listingId !== undefined &&
                    preview.listingId === state.delegatedCompressListing?.id))
        const matchingPreview =
            !!preview && preview.olderThan === parsed.olderThan && sameGlobs && sameRows
        if (parsed.indexes !== undefined && !matchingPreview) {
            await sendIgnoredMessage(
                client,
                sessionId,
                "Prune preview does not match --older-than, --tools, or --rows (or active topics listing changed). Run --dry-run with those flags again; omit --tools on apply to inherit the preview's selection.",
                params,
                logger,
            )
            return
        }
        const freshTopGroups = parsed.topN !== undefined && !matchingPreview ? groups : null
        const selectedGroups = matchingPreview
            ? preview.groups.map((group) => ({
                  tool: group.tool,
                  count: group.ids.length,
                  tokens: 0,
                  ids: group.ids,
              }))
            : (freshTopGroups ?? [])
        const indexes =
            parsed.topN !== undefined
                ? Array.from(
                      { length: Math.min(parsed.topN, selectedGroups.length) },
                      (_, i) => i + 1,
                  )
                : parsed.indexes!
        const outOfRange = indexes.filter((i) => i > selectedGroups.length)
        if (outOfRange.length > 0) {
            await sendIgnoredMessage(
                client,
                sessionId,
                `Index ${outOfRange.join(", ")} out of range (${matchingPreview ? "preview" : "current selection"} has ${selectedGroups.length} group(s))`,
                params,
                logger,
            )
            return
        }
        selectedIndexSet = new Set(indexes)
        selectedSnapshotIds = selectGroupsByIndex(selectedGroups, indexes).flatMap(
            (group) => group.ids,
        )
        // If the user omitted --tools but the preview had globs, re-resolve with the
        // preview's globs so the eligibility check includes the same tools.
        const eligibilityResolution =
            matchingPreview && parsed.toolGlobs === undefined && preview!.toolGlobs !== undefined
                ? resolvePruneCandidates(state, config, messages, {
                      ...parsed,
                      olderThan: parsed.olderThan!,
                      toolGlobs: preview!.toolGlobs,
                      toolArguments: parsed.toolArguments,
                      workingDirectory: ctx.workingDirectory,
                      allowedMessageIds,
                  })
                : resolution
        const currentlyEligible = new Map(
            resolveToolPruneWorkWithMemo(
                state,
                messages,
                eligibilityResolution.candidates,
                parsed.toolArguments,
                !!effectiveToolGlobs,
                parsed,
                estimateMemo,
                protectedSkillCallIds,
                scale,
            ).map((candidate) => [candidate.id, candidate]),
        )
        const unavailable = selectedSnapshotIds.filter(
            (id) => !currentlyEligible.has(id) && !eligibilityResolution.excludedToolIds?.has(id),
        )
        if (unavailable.length > 0) {
            await sendIgnoredMessage(
                client,
                sessionId,
                `Preview selection is no longer fully eligible (${unavailable.length} call ID(s) unavailable). No tools were pruned; run the same flags with --dry-run again.`,
                params,
                logger,
            )
            return
        }
        const selectedIds = new Set(selectedSnapshotIds)
        effectiveCandidates = eligibilityResolution.candidates.filter((candidate) =>
            selectedIds.has(candidate.id),
        )
    } else if (
        toolCandidates.length === 0 &&
        (!parsed.reasoning || reasoningCandidates.length === 0)
    ) {
        const message = `Nothing to prune: no eligible tools or reasoning parts.\n${formatNoCandidatesMessage(
            state,
            { ...resolution, candidates: toolCandidates },
            parsed,
        )}`
        await sendIgnoredMessage(client, sessionId, message, params, logger)
        logger.info("Prune command: no candidates", { skips: resolution.skips })
        return
    }

    if (
        effectiveCandidates.length === 0 &&
        (!parsed.reasoning || reasoningCandidates.length === 0)
    ) {
        await sendIgnoredMessage(
            client,
            sessionId,
            "Nothing to prune: no eligible tools or reasoning parts.",
            params,
            logger,
        )
        return
    }

    const work = resolveToolPruneWorkWithMemo(
        state,
        messages,
        effectiveCandidates,
        parsed.toolArguments,
        !!effectiveToolGlobs,
        parsed,
        estimateMemo,
        protectedSkillCallIds,
        scale,
    )
    const candidateIds: string[] = []
    const defaultIds: string[] = []
    const argumentIds: string[] = []
    let defaultTokens = 0
    let argumentTokens = 0
    for (const { id, delta, target } of work) {
        const added = commitToolPruneDelta(state, id, delta, target)
        if (added.defaultAdded) {
            defaultIds.push(id)
            defaultTokens += delta.defaultTokens
            state.prune.notifiedToolIds.add(id)
        }
        if (added.argumentsAdded) {
            argumentIds.push(id)
            argumentTokens += delta.argumentTokens
            state.prune.notifiedArgumentIds.add(id)
        }
        if (added.defaultAdded || added.argumentsAdded) candidateIds.push(id)
    }
    const totalTokens = defaultTokens + argumentTokens
    if (parsed.reasoning) {
        let newlyPrunedReasoningTokens = 0
        for (const candidate of reasoningCandidates) {
            if (!state.prune.reasoning.has(candidate.id)) {
                newlyPrunedReasoningTokens += candidate.tokenCount
            }
            state.prune.reasoning.set(candidate.id, candidate.tokenCount)
        }
        commitReasoningPruneTokens(state, newlyPrunedReasoningTokens)
    }
    const batchId =
        candidateIds.length > 0
            ? (state.prune.batches[state.prune.batches.length - 1]?.id ?? 0) + 1
            : undefined
    const selectorParts = [`older-than ${parsed.olderThan}`]
    if (parsed.rowsSpec) {
        const rowTokens = [
            ...parsed.rowsSpec.rows.map(String),
            ...(parsed.rowsSpec.includeUnlisted ? ["unlisted"] : []),
            ...(parsed.rowsSpec.includeTail ? ["tail"] : []),
        ]
        selectorParts.push(`rows: ${rowTokens.join(",")}`)
    }
    if (parsed.toolArguments) selectorParts.push("tool-arguments")
    if (effectiveToolGlobs) selectorParts.push(`tools: ${effectiveToolGlobs.join(",")}`)
    if (parsed.indexes) selectorParts.push(`indexes: ${parsed.indexes.join(",")}`)
    if (parsed.topN !== undefined) selectorParts.push(`top: ${parsed.topN}`)
    const selector = selectorParts.join(", ")
    if (batchId !== undefined) {
        state.prune.batches.push({
            id: batchId,
            at: new Date().toISOString(),
            selector,
            toolIds: defaultIds,
            argumentToolIds: argumentIds,
            defaultEstTokens: defaultTokens,
            argumentEstTokens: argumentTokens,
            accountingVersion: 2,
            estTokens: totalTokens,
        })
        if (state.prune.batches.length > MAX_PRUNE_BATCHES) {
            state.prune.batches.shift()
        }
    }
    if (candidateIds.length === 0 && (!parsed.reasoning || reasoningCandidates.length === 0)) {
        await sendIgnoredMessage(
            client,
            sessionId,
            "Nothing to prune: no meaningful new components.",
            params,
            logger,
        )
        return
    }
    markSupersededOpportunityCalls(state, messages, undefined, scale)
    state.prune.preview = null
    const otherPending = state.stats.pruneTokenCounter - state.prune.pendingToolTokens
    adjustOtherPruneTokens(state, otherPending, false)
    flushPruneTokenCounter(state)
    try {
        await saveSessionState(state, logger)
    } catch (err: any) {
        logger.error("Failed to persist state after prune", { error: err?.message })
    }
    const message = formatCommitMessage(
        candidateIds.length,
        batchId,
        totalTokens,
        parsed.reasoning ? reasoningCandidates.length : 0,
        parsed.reasoning ? reasoningTokens : 0,
        parsed.reasoning ? reasoningCandidates : [],
        parsed.toolArguments ? { defaultTokens, argumentTokens } : undefined,
        parsed.reasoning ? [] : reasoningCandidates,
        parsed.reasoning ? 0 : reasoningTokens,
    )
    await sendIgnoredMessage(client, sessionId, message, params, logger)
    logger.info("Prune command completed", {
        tools: candidateIds.length,
        totalTokens,
        batchId,
        selector,
    })
}

const UNPRUNE_USAGE = "Usage: /dcp unprune [--all]"

export async function handleUnpruneCommand(ctx: UnpruneCommandContext): Promise<void> {
    const { client, state, logger, sessionId, messages, args } = ctx
    const params = getCurrentParams(state, messages, logger)
    const unknown = args.find((a) => a !== "--all")
    if (unknown) {
        await sendIgnoredMessage(
            client,
            sessionId,
            `Unknown option: ${unknown}\n\n${UNPRUNE_USAGE}`,
            params,
            logger,
        )
        return
    }
    state.prune.preview = null
    const revertibleBatches = state.prune.batches.filter(
        (batch) => batch.toolIds.length > 0 || (batch.argumentToolIds?.length ?? 0) > 0,
    )
    if (revertibleBatches.length === 0) {
        try {
            await saveSessionState(state, logger)
        } catch (err: any) {
            logger.error("Failed to persist state after unprune", { error: err?.message })
        }
        await sendIgnoredMessage(client, sessionId, "No manual prunes to revert.", params, logger)
        return
    }
    const all = args.includes("--all")
    const batches = all
        ? [...revertibleBatches]
        : [revertibleBatches[revertibleBatches.length - 1]!]
    const restoredIds = new Set<string>()
    let restoredTokens = 0
    for (const batch of batches) {
        const defaults = batch.toolIds.filter((id) => state.prune.tools.has(id))
        const argumentsIds =
            batch.accountingVersion === 2
                ? (batch.argumentToolIds ?? []).filter((id) => state.prune.toolArguments.has(id))
                : []
        const delta = undoToolPruneBatch(state, batch)
        for (const id of defaults) if (!state.prune.tools.has(id)) restoredIds.add(id)
        for (const id of argumentsIds) if (!state.prune.toolArguments.has(id)) restoredIds.add(id)
        restoredTokens += delta.totalTokens
    }
    const restored = restoredIds.size
    const revertedBatchIds = new Set(batches.map((batch) => batch.id))
    state.prune.batches = state.prune.batches.filter(
        (batch) => !revertedBatchIds.has(batch.id),
    )
    try {
        await saveSessionState(state, logger)
    } catch (err: any) {
        logger.error("Failed to persist state after unprune", { error: err?.message })
    }
    const lines = boxLines("                     DCP Unprune")
    if (all) {
        lines.push(
            `Restored ${restored} tool(s) from ${batches.length} batch(es) (~${restoredTokens.toLocaleString()} tokens return on next request)`,
        )
    } else {
        lines.push(
            `Restored ${restored} tool(s) from batch #${batches[0].id} (~${restoredTokens.toLocaleString()} tokens return on next request) · ${state.prune.batches.length} batch(es) remain`,
        )
    }
    await sendIgnoredMessage(client, sessionId, lines.join("\n"), params, logger)
    logger.info("Unprune command completed", { restored, restoredTokens, all })
}
