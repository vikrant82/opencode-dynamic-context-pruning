import assert from "node:assert/strict"
import test from "node:test"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import type { ToolPruneEffects } from "../lib/state/types"
import {
    applyToolPruneEffects,
    estimateToolPruneDelta,
    formatPrunedPatchContentArg,
    isFileMutationStubToolName,
    isPrunedPatchContentArg,
    stubPatchContent,
    PRUNED_TOOL_OUTPUT_REPLACEMENT,
    PRUNED_QUESTION_INPUT_REPLACEMENT,
    PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
} from "../lib/messages/tool-pruning"
import { getFilePathsFromParameters } from "../lib/protected-patterns"
import { analyzeContextTokens } from "../lib/commands/context"
import { countTokens, isPartMutatedOrCompacted } from "../lib/token-utils"
import { prune, pruneToolPayloads } from "../lib/messages/prune"
import { appendReminderToToolPart, DCP_REMINDER_MARKER } from "../lib/messages/utils"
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

test("applied reminder marks strip only the DCP suffix unless output pruning replaces the whole result", () => {
    const state = buildState(10)
    const reminder =
        "DCP context opportunity (prompt: 120 tokens):\nPrunable tool outputs: ~10 tokens.\n" +
        "Subagent context is near budget (120/100 tokens): call dcp_prune NOW as your next tool call using explicit --tools from above (do NOT pass --dry-run, and do NOT run another heavy tool first). Do not call dcp_prune again on later turns or resumes unless a new DCP reminder appears."
    const original = "Useful tool output that must remain."
    const part = {
        type: "tool",
        id: "part-reminder",
        callID: "call-reminder",
        tool: "read",
        state: { status: "completed", input: {}, output: original },
    } as any
    assert.equal(appendReminderToToolPart(part, reminder), true)
    assert.equal(part.state.output.includes(DCP_REMINDER_MARKER), true)
    state.prune.strippedReminderCallIds.add("call-reminder")
    const messages = [{ info: { id: "assistant-reminder", role: "assistant" }, parts: [part] }] as any
    pruneToolPayloads(state, messages, buildPruneConfig())
    assert.equal(part.state.output, original)

    const replaced = {
        ...part,
        callID: "call-fully-pruned",
        state: { ...part.state, output: `${original}\n\n${DCP_REMINDER_MARKER}${reminder}` },
    }
    state.prune.strippedReminderCallIds.add("call-fully-pruned")
    state.prune.tools.set("call-fully-pruned", 50)
    pruneToolPayloads(state, [{ info: { id: "assistant-replaced", role: "assistant" }, parts: [replaced] } as any], buildPruneConfig())
    assert.equal(replaced.state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
})

test("patch and apply_patch stub bulky hunks while preserving file headers, paths, default output pruning, and idempotency", () => {
    assert.equal(isFileMutationStubToolName("patch"), true)
    assert.equal(isFileMutationStubToolName("apply_patch"), true)
    assert.equal(isFileMutationStubToolName("write"), true)
    assert.equal(isFileMutationStubToolName("edit"), true)
    assert.equal(isFileMutationStubToolName("bash"), false)

    const patchBody = [
        "*** Begin Patch",
        "*** Update File: src/old-name.ts",
        "*** Move to: src/new-name.ts",
        "@@",
        "-const legacy = " + "'x'".repeat(120),
        "+const modern = " + "'y'".repeat(120),
        "*** Add File: src/added.ts",
        "+export const created = true",
        "*** Delete File: src/obsolete.ts",
        "*** End Patch",
    ].join("\n")
    const expectedStub = [
        "*** Update File: src/old-name.ts",
        "*** Move to: src/new-name.ts",
        "*** Add File: src/added.ts",
        "*** Delete File: src/obsolete.ts",
        formatPrunedPatchContentArg(patchBody.length),
    ].join("\n")

    assert.equal(stubPatchContent(patchBody), expectedStub)
    assert.equal(stubPatchContent(expectedStub), expectedStub)
    assert.equal(isPrunedPatchContentArg(expectedStub), true)
    assert.equal(isPrunedPatchContentArg(formatPrunedPatchContentArg(500)), true)
    assert.equal(isPrunedPatchContentArg("arbitrary prefix\n[pruned patch content: 500 chars]"), false)

    // Short (<= 160 chars) and header-heavy patches (where stub >= original length) never grow
    const shortPatch = "*** Update File: src/a.ts\n@@\n-a\n+b\n"
    assert.ok(shortPatch.length <= 160)
    assert.equal(stubPatchContent(shortPatch), shortPatch)
    const headerHeavyPatch = [
        "*** Update File: src/path/one/very-long-filename.ts",
        "*** Update File: src/path/two/very-long-filename.ts",
        "*** Update File: src/path/three/very-long-filename.ts",
        "@@",
        "-a",
        "+b",
    ].join("\n")
    assert.ok(headerHeavyPatch.length > 160)
    assert.equal(stubPatchContent(headerHeavyPatch), headerHeavyPatch)

    for (const toolName of ["patch", "apply_patch"] as const) {
        const key = toolName === "patch" ? "patchText" : "patch"
        const source = part({ [key]: patchBody, extraNote: "drop on args prune" }, toolName)
        ;(source.state as any).output = "Applied patch cleanly " + "ok ".repeat(40)

        // Default completed pruning still prunes patch output without explicitDefault (not in protectedTool)
        const defaultOnly = structuredClone(source)
        applyToolPruneEffects(defaultOnly, defaults)
        assert.equal((defaultOnly.state as any).output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
        assert.deepEqual(defaultOnly.state.input, source.state.input)

        // Argument pruning stubs patch hunks, preserves headers, drops extraneous keys, and preserves file-path extraction
        const argsPruned = structuredClone(source)
        applyToolPruneEffects(argsPruned, { ...none, argumentsPruned: true })
        assert.deepEqual(argsPruned.state.input, { [key]: expectedStub })
        assert.deepEqual(getFilePathsFromParameters(toolName, argsPruned.state.input), [
            "src/old-name.ts",
            "src/new-name.ts",
            "src/added.ts",
            "src/obsolete.ts",
        ])

        // Error default scrub stubs patch content and replaces extraneous string fields
        const errored = part(
            { [key]: patchBody, extraNote: "scrubbed on error" },
            toolName,
            "error",
        )
        applyToolPruneEffects(errored, defaults)
        assert.deepEqual(errored.state.input, {
            [key]: expectedStub,
            extraNote: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
        })
    }
})

test("context token accounting keeps retained patch headers as active input and omits headerless patch stubs", () => {
    const withHeadersBody = "*** Update File: src/kept.ts\n@@\n+" + "line\n".repeat(80)
    const headerlessBody = "@@\n+" + "raw_hunk_without_file_header\n".repeat(20)

    const stateWithHeaders = buildState(5)
    const partWithHeaders = part({ patchText: withHeadersBody }, "patch")
    partWithHeaders.callID = "call_patch_headers"
    stateWithHeaders.prune.tools.set("call_patch_headers", 50)
    stateWithHeaders.prune.toolArguments.set("call_patch_headers", 100)
    const breakdownWithHeaders = analyzeContextTokens(stateWithHeaders, [
        {
            info: { id: "m1", sessionID: "s", role: "assistant", time: { created: 1 } },
            parts: [partWithHeaders],
        } as any,
    ])
    assert.equal(breakdownWithHeaders.toolsInContextCount, 1)
    const patchSummary = breakdownWithHeaders.topTools.find((t) => t.tool === "patch")
    assert.equal(
        patchSummary?.inputTokens,
        countTokens(JSON.stringify({ patchText: "*** Update File: src/kept.ts" })),
    )

    const stateHeaderless = buildState(5)
    const partHeaderless = part({ patchText: headerlessBody }, "apply_patch")
    partHeaderless.callID = "call_patch_headerless"
    stateHeaderless.prune.tools.set("call_patch_headerless", 50)
    stateHeaderless.prune.toolArguments.set("call_patch_headerless", 100)
    const breakdownHeaderless = analyzeContextTokens(stateHeaderless, [
        {
            info: { id: "m1", sessionID: "s", role: "assistant", time: { created: 1 } },
            parts: [partHeaderless],
        } as any,
    ])
    assert.equal(breakdownHeaderless.toolsInContextCount, 0)
    assert.equal(
        breakdownHeaderless.topTools.some((t) => t.tool === "apply_patch"),
        false,
    )

    // isPartMutatedOrCompacted detects both header-preserving and standalone stubPatchContent parts
    const rawPatchPart = part({ patchText: withHeadersBody }, "patch")
    assert.equal(isPartMutatedOrCompacted(rawPatchPart), false)
    const stubbedHeaderPart = part({ patchText: stubPatchContent(withHeadersBody) }, "patch")
    assert.equal(isPartMutatedOrCompacted(stubbedHeaderPart), true)
    const stubbedHeaderlessPart = part({ patch: stubPatchContent(headerlessBody) }, "apply_patch")
    assert.equal(isPartMutatedOrCompacted(stubbedHeaderlessPart), true)
})
