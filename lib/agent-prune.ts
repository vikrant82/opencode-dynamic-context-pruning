import { randomUUID, createHash } from "node:crypto"
import { tool, type ToolDefinition } from "@opencode-ai/plugin"
import type { PluginConfig } from "./config"
import type { Logger } from "./logger"
import {
    checkSession,
    saveSessionState,
    syncToolCache,
    type SessionState,
    type SessionStateStore,
    type ToolPruneEffects,
    type WithParts,
} from "./state"
import { isMessageCompacted } from "./state/utils"
import { filterMessages } from "./messages/shape"
import {
    appendReminderToToolPart,
    DCP_REMINDER_MARKER,
    findAnchorToolPart,
} from "./messages/utils"
import {
    getLastUserMessage,
    resolveSessionAgent,
    isPeerMessageEnvelopePart,
    splitPeerMessageEnvelope,
    isAnsweredPeerMessage,
} from "./messages/query"
import {
    parsePruneArgs,
    resolvePruneCandidates,
    resolvePruneRowsMessageIds,
    resolveReasoningCandidates,
    resolveEligibleReasoningIds,
    reasoningSourceLabel,
    buildOrderedGroups,
    resolveToolPruneWork,
    currentToolPruneEffects,
    resolveToolPruneTarget,
    cachedToolPruneDelta,
    MAX_PRUNE_BATCHES,
    type ParsedPruneArgs,
    type PruneCandidate,
} from "./commands/prune"
import {
    countTokens,
    countToolTokens,
    getTokenCalibrationScale,
    isPartMutatedOrCompacted,
    scaleTokenCount,
} from "./token-utils"
import {
    markSupersededOpportunityCalls,
    PRUNED_TOOL_OUTPUT_REPLACEMENT,
    PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
    PRUNED_QUESTION_INPUT_REPLACEMENT,
} from "./messages/prune"
import {
    formatPrunedPeerMessageArg,
    isPrunedPeerMessageArg,
    PEER_MESSAGE_ARG_MIN_PRUNE_CHARS,
    PEER_ROUTING_INPUT_KEYS,
    FILE_MUTATION_ROUTING_KEYS,
    FILE_MUTATION_CONTENT_KEYS,
    PATCH_CONTENT_KEYS,
    isFileMutationStubToolName,
    isPrunedFileContentArg,
    formatPrunedFileContentArg,
    stubPatchContent,
} from "./messages/tool-pruning"
import { resolvePruneHostPermission, type HostPermissionSnapshot } from "./host-permissions"
import {
    collectProtectedSkillCallIds,
    isPatchToolName,
    isPeerDispatchToolName,
    isSelfProtectedDcpTool,
} from "./protected-patterns"
import type { PermissionRuleset } from "@opencode-ai/sdk/v2"
import { commitReasoningPruneTokens, commitToolPruneDelta } from "./prune-accounting"

interface Context {
    client: any
    stateStore: SessionStateStore
    logger: Logger
    config: PluginConfig
    hostPermissions: HostPermissionSnapshot
}

const caveat =
    "Reasoning is selected by all or explicit --reasoning, only saves context on models retaining prior reasoning, and cannot be restored by current /dcp unprune."
const fingerprint = (value: unknown) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex")

/** Latest valid reported prompt only; generation/reasoning never contribute. Read-only. */
export function reportedPrompt(
    state: SessionState,
    messages: WithParts[],
): { tokens: number; key: string; messageID: string } | undefined {
    for (const message of [...messages].reverse()) {
        if (message.info.time.created < state.lastCompaction) continue
        const reports = [...message.parts]
            .reverse()
            .filter((p) => p.type === "step-finish")
            .map((p: any) => ({ tokens: p.tokens, id: p.id }))
        if (message.info.role === "assistant")
            reports.unshift({ tokens: message.info.tokens, id: message.info.id })
        for (const report of reports) {
            const t = report.tokens
            if (!t) continue
            const values = [t.input, t.cache?.read ?? 0, t.cache?.write ?? 0]
            if (!values.every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0))
                continue
            const tokens = values.reduce((a, b) => a + b, 0)
            if (tokens > 0)
                return {
                    tokens,
                    key: `${message.info.id}:${report.id}:${fingerprint(values)}`,
                    messageID: message.info.id,
                }
        }
    }
}

export function splitPruneClauses(raw: string): string[] {
    const clauses: string[] = []
    let current = ""
    let quote: "'" | '"' | null = null
    let sawSeparator = false
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i]!
        if (ch === "\\" && i + 1 < raw.length) {
            current += ch + raw[++i]!
            continue
        }
        if (quote) {
            if (ch === quote) quote = null
            current += ch
            continue
        }
        if (ch === "'" || ch === '"') {
            quote = ch
            current += ch
            continue
        }
        if (ch === ";") {
            sawSeparator = true
            clauses.push(current.trim())
            current = ""
            continue
        }
        current += ch
    }
    if (quote) {
        throw new Error(`Unterminated ${quote} quote in dcp_prune args`)
    }
    clauses.push(current.trim())
    if (sawSeparator && clauses.some((clause) => clause.length === 0)) {
        throw new Error("Empty clause in ';'-separated dcp_prune args")
    }
    return clauses
}

function tokenizeClauseWords(clause: string): string[] {
    const words: string[] = []
    let current = ""
    let quote: "'" | '"' | null = null
    let inToken = false
    for (let i = 0; i < clause.length; i++) {
        const ch = clause[i]!
        if (quote) {
            if (ch === "\\" && i + 1 < clause.length && (clause[i + 1] === quote || clause[i + 1] === "\\")) {
                current += clause[++i]!
                continue
            }
            if (ch === quote) {
                quote = null
                continue
            }
            current += ch
            inToken = true
            continue
        }
        if (ch === "'" || ch === '"') {
            quote = ch
            inToken = true
            continue
        }
        if (/\s/.test(ch)) {
            if (inToken) {
                words.push(current)
                current = ""
                inToken = false
            }
            continue
        }
        current += ch
        inToken = true
    }
    if (quote) {
        throw new Error(`Unterminated ${quote} quote in dcp_prune args`)
    }
    if (inToken) words.push(current)
    return words
}

function parse(args: string): ParsedPruneArgs {
    let words = tokenizeClauseWords(args)
    if (words[0]?.toLowerCase() === "all") {
        words = words.slice(1)
        if (words.includes("--indexes")) throw new Error("all does not accept --indexes")
        if (!words.some((w) => w.startsWith("--top-"))) words.unshift("--top-5")
        if (!words.includes("--tools")) words.unshift("--tools", "*")
        if (!words.includes("--reasoning")) words.unshift("--reasoning")
        words.push("--skip-subagents")
    }
    if (!words.includes("--older-than")) words.unshift("--older-than", "1")
    const parsed = parsePruneArgs(words)
    if (parsed.error) throw new Error(parsed.error)
    return parsed
}

// Preserve the original agent ranking heuristic, independently of accounting.
// Whole-argument mode and existing component marks must not alter these weights.
function selectionWeight(part: any, scale: number = 1): number {
    if (isPeerMessageEnvelopePart(part)) {
        const { body } = splitPeerMessageEnvelope(part.text)
        return body === PRUNED_TOOL_OUTPUT_REPLACEMENT
            ? 0
            : Math.max(
                  0,
                  scaleTokenCount(countTokens(body), scale) -
                      scaleTokenCount(countTokens(PRUNED_TOOL_OUTPUT_REPLACEMENT), scale),
              )
    }
    if (part.state.status === "error") {
        if (isFileMutationStubToolName(part.tool)) {
            const isPatch = isPatchToolName(part.tool)
            return Object.entries(part.state.input ?? {}).reduce<number>(
                (sum, [key, value]) => {
                    if (
                        (FILE_MUTATION_ROUTING_KEYS as readonly string[]).includes(key) ||
                        typeof value !== "string"
                    )
                        return sum
                    if (
                        !isPatch &&
                        (FILE_MUTATION_CONTENT_KEYS as readonly string[]).includes(key)
                    ) {
                        if (value.length <= 160 || isPrunedFileContentArg(value)) return sum
                        return (
                            sum +
                            scaleTokenCount(countTokens(value), scale) -
                            scaleTokenCount(
                                countTokens(formatPrunedFileContentArg(value.length)),
                                scale,
                            )
                        )
                    }
                    if (
                        isPatch &&
                        (PATCH_CONTENT_KEYS as readonly string[]).includes(key)
                    ) {
                        const stubbed = stubPatchContent(value)
                        if (typeof stubbed !== "string" || stubbed === value) return sum
                        return (
                            sum +
                            scaleTokenCount(countTokens(value), scale) -
                            scaleTokenCount(countTokens(stubbed), scale)
                        )
                    }
                    return (
                        sum +
                        scaleTokenCount(countTokens(value), scale) -
                        scaleTokenCount(countTokens(PRUNED_TOOL_ERROR_INPUT_REPLACEMENT), scale)
                    )
                },
                0,
            )
        }
        if (isPeerDispatchToolName(part.tool)) {
            return Object.entries(part.state.input ?? {}).reduce<number>(
                (sum, [key, value]) => {
                    if (
                        (PEER_ROUTING_INPUT_KEYS as readonly string[]).includes(key) ||
                        typeof value !== "string"
                    )
                        return sum
                    if (key === "message") {
                        if (
                            value.length <= PEER_MESSAGE_ARG_MIN_PRUNE_CHARS ||
                            isPrunedPeerMessageArg(value)
                        )
                            return sum
                        const replacement = formatPrunedPeerMessageArg(value.length)
                        return (
                            sum +
                            scaleTokenCount(countTokens(value), scale) -
                            scaleTokenCount(countTokens(replacement), scale)
                        )
                    }
                    const replacement = PRUNED_TOOL_ERROR_INPUT_REPLACEMENT
                    return (
                        sum +
                        scaleTokenCount(countTokens(value), scale) -
                        scaleTokenCount(countTokens(replacement), scale)
                    )
                },
                0,
            )
        }
        return Object.values(part.state.input ?? {}).reduce<number>(
            (sum, value) =>
                sum +
                (typeof value === "string"
                    ? scaleTokenCount(countTokens(value), scale) -
                      scaleTokenCount(countTokens(PRUNED_TOOL_ERROR_INPUT_REPLACEMENT), scale)
                    : 0),
            0,
        )
    }
    let weight = part.state.time?.compacted
        ? 0
        : scaleTokenCount(countTokens(part.state.output ?? ""), scale) -
          scaleTokenCount(countTokens(PRUNED_TOOL_OUTPUT_REPLACEMENT), scale)
    if (part.tool === "question" && part.state.input?.questions !== undefined)
        weight +=
            scaleTokenCount(countTokens(JSON.stringify(part.state.input.questions)), scale) -
            scaleTokenCount(countTokens(JSON.stringify(PRUNED_QUESTION_INPUT_REPLACEMENT)), scale)
    return weight
}

function collectSelectionParts(
    state: SessionState,
    messages: WithParts[],
    protectedSkillCallIds: ReadonlySet<string>,
): Map<string, { messageID: string; part: any }> {
    const parts = new Map<string, { messageID: string; part: any }>()
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
        const message = messages[messageIndex]
        if (isMessageCompacted(state, message)) continue
        if (message.info.role === "user") {
            if (
                !isAnsweredPeerMessage(messages, messageIndex, {
                    isCompacted: (m) => isMessageCompacted(state, m),
                    excludeActiveTurn: true,
                })
            )
                continue
            for (const part of message.parts)
                if (isPeerMessageEnvelopePart(part))
                    parts.set(part.id, { messageID: message.info.id, part })
            continue
        }
        for (const part of message.parts)
            if (
                part.type === "tool" &&
                !isSelfProtectedDcpTool(part.tool) &&
                !protectedSkillCallIds.has(part.callID)
            )
                parts.set(part.callID, { messageID: message.info.id, part })
    }
    return parts
}

function refreshSyncedToolEntries(
    state: SessionState,
    messages: WithParts[],
    scale: number = getTokenCalibrationScale(messages, state),
): void {
    let turnCounter = 0
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex++) {
        const message = messages[messageIndex]
        if (isMessageCompacted(state, message)) continue
        for (const part of message.parts) {
            if (part.type === "step-start") {
                turnCounter++
                continue
            }
            if (part.type !== "tool" || !part.callID) continue
            const existing = state.toolParameters.get(part.callID)
            if (existing) {
                const nextStatus = part.state.status as any
                const statusChanged = existing.status !== nextStatus
                existing.tool = part.tool
                if (!isPartMutatedOrCompacted(part)) {
                    existing.parameters = structuredClone(part.state?.input ?? {})
                }
                existing.status = nextStatus
                existing.error = part.state.status === "error" ? part.state.error : undefined
                existing.turn = turnCounter
                if (statusChanged && !isPartMutatedOrCompacted(part)) {
                    existing.tokenCount = countToolTokens(part, scale)
                }
            }
        }
    }
}

function unionToolPruneEffects(a: ToolPruneEffects, b: ToolPruneEffects): ToolPruneEffects {
    return {
        defaultPruned: a.defaultPruned || b.defaultPruned,
        argumentsPruned: a.argumentsPruned || b.argumentsPruned,
        explicitDefault: a.explicitDefault || b.explicitDefault,
        explicitArguments: a.explicitArguments || b.explicitArguments,
    }
}

export function selection(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    parsed: ParsedPruneArgs,
    options?: {
        scale?: number
        skipSyncToolCache?: boolean
        allowedMessageIds?: ReadonlySet<string>
        listing?: SessionState["delegatedCompressListing"]
    },
    workingDirectory?: string,
) {
    const scale = options?.scale ?? getTokenCalibrationScale(messages, state)
    if (!options?.skipSyncToolCache) {
        syncToolCache(state, config, logger, messages, scale)
    }
    refreshSyncedToolEntries(state, messages, scale)
    const allowedMessageIds = parsed.rowsSpec
        ? resolvePruneRowsMessageIds(state, messages, parsed.rowsSpec, options?.listing)
        : options?.allowedMessageIds
    const protectedSkillCallIds = collectProtectedSkillCallIds(state, config, messages)
    const candidates = resolvePruneCandidates(state, config, messages, {
        ...parsed,
        olderThan: parsed.olderThan!,
        toolGlobs: parsed.toolGlobs,
        toolArguments: parsed.toolArguments,
        excludeActiveTurnPeerMessages: true,
        workingDirectory,
        allowedMessageIds,
    }).candidates
    const parts = collectSelectionParts(state, messages, protectedSkillCallIds)
    const targetTools =
        !!parsed.toolGlobs || !!parsed.indexes || parsed.topN !== undefined || !parsed.reasoning
    const work = resolveToolPruneWork(
        state,
        messages,
        targetTools ? candidates : [],
        parsed.toolArguments,
        !!parsed.toolGlobs,
        {
            ...parsed,
            excludeActiveTurnPeerMessages: true,
        },
        protectedSkillCallIds,
        scale,
    )
    const workById = new Map(work.map((item) => [item.id, item]))
    let tools = (targetTools ? candidates : [])
        .filter((c) => parts.has(c.id))
        .filter((c) => workById.has(c.id))
        .map((c) => ({
            ...c,
            entry: { ...c.entry, tokenCount: selectionWeight(parts.get(c.id)!.part, scale) },
        }))
    const groups = buildOrderedGroups(tools)
    if (parsed.indexes?.some((i) => i > groups.length))
        throw new Error("Index out of range in current selection")
    const selectedGroups = parsed.indexes
        ? parsed.indexes.map((i) => groups[i - 1])
        : parsed.topN !== undefined
          ? groups.slice(0, parsed.topN)
          : groups
    const ids = new Set(selectedGroups.flatMap((g) => g.ids))
    tools = tools.filter((c) => ids.has(c.id))
    const potential = resolveReasoningCandidates(
        state,
        messages,
        parsed.olderThan!,
        scale,
        allowedMessageIds,
    )
    const reasoning = parsed.reasoning ? potential : []
    const reasoningParts = new Map(
        messages.flatMap((m) =>
            m.parts
                .filter((p) => p.type === "reasoning")
                .map((p) => [p.id, { messageID: m.info.id, part: p }] as const),
        ),
    )
    return {
        tools,
        reasoning,
        potentialCandidates: potential,
        groups: selectedGroups.map((group) => ({
            ...group,
            tokens: group.ids.reduce((sum, id) => sum + workById.get(id)!.delta.totalTokens, 0),
        })),
        work: tools.map((c) => workById.get(c.id)!),
        toolArguments: parsed.toolArguments,
        defaultSavings: tools.reduce((sum, c) => sum + workById.get(c.id)!.delta.defaultTokens, 0),
        argumentSavings: tools.reduce(
            (sum, c) => sum + workById.get(c.id)!.delta.argumentTokens,
            0,
        ),
        savings: tools.reduce((sum, c) => sum + workById.get(c.id)!.delta.totalTokens, 0),
        potential: potential.reduce((sum, c) => sum + c.tokenCount, 0),
        frozen: new Map([
            ...tools.map(
                (c) =>
                    [
                        `tool:${c.id}`,
                        fingerprint({
                            source: parts.get(c.id),
                            current: workById.get(c.id)!.current,
                            delta: workById.get(c.id)!.delta,
                            target: workById.get(c.id)!.target,
                        }),
                    ] as const,
            ),
            ...reasoning.map(
                (c) => [`reasoning:${c.id}`, fingerprint(reasoningParts.get(c.id))] as const,
            ),
        ]),
    }
}

export function selectClauses(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    clauses: ParsedPruneArgs[],
    options?: {
        scale?: number
        skipSyncToolCache?: boolean
        listing?: SessionState["delegatedCompressListing"]
    },
    workingDirectory?: string,
) {
    const scale = options?.scale ?? getTokenCalibrationScale(messages, state)
    if (!options?.skipSyncToolCache) {
        syncToolCache(state, config, logger, messages, scale)
    }
    if (clauses.length === 1) {
        const single = selection(
            state,
            config,
            logger,
            messages,
            clauses[0]!,
            { scale, skipSyncToolCache: true, listing: options?.listing },
            workingDirectory,
        )
        return {
            ...single,
            clauseIndexesByToolId: new Map(single.tools.map((c) => [c.id, [0]])),
        }
    }

    const clauseSelections = clauses.map((clause) =>
        selection(
            state,
            config,
            logger,
            messages,
            clause,
            { scale, skipSyncToolCache: true, listing: options?.listing },
            workingDirectory,
        ),
    )
    const protectedSkillCallIds = collectProtectedSkillCallIds(state, config, messages)
    const parts = collectSelectionParts(state, messages, protectedSkillCallIds)

    const candidateById = new Map<string, PruneCandidate>()
    const mergedTargetById = new Map<string, ToolPruneEffects>()
    const clauseIndexesByToolId = new Map<string, number[]>()

    clauseSelections.forEach((sel, clauseIndex) => {
        for (const toolCandidate of sel.tools) {
            if (!candidateById.has(toolCandidate.id)) {
                candidateById.set(toolCandidate.id, toolCandidate)
            }
        }
        for (const item of sel.work) {
            const existing = mergedTargetById.get(item.id)
            if (!existing) {
                mergedTargetById.set(item.id, item.target)
                clauseIndexesByToolId.set(item.id, [clauseIndex])
            } else {
                mergedTargetById.set(item.id, unionToolPruneEffects(existing, item.target))
                clauseIndexesByToolId.get(item.id)!.push(clauseIndex)
            }
        }
    })

    const mergedWork: ReturnType<typeof resolveToolPruneWork> = []
    const mergedTools: ReturnType<typeof selection>["tools"] = []
    for (const [id, mergedTarget] of mergedTargetById) {
        const source = parts.get(id)
        const baseCandidate = candidateById.get(id)
        if (!source || !baseCandidate) continue
        const currentEffects = currentToolPruneEffects(state, id)
        const delta = cachedToolPruneDelta(
            source.part,
            currentEffects,
            mergedTarget,
            undefined,
            scale,
        )
        if (!delta.defaultChanged && !delta.argumentsChanged) continue
        mergedWork.push({
            ...baseCandidate,
            part: source.part,
            current: currentEffects,
            target: mergedTarget,
            delta,
        })
        mergedTools.push({
            ...baseCandidate,
            entry: {
                ...baseCandidate.entry,
                tokenCount: selectionWeight(source.part, scale),
            },
        })
    }

    const mergedWorkById = new Map(mergedWork.map((item) => [item.id, item]))
    const groups = buildOrderedGroups(mergedTools).map((group) => ({
        ...group,
        tokens: group.ids.reduce((sum, id) => sum + mergedWorkById.get(id)!.delta.totalTokens, 0),
    }))

    const reasoningById = new Map<string, (typeof clauseSelections)[number]["reasoning"][number]>()
    const potentialById = new Map<
        string,
        (typeof clauseSelections)[number]["potentialCandidates"][number]
    >()
    for (const sel of clauseSelections) {
        for (const r of sel.reasoning) {
            if (!reasoningById.has(r.id)) reasoningById.set(r.id, r)
        }
        for (const p of sel.potentialCandidates) {
            if (!potentialById.has(p.id)) potentialById.set(p.id, p)
        }
    }
    const reasoning = [...reasoningById.values()]
    const potentialCandidates = [...potentialById.values()]

    const reasoningParts = new Map(
        messages.flatMap((m) =>
            m.parts
                .filter((p) => p.type === "reasoning")
                .map((p) => [p.id, { messageID: m.info.id, part: p }] as const),
        ),
    )

    const defaultSavings = mergedWork.reduce((sum, item) => sum + item.delta.defaultTokens, 0)
    const argumentSavings = mergedWork.reduce((sum, item) => sum + item.delta.argumentTokens, 0)
    const savings = mergedWork.reduce((sum, item) => sum + item.delta.totalTokens, 0)
    const potential = potentialCandidates.reduce((sum, item) => sum + item.tokenCount, 0)

    return {
        tools: mergedTools,
        reasoning,
        potentialCandidates,
        groups,
        work: mergedWork,
        toolArguments: clauses.some((c) => c.toolArguments) || argumentSavings > 0,
        defaultSavings,
        argumentSavings,
        savings,
        potential,
        clauseIndexesByToolId,
        frozen: new Map([
            ...mergedTools.map(
                (c) =>
                    [
                        `tool:${c.id}`,
                        fingerprint({
                            source: parts.get(c.id),
                            current: mergedWorkById.get(c.id)!.current,
                            delta: mergedWorkById.get(c.id)!.delta,
                            target: mergedWorkById.get(c.id)!.target,
                        }),
                    ] as const,
            ),
            ...reasoning.map(
                (c) => [`reasoning:${c.id}`, fingerprint(reasoningParts.get(c.id))] as const,
            ),
        ]),
    }
}

function verifyFrozenSelection(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    current: WithParts[],
    clausesInput: ParsedPruneArgs | ParsedPruneArgs[],
    s: ReturnType<typeof selection> & { clauseIndexesByToolId?: ReadonlyMap<string, number[]> },
    initialScale: number,
    concurrentCompress?: {
        messageIds: Set<string>
        activeBlockIds: Set<number>
        historyFingerprint: string
        listing?: SessionState["delegatedCompressListing"]
        usedEntryListing?: boolean
    },
    originalMessages?: WithParts[],
    workingDirectory?: string,
): ReturnType<typeof selection> {
    const clauses = Array.isArray(clausesInput) ? clausesInput : [clausesInput]
    const compressedMessages = new Set(state.inFlightCompress?.messageIds ?? [])
    const compressedTools = new Set(state.inFlightCompress?.toolIds ?? [])
    for (const [id, entry] of state.prune.messages.byMessageId) {
        if (entry.activeBlockIds.length > 0) compressedMessages.add(id)
    }
    for (const block of state.prune.messages.blocksById.values()) {
        if (block.active) for (const id of block.effectiveToolIds) compressedTools.add(id)
    }
    const reasoningMessages = new Map<string, string>()
    for (const message of originalMessages ?? current) {
        for (const part of message.parts ?? []) {
            if (part.type === "reasoning") reasoningMessages.set(part.id, message.info.id)
            if (!compressedMessages.has(message.info.id)) continue
            if (part.type === "tool") compressedTools.add(part.callID)
            else if (isPeerMessageEnvelopePart(part)) compressedTools.add(part.id)
        }
    }
    const tools = s.tools.filter((item) => !compressedTools.has(item.id))
    const remainingIds = new Set(tools.map((item) => item.id))
    const work = s.work.filter((item) => remainingIds.has(item.id))
    const reasoning = s.reasoning.filter(
        (item) => !compressedMessages.has(reasoningMessages.get(item.id) ?? ""),
    )
    const potentialCandidates = s.potentialCandidates.filter(
        (item) => !compressedMessages.has(reasoningMessages.get(item.id) ?? ""),
    )
    const workById = new Map(work.map((item) => [item.id, item]))
    const filtered = {
        ...s,
        tools,
        work,
        reasoning,
        potentialCandidates,
        groups: s.groups
            .map((group) => {
                const ids = group.ids.filter((id) => remainingIds.has(id))
                return {
                    ...group,
                    ids,
                    count: ids.length,
                    tokens: ids.reduce((sum, id) => sum + workById.get(id)!.delta.totalTokens, 0),
                }
            })
            .filter((group) => group.count > 0),
        defaultSavings: work.reduce((sum, item) => sum + item.delta.defaultTokens, 0),
        argumentSavings: work.reduce((sum, item) => sum + item.delta.argumentTokens, 0),
        savings: work.reduce((sum, item) => sum + item.delta.totalTokens, 0),
        potential: potentialCandidates.reduce((sum, item) => sum + item.tokenCount, 0),
        frozen: new Map([...s.frozen].filter(([key]) => {
            if (key.startsWith("tool:")) return remainingIds.has(key.slice(5))
            return reasoning.some((item) => key === `reasoning:${item.id}`)
        })),
    }
    if (filtered.tools.length === 0 && filtered.reasoning.length === 0) return filtered
    const observedScale = getTokenCalibrationScale(current, state)
    const compressedDuringApproval =
        concurrentCompress &&
        [...compressedMessages].some((id) =>
            state.prune.messages.byMessageId
                .get(id)
                ?.activeBlockIds.some((blockId) => !concurrentCompress.activeBlockIds.has(blockId)),
        )
    const sameHistory =
        compressedDuringApproval && concurrentCompress.historyFingerprint === fingerprint(current)
    if (filtered.tools.length > 0 && observedScale !== initialScale && !sameHistory) {
        throw new Error("Prune targets changed or unavailable; nothing pruned")
    }
    // Compression changes calibration eligibility even when every source message is unchanged.
    // Keep the approved estimate only for that known transition; other scale changes fail closed.
    const currentScale = sameHistory ? initialScale : observedScale
    syncToolCache(state, config, logger, current, currentScale)
    refreshSyncedToolEntries(state, current, currentScale)

    const effectiveListing =
        state.delegatedCompressListing ??
        (concurrentCompress?.listing?.compaction === state.lastCompaction &&
        (compressedDuringApproval ||
            Boolean(concurrentCompress?.usedEntryListing) ||
            Boolean(state.inFlightCompress))
            ? concurrentCompress.listing
            : undefined)

    if (filtered.tools.length > 0) {
        const protectedSkillCallIds = collectProtectedSkillCallIds(state, config, current)
        const clauseEligibleIds = clauses.map((clause) => {
            const clauseAllowedIds = clause.rowsSpec
                ? resolvePruneRowsMessageIds(state, current, clause.rowsSpec, effectiveListing)
                : undefined
            return new Set(
                resolvePruneCandidates(state, config, current, {
                    ...clause,
                    olderThan: clause.olderThan!,
                    toolGlobs: clause.toolGlobs,
                    toolArguments: clause.toolArguments,
                    excludeActiveTurnPeerMessages: true,
                    workingDirectory,
                    allowedMessageIds: clauseAllowedIds,
                }).candidates.map((c) => c.id),
            )
        })
        const parts = collectSelectionParts(state, current, protectedSkillCallIds)
        for (const item of filtered.work) {
            const source = parts.get(item.id)
            if (!source) {
                throw new Error("Prune targets changed or unavailable; nothing pruned")
            }
            const recordedClauses = s.clauseIndexesByToolId?.get(item.id)
            const matchingClauses = recordedClauses
                ? recordedClauses
                : clauses
                      .map((_, idx) => idx)
                      .filter((idx) => clauseEligibleIds[idx]!.has(item.id))
            if (
                matchingClauses.length === 0 ||
                matchingClauses.some((idx) => !clauseEligibleIds[idx]!.has(item.id))
            ) {
                throw new Error("Prune targets changed or unavailable; nothing pruned")
            }
            const currentEffects = currentToolPruneEffects(state, item.id)
            let target: ToolPruneEffects | undefined
            for (const idx of matchingClauses) {
                const clause = clauses[idx]!
                const clauseTarget = resolveToolPruneTarget(
                    source.part,
                    currentEffects,
                    clause.toolArguments,
                    !!clause.toolGlobs,
                    clause,
                )
                target = target ? unionToolPruneEffects(target, clauseTarget) : clauseTarget
            }
            const delta = cachedToolPruneDelta(
                source.part,
                currentEffects,
                target!,
                undefined,
                currentScale,
            )
            const currentHash = fingerprint({
                source,
                current: currentEffects,
                delta,
                target: target!,
            })
            if (
                (!delta.defaultChanged && !delta.argumentsChanged) ||
                currentHash !== filtered.frozen.get(`tool:${item.id}`)
            ) {
                throw new Error("Prune targets changed or unavailable; nothing pruned")
            }
        }
    }

    if (filtered.reasoning.length > 0) {
        const eligibleReasoningIds = new Set<string>()
        for (const clause of clauses) {
            if (!clause.reasoning) continue
            const clauseAllowedIds = clause.rowsSpec
                ? resolvePruneRowsMessageIds(state, current, clause.rowsSpec, effectiveListing)
                : undefined
            for (const id of resolveEligibleReasoningIds(
                state,
                current,
                clause.olderThan!,
                clauseAllowedIds,
            )) {
                eligibleReasoningIds.add(id)
            }
        }
        const reasoningParts = new Map(
            current.flatMap((m) =>
                m.parts
                    .filter((p) => p.type === "reasoning")
                    .map((p) => [p.id, { messageID: m.info.id, part: p }] as const),
            ),
        )
        for (const c of filtered.reasoning) {
            if (
                !eligibleReasoningIds.has(c.id) ||
                fingerprint(reasoningParts.get(c.id)) !== filtered.frozen.get(`reasoning:${c.id}`)
            ) {
                throw new Error("Prune targets changed or unavailable; nothing pruned")
            }
        }
    }
    return filtered
}

function describe(s: ReturnType<typeof selection>, prompt?: { tokens: number }): string {
    return [
        "DCP prune opportunity (dry-run)",
        "# tool | calls | estimated net tokens",
        ...s.groups.map((g, i) => `${i + 1} ${g.tool} | ${g.count} | ${g.tokens}`),
        `Last reported prompt: ${prompt?.tokens ?? "unavailable"} tokens`,
        `Estimated net tool savings: ${s.savings} tokens${prompt ? ` (${((s.savings / prompt.tokens) * 100).toFixed(1)}%)` : ""}`,
        "Tool figures estimate net payload reduction, not measured prompt or billing savings.",
        ...(s.toolArguments
            ? [
                  `Default reduction: ${s.defaultSavings}; additional arguments: ${s.argumentSavings} tokens (included in total).`,
              ]
            : []),
        `Reasoning potential separately: ${s.potential} tokens (not included in tool savings).`,
        caveat,
    ].join("\n")
}

function describeApplied(s: ReturnType<typeof selection>, prompt?: { tokens: number }): string {
    const reasoningRemovedTokens = s.reasoning.reduce((sum, item) => sum + item.tokenCount, 0)
    const prunedReasoningIds = new Set(s.reasoning.map((item) => item.id))
    const unprunedCandidates = s.potentialCandidates.filter(
        (item) => !prunedReasoningIds.has(item.id),
    )
    const unprunedTokens = unprunedCandidates.reduce((sum, item) => sum + item.tokenCount, 0)
    const reasoningLines: string[] = []
    if (s.reasoning.length > 0) {
        reasoningLines.push(
            `Reasoning removed separately: ${s.reasoning.length} part(s), ~${reasoningRemovedTokens} tokens (${reasoningSourceLabel(s.reasoning)}; estimated, not included in tool savings, not measured prompt or billing savings).`,
        )
    }
    if (unprunedCandidates.length > 0) {
        reasoningLines.push(
            `Reasoning potential separately: ${unprunedCandidates.length} part(s), ~${unprunedTokens} tokens (${reasoningSourceLabel(unprunedCandidates)}; estimated, not pruned; pass --reasoning to include; not included in tool savings, not measured prompt or billing savings).`,
        )
    }
    if (reasoningLines.length > 0) {
        reasoningLines.push(caveat)
    }
    return [
        "DCP prune summary (applied)",
        "# tool | calls | estimated net tokens",
        ...s.groups.map((g, i) => `${i + 1} ${g.tool} | ${g.count} | ${g.tokens}`),
        `Pre-prune baseline prompt: ${prompt?.tokens ?? "unavailable"} tokens (this prune and any parallel dcp_compress reduce the outbound prompt starting on the next request)`,
        `Estimated net tool savings: ${s.savings} tokens${prompt ? ` (${((s.savings / prompt.tokens) * 100).toFixed(1)}%)` : ""}`,
        "Tool figures estimate net payload reduction, not measured prompt or billing savings.",
        ...(s.toolArguments
            ? [
                  `Default reduction: ${s.defaultSavings}; additional arguments: ${s.argumentSavings} tokens (included in total).`,
              ]
            : []),
        ...reasoningLines,
    ].join("\n")
}

/** Opt-in pruning tool. Serializes proposals per session and applies only unchanged frozen IDs.
 * Dry runs are read-only except normal initialization/cache sync. SDK/approval errors propagate.
 */
export function createAgentPruneTool(ctx: Context): ToolDefinition {
    const allowQueues = new Map<string, Promise<void>>()
    const runWithAllowQueue = <T>(
        sessionID: string,
        fn: (releaseEarly: () => void) => Promise<T>,
    ): Promise<T> => {
        const prev = allowQueues.get(sessionID) ?? Promise.resolve()
        let releaseGate!: () => void
        const gate = new Promise<void>((resolve) => {
            releaseGate = resolve
        })
        let released = false
        const releaseOnce = () => {
            if (released) return
            released = true
            releaseGate()
        }
        allowQueues.set(sessionID, gate)
        gate.finally(() => {
            if (allowQueues.get(sessionID) === gate) {
                allowQueues.delete(sessionID)
            }
        })
        return prev.then(async () => {
            try {
                return await fn(releaseOnce)
            } finally {
                releaseOnce()
            }
        })
    }

    return tool({
        description:
            `Prune tool outputs/reasoning. Configured prune permission: ${ctx.config.prune.permission}. Primary follows dcp-pruning; subagents act on reminders (no dcp-pruning/--dry-run). ` +
            `args: all, --older-than N, --rows <spec|unlisted|tail>, --tools a,b (incl. peer_message), --indexes, --top-N, --reasoning, --tool-arguments, --skip-tool-outputs (with --tool-arguments/--reasoning), --skip-subagents, --skip-subagents-inputs, --skip-subagents-outputs, --dry-run; ';' clauses (e.g. "--rows 2 --tools shell ; --tools write --tool-arguments --skip-tool-outputs"). ` +
            `Prune shell,grep first; keep active read/serena_find_symbol; pass --tool-arguments only on write,edit,patch,peer_start,peer_send. Omitting all/--tools respects ordinary protections (all preserves task inputs/outputs). Emit in parallel with dcp_compress, never before it.`,
        args: { args: tool.schema.string() },
        async execute({ args }, toolCtx) {
            if (!ctx.config.prune.enabled || ctx.config.prune.permission === "deny")
                throw new Error("DCP prune disabled")
            const rawClauses = splitPruneClauses(args)
            const clauses = rawClauses.map(parse)
            const noOpSkipOutputsClauses = rawClauses.filter((_, idx) => {
                const clause = clauses[idx]!
                return Boolean(clause.skipToolOutputs && !clause.toolArguments && !clause.reasoning)
            })
            if (noOpSkipOutputsClauses.length === clauses.length) {
                throw new Error(
                    `No meaningful eligible selection: no-op dcp_prune clause (${noOpSkipOutputsClauses.join(" ; ")}) — --skip-tool-outputs disables tool-output pruning and has no effect without --tool-arguments or --reasoning. Omit --skip-tool-outputs to prune tool outputs.`,
                )
            }
            const noOpClauseWarning =
                noOpSkipOutputsClauses.length > 0
                    ? `\nWarning: ignored no-op clause(s) (${noOpSkipOutputsClauses.join(" ; ")}) — --skip-tool-outputs disables tool-output pruning and has no effect without --tool-arguments or --reasoning; omit --skip-tool-outputs to prune tool outputs.`
                    : ""
            const isDryRun = clauses.some((c) => c.dryRun)
            const workingDirectory =
                (toolCtx as any)?.directory || (toolCtx as any)?.worktree
            const entryState = ctx.stateStore.peek(toolCtx.sessionID)
            const entryListing = entryState?.delegatedCompressListing
                ? structuredClone(entryState.delegatedCompressListing)
                : undefined
            const entryActiveBlockIds = new Set(entryState?.prune.messages.activeBlockIds ?? [])
            const entryCompaction = entryState?.lastCompaction

            const executeOnce = async (releaseQueueEarly?: () => void) => {
                if (!isDryRun) {
                    await Promise.resolve()
                    await ctx.stateStore.peek(toolCtx.sessionID)?.inFlightCompress?.initPromise
                }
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
                if (!state || state.sessionId !== toolCtx.sessionID)
                    throw new Error("Session unavailable")
                if (!isDryRun) await state.inFlightCompress?.initPromise
                const pattern = `batch:${randomUUID()}`
                const permitted = async () => {
                    const response = await ctx.client.session.get({ path: { id: toolCtx.sessionID } })
                    if (!response.data || response.error)
                        throw new Error("Session permissions unavailable")
                    const action = resolvePruneHostPermission(
                        ctx.hostPermissions,
                        resolveSessionAgent(messages, toolCtx.agent),
                        pattern,
                        response.data.permission ?? [],
                    )
                    const effective = action ?? ctx.config.prune.permission
                    if (
                        !ctx.config.prune.enabled ||
                        ctx.config.prune.permission === "deny" ||
                        effective === "deny" ||
                        (ctx.config.prune.permission !== "allow" && effective === "allow")
                    )
                        throw new Error(
                            `DCP prune requires host ask permission (effective ${effective})`,
                        )
                    return effective
                }
                const effectivePermission = await permitted()
                const usedEntryListing =
                    !state.delegatedCompressListing &&
                    Boolean(
                        entryListing &&
                            entryCompaction === state.lastCompaction &&
                            ([...state.prune.messages.activeBlockIds].some(
                                (id) => !entryActiveBlockIds.has(id),
                            ) ||
                                Boolean(state.inFlightCompress)),
                    )
                const effectiveEntryListing =
                    state.delegatedCompressListing ?? (usedEntryListing ? entryListing : undefined)
                const scale = getTokenCalibrationScale(messages, state)
                syncToolCache(state, ctx.config, ctx.logger, messages, scale)
                const s = selectClauses(
                    state,
                    ctx.config,
                    ctx.logger,
                    messages,
                    clauses,
                    {
                        scale,
                        skipSyncToolCache: true,
                        listing: effectiveEntryListing,
                    },
                    workingDirectory,
                )
                const concurrentCompress = {
                    messageIds: new Set(state.inFlightCompress?.messageIds ?? []),
                    activeBlockIds: new Set(state.prune.messages.activeBlockIds),
                    historyFingerprint: fingerprint(messages),
                    listing: effectiveEntryListing,
                    usedEntryListing,
                }
                const description = describe(s, reportedPrompt(state, messages)) + noOpClauseWarning
                if (isDryRun) return description
                if (s.frozen.size === 0) throw new Error("No meaningful eligible selection")
                if (state.pruneEpisode?.pending) throw new Error("A prune approval is already pending")
                state.pruneEpisode ??= { compaction: state.lastCompaction }
                state.pruneEpisode.pending = pattern
                if (effectivePermission !== "allow") {
                    releaseQueueEarly?.()
                }
                try {
                    try {
                        const estimatedReasoningTokens = s.reasoning.reduce(
                            (sum, item) => sum + item.tokenCount,
                            0,
                        )
                        await toolCtx.ask({
                            permission: "dcp_prune",
                            patterns: [pattern],
                            always: [],
                            metadata: {
                                selection: s.groups.map(({ tool, count, tokens }) => ({
                                    tool,
                                    count,
                                    tokens,
                                })),
                                savings: s.savings,
                                reasoning: {
                                    count: s.reasoning.length,
                                    estimatedTokens: estimatedReasoningTokens,
                                    eligibleCount: s.potentialCandidates.length,
                                    eligibleEstimatedTokens: s.potential,
                                    caveat,
                                },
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
                            state.pruneEpisode = {
                                baseline: prompt?.tokens,
                                compaction: state.lastCompaction,
                            }
                            await saveSessionState(state, ctx.logger)
                        }
                        throw error
                    }
                    let current!: WithParts[]
                    let currentState: SessionState | null = null
                    let waitedFlight: SessionState["inFlightCompress"]
                    do {
                        while (
                            state.inFlightCompress?.initPromise &&
                            state.inFlightCompress !== waitedFlight
                        ) {
                            waitedFlight = state.inFlightCompress
                            await waitedFlight.initPromise
                        }
                        current = await fetch()
                        currentState = await checkSession(
                            ctx.client,
                            ctx.stateStore,
                            ctx.logger,
                            current,
                        )
                        await permitted()
                    } while (
                        state.inFlightCompress?.initPromise &&
                        state.inFlightCompress !== waitedFlight
                    )
                    if (
                        currentState !== state ||
                        toolCtx.abort.aborted ||
                        state.pruneEpisode?.pending !== pattern
                    )
                        throw new Error("Prune proposal invalidated")
                    const verified = verifyFrozenSelection(
                        state,
                        ctx.config,
                        ctx.logger,
                        current,
                        clauses,
                        s,
                        scale,
                        concurrentCompress,
                        messages,
                        workingDirectory,
                    )
                    if (verified.tools.length === 0 && verified.reasoning.length === 0) {
                        return "Selected targets were absorbed by concurrent compression; nothing left to prune."
                    }
                    const defaultIds: string[] = []
                    const argumentIds: string[] = []
                    let defaultTokens = 0
                    let argumentTokens = 0
                    for (const c of verified.work) {
                        const added = commitToolPruneDelta(state, c.id, c.delta, c.target)
                        if (added.defaultAdded) {
                            defaultIds.push(c.id)
                            defaultTokens += c.delta.defaultTokens
                            state.prune.notifiedToolIds.add(c.id)
                        }
                        if (added.argumentsAdded) {
                            argumentIds.push(c.id)
                            argumentTokens += c.delta.argumentTokens
                            state.prune.notifiedArgumentIds.add(c.id)
                        }
                    }
                    let newlyPrunedReasoningTokens = 0
                    for (const c of verified.reasoning) {
                        if (!state.prune.reasoning.has(c.id)) {
                            newlyPrunedReasoningTokens += c.tokenCount
                        }
                        state.prune.reasoning.set(c.id, c.tokenCount)
                    }
                    commitReasoningPruneTokens(state, newlyPrunedReasoningTokens)
                    if (
                        defaultIds.length > 0 ||
                        argumentIds.length > 0 ||
                        verified.reasoning.length > 0
                    ) {
                        markSupersededOpportunityCalls(state, current, toolCtx.messageID, scale)
                    }
                    const reasoningTokens = verified.reasoning.reduce(
                        (sum, candidate) => sum + candidate.tokenCount,
                        0,
                    )
                    for (const message of current) {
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
                    if (verified.tools.length || verified.reasoning.length) {
                        state.prune.batches.push({
                            id: (state.prune.batches.at(-1)?.id ?? 0) + 1,
                            at: new Date().toISOString(),
                            selector: args,
                            toolIds: defaultIds,
                            argumentToolIds: argumentIds,
                            defaultEstTokens: defaultTokens,
                            argumentEstTokens: argumentTokens,
                            estTokens: defaultTokens + argumentTokens,
                            reasoningCount: verified.reasoning.length,
                            reasoningTokens,
                            accountingVersion: 2,
                        })
                        if (state.prune.batches.length > MAX_PRUNE_BATCHES) state.prune.batches.shift()
                    }
                    state.prune.preview = null
                    state.pruneEpisode = {
                        compaction: state.lastCompaction,
                        awaitingReportAfter: reportedPrompt(state, current)?.key ?? "",
                    }
                    await saveSessionState(state, ctx.logger)
                    return `Pruned ${verified.tools.length} tool outputs and ${verified.reasoning.length} reasoning parts; effective next request.\n${describeApplied(verified, reportedPrompt(state, current))}${noOpClauseWarning}`
                } finally {
                    if (state.pruneEpisode?.pending === pattern) state.pruneEpisode.pending = undefined
                }
            }

            if (!isDryRun && ctx.config.prune.permission === "allow") {
                return runWithAllowQueue(toolCtx.sessionID, executeOnce)
            }
            return executeOnce()
        },
    })
}

/** Deliver a prune opportunity reminder inside a main-session tool result once per growth episode.
 * Once anchored to a tool call ID, the reminder persists in that tool output on subsequent requests
 * and disappears only if that tool output is pruned or its message is compressed.
 */
export async function appendPruneNudge(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    host: HostPermissionSnapshot,
    messages: WithParts[],
    sessionRules: PermissionRuleset = [],
    preferredCallId?: string,
    workingDirectory?: string,
): Promise<void> {
    const n = config.prune?.nudge
    if (
        !config.prune?.enabled ||
        config.prune.permission === "deny" ||
        !n?.enabled ||
        state.isSubAgent
    )
        return
    const user = getLastUserMessage(messages)
    const agent = resolveSessionAgent(messages)
    const hostAction = resolvePruneHostPermission(
        host,
        agent,
        `batch:${randomUUID()}`,
        sessionRules,
    )
    const effectiveAction = hostAction ?? config.prune.permission
    if (
        effectiveAction === "deny" ||
        (config.prune.permission !== "allow" && effectiveAction === "allow")
    )
        return
    const prompt = reportedPrompt(state, messages)
    if (!prompt || !user) return
    state.pruneEpisode ??= { compaction: state.lastCompaction }
    const episode = state.pruneEpisode
    if (episode.pending) return
    if (episode.notifiedReportKey === prompt.key) return
    if (episode.awaitingReportAfter !== undefined) {
        if (!episode.appliedHistoryIds || episode.appliedHistoryIds.includes(prompt.messageID))
            return
        episode.baseline = prompt.tokens
        delete episode.awaitingReportAfter
        delete episode.appliedHistoryIds
        await saveSessionState(state, logger)
        return
    }
    if (
        prompt.tokens <= n.contextThreshold ||
        (episode.baseline !== undefined && prompt.tokens - episode.baseline < n.growthTokens)
    )
        return
    const s = selection(state, config, logger, messages, {
        olderThan: n.olderThan,
        toolGlobs: n.tools.length ? n.tools : undefined,
        dryRun: true,
        toolArguments: false,
        skipToolOutputs: false,
        skipSubagents: false,
        skipSubagentsInputs: false,
        skipSubagentsOutputs: false,
    }, undefined, workingDirectory)
    if (!s.tools.length || s.savings / prompt.tokens < n.minSavingsRatio) return
    const anchor = findAnchorToolPart(state, messages, preferredCallId)
    if (!anchor) return
    episode.baseline = prompt.tokens
    episode.notifiedReportKey = prompt.key
    const directArgs = `--older-than ${n.olderThan}${n.tools.length ? ` --tools ${n.tools.join(",")}` : ` --top-${s.groups.length}`} --reasoning`
    const alias =
        n.olderThan === 1 && n.tools.length === 1 && n.tools[0] === "*"
            ? ' Alternatively args "all" selects only the top 5 eligible tool groups plus reasoning while preserving task inputs and outputs (same as /dcp prune all).'
            : ""
    const permissionGuidance =
        effectiveAction === "allow"
            ? "Autonomous pruning is enabled. Decide whether this substantial batch is no longer needed, then execute without asking the human for a separate go-ahead."
            : "Native approval is required before pruning; this opportunity does not grant approval. Unexposed host runtime allow rules can bypass native prompts. Do not assume approval."
    const text = `${describe(s, prompt)}\nDCP pruning opportunity: load the dcp-pruning skill and use dcp_prune. Use args "${directArgs}" for all matching tool groups plus eligible reasoning.${alias} ${permissionGuidance} Use --dry-run only when a fresh estimate is needed; --indexes, --top-N or --tools can narrow the selection. Preserve content still needed for the active work.`
    appendReminderToToolPart(anchor, text)
    await saveSessionState(state, logger)
}

/** Record the outbound application boundary before awaiting any SDK work.
 * Existing assistant reports belong to pre-prune requests; only new assistant IDs can rebase.
 * Compaction clears this session-local persisted boundary with the episode.
 */
export function markPruneOutboundApplication(state: SessionState, messages: WithParts[]): boolean {
    const episode = state.pruneEpisode
    if (episode?.awaitingReportAfter !== undefined && !episode.appliedHistoryIds) {
        episode.appliedHistoryIds = messages.map((m) => m.info.id)
        return true
    }
    return false
}
