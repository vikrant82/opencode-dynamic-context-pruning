import assert from "node:assert/strict"
import test from "node:test"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import type { ToolPruneEffects } from "../lib/state/types"
import {
    applyToolPruneEffects,
    estimateToolPruneDelta,
    PRUNED_TOOL_OUTPUT_REPLACEMENT,
    PRUNED_QUESTION_INPUT_REPLACEMENT,
    PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
} from "../lib/messages/tool-pruning"
import { countTokens } from "../lib/token-utils"
import { prune } from "../lib/messages/prune"
import { takeUnnotifiedPrunedToolIds } from "../lib/state/utils"
import { buildState, buildPruneConfig, testLogger } from "./prune-helpers"

const none: ToolPruneEffects = {
    defaultPruned: false,
    argumentsPruned: false,
    explicitDefault: false,
    explicitArguments: false,
}
const defaults = { ...none, defaultPruned: true }
const both = { ...defaults, argumentsPruned: true, explicitArguments: true }
function part(
    input: unknown = {},
    tool = "bash",
    status: "completed" | "error" = "completed",
): ToolPart {
    return {
        id: "part",
        sessionID: "session",
        messageID: "message",
        type: "tool",
        callID: "call",
        tool,
        metadata: { pairing: "retained" },
        state:
            status === "completed"
                ? {
                      status,
                      input: input as Record<string, unknown>,
                      output: "result",
                      title: "title",
                      metadata: { x: 1 },
                      time: { start: 1, end: 2 },
                  }
                : {
                      status,
                      input: input as Record<string, unknown>,
                      error: "keep this error",
                      metadata: { x: 1 },
                      time: { start: 1, end: 2 },
                  },
    }
}

test("whole arguments remove nested and non-string values without altering call metadata", () => {
    const original = part({ nested: { values: [1, false, null] }, path: "private" })
    const outbound = structuredClone(original)
    applyToolPruneEffects(outbound, { ...none, argumentsPruned: true })
    assert.deepEqual(outbound, { ...original, state: { ...original.state, input: {} } })
    assert.deepEqual(original.state.input, {
        nested: { values: [1, false, null] },
        path: "private",
    })
})

test("default completed pruning retains input and reports net replacement cost", () => {
    const small = part({ retained: "input" })
    const large = part({ retained: "input".repeat(2000) })
    const smallDelta = estimateToolPruneDelta(small, none, defaults)
    const largeDelta = estimateToolPruneDelta(large, none, defaults)
    const expected =
        countTokens('{"retained":"input"} result') -
        countTokens('{"retained":"input"} ' + PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual(smallDelta, {
        defaultTokens: expected,
        argumentTokens: 0,
        totalTokens: expected,
        defaultChanged: true,
        argumentsChanged: false,
    })
    assert.equal(largeDelta.defaultTokens, expected)
    assert.ok(expected < 0)
    applyToolPruneEffects(small, defaults)
    assert.deepEqual(small.state.input, { retained: "input" })
})

test("question upgrades charge only remaining arguments after the legacy scrub", () => {
    const source = part({ questions: ["large question"], keep: 42 }, "question")
    const before = structuredClone(source)
    const first = estimateToolPruneDelta(source, none, defaults)
    const upgrade = estimateToolPruneDelta(source, defaults, both)
    const combined = estimateToolPruneDelta(source, none, both)
    const scrubbed = JSON.stringify({ questions: PRUNED_QUESTION_INPUT_REPLACEMENT, keep: 42 })
    const expectedArguments = countTokens(scrubbed + " result") - countTokens("{} result")
    assert.equal(upgrade.defaultTokens, 0)
    assert.equal(upgrade.argumentTokens, expectedArguments)
    assert.equal(combined.totalTokens, first.totalTokens + expectedArguments)
    assert.deepEqual(source, before)
    const outbound = structuredClone(source)
    applyToolPruneEffects(outbound, defaults)
    assert.deepEqual(outbound.state.input, {
        questions: PRUNED_QUESTION_INPUT_REPLACEMENT,
        keep: 42,
    })
    assert.equal((outbound.state as any).output, "result")
})

test("error defaults replace only top-level strings and upgrades retain error metadata", () => {
    const source = part({ text: "abc", nested: { text: "retain" }, number: 42 }, "bash", "error")
    const original = structuredClone(source)
    const outbound = structuredClone(source)
    applyToolPruneEffects(outbound, defaults)
    assert.deepEqual(outbound.state.input, {
        text: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
        nested: { text: "retain" },
        number: 42,
    })
    const delta = estimateToolPruneDelta(source, defaults, both)
    const scrubbed = JSON.stringify(outbound.state.input)
    assert.equal(delta.defaultTokens, 0)
    assert.equal(
        delta.argumentTokens,
        countTokens(scrubbed + " keep this error") - countTokens("{} keep this error"),
    )
    applyToolPruneEffects(outbound, both)
    assert.deepEqual(outbound, { ...original, state: { ...original.state, input: {} } })
    assert.deepEqual(source, original)
})

test("default pruning after argument removal measures only new output changes", () => {
    const source = part({ retained: "input".repeat(1000) })
    const delta = estimateToolPruneDelta(source, { ...none, argumentsPruned: true }, defaults)
    const expected = countTokens("{} result") - countTokens("{} " + PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual(delta, {
        defaultTokens: expected,
        argumentTokens: 0,
        totalTokens: expected,
        defaultChanged: true,
        argumentsChanged: false,
    })
    assert.deepEqual(source.state.input, { retained: "input".repeat(1000) })
})

test("self, active and implicitly protected parts remain untouched", () => {
    const self = part({ input: "keep" }, "dcp_prune")
    const running = part({ input: "keep" })
    running.state = { status: "running", input: { input: "keep" }, time: { start: 1 } }
    const pending = part()
    pending.state = { status: "pending", input: { input: "keep" }, raw: "keep" }
    const edit = part({ patch: "keep" }, "edit")
    const originals = structuredClone([self, running, pending, edit])
    for (const value of [self, running, pending, edit])
        applyToolPruneEffects(value, { ...both, explicitArguments: false })
    assert.deepEqual([self, running, pending, edit], originals)
    applyToolPruneEffects(edit, { ...both, explicitDefault: true })
    assert.deepEqual(edit.state.input, {})
    assert.equal((edit.state as any).output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
})

test("empty, missing and null arguments distinguish no-op from semantic removal", () => {
    assert.deepEqual(estimateToolPruneDelta(part(), none, { ...none, argumentsPruned: true }), {
        defaultTokens: 0,
        argumentTokens: 0,
        totalTokens: 0,
        defaultChanged: false,
        argumentsChanged: false,
    })
    const missing = part()
    delete (missing.state as any).input
    const nullInput = part(null)
    assert.equal(estimateToolPruneDelta(missing, none, both).argumentsChanged, true)
    assert.deepEqual(estimateToolPruneDelta(nullInput, none, { ...none, argumentsPruned: true }), {
        defaultTokens: 0,
        argumentTokens: 0,
        totalTokens: 0,
        defaultChanged: false,
        argumentsChanged: true,
    })
    assert.deepEqual(nullInput.state.input, null)
    assert.deepEqual(estimateToolPruneDelta(part({ input: "keep" }), both, both), {
        defaultTokens: 0,
        argumentTokens: 0,
        totalTokens: 0,
        defaultChanged: false,
        argumentsChanged: false,
    })
})

test("argument-only outbound upgrades notify once without replay accounting", () => {
    const state = buildState(10)
    state.prune.tools.set("call", 20)
    state.prune.notifiedToolIds.add("call")
    state.prune.toolArguments.set("call", 10)
    const source = part({ input: "keep" })
    const messages = () =>
        [{ info: { id: "message", role: "assistant" }, parts: [structuredClone(source)] }] as any
    const outbound = messages()
    const changed = prune(state, testLogger(), buildPruneConfig(), outbound)
    assert.deepEqual(changed, ["call"])
    assert.deepEqual(outbound[0].parts[0].state.input, {})
    assert.deepEqual(takeUnnotifiedPrunedToolIds(state, changed), ["call"])
    assert.deepEqual(
        takeUnnotifiedPrunedToolIds(
            state,
            prune(state, testLogger(), buildPruneConfig(), messages()),
        ),
        [],
    )
    assert.equal(state.stats.totalPruneTokens, 0)
    assert.equal(state.stats.pruneTokenCounter, 0)
    assert.deepEqual(source.state.input, { input: "keep" })
})
