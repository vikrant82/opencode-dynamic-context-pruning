import assert from "node:assert/strict"
import test from "node:test"
import { addTool, buildPruneConfig, buildState, toolMessage } from "./prune-helpers"
import { resolvePruneCandidates } from "../lib/commands/prune"
import type { WithParts } from "../lib/state"
import { PRUNED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/prune"

const noMessages: WithParts[] = []

test("age boundary: age == N eligible, N-1 not", () => {
    const state = buildState(200)
    addTool(state, "call_a", "bash", { turn: 50 }) // age 150
    addTool(state, "call_b", "bash", { turn: 51 }) // age 149
    const res = resolvePruneCandidates(state, buildPruneConfig(), noMessages, { olderThan: 150 })
    assert.deepEqual(
        res.candidates.map((c) => c.id),
        ["call_a"],
    )
})

test("status filter: completed and error in; running and pending out (even explicit)", () => {
    const state = buildState(200)
    addTool(state, "call_ok", "bash", { turn: 10, status: "completed" })
    addTool(state, "call_err", "bash", { turn: 10, status: "error" })
    addTool(state, "call_run", "bash", { turn: 10, status: "running" })
    addTool(state, "call_pen", "bash", { turn: 10, status: "pending" })
    const res = resolvePruneCandidates(state, buildPruneConfig(), noMessages, {
        olderThan: 100,
        toolGlobs: ["bash"],
    })
    assert.deepEqual(res.candidates.map((c) => c.id).sort(), ["call_err", "call_ok"])
})

test("default mode skips question/edit/write and protected tools", () => {
    const state = buildState(200)
    addTool(state, "call_q", "question", { turn: 10 })
    addTool(state, "call_e", "edit", { turn: 10 })
    addTool(state, "call_w", "write", { turn: 10 })
    addTool(state, "call_p", "serena_find_symbol", { turn: 10 })
    addTool(state, "call_ok", "bash", { turn: 10 })
    const config = buildPruneConfig({ protectedTools: ["serena_*"] })
    const res = resolvePruneCandidates(state, config, noMessages, { olderThan: 100 })
    assert.deepEqual(
        res.candidates.map((c) => c.id),
        ["call_ok"],
    )
    assert.equal(res.skips.builtinSkip, 3)
    assert.equal(res.skips.protected, 1)
})

test("explicit --tools overrides protection and builtin skips", () => {
    const state = buildState(200)
    addTool(state, "call_s", "serena_find_symbol", { turn: 10 })
    addTool(state, "call_e", "edit", { turn: 10 })
    addTool(state, "call_b", "bash", { turn: 10 })
    const config = buildPruneConfig({ protectedTools: ["serena_*"] })
    const res = resolvePruneCandidates(state, config, noMessages, {
        olderThan: 100,
        toolGlobs: ["serena_*", "edit"],
    })
    assert.deepEqual(res.candidates.map((c) => c.id).sort(), ["call_e", "call_s"])
    assert.equal(res.globMatched, 2)
})

test("tools covered by active compression blocks are skipped and reported", () => {
    const state = buildState(200)
    addTool(state, "call_c", "bash", { turn: 10 })
    state.prune.messages.byMessageId.set("msg_call_c", {
        tokenCount: 0,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    const messages = [
        {
            info: { id: "msg_call_c", role: "assistant", time: { created: Date.now() } } as any,
            parts: [
                {
                    type: "tool",
                    callID: "call_c",
                    tool: "bash",
                    state: { status: "completed", input: {}, output: "x" },
                } as any,
            ],
        } as WithParts,
    ]
    const res = resolvePruneCandidates(state, buildPruneConfig(), messages, { olderThan: 100 })
    assert.deepEqual(res.candidates, [])
    assert.equal(res.skips.compressed, 1)
})

test("already-pruned tools are skipped and reported", () => {
    const state = buildState(200)
    addTool(state, "call_x", "bash", { turn: 10 })
    state.prune.tools.set("call_x", 100)
    const res = resolvePruneCandidates(state, buildPruneConfig(), noMessages, { olderThan: 100 })
    assert.deepEqual(res.candidates, [])
    assert.equal(res.skips.alreadyPruned, 1)
})

test("argument upgrades remain subject to existing protections unless explicitly selected", () => {
    const state = buildState(200)
    addTool(state, "base", "bash", { turn: 10 })
    addTool(state, "protected", "edit", { turn: 10 })
    state.prune.tools.set("base", 100)
    state.prune.tools.set("protected", 100)
    const config = buildPruneConfig()
    const ordinary = resolvePruneCandidates(state, config, noMessages, {
        olderThan: 100,
        toolArguments: true,
    })
    assert.deepEqual(
        ordinary.candidates.map((candidate) => candidate.id),
        ["base"],
    )
    const explicit = resolvePruneCandidates(state, config, noMessages, {
        olderThan: 100,
        toolArguments: true,
        toolGlobs: ["edit"],
    })
    assert.deepEqual(
        explicit.candidates.map((candidate) => candidate.id),
        ["protected"],
    )
})

test("already-pruned protected tools are classified only as already pruned", () => {
    const state = buildState(200)
    addTool(state, "read-call", "read", { turn: 10 })
    state.prune.tools.set("read-call", 100)
    const res = resolvePruneCandidates(
        state,
        buildPruneConfig({ protectedTools: ["read"] }),
        noMessages,
        { olderThan: 100 },
    )
    assert.deepEqual(res.candidates, [])
    assert.equal(res.skips.alreadyPruned, 1)
    assert.equal(res.skips.protected, 0)
    assert.equal(res.skips.builtinSkip, 0)
})

test("youngestEligibleAge tracks status-eligible entries", () => {
    const state = buildState(200)
    addTool(state, "call_a", "bash", { turn: 50 }) // age 150
    addTool(state, "call_b", "bash", { turn: 20 }) // age 180
    const res = resolvePruneCandidates(state, buildPruneConfig(), noMessages, { olderThan: 100 })
    assert.equal(res.youngestEligibleAge, 150)
})

test("no glob match reports globMatched 0", () => {
    const state = buildState(200)
    addTool(state, "call_a", "bash", { turn: 10 })
    const res = resolvePruneCandidates(state, buildPruneConfig(), noMessages, {
        olderThan: 100,
        toolGlobs: ["codememory_*"],
    })
    assert.deepEqual(res.candidates, [])
    assert.equal(res.globMatched, 0)
})

test("excluded IDs distinguish intentional suppression from missing or otherwise ineligible work", () => {
    const state = buildState(10)
    state.lastCompaction = 5
    const messages: WithParts[] = []
    for (const [id, tool, status, turn] of [
        ["eligible", "task", "completed", 1],
        ["protected", "skill", "completed", 1],
        ["builtin", "question", "completed", 1],
        ["running", "task", "running", 1],
        ["pending", "task", "pending", 1],
        ["young", "task", "completed", 10],
        ["compacted", "task", "completed", 1],
        ["compressed", "task", "completed", 1],
        ["already", "task", "completed", 1],
        ["semantic-noop", "task", "completed", 1],
        ["numeric-error", "task", "error", 1],
        ["host-cleared", "task", "completed", 1],
        ["self", "dcp_prune", "completed", 1],
    ] as const) {
        addTool(state, id, tool, { turn, status })
        const message = toolMessage(id, tool, "finding", status)
        message.info.sessionID = state.sessionId!
        message.info.time.created = 10
        messages.push(message)
    }
    addTool(state, "missing", "task", { turn: 1 })
    messages[6].info.time.created = 1
    state.prune.messages.byMessageId.set("msg_compressed", {
        tokenCount: 0,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.prune.tools.set("already", 7)
    ;(messages[9].parts[0] as any).state.output = PRUNED_TOOL_OUTPUT_REPLACEMENT
    ;(messages[10].parts[0] as any).state = {
        status: "error",
        input: { timeout: 1 },
        error: "retained error",
    }
    ;(messages[11].parts[0] as any).state.time = { compacted: 9 }
    const source = structuredClone(messages)
    const result = resolvePruneCandidates(
        state,
        buildPruneConfig({ protectedTools: ["skill"] }),
        messages,
        { olderThan: 1, skipToolOutputs: true },
    )
    assert.deepEqual(result.candidates, [])
    assert.deepEqual([...result.excludedToolIds!], ["eligible"])
    assert.equal(result.skips.protected, 1)
    assert.equal(result.skips.builtinSkip, 1)
    assert.equal(result.skips.compressed, 1)
    assert.equal(result.skips.alreadyPruned, 1)
    assert.deepEqual(messages, source)
})

test("partial task exclusions keep only real remaining components eligible", () => {
    const state = buildState(10)
    addTool(state, "completed", "task", { turn: 1 })
    addTool(state, "failed", "task", { turn: 1, status: "error" })
    const completed = toolMessage("completed", "task", "finding")
    const failed = toolMessage("failed", "task", "", "error")
    ;(completed.parts[0] as any).state.input = { prompt: "brief" }
    ;(failed.parts[0] as any).state = {
        status: "error",
        input: { prompt: "brief", timeout: 1 },
        error: "failed",
    }
    const messages = [completed, failed]
    const inputSkip = resolvePruneCandidates(state, buildPruneConfig(), messages, {
        olderThan: 1,
        toolArguments: true,
        skipSubagentsInputs: true,
    })
    assert.deepEqual(
        inputSkip.candidates.map((candidate) => candidate.id),
        ["completed"],
    )
    assert.deepEqual([...inputSkip.excludedToolIds!], ["failed"])
    const outputSkip = resolvePruneCandidates(state, buildPruneConfig(), messages, {
        olderThan: 1,
        toolArguments: true,
        skipSubagentsOutputs: true,
    })
    assert.deepEqual(
        outputSkip.candidates.map((candidate) => candidate.id),
        ["completed", "failed"],
    )
    assert.equal(outputSkip.excludedToolIds, undefined)
})

test("skip flags preserve default protections while explicit globs still select identities", () => {
    const state = buildState(10)
    addTool(state, "protected", "skill", { turn: 1 })
    addTool(state, "task", "task", { turn: 1 })
    const messages = [
        toolMessage("protected", "skill", "answer"),
        toolMessage("task", "task", "finding"),
    ]
    ;(messages[0].parts[0] as any).state.input = { name: "brief" }
    const config = buildPruneConfig({ protectedTools: ["skill"] })
    const ordinary = resolvePruneCandidates(state, config, messages, {
        olderThan: 1,
        toolArguments: true,
        skipSubagents: true,
    })
    assert.deepEqual(ordinary.candidates, [])
    assert.deepEqual([...ordinary.excludedToolIds!], ["task"])
    const explicit = resolvePruneCandidates(state, config, messages, {
        olderThan: 1,
        toolArguments: true,
        toolGlobs: ["skill"],
        skipToolOutputs: true,
    })
    assert.deepEqual(
        explicit.candidates.map((candidate) => candidate.id),
        ["protected"],
    )
    assert.equal(explicit.excludedToolIds, undefined)
})

test("manual mode puts all tools on the table without requiring explicit globs", () => {
    const state = buildState(10)
    state.manualMode = "active"
    addTool(state, "c1", "read", { turn: 2 })
    addTool(state, "c2", "question", { turn: 2 })
    addTool(state, "c3", "edit", { turn: 2 })
    addTool(state, "c4", "write", { turn: 2 })
    addTool(state, "c5", "serena_find_symbol", { turn: 2 })
    addTool(state, "c6", "task", { turn: 2 })
    const result = resolvePruneCandidates(
        state,
        buildPruneConfig({ protectedTools: ["serena_*", "task", "read"] }),
        [],
        { olderThan: 5 },
    )
    assert.deepEqual(
        result.candidates.map((c) => c.id),
        ["c1", "c2", "c3", "c4", "c5", "c6"],
    )
    assert.equal(result.skips.builtinSkip, 0)
    assert.equal(result.skips.protected, 0)
})
