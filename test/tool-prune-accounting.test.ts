import "./prune-env"
import assert from "node:assert/strict"
import test from "node:test"
import { createSessionState } from "../lib/state/state"
import {
    commitReasoningPruneTokens,
    commitToolPruneDelta,
    undoToolPruneBatch,
    adjustOtherPruneTokens,
    flushPruneTokenCounter,
} from "../lib/prune-accounting"
import { ensureSessionInitialized } from "../lib/state/state"
import { saveSessionState } from "../lib/state/persistence"
import { buildState, testLogger } from "./prune-helpers"
import type { ManualPruneBatch, ToolPruneEffects } from "../lib/state/types"

const both: ToolPruneEffects = {
    defaultPruned: true,
    argumentsPruned: true,
    explicitDefault: true,
    explicitArguments: true,
}
const delta = {
    defaultTokens: -7,
    argumentTokens: 12,
    totalTokens: 5,
    defaultChanged: true,
    argumentsChanged: true,
}
const batch: ManualPruneBatch = {
    id: 1,
    at: "2026-10-08",
    selector: "*",
    toolIds: ["call"],
    argumentToolIds: ["call"],
    estTokens: 5,
    defaultEstTokens: -7,
    argumentEstTokens: 12,
    accountingVersion: 2,
}

test("flushed tool savings are not resurrected by pending residual floors", () => {
    const state = createSessionState()
    commitToolPruneDelta(
        state,
        "call",
        {
            defaultTokens: 100,
            argumentTokens: 0,
            totalTokens: 100,
            defaultChanged: true,
            argumentsChanged: false,
        },
        { ...both, argumentsPruned: false },
    )
    flushPruneTokenCounter(state)
    adjustOtherPruneTokens(state, 0, true)
    assert.equal(state.stats.pruneTokenCounter, 0)
    assert.equal(state.stats.totalPruneTokens, 100)
    state.prune.tools.set("legacy", 20)
    state.stats.totalPruneTokens += 20
    undoToolPruneBatch(state, { ...batch, accountingVersion: undefined, toolIds: ["legacy"] })
    assert.equal(state.stats.pruneTokenCounter, 0)
    assert.equal(state.stats.totalPruneTokens, 100)
})

for (const remaining of [-7, 12]) {
    test(`undo of a flushed batch preserves another pending signed contribution ${remaining}`, () => {
        const state = createSessionState()
        commitToolPruneDelta(state, "call", delta, both)
        flushPruneTokenCounter(state)
        commitToolPruneDelta(
            state,
            "pending",
            {
                ...delta,
                defaultTokens: remaining,
                argumentTokens: 0,
                totalTokens: remaining,
                argumentsChanged: false,
            },
            { ...both, argumentsPruned: false },
        )
        undoToolPruneBatch(state, batch)
        assert.equal(state.stats.pruneTokenCounter, remaining)
        assert.equal(state.prune.pendingToolTokens, remaining)
        assert.equal(state.stats.totalPruneTokens, remaining)
        undoToolPruneBatch(state, { ...batch, toolIds: ["pending"], argumentToolIds: [] })
        assert.equal(state.stats.pruneTokenCounter, 0)
        assert.equal(state.prune.pendingToolTokens, 0)
    })
}

test("pending ownership survives persistence and undo does not refund a flushed component", async () => {
    const source = buildState(10)
    commitToolPruneDelta(source, "call", delta, both)
    flushPruneTokenCounter(source)
    commitToolPruneDelta(source, "pending", delta, both)
    await saveSessionState(source, testLogger())
    const restored = createSessionState()
    await ensureSessionInitialized(
        { session: { get: async () => ({ data: { parentID: null } }) } },
        restored,
        source.sessionId!,
        testLogger(),
        [],
    )
    assert.equal(restored.prune.pendingToolTokens, 5)
    assert.deepEqual([...restored.prune.pendingDefaultToolIds], ["pending"])
    assert.deepEqual([...restored.prune.pendingArgumentToolIds], ["pending"])
    undoToolPruneBatch(restored, batch)
    assert.equal(restored.stats.pruneTokenCounter, 5)
    assert.equal(restored.stats.totalPruneTokens, 5)
})

test("component commit is signed and idempotent and both-new undo reverses exactly", () => {
    const state = createSessionState()
    assert.deepEqual(commitToolPruneDelta(state, "call", delta, both), {
        defaultAdded: true,
        argumentsAdded: true,
    })
    assert.deepEqual(commitToolPruneDelta(state, "call", delta, both), {
        defaultAdded: false,
        argumentsAdded: false,
    })
    assert.deepEqual([...state.prune.tools], [["call", -7]])
    assert.deepEqual([...state.prune.toolArguments], [["call", 12]])
    assert.deepEqual(state.stats, {
        accountingVersion: 2,
        pruneTokenCounter: 5,
        totalPruneTokens: 5,
        toolDefaultPruneTokens: -7,
        toolArgumentPruneTokens: 12,
        hasLegacyEstimates: false,
    })
    assert.deepEqual(undoToolPruneBatch(state, batch), delta)
    assert.deepEqual(state, createSessionState())
})

test("argument-only batch undo retains earlier legacy default ownership", () => {
    const state = createSessionState()
    state.prune.tools.set("call", 300)
    state.prune.explicitTools.add("call")
    state.prune.notifiedToolIds.add("call")
    state.stats.totalPruneTokens = 300
    state.stats.pruneTokenCounter = 300
    state.stats.hasLegacyEstimates = true
    commitToolPruneDelta(state, "call", delta, both)
    assert.equal(state.stats.totalPruneTokens, 312)
    undoToolPruneBatch(state, { ...batch, toolIds: [], estTokens: 12, defaultEstTokens: 0 })
    assert.deepEqual([...state.prune.tools], [["call", 300]])
    assert.deepEqual([...state.prune.explicitTools], ["call"])
    assert.deepEqual([...state.prune.notifiedToolIds], ["call"])
    assert.equal(state.stats.totalPruneTokens, 300)
    assert.equal(state.stats.toolDefaultPruneTokens, 0)
    assert.equal(state.stats.toolArgumentPruneTokens, 0)
})

test("legacy undo cannot remove newer arguments or erase signed known contributions", () => {
    const state = createSessionState()
    commitToolPruneDelta(
        state,
        "new",
        { ...delta, argumentTokens: 0, totalTokens: -7, argumentsChanged: false },
        { ...both, argumentsPruned: false },
    )
    state.prune.tools.set("legacy", 100)
    state.stats.totalPruneTokens += 20
    state.stats.pruneTokenCounter += 20
    commitToolPruneDelta(
        state,
        "legacy",
        { ...delta, defaultTokens: 0, argumentTokens: -3, totalTokens: -3, defaultChanged: false },
        both,
    )
    const legacy = { id: 0, at: "old", selector: "*", toolIds: ["legacy", "new"], estTokens: 100 }
    assert.deepEqual(undoToolPruneBatch(state, legacy), {
        defaultTokens: 100,
        argumentTokens: 0,
        totalTokens: 100,
        defaultChanged: true,
        argumentsChanged: false,
    })
    assert.deepEqual([...state.prune.toolArguments], [["legacy", -3]])
    assert.deepEqual([...state.prune.tools], [["new", -7]])
    assert.equal(state.stats.totalPruneTokens, -10)
    assert.equal(state.stats.pruneTokenCounter, -10)
    assert.equal(state.stats.toolDefaultPruneTokens, -7)
    assert.equal(state.stats.toolArgumentPruneTokens, -3)
})

test("non-tool floors affect only residuals and unclamped deltas remain signed", () => {
    const state = createSessionState()
    commitToolPruneDelta(
        state,
        "call",
        { ...delta, argumentTokens: 0, totalTokens: -7, argumentsChanged: false },
        { ...both, argumentsPruned: false },
    )
    adjustOtherPruneTokens(state, 20, true)
    assert.equal(state.stats.totalPruneTokens, 13)
    adjustOtherPruneTokens(state, -50, true)
    assert.equal(state.stats.totalPruneTokens, -7)
    assert.equal(state.stats.pruneTokenCounter, -7)
    adjustOtherPruneTokens(state, -5, false)
    assert.equal(state.stats.totalPruneTokens, -12)
    assert.equal(state.stats.toolDefaultPruneTokens, -7)
})

test("semantic zero deltas are reversible while no-op components acquire no marks", () => {
    const state = createSessionState()
    const zero = {
        defaultTokens: 0,
        argumentTokens: 0,
        totalTokens: 0,
        defaultChanged: false,
        argumentsChanged: true,
    }
    assert.deepEqual(commitToolPruneDelta(state, "call", zero, both), {
        defaultAdded: false,
        argumentsAdded: true,
    })
    assert.deepEqual([...state.prune.toolArguments], [["call", 0]])
    const reversed = undoToolPruneBatch(state, {
        ...batch,
        toolIds: [],
        estTokens: 0,
        defaultEstTokens: 0,
        argumentEstTokens: 0,
    })
    assert.deepEqual(reversed, zero)
    assert.deepEqual(state, createSessionState())
})

test("invalid estimates reject atomically and partial undo refunds only retained owned marks", () => {
    const state = createSessionState()
    assert.throws(
        () => commitToolPruneDelta(state, "call", { ...delta, totalTokens: Infinity }, both),
        RangeError,
    )
    assert.throws(
        () => commitToolPruneDelta(state, "call", { ...delta, totalTokens: 6 }, both),
        RangeError,
    )
    assert.throws(() => adjustOtherPruneTokens(state, NaN, true), RangeError)
    assert.deepEqual(state, createSessionState())
    commitToolPruneDelta(state, "call", delta, both)
    state.prune.notifiedArgumentIds.add("call")
    assert.deepEqual(
        undoToolPruneBatch(state, { ...batch, toolIds: ["missing", "call", "call"] }),
        delta,
    )
    assert.deepEqual(state, createSessionState())
    assert.deepEqual(undoToolPruneBatch(state, batch), {
        defaultTokens: 0,
        argumentTokens: 0,
        totalTokens: 0,
        defaultChanged: false,
        argumentsChanged: false,
    })
})

test("commitReasoningPruneTokens adds one-way reasoning savings to totalPruneTokens without altering pending tool counters", () => {
    const state = createSessionState()
    assert.throws(() => commitReasoningPruneTokens(state, -1), RangeError)
    assert.throws(() => commitReasoningPruneTokens(state, Number.NaN), RangeError)
    assert.deepEqual(state, createSessionState())

    commitReasoningPruneTokens(state, 0)
    assert.equal(state.stats.totalPruneTokens, 0)

    commitToolPruneDelta(state, "call", { ...delta, defaultTokens: 100, argumentTokens: 20, totalTokens: 120 }, both)
    commitReasoningPruneTokens(state, 500)
    assert.equal(state.stats.totalPruneTokens, 620)
    assert.equal(state.stats.pruneTokenCounter, 120)
    assert.equal(state.prune.pendingToolTokens, 120)

    // Undoing the tool batch refunds only the tool tokens; one-way reasoning savings stay intact.
    undoToolPruneBatch(state, { ...batch, defaultEstTokens: 100, argumentEstTokens: 20, estTokens: 120 })
    assert.equal(state.stats.totalPruneTokens, 500)
    assert.equal(state.stats.pruneTokenCounter, 0)
    assert.equal(state.prune.pendingToolTokens, 0)
})
