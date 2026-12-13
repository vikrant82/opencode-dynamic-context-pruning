import assert from "node:assert/strict"
import test from "node:test"
import {
    addTool as addCachedTool,
    buildPruneConfig,
    buildState,
    fakeClient,
    testLogger,
} from "./prune-helpers"
import { handlePruneCommand, handleUnpruneCommand, parsePruneArgs } from "../lib/commands/prune"
import {
    createSessionState,
    ensureSessionInitialized,
    type WithParts,
    type SessionState,
} from "../lib/state"
import { countTokens } from "../lib/token-utils"
import { prune, PRUNED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/prune"
import { loadSessionState } from "../lib/state/persistence"

const noMessages: WithParts[] = []
const histories = new WeakMap<SessionState, WithParts[]>()
const FIXTURE_NET =
    countTokens("{} fixture output") - countTokens("{} " + PRUNED_TOOL_OUTPUT_REPLACEMENT)

function addTool(...args: Parameters<typeof addCachedTool>): void {
    addCachedTool(...args)
    const [state, id, tool, opts] = args
    histories.get(state)!.push({
        info: { id: `msg_${id}`, role: "assistant", time: { created: 1 } },
        parts: [
            {
                type: "tool",
                callID: id,
                tool,
                state: {
                    status: opts.status ?? "completed",
                    input: opts.parameters ?? {},
                    output: "fixture output",
                    time: { start: 1, end: 2 },
                },
            },
        ],
    } as WithParts)
}

function makeCtx(args: string[], opts?: { currentTurn?: number; protectedTools?: string[] }) {
    const state = buildState(opts?.currentTurn ?? 200)
    const messages: WithParts[] = []
    histories.set(state, messages)
    const sent: string[] = []
    return {
        sent,
        ctx: {
            client: fakeClient(sent),
            state,
            config: buildPruneConfig({ protectedTools: opts?.protectedTools }),
            logger: testLogger(),
            sessionId: state.sessionId!,
            messages,
            args,
            workingDirectory: "/tmp",
        },
    }
}

async function previewThenCommit(ctx: ReturnType<typeof makeCtx>["ctx"]): Promise<void> {
    const args = [...ctx.args]
    ctx.args = [...args, "--dry-run"]
    await handlePruneCommand(ctx)
    ctx.args = args
    await handlePruneCommand(ctx)
}

test("parsePruneArgs: valid full invocation", () => {
    const parsed = parsePruneArgs([
        "--older-than",
        "150",
        "--tools",
        "serena_*,codebase-memory-*",
        "--dry-run",
    ])
    assert.equal(parsed.error, undefined)
    assert.equal(parsed.olderThan, 150)
    assert.deepEqual(parsed.toolGlobs, ["serena_*", "codebase-memory-*"])
    assert.equal(parsed.dryRun, true)
})

test("whole-argument modifier defaults off and all requires explicit opt-in", async () => {
    assert.equal(parsePruneArgs(["--older-than", "1"]).toolArguments, false)
    assert.equal(parsePruneArgs(["--older-than", "1", "--tool-arguments"]).toolArguments, true)
    const plain = makeCtx(["all"])
    addTool(plain.ctx.state, "call", "webfetch", { turn: 1, parameters: { nested: [1, false] } })
    await handlePruneCommand(plain.ctx)
    assert.equal(plain.ctx.state.prune.toolArguments.size, 0)
    const opted = makeCtx(["all", "--tool-arguments"])
    addTool(opted.ctx.state, "call", "webfetch", { turn: 1, parameters: { nested: [1, false] } })
    await handlePruneCommand(opted.ctx)
    assert.deepEqual([...opted.ctx.state.prune.toolArguments.keys()], ["call"])
    assert.deepEqual(opted.ctx.state.prune.batches[0].argumentToolIds, ["call"])
    assert.equal(opted.ctx.state.prune.batches[0].accountingVersion, 2)
    await handleUnpruneCommand({ ...opted.ctx, args: ["--all"] })
    assert.equal(opted.ctx.state.prune.tools.size, 0)
    assert.equal(opted.ctx.state.prune.toolArguments.size, 0)
    assert.equal(opted.ctx.state.stats.totalPruneTokens, 0)
})

for (const args of [
    ["all"],
    ["all", "--tool-arguments"],
    ["all", "--tool-arguments", "--tools", "task"],
]) {
    test(`slash shorthand preserves task components: ${args.join(" ")}`, async () => {
        const { ctx } = makeReasoningCtx(args)
        addTool(ctx.state, "worker", "task", {
            turn: 1,
            tokenCount: 900,
            parameters: { prompt: "brief" },
        })
        addTool(ctx.state, "regular", "bash", {
            turn: 1,
            tokenCount: 100,
            parameters: { command: "check" },
        })
        const source = structuredClone(ctx.messages)
        await handlePruneCommand(ctx)
        assert.equal(ctx.state.prune.tools.has("worker"), false)
        assert.equal(ctx.state.prune.toolArguments.has("worker"), false)
        assert.deepEqual([...ctx.state.prune.reasoning.keys()], ["r_old"])
        const outbound = structuredClone(ctx.messages)
        prune(ctx.state, ctx.logger, ctx.config, outbound)
        assert.deepEqual(outbound[3], source[3])
        assert.deepEqual(ctx.messages, source)
    })
}

test("explicit non-all task selection can remove both components", async () => {
    const { ctx } = makeCtx(["--older-than", "1", "--tools", "task", "--tool-arguments"])
    addTool(ctx.state, "worker", "task", { turn: 1, parameters: { prompt: "brief" } })
    addTool(ctx.state, "regular", "bash", { turn: 1, parameters: { command: "keep" } })
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.batches[0].toolIds, ["worker"])
    assert.deepEqual(ctx.state.prune.batches[0].argumentToolIds, ["worker"])
    const outbound = structuredClone(ctx.messages)
    prune(ctx.state, ctx.logger, ctx.config, outbound)
    assert.deepEqual((outbound[0].parts[0] as any).state.input, {})
    assert.equal((outbound[0].parts[0] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual(outbound[1], ctx.messages[1])
})

test("global output skip allows independently selected reasoning without tool charges", async () => {
    const { ctx } = makeReasoningCtx([
        "--older-than",
        "1",
        "--tools",
        "*",
        "--skip-tool-outputs",
        "--reasoning",
    ])
    addTool(ctx.state, "worker", "task", { turn: 1, parameters: { prompt: "brief" } })
    const before = structuredClone(ctx.state.stats)
    await handlePruneCommand(ctx)
    assert.deepEqual([...ctx.state.prune.reasoning.keys()], ["r_old"])
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.toolArguments.size, 0)
    assert.deepEqual(ctx.state.prune.batches, [])
    const reasoningTokens = ctx.state.prune.reasoning.get("r_old") ?? 0
    assert.ok(reasoningTokens > 0)
    assert.deepEqual(ctx.state.stats, {
        ...before,
        totalPruneTokens: before.totalPruneTokens + reasoningTokens,
    })
})

for (const selector of [["--indexes", "1,2"], ["--top-2"]]) {
    test(`indexed apply intentionally omits tasks without replacing saved IDs: ${selector.join(" ")}`, async () => {
        const { ctx } = makeCtx([
            "--older-than",
            "1",
            "--tools",
            "*",
            "--tool-arguments",
            "--dry-run",
        ])
        addTool(ctx.state, "worker", "task", {
            turn: 1,
            tokenCount: 900,
            parameters: { prompt: "brief" },
        })
        addTool(ctx.state, "saved", "bash", {
            turn: 1,
            tokenCount: 100,
            parameters: { command: "saved" },
        })
        await handlePruneCommand(ctx)
        assert.deepEqual(ctx.state.prune.preview?.groups, [
            { tool: "task", ids: ["worker"] },
            { tool: "bash", ids: ["saved"] },
        ])
        addTool(ctx.state, "unseen", "bash", {
            turn: 1,
            tokenCount: 9999,
            parameters: { command: "unseen" },
        })
        const source = structuredClone(ctx.messages)
        ctx.args = ["--older-than", "1", ...selector, "--skip-subagents"]
        await handlePruneCommand(ctx)
        assert.deepEqual([...ctx.state.prune.tools.keys()], ["saved"])
        assert.deepEqual([...ctx.state.prune.toolArguments.keys()], [])
        assert.deepEqual(ctx.state.prune.batches[0].toolIds, ["saved"])
        assert.deepEqual(ctx.state.prune.batches[0].argumentToolIds, [])
        const outbound = structuredClone(ctx.messages)
        prune(ctx.state, ctx.logger, ctx.config, outbound)
        assert.deepEqual(outbound[0], source[0])
        assert.deepEqual((outbound[1].parts[0] as any).state.input, { command: "saved" })
        assert.equal((outbound[1].parts[0] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
        assert.deepEqual(outbound[2], source[2])
        assert.deepEqual(ctx.messages, source)
    })
}

test("indexed apply can intentionally exclude its entire snapshot without a batch or charges", async () => {
    const { ctx, sent } = makeCtx([
        "--older-than",
        "1",
        "--tools",
        "task",
        "--tool-arguments",
        "--dry-run",
    ])
    addTool(ctx.state, "worker", "task", { turn: 1, parameters: { prompt: "brief" } })
    await handlePruneCommand(ctx)
    const before = structuredClone(ctx.state.stats)
    ctx.args = ["--older-than", "1", "--indexes", "1", "--tool-arguments", "--skip-subagents"]
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.batches, [])
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.toolArguments.size, 0)
    assert.deepEqual(ctx.state.stats, before)
    assert.match(sent.at(-1)!, /Nothing to prune/)
    assert.doesNotMatch(sent.at(-1)!, /no longer fully eligible/)
})

test("indexed apply uses its own component skips rather than inheriting preview flags", async () => {
    const { ctx } = makeCtx([
        "--older-than",
        "1",
        "--tools",
        "task",
        "--tool-arguments",
        "--skip-subagents-inputs",
        "--dry-run",
    ])
    addTool(ctx.state, "worker", "task", { turn: 1, parameters: { prompt: "brief" } })
    await handlePruneCommand(ctx)
    ctx.args = ["--older-than", "1", "--indexes", "1", "--tool-arguments"]
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.batches[0].toolIds, ["worker"])
    assert.deepEqual(ctx.state.prune.batches[0].argumentToolIds, ["worker"])
})

test("arguments-only preview does not authorize arguments or persist output skipping on indexed apply", async () => {
    const { ctx } = makeCtx([
        "--older-than",
        "1",
        "--tools",
        "task",
        "--tool-arguments",
        "--skip-tool-outputs",
        "--dry-run",
    ])
    addTool(ctx.state, "worker", "task", { turn: 1, parameters: { prompt: "brief" } })
    await handlePruneCommand(ctx)
    ctx.args = ["--older-than", "1", "--indexes", "1"]
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.batches[0].toolIds, ["worker"])
    assert.deepEqual(ctx.state.prune.batches[0].argumentToolIds, [])
    const outbound = structuredClone(ctx.messages)
    prune(ctx.state, ctx.logger, ctx.config, outbound)
    assert.deepEqual((outbound[0].parts[0] as any).state.input, { prompt: "brief" })
    assert.equal((outbound[0].parts[0] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
})

test("omitting preview skips cannot expand indexed apply beyond the saved ordinary IDs", async () => {
    const { ctx } = makeCtx([
        "--older-than",
        "1",
        "--tools",
        "*",
        "--tool-arguments",
        "--skip-subagents",
        "--dry-run",
    ])
    addTool(ctx.state, "worker", "task", {
        turn: 1,
        tokenCount: 900,
        parameters: { prompt: "brief" },
    })
    addTool(ctx.state, "saved", "webfetch", {
        turn: 1,
        tokenCount: 100,
        parameters: { command: "saved" },
    })
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.preview?.groups, [{ tool: "webfetch", ids: ["saved"] }])
    ctx.args = ["--older-than", "1", "--indexes", "1", "--tool-arguments"]
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.batches[0].toolIds, ["saved"])
    assert.deepEqual(ctx.state.prune.batches[0].argumentToolIds, ["saved"])
    assert.equal(ctx.state.prune.tools.has("worker"), false)
    assert.equal(ctx.state.prune.toolArguments.has("worker"), false)
})

for (const flag of ["--skip-subagents-inputs", "--skip-subagents-outputs"]) {
    test(`indexed partial task exclusion commits only its remaining component: ${flag}`, async () => {
        const { ctx } = makeCtx([
            "--older-than",
            "1",
            "--tools",
            "task",
            "--tool-arguments",
            "--dry-run",
        ])
        addTool(ctx.state, "worker", "task", { turn: 1, parameters: { prompt: "brief" } })
        await handlePruneCommand(ctx)
        ctx.args = ["--older-than", "1", "--indexes", "1", "--tool-arguments", flag]
        await handlePruneCommand(ctx)
        assert.deepEqual(
            ctx.state.prune.batches[0].toolIds,
            flag === "--skip-subagents-inputs" ? ["worker"] : [],
        )
        assert.deepEqual(
            ctx.state.prune.batches[0].argumentToolIds,
            flag === "--skip-subagents-outputs" ? ["worker"] : [],
        )
    })
}

for (const stale of [
    "missing",
    "protected",
    "compacted",
    "running",
    "too-young",
    "already-pruned",
    "semantic-noop",
]) {
    test(`task skips do not bypass genuinely stale indexed IDs: ${stale}`, async () => {
        const { ctx, sent } = makeCtx(["--older-than", "1", "--tool-arguments", "--dry-run"])
        addTool(ctx.state, "worker", "task", {
            turn: 1,
            tokenCount: 900,
            parameters: { prompt: "brief" },
        })
        addTool(ctx.state, "saved", "bash", {
            turn: 1,
            tokenCount: 100,
            parameters: { command: "keep" },
        })
        for (const message of ctx.messages) message.info.sessionID = ctx.sessionId
        await handlePruneCommand(ctx)
        if (stale === "missing") ctx.messages.splice(0, 1)
        if (stale === "protected") ctx.config.commands.protectedTools = ["task"]
        if (stale === "compacted")
            ctx.state.prune.messages.byMessageId.set("msg_worker", {
                tokenCount: 0,
                allBlockIds: [1],
                activeBlockIds: [1],
            })
        if (stale === "running") (ctx.messages[0].parts[0] as any).state.status = "running"
        if (stale === "too-young")
            ctx.state.toolParameters.get("worker")!.turn = ctx.state.currentTurn
        if (stale === "already-pruned") {
            ctx.state.prune.tools.set("worker", 7)
            ctx.state.prune.toolArguments.set("worker", 3)
        }
        if (stale === "semantic-noop") {
            ;(ctx.messages[0].parts[0] as any).state.input = {}
            ;(ctx.messages[0].parts[0] as any).state.output = PRUNED_TOOL_OUTPUT_REPLACEMENT
        }
        const before = structuredClone(ctx.state.stats)
        ctx.args = ["--older-than", "1", "--indexes", "1,2", "--tool-arguments", "--skip-subagents"]
        await handlePruneCommand(ctx)
        assert.equal(ctx.state.prune.tools.has("saved"), false)
        assert.equal(ctx.state.prune.toolArguments.has("saved"), false)
        assert.deepEqual(ctx.state.prune.batches, [])
        assert.deepEqual(ctx.state.stats, before)
        assert.match(sent.at(-1)!, /no longer fully eligible/)
    })
}

test("argument upgrade and latest undo preserve earlier default marks and savings", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "1"])
    addTool(ctx.state, "call", "webfetch", {
        turn: 1,
        parameters: { nested: ["large ".repeat(100), false] },
    })
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.stats.totalPruneTokens, FIXTURE_NET)
    ctx.args = ["--older-than", "1", "--tool-arguments"]
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.batches.length, 2)
    assert.deepEqual(ctx.state.prune.batches[1].toolIds, [])
    assert.deepEqual(ctx.state.prune.batches[1].argumentToolIds, ["call"])
    assert.equal(ctx.state.prune.batches[1].defaultEstTokens, 0)
    const expectedArguments =
        countTokens(
            JSON.stringify({ nested: ["large ".repeat(100), false] }) +
                " " +
                PRUNED_TOOL_OUTPUT_REPLACEMENT,
        ) - countTokens("{} " + PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.equal(ctx.state.prune.batches[1].argumentEstTokens, expectedArguments)
    assert.equal(ctx.state.stats.totalPruneTokens, FIXTURE_NET + expectedArguments)
    assert.match(
        sent[sent.length - 1],
        new RegExp(
            `Default reduction: 0; additional arguments: ${expectedArguments.toLocaleString()} tokens`,
        ),
    )
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.batches.length, 2)
    assert.equal(ctx.state.stats.totalPruneTokens, FIXTURE_NET + expectedArguments)
    await handleUnpruneCommand({ ...ctx, args: [] })
    assert.equal(ctx.state.prune.toolArguments.size, 0)
    assert.equal(ctx.state.prune.tools.get("call"), FIXTURE_NET)
    assert.equal(ctx.state.stats.totalPruneTokens, FIXTURE_NET)
    assert.deepEqual([...ctx.state.prune.notifiedToolIds], ["call"])
    const outbound = structuredClone(ctx.messages)
    prune(ctx.state, ctx.logger, ctx.config, outbound)
    assert.deepEqual((outbound[0].parts[0] as any).state.input, {
        nested: ["large ".repeat(100), false],
    })
    assert.equal((outbound[0].parts[0] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
})

test("argument preview never authorizes indexed apply or expands its saved IDs", async () => {
    const { ctx } = makeCtx(["--older-than", "1"])
    addTool(ctx.state, "saved", "webfetch", { turn: 1, parameters: { value: "keep" } })
    await handlePruneCommand(ctx)
    ctx.args = ["--older-than", "1", "--tool-arguments", "--dry-run"]
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.preview?.toolArguments, true)
    assert.equal(ctx.state.prune.toolArguments.size, 0)
    addTool(ctx.state, "new", "webfetch", { turn: 1, tokenCount: 9999, parameters: { value: "keep" } })
    ctx.args = ["--older-than", "1", "--indexes", "1"]
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.toolArguments.size, 0)
    ctx.args.push("--tool-arguments")
    await handlePruneCommand(ctx)
    assert.deepEqual([...ctx.state.prune.toolArguments.keys()], ["saved"])
    assert.equal(ctx.state.prune.tools.has("new"), false)
})

test("default preview reports only net removed content while rank uses cached weights", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "1", "--top-1", "--dry-run"])
    addTool(ctx.state, "input-heavy", "read", {
        turn: 1,
        tokenCount: 10000,
        parameters: { text: "retained ".repeat(1000) },
    })
    addTool(ctx.state, "output-heavy", "bash", { turn: 1, tokenCount: 500 })
    const expected =
        countTokens(JSON.stringify({ text: "retained ".repeat(1000) }) + " fixture output") -
        countTokens(
            JSON.stringify({ text: "retained ".repeat(1000) }) +
                " " +
                PRUNED_TOOL_OUTPUT_REPLACEMENT,
        )
    await handlePruneCommand(ctx)
    assert.deepEqual(
        ctx.state.prune.preview?.groups.map((g) => g.tool),
        ["read", "bash"],
    )
    assert.match(sent.join("\n"), new RegExp(`read +× +1 +~${expected.toLocaleString()} tok ←`))
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.stats.totalPruneTokens, 0)
})

test("a later manual preview estimates the updated source part, not a prior request's result", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "1", "--tool-arguments", "--dry-run"])
    const initialInput = { text: "initial" }
    addTool(ctx.state, "call", "webfetch", { turn: 1, parameters: initialInput })
    const part = ctx.messages[0].parts[0] as any
    const estimateArguments = (input: unknown) =>
        countTokens(JSON.stringify(input) + " " + PRUNED_TOOL_OUTPUT_REPLACEMENT) -
        countTokens("{} " + PRUNED_TOOL_OUTPUT_REPLACEMENT)

    await handlePruneCommand(ctx)
    const initialEstimate = estimateArguments(initialInput)
    assert.match(
        sent[sent.length - 1],
        new RegExp(`additional arguments: ${initialEstimate.toLocaleString()} tokens`),
    )

    const updatedInput = { text: "updated source content ".repeat(1200) }
    part.state.input = updatedInput
    await handlePruneCommand(ctx)
    const updatedEstimate = estimateArguments(updatedInput)
    assert.notEqual(updatedEstimate, initialEstimate)
    assert.match(
        sent[sent.length - 1],
        new RegExp(`additional arguments: ${updatedEstimate.toLocaleString()} tokens`),
    )
    assert.deepEqual(part.state.input, updatedInput)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.toolArguments.size, 0)
})

test("argument modifier alone preserves protections and completed/error status rules", async () => {
    const { ctx } = makeCtx(["--older-than", "1", "--tool-arguments"], {
        protectedTools: ["skill"],
    })
    addTool(ctx.state, "ordinary", "webfetch", {
        turn: 1,
        parameters: { nested: [1, false, { text: "data" }] },
    })
    addTool(ctx.state, "failed", "lsp", {
        turn: 1,
        status: "error",
        parameters: { count: 3, flag: false },
    })
    addTool(ctx.state, "question", "question", {
        turn: 1,
        parameters: { questions: ["keep"] },
    })
    addTool(ctx.state, "edit", "edit", { turn: 1, parameters: { patch: "keep" } })
    addTool(ctx.state, "write", "write", { turn: 1, parameters: { content: "keep" } })
    addTool(ctx.state, "protected", "skill", { turn: 1, parameters: { name: "keep" } })
    addTool(ctx.state, "running", "bash", {
        turn: 1,
        status: "running",
        parameters: { command: "keep" },
    })
    addTool(ctx.state, "pending", "bash", {
        turn: 1,
        status: "pending",
        parameters: { command: "keep" },
    })
    addTool(ctx.state, "self", "dcp_prune", { turn: 1, parameters: { args: "keep" } })
    const before = structuredClone(ctx.messages)
    await handlePruneCommand(ctx)
    assert.deepEqual([...ctx.state.prune.toolArguments.keys()], ["ordinary", "failed"])
    const outbound = structuredClone(ctx.messages)
    prune(ctx.state, ctx.logger, ctx.config, outbound)
    assert.deepEqual((outbound[0].parts[0] as any).state.input, {})
    assert.deepEqual((outbound[1].parts[0] as any).state.input, {})
    assert.deepEqual(outbound.slice(2), before.slice(2))
    assert.deepEqual(ctx.messages, before)
})

test("explicit argument globs select only matching protected tools", async () => {
    const { ctx } = makeCtx(["--older-than", "1", "--tools", "edit", "--tool-arguments"])
    addTool(ctx.state, "edit", "edit", { turn: 1, parameters: { patch: ["remove", false] } })
    addTool(ctx.state, "write", "write", { turn: 1, parameters: { content: "keep" } })
    await handlePruneCommand(ctx)
    assert.deepEqual([...ctx.state.prune.explicitTools], ["edit"])
    assert.deepEqual([...ctx.state.prune.explicitToolArguments], ["edit"])
    const outbound = structuredClone(ctx.messages)
    prune(ctx.state, ctx.logger, ctx.config, outbound)
    assert.deepEqual((outbound[0].parts[0] as any).state.input, {})
    assert.equal((outbound[0].parts[0] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual(outbound[1], ctx.messages[1])
})

test("argument dry-run and invalid flagged options never commit components or counters", async () => {
    const { ctx } = makeCtx([
        "--older-than",
        "1",
        "--tools",
        "bash",
        "--tool-arguments",
        "--dry-run",
    ])
    addTool(ctx.state, "call", "bash", {
        turn: 1,
        parameters: { value: "large ".repeat(100) },
    })
    const before = structuredClone(ctx.state.stats)
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.preview?.toolArguments, true)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.toolArguments.size, 0)
    assert.deepEqual(ctx.state.prune.batches, [])
    assert.deepEqual(ctx.state.stats, before)
    ctx.args = ["--older-than", "1", "--tool-arguments", "--unknown"]
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.toolArguments.size, 0)
    assert.deepEqual(ctx.state.prune.batches, [])
    assert.deepEqual(ctx.state.stats, before)
})

test("semantic zero argument upgrades remain reversible without recharging default marks", async () => {
    const { ctx } = makeCtx(["--older-than", "1", "--tool-arguments"])
    addTool(ctx.state, "call", "webfetch", { turn: 1 })
    ;(ctx.messages[0].parts[0] as any).state.input = null
    ctx.state.prune.tools.set("call", 12)
    ctx.state.prune.notifiedToolIds.add("call")
    ctx.state.stats.totalPruneTokens = 12
    assert.equal(
        countTokens("null " + PRUNED_TOOL_OUTPUT_REPLACEMENT),
        countTokens("{} " + PRUNED_TOOL_OUTPUT_REPLACEMENT),
    )
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.batches[0].toolIds, [])
    assert.deepEqual(ctx.state.prune.batches[0].argumentToolIds, ["call"])
    assert.equal(ctx.state.prune.batches[0].estTokens, 0)
    assert.equal(ctx.state.prune.toolArguments.has("call"), true)
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.batches.length, 1)
    await handleUnpruneCommand({ ...ctx, args: [] })
    assert.equal(ctx.state.prune.toolArguments.has("call"), false)
    assert.equal(ctx.state.prune.tools.get("call"), 12)
    assert.equal(ctx.state.stats.totalPruneTokens, 12)
})

test("restart preserves argument preview IDs and an upgrade undo over a legacy default", async () => {
    const { ctx } = makeCtx([
        "--older-than",
        "1",
        "--tools",
        "webfetch",
        "--tool-arguments",
        "--dry-run",
    ])
    addTool(ctx.state, "legacy", "webfetch", { turn: 1, parameters: { nested: [false, 4] } })
    ctx.state.prune.tools.set("legacy", 55)
    ctx.state.prune.explicitTools.add("legacy")
    ctx.state.prune.notifiedToolIds.add("legacy")
    ctx.state.stats.totalPruneTokens = 55
    ctx.state.stats.hasLegacyEstimates = true
    await handlePruneCommand(ctx)
    const restarted = createSessionState()
    await ensureSessionInitialized(
        { session: { get: async () => ({ data: {} }) } },
        restarted,
        ctx.sessionId,
        ctx.logger,
        ctx.messages,
    )
    assert.equal(restarted.prune.preview?.toolArguments, true)
    assert.deepEqual(restarted.prune.preview?.groups, [{ tool: "webfetch", ids: ["legacy"] }])
    restarted.currentTurn = 200
    const applyCtx = {
        ...ctx,
        state: restarted,
        args: ["--older-than", "1", "--indexes", "1", "--tool-arguments"],
    }
    await handlePruneCommand(applyCtx)
    assert.deepEqual(restarted.prune.batches[0].toolIds, [])
    assert.deepEqual(restarted.prune.batches[0].argumentToolIds, ["legacy"])
    const afterCommit = createSessionState()
    await ensureSessionInitialized(
        { session: { get: async () => ({ data: {} }) } },
        afterCommit,
        ctx.sessionId,
        ctx.logger,
        ctx.messages,
    )
    await handleUnpruneCommand({ ...ctx, state: afterCommit, args: [] })
    assert.equal(afterCommit.prune.tools.get("legacy"), 55)
    assert.equal(afterCommit.prune.toolArguments.size, 0)
    assert.deepEqual([...afterCommit.prune.explicitTools], ["legacy"])
    assert.deepEqual([...afterCommit.prune.notifiedToolIds], ["legacy"])
    assert.equal(afterCommit.stats.totalPruneTokens, 55)
})

test("indexed apply can opt in after a default preview without selecting later calls", async () => {
    const { ctx } = makeCtx(["--older-than", "1", "--dry-run"])
    addTool(ctx.state, "saved", "webfetch", { turn: 1, parameters: { text: "remove" } })
    await handlePruneCommand(ctx)
    addTool(ctx.state, "later", "webfetch", { turn: 1, tokenCount: 9999, parameters: { text: "keep" } })
    ctx.args = ["--older-than", "1", "--indexes", "1", "--tool-arguments"]
    await handlePruneCommand(ctx)
    assert.deepEqual([...ctx.state.prune.tools.keys()], ["saved"])
    assert.deepEqual([...ctx.state.prune.toolArguments.keys()], ["saved"])
})

test("already empty arguments and replaced output create no artificial batch", async () => {
    const { ctx } = makeCtx(["--older-than", "1", "--tool-arguments"])
    addTool(ctx.state, "call", "bash", { turn: 1 })
    ;(ctx.messages[0].parts[0] as any).state.output = PRUNED_TOOL_OUTPUT_REPLACEMENT
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.toolArguments.size, 0)
    assert.deepEqual(ctx.state.prune.batches, [])
    assert.equal(ctx.state.stats.totalPruneTokens, 0)
})

test("parsePruneArgs accepts reasoning as a separate selection flag", () => {
    assert.equal(parsePruneArgs(["--older-than", "10", "--reasoning"]).reasoning, true)
})

test("reasoning-only selection prunes reasoning without tool rows", async () => {
    const { ctx, sent } = makeReasoningCtx(["--older-than", "2", "--reasoning"])
    await handlePruneCommand(ctx)
    assert.deepEqual([...ctx.state.prune.reasoning], [["r_old", 31]])
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.batches.length, 0)
    assert.ok(
        sent.join("\n").includes("Pruned 1 reasoning part(s), ~31 tokens (provider-reported)"),
    )
    assert.ok(!sent.join("\n").includes("Pruned 0 tool(s)"))
    assert.ok(!sent.join("\n").includes("/dcp unprune = revert this batch"))
})

test("nothing-to-prune commit reports the empty result without changing state", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "150"])
    const before = {
        batches: [...ctx.state.prune.batches],
        tools: [...ctx.state.prune.tools],
        notified: [...ctx.state.prune.notifiedToolIds],
        stats: { ...ctx.state.stats },
    }
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.batches, before.batches)
    assert.deepEqual([...ctx.state.prune.tools], before.tools)
    assert.deepEqual([...ctx.state.prune.notifiedToolIds], before.notified)
    assert.deepEqual(ctx.state.stats, before.stats)
    assert.ok(sent.join("\n").includes("Nothing to prune: no eligible tools or reasoning parts."))
    assert.ok(!sent.join("\n").includes("Pruned 0 tool(s)"))
    assert.ok(!sent.join("\n").includes("/dcp unprune = revert this batch"))
})

test("prune all with no eligible items preserves the saved preview", async () => {
    const { ctx, sent } = makeCtx(["all"])
    ctx.state.prune.preview = {
        olderThan: 7,
        toolGlobs: ["read"],
        groups: [{ tool: "read", ids: ["saved-call"] }],
    }
    const before = structuredClone(ctx.state.prune.preview)
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.preview, before)
    assert.ok(sent.join("\n").includes("Nothing to prune"))
})

test("reasoning-only dry-run describes tools as unselected and marks reasoning as one-way", async () => {
    const { ctx, sent } = makeReasoningCtx(["--older-than", "2", "--reasoning", "--dry-run"])
    await handlePruneCommand(ctx)
    const out = sent.join("\n")
    assert.ok(out.includes("Tools: not selected (add --tools, --top-N, or use /dcp prune all)"))
    assert.ok(out.includes("Run without --dry-run to apply · reasoning pruning is one-way"))
    assert.ok(!out.includes("Eligible:"))
    assert.ok(!out.includes("Skipped:"))
    assert.ok(!out.includes("Estimated savings:"))
    assert.equal(ctx.state.prune.batches.length, 0)
})

test("reasoning flag is required for reasoning selection and dry-run always reports potential", async () => {
    const { ctx, sent } = makeReasoningCtx(["--older-than", "2", "--dry-run"])
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.reasoning.size, 0)
    assert.ok(
        sent.join("\n").includes("Reasoning potential: 1 part(s), ~31 tok (provider-reported)"),
    )
    assert.ok(sent.join("\n").includes("not selected; add --reasoning"))
})

test("reasoning dry-run reports no eligible parts without a zero-token source label", async () => {
    const { ctx, sent } = makeReasoningCtx(["--older-than", "20", "--dry-run"])
    await handlePruneCommand(ctx)
    assert.ok(
        sent
            .join("\n")
            .includes(
                "Reasoning: no eligible parts older than 20 steps — add --reasoning to select",
            ),
    )
})

test("reasoning dry-run labels a zero provider count with text fallback as estimated", async () => {
    const { ctx, sent } = makeReasoningCtx(
        ["--older-than", "2", "--dry-run"],
        [
            { type: "reasoning", id: "r_zero", text: "12345678" },
            { type: "step-finish", tokens: { reasoning: 0 } },
        ],
    )
    await handlePruneCommand(ctx)
    assert.ok(sent.join("\n").includes("Reasoning potential: 1 part(s), ~1 tok (estimated)"))
})

test("reasoning dry-run provider tokens split by step and fallback is text-counted", async () => {
    const { ctx, sent } = makeReasoningCtx(
        ["--older-than", "2", "--dry-run"],
        [
            { type: "reasoning", id: "r_old", text: "old" },
            { type: "reasoning", id: "r_old_2", text: "also old" },
            { type: "step-finish", tokens: { reasoning: 61 } },
            { type: "step-start" },
            { type: "reasoning", id: "r_fallback", text: "12345678" },
            { type: "text", id: "fallback-text", text: "answer" },
        ],
    )
    await handlePruneCommand(ctx)
    assert.ok(
        sent
            .join("\n")
            .includes(
                "Reasoning potential: 3 part(s), ~62 tok (2 provider-reported + 1 estimated)",
            ),
    )
    assert.equal(ctx.state.prune.reasoning.size, 0)
})

test("reasoning does not alter tool targeting when tools are selected with it", async () => {
    const { ctx } = makeReasoningCtx(["--older-than", "2", "--tools", "bash", "--reasoning"])
    addTool(ctx.state, "call_old", "bash", { turn: 1, tokenCount: 100 })
    await handlePruneCommand(ctx)
    assert.ok(ctx.state.prune.tools.has("call_old"))
    assert.ok(ctx.state.prune.reasoning.has("r_old"))
})

test("--top-N commits the largest tool rows without a saved preview", async () => {
    const { ctx } = makeCtx(["--older-than", "1", "--top-2"])
    addTool(ctx.state, "a1", "bash", { turn: 1, tokenCount: 80 })
    addTool(ctx.state, "b1", "grep", { turn: 1, tokenCount: 50 })
    addTool(ctx.state, "c1", "read", { turn: 1, tokenCount: 120 })
    await handlePruneCommand(ctx)
    assert.deepEqual([...ctx.state.prune.tools.keys()].sort(), ["a1", "c1"])
})

test("--indexes still requires a saved preview", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "1", "--indexes", "1"])
    addTool(ctx.state, "a1", "bash", { turn: 1, tokenCount: 80 })
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.ok(sent.join("\n").includes("No saved prune preview"))
})

test("prune all defaults to top-five and commits reasoning without prior preview", async () => {
    const { ctx, sent } = makeReasoningCtx(["all"])
    for (let i = 1; i <= 6; i++)
        addTool(ctx.state, `c${i}`, `tool${i}`, { turn: 1, tokenCount: i * 10 })
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.size, 5)
    assert.ok(ctx.state.prune.tools.has("c6"))
    assert.ok(!ctx.state.prune.tools.has("c1"))
    assert.deepEqual([...ctx.state.prune.reasoning.keys()], ["r_old"])
    assert.ok(sent.join("\n").includes("Pruned 5 tool(s)"))
    assert.ok(sent.join("\n").includes("Pruned 1 reasoning part(s)"))
    assert.ok(sent.join("\n").includes("DCP Prune (all) — selection"))
    assert.ok(sent.join("\n").includes(`tool6                    ×  1   ~${FIXTURE_NET} tok ←`))
    assert.ok(!sent.join("\n").includes("DCP Prune (dry-run)"))
    assert.ok(!sent.join("\n").includes("Run without --dry-run"))
})

test("prune all honors age, top-N, and explicit tool-glob overrides on commit", async () => {
    const { ctx } = makeReasoningCtx(["all", "--older-than", "2", "--top-1", "--tools", "bash"])
    addTool(ctx.state, "bash-old", "bash", { turn: 1, tokenCount: 40 })
    addTool(ctx.state, "grep-old", "grep", { turn: 1, tokenCount: 100 })
    await handlePruneCommand(ctx)
    assert.deepEqual([...ctx.state.prune.tools.keys()], ["bash-old"])
    assert.ok(ctx.state.prune.reasoning.has("r_old"))
    assert.equal(ctx.state.prune.batches[0].selector, "older-than 2, tools: bash, top: 1")
})

test("prune all defaults to unprotected top-five; explicit globs still replace that set", async () => {
    const { ctx, sent } = makeCtx(["all"], { protectedTools: ["read"] })
    addTool(ctx.state, "read-call", "read", { turn: 1, tokenCount: 100 })
    addTool(ctx.state, "edit-call", "edit", { turn: 1, tokenCount: 90 })
    addTool(ctx.state, "extra-1", "tool1", { turn: 1, tokenCount: 80 })
    addTool(ctx.state, "extra-2", "tool2", { turn: 1, tokenCount: 70 })
    addTool(ctx.state, "extra-3", "tool3", { turn: 1, tokenCount: 60 })
    addTool(ctx.state, "extra-4", "tool4", { turn: 1, tokenCount: 50 })
    addTool(ctx.state, "bash-call", "bash", { turn: 1, tokenCount: 20 })
    await handlePruneCommand(ctx)
    assert.deepEqual([...ctx.state.prune.tools.keys()].sort(), [
        "edit-call",
        "extra-1",
        "extra-2",
        "extra-3",
        "read-call",
    ])
    assert.ok(sent.join("\n").includes(`read                     ×  1   ~${FIXTURE_NET} tok ←`))
    assert.ok(sent.join("\n").includes(`edit                     ×  1   ~${FIXTURE_NET} tok ←`))

    const explicit = makeCtx(["all", "--tools", "bash"], { protectedTools: ["read"] })
    addTool(explicit.ctx.state, "read-call", "read", { turn: 1, tokenCount: 100 })
    addTool(explicit.ctx.state, "edit-call", "edit", { turn: 1, tokenCount: 90 })
    addTool(explicit.ctx.state, "bash-call", "bash", { turn: 1, tokenCount: 20 })
    await handlePruneCommand(explicit.ctx)
    assert.deepEqual([...explicit.ctx.state.prune.tools.keys()], ["bash-call"])
})

test("prune all dry-run selects protected and built-in tools by size", async () => {
    const { ctx, sent } = makeCtx(["all", "--dry-run"], { protectedTools: ["read"] })
    addTool(ctx.state, "read-call", "read", { turn: 1, tokenCount: 100 })
    addTool(ctx.state, "edit-call", "edit", { turn: 1, tokenCount: 90 })
    addTool(ctx.state, "bash-call", "bash", { turn: 1, tokenCount: 20 })
    await handlePruneCommand(ctx)
    const out = sent.join("\n")
    assert.ok(out.includes("DCP Prune (dry-run)"))
    assert.ok(out.includes(`read                     ×  1   ~${FIXTURE_NET} tok ←`))
    assert.ok(out.includes(`edit                     ×  1   ~${FIXTURE_NET} tok ←`))
    assert.ok(!out.includes(`read                     ×  1   ~${FIXTURE_NET} tok\n`))
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.batches.length, 0)
})

test("plain --top-N without --tools continues to respect protections", async () => {
    const { ctx } = makeCtx(["--older-than", "1", "--top-5"], { protectedTools: ["read"] })
    addTool(ctx.state, "read-call", "read", { turn: 1, tokenCount: 100 })
    addTool(ctx.state, "edit-call", "edit", { turn: 1, tokenCount: 90 })
    addTool(ctx.state, "bash-call", "bash", { turn: 1, tokenCount: 20 })
    await handlePruneCommand(ctx)
    assert.deepEqual([...ctx.state.prune.tools.keys()], ["bash-call"])
})

test("prune all honors selector overrides and dry-run remains non-mutating", async () => {
    const { ctx } = makeReasoningCtx([
        "all",
        "--older-than",
        "2",
        "--top-2",
        "--tools",
        "bash",
        "--dry-run",
    ])
    addTool(ctx.state, "b1", "bash", { turn: 1, tokenCount: 50 })
    addTool(ctx.state, "g1", "grep", { turn: 1, tokenCount: 100 })
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.reasoning.size, 0)
    assert.equal(ctx.state.prune.batches.length, 0)
    assert.equal(ctx.state.prune.preview?.olderThan, 2)
    assert.deepEqual(ctx.state.prune.preview?.toolGlobs, ["bash"])
})

test("prune all dry-run marks top-N rows in the preview", async () => {
    const { ctx, sent } = makeReasoningCtx(["all", "--top-1", "--dry-run"])
    addTool(ctx.state, "small", "bash", { turn: 1, tokenCount: 10 })
    addTool(ctx.state, "large", "grep", { turn: 1, tokenCount: 90 })
    await handlePruneCommand(ctx)
    assert.ok(sent.join("\n").includes(`grep                     ×  1   ~${FIXTURE_NET} tok ←`))
    assert.ok(!sent.join("\n").includes(`bash                     ×  1   ~${FIXTURE_NET} tok ←`))
})

test("prune all rejects indexes", async () => {
    const { ctx, sent } = makeReasoningCtx(["all", "--indexes", "1"])
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.batches.length, 0)
    assert.ok(sent.join("\n").includes("does not accept --indexes"))
})

function makeReasoningCtx(
    args: string[],
    reasoningParts: any[] = [
        { type: "reasoning", id: "r_old", text: "old reasoning" },
        { type: "step-finish", tokens: { reasoning: 31 } },
    ],
) {
    const state = buildState(10)
    const { sent } = { sent: [] as string[] }
    const oldAssistant: WithParts = {
        info: {
            id: "msg_old",
            sessionID: state.sessionId,
            role: "assistant",
            time: { created: 1 },
        } as any,
        parts: [
            { type: "step-start" } as any,
            ...reasoningParts,
            { type: "text", id: "txt", text: "answer" } as any,
        ],
    }
    const lastUser: WithParts = {
        info: {
            id: "msg_user",
            sessionID: state.sessionId,
            role: "user",
            time: { created: 2 },
            model: { providerID: "test", modelID: "test" },
            agent: "test",
        } as any,
        parts: [{ type: "text", id: "user-text", text: "next" } as any],
    }
    const activeAssistant: WithParts = {
        info: {
            id: "msg_active",
            sessionID: state.sessionId,
            role: "assistant",
            time: { created: 3 },
        } as any,
        parts: [{ type: "reasoning", id: "r_active", text: "active" } as any],
    }
    const messages = [oldAssistant, lastUser, activeAssistant]
    histories.set(state, messages)
    return {
        sent,
        ctx: {
            client: fakeClient(sent),
            state,
            config: buildPruneConfig(),
            logger: testLogger(),
            sessionId: state.sessionId!,
            messages,
            args,
            workingDirectory: "/tmp",
        },
    }
}

test("parsePruneArgs: --top-N parses the embedded number", () => {
    const parsed = parsePruneArgs(["--older-than", "10", "--top-5"])
    assert.equal(parsed.error, undefined)
    assert.equal(parsed.topN, 5)
})

test("parsePruneArgs rejects zero, unsafe top counts, and unsafe indexes", () => {
    assert.ok(parsePruneArgs(["--older-than", "10", "--top-0"]).error)
    assert.ok(parsePruneArgs(["--older-than", "10", "--top-9007199254740992"]).error)
    assert.ok(parsePruneArgs(["--older-than", "10", "--indexes", "9007199254740992"]).error)
})

test("parsePruneArgs: --indexes parses comma-separated values", () => {
    const parsed = parsePruneArgs(["--older-than", "10", "--indexes", "1,3,5"])
    assert.equal(parsed.error, undefined)
    assert.deepEqual(parsed.indexes, [1, 3, 5])
})

test("parsePruneArgs: --indexes expands ranges", () => {
    const parsed = parsePruneArgs(["--older-than", "10", "--indexes", "2-4"])
    assert.equal(parsed.error, undefined)
    assert.deepEqual(parsed.indexes, [2, 3, 4])
})

test("parsePruneArgs: --indexes handles mixed values and ranges with dedup", () => {
    const parsed = parsePruneArgs(["--older-than", "10", "--indexes", "1,3-5,3"])
    assert.equal(parsed.error, undefined)
    assert.deepEqual(parsed.indexes, [1, 3, 4, 5])
})

test("parsePruneArgs: --indexes rejects invalid specs", () => {
    assert.ok(parsePruneArgs(["--older-than", "10", "--indexes"]).error)
    assert.ok(parsePruneArgs(["--older-than", "10", "--indexes", "abc"]).error)
    assert.ok(parsePruneArgs(["--older-than", "10", "--indexes", "0"]).error)
    assert.ok(parsePruneArgs(["--older-than", "10", "--indexes", "5-2"]).error)
})

test("parsePruneArgs: --indexes and --top-N are mutually exclusive", () => {
    const parsed = parsePruneArgs(["--older-than", "10", "--top-5", "--indexes", "1-3"])
    assert.ok(parsed.error?.includes("mutually exclusive"))
})

test("parsePruneArgs: missing --older-than is an error", () => {
    const parsed = parsePruneArgs(["--dry-run"])
    assert.ok(parsed.error?.includes("--older-than"))
})

test("parsePruneArgs: non-integer and <1 values are errors", () => {
    assert.ok(parsePruneArgs(["--older-than", "abc"]).error)
    assert.ok(parsePruneArgs(["--older-than", "0"]).error)
    assert.ok(parsePruneArgs(["--older-than", "-5"]).error)
    assert.ok(parsePruneArgs(["--older-than"]).error)
})

test("parsePruneArgs: unknown flag is an error", () => {
    const parsed = parsePruneArgs(["--older-than", "10", "--bogus"])
    assert.ok(parsed.error?.includes("--bogus"))
})

test("parsePruneArgs: --tools requires a value", () => {
    assert.ok(parsePruneArgs(["--older-than", "10", "--tools"]).error)
    assert.ok(parsePruneArgs(["--older-than", "10", "--tools", " , "]).error)
})

test("dry-run lists candidates and mutates nothing", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "150", "--dry-run"])
    addTool(ctx.state, "call_a", "bash", { turn: 10, tokenCount: 1200 })
    addTool(ctx.state, "call_b", "serena_find_symbol", { turn: 20, tokenCount: 800 })
    addTool(ctx.state, "call_recent", "bash", { turn: 190, tokenCount: 999 })
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.batches.length, 0)
    assert.equal(ctx.state.prune.explicitTools.size, 0)
    const out = sent.join("\n")
    assert.ok(out.includes("Eligible: 2 tool(s) older than 150 steps"))
    assert.ok(out.includes("bash"))
    assert.ok(out.includes("serena_find_symbol"))
    assert.ok(out.includes(`~${(2 * FIXTURE_NET).toLocaleString()} tokens`))
    assert.ok(out.includes("Run without --dry-run to apply"))
})

test("commit marks tools, records batch, updates stats", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "150"])
    addTool(ctx.state, "call_a", "bash", { turn: 10, tokenCount: 1200 })
    addTool(ctx.state, "call_b", "bash", { turn: 20, tokenCount: 800 })
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.get("call_a"), FIXTURE_NET)
    assert.equal(ctx.state.prune.tools.get("call_b"), FIXTURE_NET)
    assert.equal(ctx.state.prune.batches.length, 1)
    const batch = ctx.state.prune.batches[0]
    assert.equal(batch.id, 1)
    assert.equal(batch.selector, "older-than 150")
    assert.deepEqual(batch.toolIds.sort(), ["call_a", "call_b"])
    assert.equal(batch.estTokens, 2 * FIXTURE_NET)
    assert.equal(ctx.state.stats.totalPruneTokens, 2 * FIXTURE_NET)
    const out = sent.join("\n")
    assert.ok(out.includes("Pruned 2 tool(s)"))
    assert.ok(out.includes("batch #1"))
})

test("explicit --tools marks explicitTools and records globs in selector", async () => {
    const { ctx } = makeCtx(["--older-than", "150", "--tools", "serena_*"])
    addTool(ctx.state, "call_s", "serena_find_symbol", { turn: 10 })
    await handlePruneCommand(ctx)
    assert.ok(ctx.state.prune.tools.has("call_s"))
    assert.ok(ctx.state.prune.explicitTools.has("call_s"))
    assert.equal(ctx.state.prune.batches[0].selector, "older-than 150, tools: serena_*")
})

test("batch cap keeps the last 20 batches", async () => {
    const { ctx } = makeCtx(["--older-than", "150"])
    for (let i = 0; i < 21; i++) {
        addTool(ctx.state, `call_${i}`, "bash", { turn: 10 })
        await handlePruneCommand(ctx)
    }
    assert.equal(ctx.state.prune.batches.length, 20)
    assert.equal(ctx.state.prune.batches[0].id, 2)
    assert.equal(ctx.state.prune.batches[19].id, 21)
})

test("no candidates: session too young", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "150"], { currentTurn: 40 })
    addTool(ctx.state, "call_a", "bash", { turn: 10 })
    await handlePruneCommand(ctx)
    assert.ok(sent.join("\n").includes("session is only 40 steps old"))
})

test("no candidates: explicit globs match nothing", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "150", "--tools", "codememory_*"])
    addTool(ctx.state, "call_a", "bash", { turn: 10 })
    await handlePruneCommand(ctx)
    assert.ok(sent.join("\n").includes("No tools matched: codememory_*"))
})

test("invalid args print usage and mutate nothing", async () => {
    const { ctx, sent } = makeCtx(["--bogus"])
    addTool(ctx.state, "call_a", "bash", { turn: 10 })
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.ok(sent.join("\n").includes("Usage: /dcp prune"))
})

test("dry-run shows 1-based row indexes for every group", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "10", "--dry-run"])
    addTool(ctx.state, "call_a", "bash", { turn: 1, tokenCount: 500 })
    addTool(ctx.state, "call_b", "serena_find_symbol", { turn: 2, tokenCount: 800 })
    addTool(ctx.state, "call_c", "grep", { turn: 3, tokenCount: 200 })
    await handlePruneCommand(ctx)
    const out = sent.join("\n")
    assert.ok(out.includes("1  serena_find_symbol"))
    assert.ok(out.includes("2  bash"))
    assert.ok(out.includes("3  grep"))
    assert.ok(!out.includes("←"))
})

test("--top-N dry-run marks the selected rows and mutates nothing", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "10", "--top-2", "--dry-run"])
    addTool(ctx.state, "call_a", "bash", { turn: 1, tokenCount: 500 })
    addTool(ctx.state, "call_b", "serena_find_symbol", { turn: 2, tokenCount: 800 })
    addTool(ctx.state, "call_c", "grep", { turn: 3, tokenCount: 200 })
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.size, 0)
    const lines = sent.join("\n").split("\n")
    const serenaLine = lines.find((l) => l.includes("serena_find_symbol"))!
    const bashLine = lines.find((l) => l.includes("bash"))!
    const grepLine = lines.find((l) => l.includes("grep"))!
    assert.ok(serenaLine.includes("←"))
    assert.ok(bashLine.includes("←"))
    assert.ok(!grepLine.includes("←"))
    assert.ok(sent.join("\n").includes(`~${(2 * FIXTURE_NET).toLocaleString()} tokens`))
})

test("--indexes dry-run marks only the selected rows", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "10", "--indexes", "1,3", "--dry-run"])
    addTool(ctx.state, "call_a", "bash", { turn: 1, tokenCount: 500 })
    addTool(ctx.state, "call_b", "serena_find_symbol", { turn: 2, tokenCount: 800 })
    addTool(ctx.state, "call_c", "grep", { turn: 3, tokenCount: 200 })
    await handlePruneCommand(ctx)
    const lines = sent.join("\n").split("\n")
    const serenaLine = lines.find((l) => l.includes("serena_find_symbol"))!
    const bashLine = lines.find((l) => l.includes("bash"))!
    const grepLine = lines.find((l) => l.includes("grep"))!
    assert.ok(serenaLine.includes("←"))
    assert.ok(!bashLine.includes("←"))
    assert.ok(grepLine.includes("←"))
    assert.ok(sent.join("\n").includes(`~${(2 * FIXTURE_NET).toLocaleString()} tokens`))
})

test("--top-N commit prunes only the top N groups", async () => {
    const { ctx } = makeCtx(["--older-than", "10", "--top-2"])
    addTool(ctx.state, "call_a", "bash", { turn: 1, tokenCount: 500 })
    addTool(ctx.state, "call_b", "serena_find_symbol", { turn: 2, tokenCount: 800 })
    addTool(ctx.state, "call_c", "grep", { turn: 3, tokenCount: 200 })
    await previewThenCommit(ctx)
    assert.ok(ctx.state.prune.tools.has("call_b"))
    assert.ok(ctx.state.prune.tools.has("call_a"))
    assert.ok(!ctx.state.prune.tools.has("call_c"))
    assert.equal(ctx.state.prune.batches[0].selector, "older-than 10, top: 2")
    assert.equal(ctx.state.prune.batches[0].estTokens, 2 * FIXTURE_NET)
})

test("--top-N larger than group count selects all groups", async () => {
    const { ctx } = makeCtx(["--older-than", "10", "--top-9"])
    addTool(ctx.state, "call_a", "bash", { turn: 1, tokenCount: 500 })
    addTool(ctx.state, "call_b", "grep", { turn: 2, tokenCount: 200 })
    await previewThenCommit(ctx)
    assert.equal(ctx.state.prune.tools.size, 2)
})

test("--indexes commit prunes only the selected groups", async () => {
    const { ctx } = makeCtx(["--older-than", "10", "--indexes", "1,3"])
    addTool(ctx.state, "call_a", "bash", { turn: 1, tokenCount: 500 })
    addTool(ctx.state, "call_b", "serena_find_symbol", { turn: 2, tokenCount: 800 })
    addTool(ctx.state, "call_c", "grep", { turn: 3, tokenCount: 200 })
    await previewThenCommit(ctx)
    assert.ok(ctx.state.prune.tools.has("call_b"))
    assert.ok(ctx.state.prune.tools.has("call_c"))
    assert.ok(!ctx.state.prune.tools.has("call_a"))
    assert.equal(ctx.state.prune.batches[0].selector, "older-than 10, indexes: 1,3")
    assert.equal(ctx.state.prune.batches[0].estTokens, 2 * FIXTURE_NET)
})

test("--indexes with a range commit prunes the range", async () => {
    const { ctx } = makeCtx(["--older-than", "10", "--indexes", "1-2"])
    addTool(ctx.state, "call_a", "bash", { turn: 1, tokenCount: 500 })
    addTool(ctx.state, "call_b", "serena_find_symbol", { turn: 2, tokenCount: 800 })
    addTool(ctx.state, "call_c", "grep", { turn: 3, tokenCount: 200 })
    await previewThenCommit(ctx)
    assert.ok(ctx.state.prune.tools.has("call_b"))
    assert.ok(ctx.state.prune.tools.has("call_a"))
    assert.ok(!ctx.state.prune.tools.has("call_c"))
    assert.equal(ctx.state.prune.batches[0].selector, "older-than 10, indexes: 1,2")
})

test("--indexes out of range reports an error and mutates nothing", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "10", "--indexes", "5"])
    addTool(ctx.state, "call_a", "bash", { turn: 1, tokenCount: 500 })
    ctx.args.push("--dry-run")
    await handlePruneCommand(ctx)
    ctx.args.pop()
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.batches.length, 0)
    assert.ok(sent.join("\n").includes("out of range"))
})

test("index commit uses previewed rows across the age boundary", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "1", "--indexes", "1"], { currentTurn: 10 })
    addTool(ctx.state, "bash_preview", "bash", { turn: 0, tokenCount: 500 })
    addTool(ctx.state, "grep_preview", "grep", { turn: 10, tokenCount: 1000 })
    ctx.args = ["--older-than", "1", "--dry-run"]
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.preview?.groups, [{ tool: "bash", ids: ["bash_preview"] }])
    ctx.args = ["--older-than", "1", "--indexes", "1"]
    ctx.state.currentTurn = 11
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.batches[0].toolIds, ["bash_preview"])
    assert.ok(ctx.state.prune.tools.has("bash_preview"))
    assert.ok(!ctx.state.prune.tools.has("grep_preview"))
    assert.equal(ctx.state.currentTurn - ctx.state.toolParameters.get("grep_preview")!.turn, 1)
    assert.equal(ctx.state.prune.preview, null)
    assert.ok(sent.join("\n").includes("Pruned 1 tool(s)"))
    const persisted = await loadSessionState(ctx.sessionId, ctx.logger)
    assert.deepEqual(persisted?.prune.batches?.[0]?.toolIds, ["bash_preview"])
})

test("top-1 commit keeps previewed ranking when an age-boundary group becomes higher-ranked", async () => {
    const { ctx } = makeCtx(["--older-than", "1", "--top-1"], { currentTurn: 10 })
    addTool(ctx.state, "bash_preview", "bash", { turn: 0, tokenCount: 500 })
    addTool(ctx.state, "grep_preview", "grep", { turn: 10, tokenCount: 1000 })
    ctx.args = ["--older-than", "1", "--dry-run"]
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.preview?.groups, [{ tool: "bash", ids: ["bash_preview"] }])
    ctx.args = ["--older-than", "1", "--top-1"]
    ctx.state.currentTurn = 11
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.batches[0].toolIds, ["bash_preview"])
    assert.ok(!ctx.state.prune.tools.has("grep_preview"))
})

test("index commit does not prune a new higher-token call in a previewed group", async () => {
    const { ctx } = makeCtx(["--older-than", "1", "--indexes", "1"], { currentTurn: 10 })
    addTool(ctx.state, "bash_preview", "bash", { turn: 0, tokenCount: 500 })
    ctx.args = ["--older-than", "1", "--dry-run"]
    await handlePruneCommand(ctx)
    ctx.args = ["--older-than", "1", "--indexes", "1"]
    ctx.state.currentTurn = 11
    addTool(ctx.state, "bash_new", "bash", { turn: 10, tokenCount: 5000 })
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.batches[0].toolIds, ["bash_preview"])
    assert.ok(ctx.state.prune.tools.has("bash_preview"))
    assert.ok(!ctx.state.prune.tools.has("bash_new"))
})

test("index commit rejects when a previewed call ID is no longer eligible", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "10", "--indexes", "1"])
    addTool(ctx.state, "bash_preview", "bash", { turn: 1, tokenCount: 500 })
    ctx.args = ["--older-than", "10", "--dry-run"]
    await handlePruneCommand(ctx)
    ctx.args = ["--older-than", "10", "--indexes", "1"]
    ctx.state.toolParameters.get("bash_preview")!.status = "running"
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.batches.length, 0)
    assert.ok(sent.join("\n").includes("No tools were pruned"))
})

test("index commit without a matching preview fails closed", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "10", "--indexes", "1"])
    addTool(ctx.state, "call_a", "bash", { turn: 1, tokenCount: 500 })
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.batches.length, 0)
    assert.ok(sent.join("\n").includes("No saved prune preview"))
})

test("index commit inherits --tools from the preview when omitted", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "1", "--tools", "*"])
    addTool(ctx.state, "call_question", "question", { turn: 1, tokenCount: 10000 })
    addTool(ctx.state, "call_bash", "bash", { turn: 2, tokenCount: 500 })
    ctx.args = ["--older-than", "1", "--tools", "*", "--dry-run"]
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.preview?.toolGlobs, ["*"])
    const persistedPreview = await loadSessionState(ctx.sessionId, ctx.logger)
    assert.deepEqual(persistedPreview?.prune.preview?.toolGlobs, ["*"])
    ctx.args = ["--older-than", "1", "--indexes", "1"]
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.batches[0].toolIds, ["call_question"])
    assert.ok(ctx.state.prune.explicitTools.has("call_question"))
    assert.ok(!ctx.state.prune.tools.has("call_bash"))
    assert.equal(ctx.state.prune.batches[0].selector, "older-than 1, tools: *, indexes: 1")
    assert.equal(ctx.state.prune.preview, null)
    const persistedCommit = await loadSessionState(ctx.sessionId, ctx.logger)
    assert.equal(persistedCommit?.prune.preview, null)
    assert.ok(!sent.join("\n").includes("No saved prune preview"))
    assert.ok(!sent.join("\n").includes("Prune preview does not match"))
})

test("top-5 commit inherits preview globs and prunes only its five snapshotted groups", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "1", "--tools", "*"])
    addTool(ctx.state, "question_preview", "question", { turn: 1, tokenCount: 10000 })
    addTool(ctx.state, "edit_preview", "edit", { turn: 2, tokenCount: 9000 })
    addTool(ctx.state, "bash_preview", "bash", { turn: 3, tokenCount: 800 })
    addTool(ctx.state, "grep_preview", "grep", { turn: 4, tokenCount: 700 })
    addTool(ctx.state, "glob_preview", "glob", { turn: 5, tokenCount: 600 })
    addTool(ctx.state, "read_preview", "read", { turn: 6, tokenCount: 500 })
    addTool(ctx.state, "tail_preview", "tail", { turn: 7, tokenCount: 100 })
    ctx.args = ["--older-than", "1", "--tools", "*", "--dry-run"]
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.preview?.toolGlobs, ["*"])
    assert.deepEqual(
        ctx.state.prune.preview?.groups.map((group) => group.tool),
        ["question", "edit", "bash", "grep", "glob", "read", "tail"],
    )
    const persistedPreview = await loadSessionState(ctx.sessionId, ctx.logger)
    assert.deepEqual(persistedPreview?.prune.preview, ctx.state.prune.preview)

    // These arrived after preview and must not be included merely because their tool
    // matches the inherited wildcard or changes the current top-five ranking.
    addTool(ctx.state, "bash_new", "bash", { turn: 8, tokenCount: 20000 })
    addTool(ctx.state, "new_tool", "new_tool", { turn: 9, tokenCount: 30000 })
    ctx.args = ["--older-than", "1", "--top-5"]
    await handlePruneCommand(ctx)

    const expectedIds = [
        "question_preview",
        "edit_preview",
        "bash_preview",
        "grep_preview",
        "glob_preview",
    ]
    assert.deepEqual(ctx.state.prune.batches[0].toolIds, expectedIds)
    assert.deepEqual([...ctx.state.prune.tools.keys()].sort(), [...expectedIds].sort())
    assert.ok(ctx.state.prune.explicitTools.has("question_preview"))
    assert.ok(ctx.state.prune.explicitTools.has("edit_preview"))
    assert.ok(!ctx.state.prune.tools.has("read_preview"))
    assert.ok(!ctx.state.prune.tools.has("tail_preview"))
    assert.ok(!ctx.state.prune.tools.has("bash_new"))
    assert.ok(!ctx.state.prune.tools.has("new_tool"))
    assert.equal(ctx.state.prune.batches[0].selector, "older-than 1, tools: *, top: 5")
    assert.equal(ctx.state.prune.batches[0].estTokens, 5 * FIXTURE_NET)
    assert.equal(ctx.state.prune.preview, null)
    const persistedCommit = await loadSessionState(ctx.sessionId, ctx.logger)
    assert.equal(persistedCommit?.prune.preview, null)
    assert.ok(!sent.join("\n").includes("No saved prune preview"))
    assert.ok(!sent.join("\n").includes("Prune preview does not match"))
})

test("index commit rejects explicit --tools that differ from the preview", async () => {
    const { ctx, sent } = makeCtx(["--older-than", "10", "--tools", "*"])
    addTool(ctx.state, "call_a", "bash", { turn: 1, tokenCount: 500 })
    ctx.args = ["--older-than", "10", "--tools", "*", "--dry-run"]
    await handlePruneCommand(ctx)
    ctx.args = ["--older-than", "10", "--tools", "bash", "--indexes", "1"]
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.explicitTools.size, 0)
    assert.equal(ctx.state.prune.batches.length, 0)
    assert.ok(sent.join("\n").includes("Prune preview does not match"))
})

test("--top-N composes with --tools (indexes apply after glob filtering)", async () => {
    const { ctx } = makeCtx(["--older-than", "10", "--tools", "serena_*", "--top-1"])
    addTool(ctx.state, "call_a", "bash", { turn: 1, tokenCount: 500 })
    addTool(ctx.state, "call_b", "serena_find_symbol", { turn: 2, tokenCount: 800 })
    addTool(ctx.state, "call_c", "serena_replace_symbol", { turn: 3, tokenCount: 600 })
    await previewThenCommit(ctx)
    assert.ok(ctx.state.prune.tools.has("call_b"))
    assert.ok(!ctx.state.prune.tools.has("call_c"))
    assert.ok(!ctx.state.prune.tools.has("call_a"))
    assert.ok(ctx.state.prune.explicitTools.has("call_b"))
    assert.equal(ctx.state.prune.batches[0].selector, "older-than 10, tools: serena_*, top: 1")
})
