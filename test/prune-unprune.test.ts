import assert from "node:assert/strict"
import test from "node:test"
import {
    addTool,
    buildPruneConfig,
    buildState,
    fakeClient,
    testLogger,
    toolMessage,
} from "./prune-helpers"
import { handlePruneCommand, handleUnpruneCommand } from "../lib/commands/prune"
import type { WithParts } from "../lib/state"
import { countTokens } from "../lib/token-utils"
import { prune, PRUNED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/prune"

const noMessages: WithParts[] = []

function seededState() {
    const state = buildState(200)
    state.prune.tools.set("call_a", 500)
    state.prune.tools.set("call_b", 300)
    state.prune.explicitTools.add("call_a")
    state.prune.batches.push({
        id: 1,
        at: "2026-08-13T00:00:00.000Z",
        selector: "older-than 100",
        toolIds: ["call_a"],
        estTokens: 500,
    })
    state.prune.batches.push({
        id: 2,
        at: "2026-08-13T01:00:00.000Z",
        selector: "older-than 100, tools: bash",
        toolIds: ["call_b"],
        estTokens: 300,
    })
    state.stats.totalPruneTokens = 800
    return state
}

function makeCtx(state = seededState(), args: string[] = []) {
    const sent: string[] = []
    return {
        sent,
        ctx: {
            client: fakeClient(sent),
            state,
            config: buildPruneConfig(),
            logger: testLogger(),
            sessionId: state.sessionId!,
            messages: noMessages,
            args,
        },
    }
}

test("unprune pops only the last batch", async () => {
    const { ctx, sent } = makeCtx()
    await handleUnpruneCommand(ctx)
    assert.ok(ctx.state.prune.tools.has("call_a"))
    assert.ok(!ctx.state.prune.tools.has("call_b"))
    assert.equal(ctx.state.prune.batches.length, 1)
    assert.equal(ctx.state.prune.batches[0].id, 1)
    assert.equal(ctx.state.stats.totalPruneTokens, 500)
    assert.ok(sent.join("\n").includes("batch #2"))
})

test("unprune --all restores every batch", async () => {
    const { ctx, sent } = makeCtx()
    await handleUnpruneCommand({ ...ctx, args: ["--all"] })
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.batches.length, 0)
    assert.equal(ctx.state.stats.totalPruneTokens, 0)
    assert.ok(sent.join("\n").includes("2 batch(es)"))
})

test("unprune all counts a default batch and argument upgrade as one restored call", async () => {
    const { ctx, sent } = makeCtx(buildState(200))
    addTool(ctx.state, "call", "webfetch", { turn: 1 })
    const source = toolMessage("call", "webfetch", "result")
    ;(source.parts[0] as any).state.input = { nested: [false, 7] }
    await handlePruneCommand({
        ...ctx,
        workingDirectory: "/tmp",
        messages: [source],
        args: ["--older-than", "1"],
    })
    await handlePruneCommand({
        ...ctx,
        workingDirectory: "/tmp",
        messages: [source],
        args: ["--older-than", "1", "--tool-arguments"],
    })
    await handleUnpruneCommand({ ...ctx, args: ["--all"] })
    assert.match(sent.at(-1)!, /Restored 1 tool\(s\) from 2 batch\(es\)/)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.toolArguments.size, 0)
    assert.equal(ctx.state.stats.totalPruneTokens, 0)
})

test("unprune all reverses signed both-new estimates but retains non-batch marks and reasoning", async () => {
    const { ctx } = makeCtx(buildState(200))
    ctx.state.prune.tools.set("outside-retained-batches", 99)
    ctx.state.prune.reasoning.set("one-way", 31)
    ctx.state.stats.totalPruneTokens = 99
    addTool(ctx.state, "call", "bash", { turn: 1 })
    const source = toolMessage("call", "bash", "small")
    ;(source.parts[0] as any).state.input = { nested: [false, 7] }
    await handlePruneCommand({
        ...ctx,
        workingDirectory: "/tmp",
        messages: [source],
        args: ["--older-than", "1", "--tool-arguments"],
    })
    assert.ok(ctx.state.prune.batches[0].defaultEstTokens! < 0)
    await handleUnpruneCommand({ ...ctx, args: ["--all"] })
    assert.deepEqual([...ctx.state.prune.tools], [["outside-retained-batches", 99]])
    assert.equal(ctx.state.prune.toolArguments.size, 0)
    assert.deepEqual([...ctx.state.prune.reasoning], [["one-way", 31]])
    assert.equal(ctx.state.stats.totalPruneTokens, 99)
    assert.equal(ctx.state.stats.toolDefaultPruneTokens, 0)
    assert.equal(ctx.state.stats.toolArgumentPruneTokens, 0)
})

test("unprune clears explicitTools entries it restores", async () => {
    const state = seededState()
    state.prune.batches = [state.prune.batches[0]] // batch 1 holds call_a (explicit)
    const { ctx } = makeCtx(state, ["--all"])
    await handleUnpruneCommand(ctx)
    assert.equal(ctx.state.prune.explicitTools.size, 0)
})

test("unprune with no batches reports nothing to revert", async () => {
    const state = buildState(200)
    const { ctx, sent } = makeCtx(state)
    await handleUnpruneCommand(ctx)
    assert.ok(sent.join("\n").includes("No manual prunes to revert"))
})

test("unprune counts only still-marked ids as restored", async () => {
    const state = seededState()
    state.prune.tools.delete("call_b") // already unmarked elsewhere
    const { ctx, sent } = makeCtx(state)
    await handleUnpruneCommand(ctx)
    assert.ok(sent.join("\n").includes("Restored 0 tool(s)"))
    assert.equal(ctx.state.prune.batches.length, 1)
})

test("stats refund never goes below zero", async () => {
    const state = seededState()
    state.stats.totalPruneTokens = 100 // less than the 300 restored
    const { ctx } = makeCtx(state)
    await handleUnpruneCommand(ctx)
    assert.equal(ctx.state.stats.totalPruneTokens, 0)
})

test("unknown option prints usage", async () => {
    const { ctx, sent } = makeCtx(seededState(), ["--bogus"])
    await handleUnpruneCommand(ctx)
    assert.ok(sent.join("\n").includes("Usage: /dcp unprune"))
    assert.equal(ctx.state.prune.batches.length, 2) // nothing popped
})

test("arguments-first and later output removal undo independently without recharging repeated exclusions", async () => {
    const { ctx } = makeCtx(buildState(20))
    addTool(ctx.state, "worker", "task", { turn: 1 })
    const source = toolMessage("worker", "task", "finding")
    ;(source.parts[0] as any).state.input = { prompt: "brief" }
    const history = [source]
    const original = structuredClone(history)
    const command = { ...ctx, messages: history, workingDirectory: "/tmp" }
    const argumentTokens = countTokens('{"prompt":"brief"} finding') - countTokens("{} finding")
    const defaultTokens =
        countTokens("{} finding") - countTokens("{} " + PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.ok(defaultTokens < 0)
    await handlePruneCommand({
        ...command,
        args: ["--older-than", "1", "--tools", "task", "--tool-arguments", "--skip-tool-outputs"],
    })
    assert.deepEqual(ctx.state.prune.batches[0].toolIds, [])
    assert.deepEqual(ctx.state.prune.batches[0].argumentToolIds, ["worker"])
    assert.equal(ctx.state.stats.totalPruneTokens, argumentTokens)
    await handlePruneCommand({ ...command, args: ["--older-than", "1", "--tools", "task"] })
    assert.deepEqual(ctx.state.prune.batches[1].toolIds, ["worker"])
    assert.deepEqual(ctx.state.prune.batches[1].argumentToolIds, [])
    assert.equal(ctx.state.stats.totalPruneTokens, argumentTokens + defaultTokens)
    await handlePruneCommand({
        ...command,
        args: ["--older-than", "1", "--tools", "task", "--tool-arguments", "--skip-subagents"],
    })
    assert.equal(ctx.state.prune.batches.length, 2)
    assert.equal(ctx.state.stats.totalPruneTokens, argumentTokens + defaultTokens)
    const both = structuredClone(history)
    prune(ctx.state, ctx.logger, ctx.config, both)
    assert.deepEqual((both[0].parts[0] as any).state.input, {})
    assert.equal((both[0].parts[0] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    await handleUnpruneCommand({ ...command, args: [] })
    const argumentsOnly = structuredClone(history)
    prune(ctx.state, ctx.logger, ctx.config, argumentsOnly)
    assert.deepEqual((argumentsOnly[0].parts[0] as any).state.input, {})
    assert.equal((argumentsOnly[0].parts[0] as any).state.output, "finding")
    assert.equal(ctx.state.stats.totalPruneTokens, argumentTokens)
    assert.equal(ctx.state.stats.toolDefaultPruneTokens, 0)
    assert.equal(ctx.state.stats.toolArgumentPruneTokens, argumentTokens)
    await handleUnpruneCommand({ ...command, args: [] })
    const restored = structuredClone(history)
    prune(ctx.state, ctx.logger, ctx.config, restored)
    assert.deepEqual(restored, original)
    assert.equal(ctx.state.stats.totalPruneTokens, 0)
    assert.equal(ctx.state.stats.toolArgumentPruneTokens, 0)
    assert.deepEqual(ctx.state.prune.batches, [])
    assert.deepEqual(history, original)
})
