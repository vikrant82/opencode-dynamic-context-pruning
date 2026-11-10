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
    type WithParts,
} from "./state"
import { isMessageCompacted } from "./state/utils"
import { filterMessages } from "./messages/shape"
import {
    appendReminderToToolPart,
    findAnchorToolPart,
} from "./messages/utils"
import {
    getLastUserMessage,
    isPeerMessageEnvelopePart,
    splitPeerMessageEnvelope,
    isAnsweredPeerMessage,
} from "./messages/query"
import {
    parsePruneArgs,
    resolvePruneCandidates,
    resolveReasoningCandidates,
    resolveEligibleReasoningIds,
    buildOrderedGroups,
    resolveToolPruneWork,
    currentToolPruneEffects,
    resolveToolPruneTarget,
    cachedToolPruneDelta,
    MAX_PRUNE_BATCHES,
    type ParsedPruneArgs,
} from "./commands/prune"
import {
    countTokens,
    countToolTokens,
    getTokenCalibrationScale,
    isPartMutatedOrCompacted,
    scaleTokenCount,
} from "./token-utils"
import {
    PRUNED_TOOL_OUTPUT_REPLACEMENT,
    PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
    PRUNED_QUESTION_INPUT_REPLACEMENT,
} from "./messages/prune"
import { resolvePruneHostPermission, type HostPermissionSnapshot } from "./host-permissions"
import { collectProtectedSkillCallIds, isSelfProtectedDcpTool } from "./protected-patterns"
import type { PermissionRuleset } from "@opencode-ai/sdk/v2"
import { commitToolPruneDelta } from "./prune-accounting"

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

function parse(args: string): ParsedPruneArgs {
    let words = args.trim().split(/\s+/).filter(Boolean)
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
                existing.parameters = part.state?.input ?? {}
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

function selection(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    messages: WithParts[],
    parsed: ParsedPruneArgs,
    options?: { scale?: number; skipSyncToolCache?: boolean },
) {
    const scale = options?.scale ?? getTokenCalibrationScale(messages, state)
    if (!options?.skipSyncToolCache) {
        syncToolCache(state, config, logger, messages, scale)
    }
    refreshSyncedToolEntries(state, messages, scale)
    const protectedSkillCallIds = collectProtectedSkillCallIds(state, config, messages)
    const candidates = resolvePruneCandidates(state, config, messages, {
        ...parsed,
        olderThan: parsed.olderThan!,
        toolGlobs: parsed.toolGlobs,
        toolArguments: parsed.toolArguments,
        excludeActiveTurnPeerMessages: true,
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
    const potential = resolveReasoningCandidates(state, messages, parsed.olderThan!, scale)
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

function verifyFrozenSelection(
    state: SessionState,
    config: PluginConfig,
    logger: Logger,
    current: WithParts[],
    parsed: ParsedPruneArgs,
    s: ReturnType<typeof selection>,
    initialScale: number,
): void {
    const currentScale = getTokenCalibrationScale(current, state)
    syncToolCache(state, config, logger, current, currentScale)
    refreshSyncedToolEntries(state, current, currentScale)

    if (s.tools.length > 0) {
        if (currentScale !== initialScale) {
            throw new Error("Prune targets changed or unavailable; nothing pruned")
        }
        const protectedSkillCallIds = collectProtectedSkillCallIds(state, config, current)
        const eligibleIds = new Set(
            resolvePruneCandidates(state, config, current, {
                ...parsed,
                olderThan: parsed.olderThan!,
                toolGlobs: parsed.toolGlobs,
                toolArguments: parsed.toolArguments,
                excludeActiveTurnPeerMessages: true,
            }).candidates.map((c) => c.id),
        )
        const parts = collectSelectionParts(state, current, protectedSkillCallIds)
        for (const item of s.work) {
            if (!eligibleIds.has(item.id)) {
                throw new Error("Prune targets changed or unavailable; nothing pruned")
            }
            const source = parts.get(item.id)
            if (!source) {
                throw new Error("Prune targets changed or unavailable; nothing pruned")
            }
            const currentEffects = currentToolPruneEffects(state, item.id)
            const target = resolveToolPruneTarget(
                source.part,
                currentEffects,
                parsed.toolArguments,
                !!parsed.toolGlobs,
                parsed,
            )
            const delta = cachedToolPruneDelta(
                source.part,
                currentEffects,
                target,
                undefined,
                currentScale,
            )
            const currentHash = fingerprint({
                source,
                current: currentEffects,
                delta,
                target,
            })
            if (
                (!delta.defaultChanged && !delta.argumentsChanged) ||
                currentHash !== s.frozen.get(`tool:${item.id}`)
            ) {
                throw new Error("Prune targets changed or unavailable; nothing pruned")
            }
        }
    }

    if (s.reasoning.length > 0) {
        const eligibleReasoningIds = resolveEligibleReasoningIds(state, current, parsed.olderThan!)
        const reasoningParts = new Map(
            current.flatMap((m) =>
                m.parts
                    .filter((p) => p.type === "reasoning")
                    .map((p) => [p.id, { messageID: m.info.id, part: p }] as const),
            ),
        )
        for (const c of s.reasoning) {
            if (
                !eligibleReasoningIds.has(c.id) ||
                fingerprint(reasoningParts.get(c.id)) !== s.frozen.get(`reasoning:${c.id}`)
            ) {
                throw new Error("Prune targets changed or unavailable; nothing pruned")
            }
        }
    }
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

/** Opt-in pruning tool. Serializes proposals per session and applies only unchanged frozen IDs.
 * Dry runs are read-only except normal initialization/cache sync. SDK/approval errors propagate.
 */
export function createAgentPruneTool(ctx: Context): ToolDefinition {
    return tool({
        description:
            `Prune historical tool content. Configured prune permission: ${ctx.config.prune.permission}. With configured and effective host allow, decide and execute autonomously without a separate human go-ahead; ask uses native approval and deny blocks. Follow the dcp-pruning skill. args: all, --older-than N, --tools globs, --indexes rows, --top-N, --reasoning, --tool-arguments, --skip-tool-outputs, --skip-subagents, --skip-subagents-inputs, --skip-subagents-outputs, --dry-run. --tools selects calls; outputs are pruned by default. Whole arguments require explicit --tool-arguments on each request, apply to the same selected calls, and can be pruned after their results were removed. --skip-tool-outputs disables the whole default effect, including legacy question/error input scrubs; use it with --tool-arguments for arguments-only pruning. --skip-subagents preserves task inputs and outputs; --skip-subagents-inputs keeps briefs, including errored-task inputs; --skip-subagents-outputs keeps findings while allowing explicitly requested argument removal. These flags cover parent-session task launches/resumptions only, not child histories or peer tools. Answered inbound [Peer message · ...] envelopes are indexed as tool group peer_message (header preserved on default output prune; arguments N/A). Skips win and do not restore earlier prunes. Repeat desired argument and skip flags on apply; previews do not enable them. Omitting all/--tools respects ordinary protections. all matches /dcp prune all: age 1, wildcard tools, top 5 eligible groups and reasoning by default, with mandatory task input/output preservation even with --tool-arguments or --tools task. all leaves other whole arguments intact unless explicitly opted in. To deliberately prune tasks, use --tools task without all. Override age, tools or top-N as needed; explicit flags without top-N select all matching groups. Dry-run is optional and never commits removals. Tool estimates describe newly removed payload minus replacement costs, not retained arguments or measured provider billing. /dcp unprune restores tool components owned by the batch without undoing earlier pruning. ` +
            caveat,
        args: { args: tool.schema.string() },
        async execute({ args }, toolCtx) {
            if (!ctx.config.prune.enabled || ctx.config.prune.permission === "deny")
                throw new Error("DCP prune disabled")
            const parsed = parse(args)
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
            if (!state || state.sessionId !== toolCtx.sessionID || state.isSubAgent)
                throw new Error("Session unavailable or subagent pruning disabled")
            const pattern = `batch:${randomUUID()}`
            const permitted = async () => {
                const response = await ctx.client.session.get({ path: { id: toolCtx.sessionID } })
                if (!response.data || response.error)
                    throw new Error("Session permissions unavailable")
                const action = resolvePruneHostPermission(
                    ctx.hostPermissions,
                    toolCtx.agent,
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
            }
            await permitted()
            const scale = getTokenCalibrationScale(messages, state)
            syncToolCache(state, ctx.config, ctx.logger, messages, scale)
            const s = selection(state, ctx.config, ctx.logger, messages, parsed, {
                scale,
                skipSyncToolCache: true,
            })
            const description = describe(s, reportedPrompt(state, messages))
            if (parsed.dryRun) return description
            if (s.frozen.size === 0) throw new Error("No meaningful eligible selection")
            if (state.pruneEpisode?.pending) throw new Error("A prune approval is already pending")
            state.pruneEpisode ??= { compaction: state.lastCompaction }
            state.pruneEpisode.pending = pattern
            try {
                try {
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
                            reasoning: { count: s.reasoning.length, caveat },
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
                const current = await fetch()
                const currentState = await checkSession(
                    ctx.client,
                    ctx.stateStore,
                    ctx.logger,
                    current,
                )
                await permitted()
                if (
                    currentState !== state ||
                    state.isSubAgent ||
                    toolCtx.abort.aborted ||
                    state.pruneEpisode?.pending !== pattern
                )
                    throw new Error("Prune proposal invalidated")
                verifyFrozenSelection(state, ctx.config, ctx.logger, current, parsed, s, scale)
                const defaultIds: string[] = []
                const argumentIds: string[] = []
                let defaultTokens = 0
                let argumentTokens = 0
                for (const c of s.work) {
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
                for (const c of s.reasoning) state.prune.reasoning.set(c.id, c.tokenCount)
                if (s.tools.length) {
                    state.prune.batches.push({
                        id: (state.prune.batches.at(-1)?.id ?? 0) + 1,
                        at: new Date().toISOString(),
                        selector: args,
                        toolIds: defaultIds,
                        argumentToolIds: argumentIds,
                        defaultEstTokens: defaultTokens,
                        argumentEstTokens: argumentTokens,
                        estTokens: defaultTokens + argumentTokens,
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
                return `Pruned ${s.tools.length} tool outputs and ${s.reasoning.length} reasoning parts; effective next request.\n${description}`
            } finally {
                if (state.pruneEpisode?.pending === pattern) state.pruneEpisode.pending = undefined
            }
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
    const agent = user?.info.role === "user" ? user.info.agent : undefined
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
    })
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
