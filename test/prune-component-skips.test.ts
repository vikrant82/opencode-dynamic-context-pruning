import assert from "node:assert/strict"
import test from "node:test"
import { buildState, addTool, buildPruneConfig, fakeClient, testLogger } from "./prune-helpers"
import {
    handlePruneCommand,
    parsePruneArgs,
    resolvePruneCandidates,
    resolveToolPruneWork,
    buildOrderedGroups,
} from "../lib/commands/prune"
import {
    prune,
    PRUNED_TOOL_OUTPUT_REPLACEMENT,
    PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
    PRUNED_QUESTION_INPUT_REPLACEMENT,
} from "../lib/messages/prune"
import { countTokens } from "../lib/token-utils"
import type { WithParts } from "../lib/state"

function fixture(flags: string[] = []) {
    const state = buildState(10)
    const messages: WithParts[] = [
        {
            info: {
                id: "old",
                sessionID: state.sessionId,
                role: "assistant",
                time: { created: 1 },
            },
            parts: [
                {
                    type: "tool",
                    callID: "worker",
                    tool: "task",
                    state: {
                        status: "completed",
                        input: { prompt: "brief" },
                        output: "finding",
                        time: { start: 1, end: 2 },
                    },
                },
                {
                    type: "tool",
                    callID: "ordinary",
                    tool: "webfetch",
                    state: {
                        status: "completed",
                        input: { command: "check" },
                        output: "answer",
                        time: { start: 1, end: 2 },
                    },
                },
            ],
        } as any,
    ]
    addTool(state, "worker", "task", { turn: 1, tokenCount: 900 })
    addTool(state, "ordinary", "webfetch", { turn: 1, tokenCount: 100 })
    const sent: string[] = []
    return {
        client: fakeClient(sent),
        state,
        config: buildPruneConfig(),
        logger: testLogger(),
        sessionId: state.sessionId!,
        messages,
        args: ["--older-than", "1", "--tools", "*", ...flags],
        workingDirectory: "/tmp",
        sent,
    }
}

test("skip booleans default false, repeat idempotently, and do not enable whole arguments", () => {
    const plain = parsePruneArgs(["--older-than", "1"])
    assert.deepEqual(
        [
            plain.skipToolOutputs,
            plain.skipSubagents,
            plain.skipSubagentsInputs,
            plain.skipSubagentsOutputs,
        ],
        [false, false, false, false],
    )
    const parsed = parsePruneArgs([
        "--older-than",
        "1",
        "--tools",
        "task,bash",
        "--top-3",
        "--dry-run",
        "--skip-tool-outputs",
        "--skip-tool-outputs",
        "--skip-subagents",
        "--skip-subagents",
        "--skip-subagents-inputs",
        "--skip-subagents-inputs",
        "--skip-subagents-outputs",
        "--skip-subagents-outputs",
    ])
    assert.equal(parsed.error, undefined)
    assert.deepEqual(
        [
            parsed.skipToolOutputs,
            parsed.skipSubagents,
            parsed.skipSubagentsInputs,
            parsed.skipSubagentsOutputs,
        ],
        [true, true, true, true],
    )
    assert.equal(parsed.toolArguments, false)
    assert.deepEqual(parsed.toolGlobs, ["task", "bash"])
    assert.equal(parsed.topN, 3)
    assert.equal(parsed.dryRun, true)
})

test("positive tool-output option remains unknown and every error returns boolean defaults", () => {
    const parsed = parsePruneArgs(["--older-than", "1", "--tool-outputs"])
    assert.equal(parsed.error, "Unknown option: --tool-outputs")
    assert.deepEqual(
        [
            parsed.skipToolOutputs,
            parsed.skipSubagents,
            parsed.skipSubagentsInputs,
            parsed.skipSubagentsOutputs,
        ],
        [false, false, false, false],
    )
})

// Literal contract matrix: newly removed [task default, task arguments, ordinary default].
const matrix: [string[], boolean, boolean, boolean][] = [
    [[], true, true, true],
    [["--skip-tool-outputs"], false, true, false],
    [["--skip-subagents"], false, false, true],
    [["--skip-subagents-inputs"], true, false, true],
    [["--skip-subagents-outputs"], false, true, true],
    [["--skip-tool-outputs", "--skip-subagents"], false, false, false],
    [["--skip-tool-outputs", "--skip-subagents-inputs"], false, false, false],
    [["--skip-tool-outputs", "--skip-subagents-outputs"], false, true, false],
    [["--skip-subagents", "--skip-subagents-inputs"], false, false, true],
    [["--skip-subagents", "--skip-subagents-outputs"], false, false, true],
    [["--skip-subagents-inputs", "--skip-subagents-outputs"], false, false, true],
    [["--skip-tool-outputs", "--skip-subagents", "--skip-subagents-inputs"], false, false, false],
    [["--skip-tool-outputs", "--skip-subagents", "--skip-subagents-outputs"], false, false, false],
    [
        ["--skip-tool-outputs", "--skip-subagents-inputs", "--skip-subagents-outputs"],
        false,
        false,
        false,
    ],
    [
        ["--skip-subagents", "--skip-subagents-inputs", "--skip-subagents-outputs"],
        false,
        false,
        true,
    ],
    [
        [
            "--skip-tool-outputs",
            "--skip-subagents",
            "--skip-subagents-inputs",
            "--skip-subagents-outputs",
        ],
        false,
        false,
        false,
    ],
]

for (const [flags, taskDefault, taskArguments, ordinaryDefault] of matrix) {
    test(`completed-call exclusions union with whole arguments: ${flags.join(" ") || "explicit both"}`, async () => {
        const ctx = fixture(["--tool-arguments", ...flags])
        const source = structuredClone(ctx.messages)
        await handlePruneCommand(ctx)
        assert.equal(ctx.state.prune.tools.has("worker"), taskDefault)
        assert.equal(ctx.state.prune.toolArguments.has("worker"), taskArguments)
        assert.equal(ctx.state.prune.tools.has("ordinary"), ordinaryDefault)
        assert.equal(ctx.state.prune.toolArguments.has("ordinary"), true)
        assert.equal(ctx.state.prune.explicitTools.has("worker"), taskDefault)
        assert.equal(ctx.state.prune.explicitToolArguments.has("worker"), taskArguments)
        const outbound = structuredClone(ctx.messages)
        prune(ctx.state, ctx.logger, ctx.config, outbound)
        const [taskPart, ordinaryPart] = outbound[0].parts as any[]
        assert.deepEqual(taskPart.state.input, taskArguments ? {} : { prompt: "brief" })
        assert.equal(
            taskPart.state.output,
            taskDefault ? PRUNED_TOOL_OUTPUT_REPLACEMENT : "finding",
        )
        assert.deepEqual(ordinaryPart.state.input, {})
        assert.equal(
            ordinaryPart.state.output,
            ordinaryDefault ? PRUNED_TOOL_OUTPUT_REPLACEMENT : "answer",
        )
        assert.deepEqual(ctx.messages, source)
    })
}

for (const [flags, defaultIds] of [
    [["--skip-tool-outputs"], []],
    [["--skip-subagents"], ["ordinary"]],
    [["--skip-subagents-inputs"], ["worker", "ordinary"]],
    [["--skip-subagents-outputs"], ["ordinary"]],
] as [string[], string[]][]) {
    test(`without argument opt-in skips never authorize input removal: ${flags.join(" ")}`, async () => {
        const ctx = fixture(flags)
        await handlePruneCommand(ctx)
        assert.deepEqual([...ctx.state.prune.tools.keys()], defaultIds)
        assert.deepEqual([...ctx.state.prune.toolArguments.keys()], [])
        const outbound = structuredClone(ctx.messages)
        prune(ctx.state, ctx.logger, ctx.config, outbound)
        assert.deepEqual((outbound[0].parts[0] as any).state.input, { prompt: "brief" })
        assert.deepEqual((outbound[0].parts[1] as any).state.input, { command: "check" })
    })
}

for (const flag of ["--skip-subagents-inputs", "--skip-subagents-outputs", "--skip-subagents"]) {
    test(`errored task default scrubs are suppressed by ${flag}`, async () => {
        const ctx = fixture([flag])
        const part = ctx.messages[0].parts[0] as any
        part.state = {
            status: "error",
            input: { prompt: "brief", timeout: 1 },
            error: "failed",
            time: { start: 1, end: 2 },
        }
        ctx.state.toolParameters.get("worker")!.status = "error"
        const source = structuredClone(ctx.messages)
        await handlePruneCommand(ctx)
        assert.equal(ctx.state.prune.tools.has("worker"), false)
        assert.equal(ctx.state.prune.toolArguments.has("worker"), false)
        const outbound = structuredClone(ctx.messages)
        prune(ctx.state, ctx.logger, ctx.config, outbound)
        assert.deepEqual(outbound[0].parts[0], source[0].parts[0])
        assert.deepEqual(ctx.messages, source)
    })
}

test("errored task arguments-only removal retains error text and owns no default scrub", async () => {
    const ctx = fixture(["--tool-arguments", "--skip-tool-outputs"])
    const part = ctx.messages[0].parts[0] as any
    part.state = {
        status: "error",
        input: { prompt: "brief", timeout: 1 },
        error: "failed",
        time: { start: 1, end: 2 },
    }
    ctx.state.toolParameters.get("worker")!.status = "error"
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.batches[0].toolIds, [])
    assert.deepEqual(ctx.state.prune.batches[0].argumentToolIds, ["worker", "ordinary"])
    assert.equal(ctx.state.prune.batches[0].defaultEstTokens, 0)
    const outbound = structuredClone(ctx.messages)
    prune(ctx.state, ctx.logger, ctx.config, outbound)
    assert.deepEqual((outbound[0].parts[0] as any).state.input, {})
    assert.equal((outbound[0].parts[0] as any).state.error, "failed")
    assert.deepEqual(part.state.input, { prompt: "brief", timeout: 1 })
})

test("global output skip suppresses question and ordinary error legacy input scrubs", async () => {
    const ctx = fixture(["--skip-tool-outputs"])
    const question = ctx.messages[0].parts[0] as any
    question.tool = "question"
    question.state.input = { questions: ["keep question"] }
    ctx.state.toolParameters.get("worker")!.tool = "question"
    const failed = ctx.messages[0].parts[1] as any
    failed.state = {
        status: "error",
        input: { command: "check", timeout: 1 },
        error: "retained error",
        time: { start: 1, end: 2 },
    }
    ctx.state.toolParameters.get("ordinary")!.status = "error"
    const source = structuredClone(ctx.messages)
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.batches, [])
    assert.equal(ctx.state.stats.totalPruneTokens, 0)
    const outbound = structuredClone(ctx.messages)
    prune(ctx.state, ctx.logger, ctx.config, outbound)
    assert.deepEqual(outbound, source)
    ctx.args = ["--older-than", "1", "--tools", "*"]
    await handlePruneCommand(ctx)
    const defaults = structuredClone(ctx.messages)
    prune(ctx.state, ctx.logger, ctx.config, defaults)
    assert.equal(
        (defaults[0].parts[0] as any).state.input.questions,
        PRUNED_QUESTION_INPUT_REPLACEMENT,
    )
    assert.deepEqual((defaults[0].parts[1] as any).state.input, {
        command: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
        timeout: 1,
    })
    assert.equal((defaults[0].parts[1] as any).state.error, "retained error")
    assert.deepEqual(ctx.messages, source)
})

test("skips preserve existing marks and never acquire ownership of an older removal", async () => {
    const ctx = fixture(["--tool-arguments", "--skip-subagents", "--skip-tool-outputs"])
    ctx.state.prune.tools.set("worker", 7)
    ctx.state.prune.toolArguments.set("worker", 3)
    ctx.state.prune.explicitTools.add("worker")
    ctx.state.prune.explicitToolArguments.add("worker")
    ctx.state.stats.totalPruneTokens = 10
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.get("worker"), 7)
    assert.equal(ctx.state.prune.toolArguments.get("worker"), 3)
    assert.deepEqual(ctx.state.prune.batches[0].toolIds, [])
    assert.deepEqual(ctx.state.prune.batches[0].argumentToolIds, ["ordinary"])
    const outbound = structuredClone(ctx.messages)
    prune(ctx.state, ctx.logger, ctx.config, outbound)
    assert.deepEqual((outbound[0].parts[0] as any).state.input, {})
    assert.equal((outbound[0].parts[0] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
})

test("exclusions remove whole groups before ranking without changing remaining cache weights", () => {
    const ctx = fixture(["--skip-subagents"])
    addTool(ctx.state, "third", "read", { turn: 1, tokenCount: 50 })
    ctx.messages[0].parts.push({
        ...structuredClone(ctx.messages[0].parts[1] as any),
        callID: "third",
        tool: "read",
    })
    const source = structuredClone(ctx.messages)
    const resolution = resolvePruneCandidates(ctx.state, ctx.config, ctx.messages, {
        olderThan: 1,
        skipSubagents: true,
    })
    assert.deepEqual([...resolution.excludedToolIds!], ["worker"])
    const work = resolveToolPruneWork(
        ctx.state,
        ctx.messages,
        resolution.candidates,
        false,
        false,
        { skipSubagents: true },
    )
    assert.deepEqual(buildOrderedGroups(work), [
        { tool: "webfetch", count: 1, tokens: 100, ids: ["ordinary"] },
        { tool: "read", count: 1, tokens: 50, ids: ["third"] },
    ])
    assert.deepEqual(ctx.messages, source)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.deepEqual(ctx.state.prune.batches, [])
})

test("arguments-only accounting excludes all retained outputs and skipped task payloads", async () => {
    const ctx = fixture(["--tool-arguments", "--skip-tool-outputs", "--skip-subagents"])
    const expected = countTokens('{"command":"check"} answer') - countTokens("{} answer")
    await handlePruneCommand(ctx)
    assert.deepEqual(ctx.state.prune.batches[0].toolIds, [])
    assert.deepEqual(ctx.state.prune.batches[0].argumentToolIds, ["ordinary"])
    assert.equal(ctx.state.prune.batches[0].defaultEstTokens, 0)
    assert.equal(ctx.state.prune.batches[0].argumentEstTokens, expected)
    assert.equal(ctx.state.prune.batches[0].estTokens, expected)
    assert.equal(ctx.state.stats.totalPruneTokens, expected)
    assert.equal(ctx.state.stats.toolDefaultPruneTokens, 0)
    assert.equal(ctx.state.stats.toolArgumentPruneTokens, expected)
    assert.match(ctx.sent.at(-1)!, /Pruned 1 tool\(s\)/)
})

test("outputs disabled and arguments off create no tool batch or counter charges", async () => {
    const ctx = fixture(["--skip-tool-outputs"])
    const before = structuredClone(ctx.state.stats)
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.toolArguments.size, 0)
    assert.deepEqual(ctx.state.prune.batches, [])
    assert.deepEqual(ctx.state.stats, before)
})

test("empty arguments with already replaced outputs are semantic no-ops, not excluded work", async () => {
    const ctx = fixture(["--tool-arguments", "--skip-tool-outputs"])
    for (const part of ctx.messages[0].parts as any[]) {
        part.state.input = {}
        part.state.output = PRUNED_TOOL_OUTPUT_REPLACEMENT
    }
    const resolution = resolvePruneCandidates(ctx.state, ctx.config, ctx.messages, {
        olderThan: 1,
        toolArguments: true,
        skipToolOutputs: true,
    })
    assert.deepEqual(resolution.candidates, [])
    assert.equal(resolution.excludedToolIds, undefined)
    await handlePruneCommand(ctx)
    assert.equal(ctx.state.prune.tools.size, 0)
    assert.equal(ctx.state.prune.toolArguments.size, 0)
    assert.deepEqual(ctx.state.prune.batches, [])
    assert.equal(ctx.state.stats.totalPruneTokens, 0)
})

test("task preservation covers resumptions but does not infer peer tools from inputs", async () => {
    const ctx = fixture(["--tool-arguments", "--skip-subagents"])
    ;(ctx.messages[0].parts[0] as any).state.input = { prompt: "brief", task_id: "resume-worker" }
    ;(ctx.messages[0].parts[1] as any).tool = "peer_tools"
    ;(ctx.messages[0].parts[1] as any).state.input = { prompt: "brief", task_id: "peer" }
    ctx.state.toolParameters.get("ordinary")!.tool = "peer_tools"
    await handlePruneCommand(ctx)
    assert.deepEqual([...ctx.state.prune.tools.keys()], ["ordinary"])
    assert.deepEqual([...ctx.state.prune.toolArguments.keys()], ["ordinary"])
    const outbound = structuredClone(ctx.messages)
    prune(ctx.state, ctx.logger, ctx.config, outbound)
    assert.deepEqual((outbound[0].parts[0] as any).state.input, {
        prompt: "brief",
        task_id: "resume-worker",
    })
    assert.equal((outbound[0].parts[0] as any).state.output, "finding")
    assert.deepEqual((outbound[0].parts[1] as any).state.input, {})
    assert.equal((outbound[0].parts[1] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
})
