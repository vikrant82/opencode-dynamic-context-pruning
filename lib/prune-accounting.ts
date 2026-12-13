import type {
    ManualPruneBatch,
    SessionState,
    ToolPruneDelta,
    ToolPruneEffects,
} from "./state/types"

function finite(...values: number[]): void {
    if (values.some((value) => !Number.isFinite(value))) {
        throw new RangeError("Prune estimates must be finite")
    }
}

/**
 * Synchronously commit newly changed components on one mutable session. Resolve
 * effects and estimate immediately before this call, without an intervening await.
 * Existing marks are never charged or re-owned; semantic zero deltas are retained.
 * Invalid/non-finite estimates throw RangeError before state changes. No I/O.
 */
export function commitToolPruneDelta(
    state: SessionState,
    callId: string,
    delta: ToolPruneDelta,
    target: ToolPruneEffects,
): { defaultAdded: boolean; argumentsAdded: boolean } {
    finite(delta.defaultTokens, delta.argumentTokens, delta.totalTokens)
    if (delta.totalTokens !== delta.defaultTokens + delta.argumentTokens) {
        throw new RangeError("Prune component estimates must sum to the total")
    }
    const defaultAdded =
        target.defaultPruned && delta.defaultChanged && !state.prune.tools.has(callId)
    const argumentsAdded =
        target.argumentsPruned && delta.argumentsChanged && !state.prune.toolArguments.has(callId)
    const defaultTokens = defaultAdded ? delta.defaultTokens : 0
    const argumentTokens = argumentsAdded ? delta.argumentTokens : 0
    const total = defaultTokens + argumentTokens
    finite(
        state.stats.toolDefaultPruneTokens + defaultTokens,
        state.stats.toolArgumentPruneTokens + argumentTokens,
        state.stats.totalPruneTokens + total,
        state.stats.pruneTokenCounter + total,
        state.prune.pendingToolTokens + total,
    )
    if (defaultAdded) {
        state.prune.tools.set(callId, defaultTokens)
        state.prune.netToolIds.add(callId)
        state.prune.pendingDefaultToolIds.add(callId)
        if (target.explicitDefault) state.prune.explicitTools.add(callId)
    }
    if (argumentsAdded) {
        state.prune.toolArguments.set(callId, argumentTokens)
        state.prune.pendingArgumentToolIds.add(callId)
        if (target.explicitArguments) state.prune.explicitToolArguments.add(callId)
    }
    state.stats.toolDefaultPruneTokens += defaultTokens
    state.stats.toolArgumentPruneTokens += argumentTokens
    state.stats.totalPruneTokens += total
    state.stats.pruneTokenCounter += total
    state.prune.pendingToolTokens += total
    return { defaultAdded, argumentsAdded }
}

/**
 * Adjust non-tool estimates without clipping signed known tool contributions.
 * With a floor, clamp each counter's non-tool residual only. Callers serialize
 * synchronous per-session updates. Non-finite input/result throws before mutation.
 */
export function adjustOtherPruneTokens(
    state: SessionState,
    delta: number,
    clampOtherAtZero: boolean,
): void {
    const known = state.stats.toolDefaultPruneTokens + state.stats.toolArgumentPruneTokens
    const adjust = (counter: number, known: number) =>
        clampOtherAtZero ? known + Math.max(0, counter - known + delta) : counter + delta
    const total = adjust(state.stats.totalPruneTokens, known)
    const pending = adjust(state.stats.pruneTokenCounter, state.prune.pendingToolTokens)
    finite(delta, known, state.prune.pendingToolTokens, total, pending)
    state.stats.totalPruneTokens = total
    state.stats.pruneTokenCounter = pending
}

/**
 * Synchronously add newly pruned one-way reasoning tokens to cumulative session
 * savings without modifying pending tool-notification counters.
 * Non-finite or negative estimates throw RangeError before state changes. No I/O.
 */
export function commitReasoningPruneTokens(state: SessionState, reasoningTokens: number): void {
    finite(reasoningTokens)
    if (reasoningTokens < 0) {
        throw new RangeError("Reasoning prune estimate must be non-negative")
    }
    if (reasoningTokens === 0) return
    const nextTotal = state.stats.totalPruneTokens + reasoningTokens
    finite(nextTotal)
    state.stats.totalPruneTokens = nextTotal
}

/**
 * Settle the pending counter and its ownership synchronously at existing flush
 * sites. Cumulative counters are untouched; callers retain their flush arithmetic
 * and order. Per-session serialized mutation, no I/O or expected errors.
 */
export function flushPruneTokenCounter(state: SessionState): void {
    state.stats.pruneTokenCounter = 0
    state.prune.pendingToolTokens = 0
    state.prune.pendingDefaultToolIds.clear()
    state.prune.pendingArgumentToolIds.clear()
}

/**
 * Reverse only still-present components owned by a batch, using recorded mark
 * estimates, not payload/cache recomputation. Returned signed deltas describe the
 * removed contributions. Legacy batches never touch arguments or known marks.
 * Synchronous per-session mutation; non-finite estimates throw before changes.
 * Batch removal/preview policy remains the caller's responsibility. No I/O.
 */
export function undoToolPruneBatch(state: SessionState, batch: ManualPruneBatch): ToolPruneDelta {
    const versioned = batch.accountingVersion === 2
    const defaults = [...new Set(batch.toolIds)].filter(
        (id) => state.prune.tools.has(id) && state.prune.netToolIds.has(id) === versioned,
    )
    const argumentsIds = versioned
        ? [...new Set(batch.argumentToolIds ?? [])].filter((id) =>
              state.prune.toolArguments.has(id),
          )
        : []
    const defaultTokens = defaults.reduce((sum, id) => sum + state.prune.tools.get(id)!, 0)
    const argumentTokens = argumentsIds.reduce(
        (sum, id) => sum + state.prune.toolArguments.get(id)!,
        0,
    )
    const totalTokens = defaultTokens + argumentTokens
    const pendingTokens =
        defaults.reduce(
            (sum, id) =>
                sum + (state.prune.pendingDefaultToolIds.has(id) ? state.prune.tools.get(id)! : 0),
            0,
        ) +
        argumentsIds.reduce(
            (sum, id) =>
                sum +
                (state.prune.pendingArgumentToolIds.has(id)
                    ? state.prune.toolArguments.get(id)!
                    : 0),
            0,
        )
    finite(defaultTokens, argumentTokens, totalTokens)
    if (versioned) {
        finite(
            state.stats.toolDefaultPruneTokens - defaultTokens,
            state.stats.toolArgumentPruneTokens - argumentTokens,
            state.stats.totalPruneTokens - totalTokens,
            state.stats.pruneTokenCounter - pendingTokens,
            state.prune.pendingToolTokens - pendingTokens,
        )
        state.stats.toolDefaultPruneTokens -= defaultTokens
        state.stats.toolArgumentPruneTokens -= argumentTokens
        state.stats.totalPruneTokens -= totalTokens
        state.stats.pruneTokenCounter -= pendingTokens
        state.prune.pendingToolTokens -= pendingTokens
    } else if (defaults.length > 0) {
        adjustOtherPruneTokens(state, -defaultTokens, true)
        state.stats.hasLegacyEstimates = true
    }
    for (const id of defaults) {
        state.prune.tools.delete(id)
        state.prune.netToolIds.delete(id)
        state.prune.pendingDefaultToolIds.delete(id)
        state.prune.explicitTools.delete(id)
        state.prune.notifiedToolIds.delete(id)
    }
    for (const id of argumentsIds) {
        state.prune.toolArguments.delete(id)
        state.prune.pendingArgumentToolIds.delete(id)
        state.prune.explicitToolArguments.delete(id)
        state.prune.notifiedArgumentIds.delete(id)
    }
    return {
        defaultTokens,
        argumentTokens,
        totalTokens,
        defaultChanged: defaults.length > 0,
        argumentsChanged: argumentsIds.length > 0,
    }
}
