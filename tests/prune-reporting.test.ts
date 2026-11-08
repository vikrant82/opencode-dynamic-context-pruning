import "./prune-env"
import assert from "node:assert/strict"
import test from "node:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
    addTool,
    buildPruneConfig,
    buildState,
    fakeClient,
    testLogger,
    toolMessage,
} from "./prune-helpers"
import { countTokens } from "../lib/token-utils"
import { handlePruneCommand, handleUnpruneCommand } from "../lib/commands/prune"
import { handleSweepCommand } from "../lib/commands/sweep"
import { buildStatsReport, formatStatsMessage } from "../lib/commands/stats"
import {
    analyzeContextTokens,
    analyzeRawSystemPrompt,
    formatContextMessage,
    groupToolSchemas,
} from "../lib/commands/context"
import { deduplicate } from "../lib/strategies/deduplication"
import { purgeErrors } from "../lib/strategies/purge-errors"
import { staleTools } from "../lib/strategies/stale-tools"
import { createAgentPruneTool } from "../lib/agent-prune"
import { SessionStateStore, type WithParts } from "../lib/state"
import { saveSessionState, loadAllSessionStats } from "../lib/state/persistence"
import { prune, PRUNED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/prune"
import { resetOnCompaction, takeUnnotifiedPrunedToolIds } from "../lib/state/utils"
import { sendUnifiedNotification } from "../lib/ui/notification"
import { getSessionStatsSnapshot } from "../lib/ui/utils"
import { applyCompressionState } from "../lib/compress/state"
import { handleDecompressCommand } from "../lib/commands/decompress"
import { handleRecompressCommand } from "../lib/commands/recompress"
import { estimateToolPruneDelta } from "../lib/messages/tool-pruning"

function fixture(input: unknown = { giant: "retained ".repeat(1000) }, output = "small") {
    const state = buildState(20)
    const config = buildPruneConfig()
    const logger = testLogger()
    const sent: string[] = []
    const source = toolMessage("old", "read", output)
    ;(source.info as any).sessionID = state.sessionId
    ;(source.parts[0] as any).state.input = input
    source.parts.unshift({ type: "step-start" } as any)
    addTool(state, "old", "read", { turn: 1, tokenCount: 99999, parameters: input })
    state.toolIdList = ["old"]
    const messages: WithParts[] = [
        {
            info: {
                id: "user",
                sessionID: state.sessionId,
                role: "user",
                agent: "build",
                model: { providerID: "test", modelID: "test" },
                time: { created: 1 },
            },
            parts: [{ type: "text", text: "start" }],
        } as any,
        source,
        {
            info: {
                id: "current",
                sessionID: state.sessionId,
                role: "assistant",
                time: { created: 2 },
            },
            parts: [{ type: "step-start" }],
        } as any,
    ]
    const ctx = {
        client: fakeClient(sent),
        state,
        config,
        logger,
        sessionId: state.sessionId!,
        messages,
        args: ["--older-than", "1"],
        workingDirectory: "/tmp",
    }
    const expected =
        countTokens(JSON.stringify(input) + " " + output) -
        countTokens(JSON.stringify(input) + " " + PRUNED_TOOL_OUTPUT_REPLACEMENT)
    return { ctx, sent, source, expected }
}

test("manual, agent and sweep agree on net output-only estimates without retained-input inflation", async () => {
    const manual = fixture()
    const swept = fixture()
    const agent = fixture()
    await handlePruneCommand(manual.ctx)
    await handleSweepCommand({ ...swept.ctx, args: [] })
    agent.ctx.config.prune.enabled = true
    const store = new SessionStateStore()
    const tool = createAgentPruneTool({
        ...agent.ctx,
        stateStore: store,
        hostPermissions: { global: { dcp_prune: "ask" }, agents: {} },
        client: {
            session: {
                messages: async () => ({ data: structuredClone(agent.ctx.messages) }),
                get: async () => ({ data: {} }),
            },
        },
    })
    await tool.execute(
        { args: "" },
        {
            sessionID: agent.ctx.sessionId,
            messageID: "current",
            agent: "build",
            directory: "/tmp",
            worktree: "/tmp",
            abort: new AbortController().signal,
            metadata() {},
            ask: async () => {},
        },
    )
    assert.ok(manual.expected < 0)
    assert.equal(manual.ctx.state.stats.totalPruneTokens, manual.expected)
    assert.equal(swept.ctx.state.stats.totalPruneTokens, manual.expected)
    assert.equal(store.get(agent.ctx.sessionId).stats.totalPruneTokens, manual.expected)
    assert.equal(swept.ctx.state.prune.toolArguments.size, 0)
    assert.doesNotMatch(manual.sent.join("\n"), /additional arguments|argument contribution/)
    assert.match(swept.sent.join("\n"), /Estimated net tool-payload reduction/)
})

test("arguments-only reports charge the actual remaining delta and omit skipped task counts", async () => {
    const f = fixture({ prompt: "ordinary brief" }, "ordinary finding")
    const worker = toolMessage("worker", "task", "finding ".repeat(1000))
    worker.info.sessionID = f.ctx.sessionId
    ;(worker.parts[0] as any).state.input = { prompt: "brief" }
    addTool(f.ctx.state, "worker", "task", { turn: 1, tokenCount: 999999 })
    f.source.parts.push(worker.parts[0])
    const source = structuredClone(f.ctx.messages)
    const expected = estimateToolPruneDelta(
        f.source.parts[1] as any,
        {
            defaultPruned: false,
            argumentsPruned: false,
            explicitDefault: false,
            explicitArguments: false,
        },
        {
            defaultPruned: false,
            argumentsPruned: true,
            explicitDefault: false,
            explicitArguments: true,
        },
    )
    assert.equal(expected.defaultTokens, 0)
    f.ctx.args = [
        "--older-than",
        "1",
        "--tools",
        "*",
        "--tool-arguments",
        "--skip-tool-outputs",
        "--skip-subagents",
        "--dry-run",
    ]
    await handlePruneCommand(f.ctx)
    assert.match(f.sent.at(-1)!, /Eligible: 1 tool\(s\)/)
    assert.match(
        f.sent.at(-1)!,
        new RegExp(`Estimated savings: ~${expected.totalTokens.toLocaleString()} tokens`),
    )
    assert.doesNotMatch(f.sent.at(-1)!, /task +×/)
    f.ctx.args = f.ctx.args.filter((arg) => arg !== "--dry-run")
    await handlePruneCommand(f.ctx)
    assert.match(f.sent.at(-1)!, /Pruned 1 tool\(s\)/)
    assert.match(
        f.sent.at(-1)!,
        new RegExp(
            `Default reduction: 0; additional arguments: ${expected.argumentTokens.toLocaleString()} tokens`,
        ),
    )
    assert.equal(f.ctx.state.prune.batches[0].defaultEstTokens, 0)
    assert.equal(f.ctx.state.prune.batches[0].argumentEstTokens, expected.argumentTokens)
    assert.equal(f.ctx.state.stats.totalPruneTokens, expected.totalTokens)
    assert.equal((await buildStatsReport(f.ctx.state, f.ctx.logger)).sessionTools, 1)
    const total = f.ctx.state.stats.totalPruneTokens
    await handlePruneCommand(f.ctx)
    assert.equal(f.ctx.state.prune.batches.length, 1)
    assert.equal(f.ctx.state.stats.totalPruneTokens, total)
    assert.match(f.sent.at(-1)!, /Nothing to prune/)
    assert.deepEqual(f.ctx.messages, source)
})

test("deduplication keeps its latest-ID selection while accounting only changed output", () => {
    const f = fixture()
    f.ctx.config.strategies.deduplication.enabled = true
    addTool(f.ctx.state, "latest", "read", {
        turn: 2,
        parameters: { giant: "retained ".repeat(1000) },
    })
    f.ctx.state.toolIdList.push("latest")
    deduplicate(f.ctx.state, f.ctx.logger, f.ctx.config, f.ctx.messages)
    assert.deepEqual([...f.ctx.state.prune.tools], [["old", f.expected]])
    assert.equal(f.ctx.state.stats.totalPruneTokens, f.expected)
    assert.equal(f.ctx.state.prune.toolArguments.size, 0)
    deduplicate(f.ctx.state, f.ctx.logger, f.ctx.config, f.ctx.messages)
    assert.equal(f.ctx.state.stats.totalPruneTokens, f.expected)
})

test("stale strategy preserves threshold/status/protection and zero-effect marks", () => {
    const f = fixture()
    f.ctx.config.strategies.staleTools = { enabled: true, turns: 3, protectedTools: ["skill"] }
    const extra = [
        ["boundary", "bash", "completed", 17],
        ["fresh", "bash", "completed", 18],
        ["protected", "skill", "completed", 1],
        ["running", "bash", "running", 1],
        ["failed", "bash", "error", 1],
        ["self", "dcp_prune", "completed", 1],
        ["edit", "edit", "completed", 1],
    ] as const
    for (const [id, tool, status, turn] of extra) {
        addTool(f.ctx.state, id, tool, { turn, status })
        f.ctx.state.toolIdList.push(id)
        f.ctx.messages.push(toolMessage(id, tool, "small", status))
    }
    staleTools(f.ctx.state, f.ctx.logger, f.ctx.config, f.ctx.messages)
    assert.deepEqual([...f.ctx.state.prune.tools.keys()], ["old", "boundary", "edit"])
    assert.equal(f.ctx.state.prune.tools.get("edit"), 0)
    assert.equal(f.ctx.state.prune.netToolIds.has("edit"), true)
    assert.equal(f.ctx.state.prune.toolArguments.size, 0)
    const outbound = structuredClone(f.ctx.messages)
    prune(f.ctx.state, f.ctx.logger, f.ctx.config, outbound)
    assert.equal((outbound.at(-1)!.parts[0] as any).state.output, "small")
})

test("purge errors estimates only string scrubs and retains error/nested inputs", () => {
    const input = { text: "failure-input ".repeat(50), count: 42, nested: [false, "keep"] }
    const f = fixture(input)
    const part = f.source.parts[1] as any
    part.state = { status: "error", input, error: "retained error ".repeat(100) }
    f.ctx.state.toolParameters.get("old")!.status = "error"
    f.ctx.config.strategies.purgeErrors = { enabled: true, turns: 3, protectedTools: [] }
    const replacement = { ...input, text: "[input removed due to failed tool call]" }
    const expected =
        countTokens(JSON.stringify(input) + " " + part.state.error) -
        countTokens(JSON.stringify(replacement) + " " + part.state.error)
    purgeErrors(f.ctx.state, f.ctx.logger, f.ctx.config, f.ctx.messages)
    assert.equal(f.ctx.state.stats.totalPruneTokens, expected)
    const outbound = structuredClone(f.ctx.messages)
    prune(f.ctx.state, f.ctx.logger, f.ctx.config, outbound)
    assert.deepEqual((outbound[1].parts[1] as any).state.input, replacement)
    assert.equal((outbound[1].parts[1] as any).state.error, part.state.error)
    assert.deepEqual(part.state.input, input)
})

test("sweep preserves running no-op marks without charging cache or removing arguments", async () => {
    const f = fixture()
    ;(f.source.parts[1] as any).state.status = "running"
    f.ctx.state.toolParameters.get("old")!.status = "running"
    await handleSweepCommand({ ...f.ctx, args: [] })
    assert.deepEqual([...f.ctx.state.prune.tools], [["old", 0]])
    assert.equal(f.ctx.state.stats.totalPruneTokens, 0)
    assert.equal(f.ctx.state.prune.toolArguments.size, 0)
})

test("pending strategy deltas are not counted again by sweep or notification headers", async () => {
    const f = fixture()
    f.ctx.config.strategies.staleTools.enabled = true
    staleTools(f.ctx.state, f.ctx.logger, f.ctx.config, f.ctx.messages)
    const notificationIds = takeUnnotifiedPrunedToolIds(
        f.ctx.state,
        prune(f.ctx.state, f.ctx.logger, f.ctx.config, structuredClone(f.ctx.messages)),
    )
    f.ctx.config.pruneNotification = "minimal"
    await sendUnifiedNotification(
        f.ctx.client,
        f.ctx.logger,
        f.ctx.config,
        f.ctx.state,
        f.ctx.sessionId,
        notificationIds,
        f.ctx.state.toolParameters,
        undefined,
        {},
        "/tmp",
    )
    assert.match(f.sent.at(-1)!, new RegExp(`~${f.expected} tokens estimated reduction total`))
    assert.equal(getSessionStatsSnapshot(f.ctx.state).netTokensSaved, f.expected)
    assert.deepEqual(takeUnnotifiedPrunedToolIds(f.ctx.state, ["old"]), [])
    addTool(f.ctx.state, "new", "bash", { turn: 1 })
    f.ctx.messages.push(toolMessage("new", "bash", "small"))
    const next = countTokens("{} small") - countTokens("{} " + PRUNED_TOOL_OUTPUT_REPLACEMENT)
    await handleSweepCommand({ ...f.ctx, args: [] })
    assert.equal(f.ctx.state.stats.totalPruneTokens, f.expected + next)
    assert.equal(f.ctx.state.stats.pruneTokenCounter, 0)
    assert.equal(f.ctx.state.prune.pendingToolTokens, 0)
})

test("compression, decompress and recompress preserve pending signed tool contributions", async () => {
    const f = fixture()
    f.ctx.config.strategies.staleTools.enabled = true
    staleTools(f.ctx.state, f.ctx.logger, f.ctx.config, f.ctx.messages)
    const selection = {
        messageIds: ["current"],
        toolIds: [],
        messageTokenById: new Map([["current", 30]]),
    }
    applyCompressionState(
        f.ctx.state,
        {
            mode: "range",
            runId: 1,
            summaryTokens: 4,
            topic: "topic",
            batchTopic: "topic",
            startId: "current",
            endId: "current",
            compressMessageId: "current",
        },
        selection as any,
        "current",
        1,
        "summary",
        [],
    )
    assert.equal(f.ctx.state.stats.totalPruneTokens, f.expected + 30)
    assert.equal(f.ctx.state.stats.pruneTokenCounter, 0)
    assert.equal(f.ctx.state.prune.pendingToolTokens, 0)
    await handleDecompressCommand({ ...f.ctx, args: ["1"] })
    assert.equal(f.ctx.state.stats.totalPruneTokens, f.expected)
    assert.equal(f.ctx.state.stats.pruneTokenCounter, 0)
    await handleRecompressCommand({ ...f.ctx, args: ["1"] })
    assert.equal(f.ctx.state.stats.totalPruneTokens, f.expected + 30)
    assert.equal(f.ctx.state.stats.pruneTokenCounter, 0)
    assert.equal(f.ctx.state.stats.toolDefaultPruneTokens, f.expected)
})

test("stats and context report argument upgrades once, retain signed totals and label legacy history", async () => {
    const f = fixture({ nested: [false, "argument ".repeat(20)] })
    f.ctx.state.stats.totalPruneTokens = 100
    f.ctx.state.stats.hasLegacyEstimates = true
    await handlePruneCommand(f.ctx)
    f.ctx.args.push("--tool-arguments")
    await handlePruneCommand(f.ctx)
    const argument =
        countTokens(
            JSON.stringify({ nested: [false, "argument ".repeat(20)] }) +
                " " +
                PRUNED_TOOL_OUTPUT_REPLACEMENT,
        ) - countTokens("{} " + PRUNED_TOOL_OUTPUT_REPLACEMENT)
    const report = await buildStatsReport(f.ctx.state, f.ctx.logger)
    assert.equal(report.sessionTools, 1)
    assert.equal(report.sessionTokens, 100 + f.expected + argument)
    const stats = formatStatsMessage(
        report.sessionTokens,
        report.sessionSummaryTokens,
        report.sessionTools,
        report.sessionMessages,
        report.sessionDurationMs,
        report.allTime,
        report.toolAccounting,
    )
    assert.match(
        stats,
        new RegExp(`Explicit argument contribution: ~${argument} tokens \\(included in total\\)`),
    )
    assert.match(stats, /legacy\/unverified/)
    const context = analyzeContextTokens(f.ctx.state, f.ctx.messages)
    assert.equal(context.prunedToolCount, 1)
    assert.match(formatContextMessage(context), /not measured prompt or billing savings/)
    assert.doesNotMatch(formatContextMessage(context), /Without DCP/)
    await handleUnpruneCommand({ ...f.ctx, args: [] })
    const restored = analyzeContextTokens(f.ctx.state, f.ctx.messages)
    assert.equal(
        restored.tools,
        countTokens(JSON.stringify({ nested: [false, "argument ".repeat(20)] })) +
            countTokens(PRUNED_TOOL_OUTPUT_REPLACEMENT),
    )
    assert.doesNotMatch(formatContextMessage(restored), /argument contribution/)
})

test("all-time records retain legacy totals and union signed default/argument ownership", async () => {
    const logger = testLogger()
    const before = await loadAllSessionStats(logger)
    const state = buildState(20)
    state.prune.tools.set("both", -7)
    state.prune.netToolIds.add("both")
    state.prune.toolArguments.set("both", 0)
    state.prune.toolArguments.set("argument-only", 12)
    state.stats.toolDefaultPruneTokens = -7
    state.stats.toolArgumentPruneTokens = 12
    state.stats.totalPruneTokens = 5
    await saveSessionState(state, logger)
    const directory = join(process.env.XDG_DATA_HOME!, "opencode", "storage", "plugin", "dcp")
    await writeFile(
        join(directory, "legacy-reporting.json"),
        JSON.stringify({
            prune: { tools: { legacy: 99 }, messages: { byMessageId: {} } },
            stats: { totalPruneTokens: 99, pruneTokenCounter: 0 },
        }),
    )
    const result = await loadAllSessionStats(logger)
    assert.equal(result.totalTokens - before.totalTokens, 104)
    assert.equal(result.totalTools - before.totalTools, 3)
    assert.equal(result.toolDefaultPruneTokens - before.toolDefaultPruneTokens, -7)
    assert.equal(result.toolArgumentPruneTokens - before.toolArgumentPruneTokens, 12)
    assert.equal(result.hasArgumentPrunes, true)
    assert.equal(result.hasLegacyEstimates, true)
    await saveSessionState(state, logger)
    assert.deepEqual(await loadAllSessionStats(logger), result)
})

test("zero-net explicit activity is visible without inventing an argument contribution", async () => {
    const f = fixture(null)
    f.ctx.state.prune.tools.set("old", 55)
    f.ctx.state.stats.totalPruneTokens = 55
    f.ctx.args.push("--tool-arguments")
    await handlePruneCommand(f.ctx)
    const report = await buildStatsReport(f.ctx.state, f.ctx.logger)
    assert.equal(report.toolAccounting.argumentTokens, 0)
    assert.equal(report.toolAccounting.hasArguments, true)
    assert.equal(report.toolAccounting.hasLegacyEstimates, true)
    assert.match(
        formatContextMessage(analyzeContextTokens(f.ctx.state, f.ctx.messages)),
        /Explicit argument contribution: ~0 tokens/,
    )
})

test("all-time aggregation retains zero-total operations with signed component offsets", async () => {
    const logger = testLogger()
    const before = await loadAllSessionStats(logger)
    const state = buildState(20)
    state.prune.tools.set("offset", -7)
    state.prune.netToolIds.add("offset")
    state.prune.toolArguments.set("offset", 7)
    state.stats.toolDefaultPruneTokens = -7
    state.stats.toolArgumentPruneTokens = 7
    await saveSessionState(state, logger)
    const after = await loadAllSessionStats(logger)
    assert.equal(after.totalTokens, before.totalTokens)
    assert.equal(after.totalTools - before.totalTools, 1)
    assert.equal(after.sessionCount - before.sessionCount, 1)
    assert.equal(after.toolDefaultPruneTokens - before.toolDefaultPruneTokens, -7)
    assert.equal(after.toolArgumentPruneTokens - before.toolArgumentPruneTokens, 7)
})

test("slash prune settles a pending non-tool residual once before flushing", async () => {
    const f = fixture()
    assert.equal(f.expected, -14)
    f.ctx.state.stats.totalPruneTokens = 100
    f.ctx.state.stats.pruneTokenCounter = 60
    await handlePruneCommand(f.ctx)
    assert.equal(f.ctx.state.stats.totalPruneTokens, 146)
    assert.equal(f.ctx.state.stats.toolDefaultPruneTokens, -14)
    assert.equal(f.ctx.state.stats.pruneTokenCounter, 0)
    assert.equal(f.ctx.state.prune.pendingToolTokens, 0)
})

test("slash settlement excludes already credited pending tool deltas", async () => {
    const f = fixture()
    f.ctx.config.strategies.staleTools.enabled = true
    staleTools(f.ctx.state, f.ctx.logger, f.ctx.config, f.ctx.messages)
    assert.equal(f.ctx.state.prune.pendingToolTokens, -14)
    f.ctx.state.stats.totalPruneTokens = 100
    f.ctx.state.stats.pruneTokenCounter += 60
    addTool(f.ctx.state, "new", "bash", { turn: 1 })
    f.ctx.messages.push(toolMessage("new", "bash", "small"))
    await handlePruneCommand(f.ctx)
    assert.equal(f.ctx.state.stats.totalPruneTokens, 146)
    assert.equal(f.ctx.state.stats.toolDefaultPruneTokens, -28)
    assert.equal(f.ctx.state.stats.pruneTokenCounter, 0)
    assert.equal(f.ctx.state.prune.pendingToolTokens, 0)
})

test("compacted zero-net history retains signed component totals in global statistics", async () => {
    const logger = testLogger()
    const before = await loadAllSessionStats(logger)
    const state = buildState(20)
    state.prune.tools.set("offset", -14)
    state.prune.netToolIds.add("offset")
    state.prune.toolArguments.set("offset", 14)
    state.stats.toolDefaultPruneTokens = -14
    state.stats.toolArgumentPruneTokens = 14
    resetOnCompaction(state)
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.prune.toolArguments.size, 0)
    await saveSessionState(state, logger)
    const after = await loadAllSessionStats(logger)
    assert.equal(after.totalTokens, before.totalTokens)
    assert.equal(after.sessionCount - before.sessionCount, 1)
    assert.equal(after.totalTools, before.totalTools)
    assert.equal(after.toolDefaultPruneTokens - before.toolDefaultPruneTokens, -14)
    assert.equal(after.toolArgumentPruneTokens - before.toolArgumentPruneTokens, 14)
    assert.equal(after.hasArgumentPrunes, true)
})

test("stats and context track peer_message prunes and unprunes", async () => {
    const state = buildState(10)
    const config = buildPruneConfig()
    const logger = testLogger()
    const sent: string[] = []
    const peerHeader = "[Peer message · pair pair_stats · from agy:1 · deadline unbounded]"
    const peerBody = "Detailed verification report body ".repeat(40)
    const messages: WithParts[] = [
        {
            info: {
                id: "u1",
                sessionID: state.sessionId,
                role: "user",
                agent: "build",
                model: { providerID: "test", modelID: "test" },
                time: { created: 1 },
            },
            parts: [{ type: "text", text: "start" }],
        } as any,
        {
            info: {
                id: "peer_u1",
                sessionID: state.sessionId,
                role: "user",
                agent: "build",
                model: { providerID: "test", modelID: "test" },
                time: { created: 2 },
            },
            parts: [
                { id: "peer_p1", type: "text", text: "ignored", ignored: true, synthetic: false },
                { id: "peer_p1_env", type: "text", text: `${peerHeader}\n${peerBody}`, synthetic: true },
            ],
        } as any,
        {
            info: {
                id: "a1",
                sessionID: state.sessionId,
                role: "assistant",
                time: { created: 3 },
            },
            parts: [{ type: "step-start" }, { type: "text", text: "ack" }],
        } as any,
        {
            info: {
                id: "u2",
                sessionID: state.sessionId,
                role: "user",
                agent: "build",
                model: { providerID: "test", modelID: "test" },
                time: { created: 4 },
            },
            parts: [{ type: "text", text: "next" }],
        } as any,
        {
            info: {
                id: "a2",
                sessionID: state.sessionId,
                role: "assistant",
                time: { created: 5 },
            },
            parts: [{ type: "step-start" }],
        } as any,
    ]

    const beforeCtx = analyzeContextTokens(state, messages)
    await handlePruneCommand({
        client: fakeClient(sent),
        state,
        config,
        logger,
        sessionId: state.sessionId!,
        messages,
        args: ["--older-than", "1", "--tools", "peer_message"],
        workingDirectory: "/tmp",
    })

    const expectedDelta =
        countTokens(peerBody) - countTokens(PRUNED_TOOL_OUTPUT_REPLACEMENT)
    const report = await buildStatsReport(state, logger)
    assert.equal(report.sessionTools, 1)
    assert.equal(report.sessionTokens, expectedDelta)
    assert.equal(report.toolAccounting.defaultTokens, expectedDelta)

    const afterCtx = analyzeContextTokens(state, messages)
    assert.equal(afterCtx.prunedToolCount, 1)
    assert.equal(afterCtx.prunedTokens, expectedDelta)
    assert.ok(afterCtx.user < beforeCtx.user)

    await handleUnpruneCommand({
        client: fakeClient(sent),
        state,
        config,
        logger,
        sessionId: state.sessionId!,
        messages,
        args: [],
        workingDirectory: "/tmp",
    })

    const restoredCtx = analyzeContextTokens(state, messages)
    assert.equal(restoredCtx.prunedToolCount, 0)
    assert.equal(restoredCtx.user, beforeCtx.user)
})

test("context breakdown separates system prompt vs schemas, tool inputs vs outputs, peer_message, reasoning, and compressed summaries", () => {
    const state = buildState(5)
    state.rawSystemPromptTokens = 400
    const peerHeader = "[Peer message · pair pair_ctx · from agy:1 · deadline unbounded]"
    const peerBody = "Peer investigation findings ".repeat(25)
    const peerText = `${peerHeader}\n${peerBody}`

    const readInput = { filePath: "lib/commands/context.ts" }
    const readOutput = "export function analyzeContextTokens() {}\n".repeat(40)
    const bashInput = { command: "npm test", description: "Run tests" }
    const bashOutput = "PASS all tests\n".repeat(10)

    const u1Text = "Please inspect context breakdown"
    const u1Tokens = countTokens(u1Text)
    const systemTotal = 1000

    const messages: WithParts[] = [
        {
            info: {
                id: "u1",
                sessionID: state.sessionId,
                role: "user",
                agent: "build",
                model: { providerID: "test", modelID: "test" },
                time: { created: 1 },
            },
            parts: [{ id: "u1_p1", type: "text", text: u1Text }],
        } as any,
        {
            info: {
                id: "a1",
                sessionID: state.sessionId,
                role: "assistant",
                tokens: {
                    input: systemTotal + u1Tokens,
                    output: 120,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                },
                time: { created: 2 },
            },
            parts: [
                { type: "step-start" },
                {
                    id: "call_read_1",
                    callID: "call_read_1",
                    type: "tool",
                    tool: "read",
                    state: {
                        status: "completed",
                        input: readInput,
                        output: readOutput,
                        time: { start: 1, end: 2 },
                    },
                },
                {
                    id: "call_bash_1",
                    callID: "call_bash_1",
                    type: "tool",
                    tool: "bash",
                    state: {
                        status: "completed",
                        input: bashInput,
                        output: bashOutput,
                        time: { start: 1, end: 2 },
                    },
                },
            ],
        } as any,
        {
            info: {
                id: "peer_u1",
                sessionID: state.sessionId,
                role: "user",
                agent: "build",
                model: { providerID: "test", modelID: "test" },
                time: { created: 3 },
            },
            parts: [
                { id: "peer_env_1", type: "text", text: peerText, synthetic: true },
            ],
        } as any,
        {
            info: {
                id: "a2",
                sessionID: state.sessionId,
                role: "assistant",
                tokens: {
                    input: 3500,
                    output: 300,
                    reasoning: 200,
                    cache: { read: 0, write: 0 },
                },
                time: { created: 4 },
            },
            parts: [
                { type: "step-start" },
                { id: "r_a2", type: "reasoning", text: "Thinking through the breakdown ".repeat(15) },
                { id: "t_a2", type: "text", text: "Here is the detailed breakdown." },
            ],
        } as any,
    ]

    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.blocksById.set(1, {
        blockId: 1,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 500,
        summaryTokens: 120,
        durationMs: 100,
        mode: "range",
        topic: "initial setup",
        startId: "m1",
        endId: "m2",
        anchorMessageId: "u1",
        compressMessageId: "a1",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: ["old_1", "old_2", "old_3"],
        directToolIds: [],
        effectiveMessageIds: ["old_1", "old_2", "old_3"],
        effectiveToolIds: [],
        createdAt: 1,
        summary: "Compressed summary text",
    })

    state.rawSystemPromptBreakdown = {
        instructions: 180,
        skills: 60,
        skillCount: 12,
        agentAndEnv: 90,
        dcpPrompt: 70,
    }
    state.rawToolSchemaGroups = [
        { label: "MCP: serena", tokens: 260, toolCount: 15 },
        { label: "MCP: codebase", tokens: 140, toolCount: 10 },
        { label: "Skills (skill)", tokens: 80, toolCount: 1 },
        { label: "Core & plugins", tokens: 120, toolCount: 12 },
    ]

    const breakdown = analyzeContextTokens(state, messages)
    assert.equal(breakdown.system, systemTotal)
    assert.equal(breakdown.systemPrompt, 400)
    assert.equal(breakdown.toolSchemas, 600)
    assert.deepEqual(breakdown.promptBreakdown, {
        instructions: 180,
        skills: 60,
        skillCount: 12,
        agentAndEnv: 90,
        dcpPrompt: 70,
    })
    assert.equal(breakdown.schemaGroups?.length, 4)
    assert.equal(
        breakdown.schemaGroups?.reduce((sum, g) => sum + g.tokens, 0),
        breakdown.toolSchemas,
    )
    assert.equal(breakdown.peerMessageCount, 1)
    assert.equal(breakdown.peerMessages, countTokens(peerText))
    assert.equal(breakdown.userPrompts, breakdown.user - breakdown.peerMessages)
    assert.equal(
        breakdown.toolInputs,
        countTokens([JSON.stringify(readInput), JSON.stringify(bashInput)].join("\n")),
    )
    assert.equal(
        breakdown.toolOutputs,
        countTokens([readOutput, bashOutput].join("\n")),
    )
    assert.equal(breakdown.compressed, 120)
    assert.equal(breakdown.activeBlocks.length, 1)
    assert.equal(breakdown.activeBlocks[0].displayId, "b1")
    assert.equal(breakdown.activeBlocks[0].messageCount, 3)
    assert.ok(breakdown.assistantText > 0)
    assert.ok(breakdown.assistantReasoning > 0)
    assert.equal(breakdown.assistantText + breakdown.assistantReasoning, breakdown.assistant)

    assert.equal(breakdown.topTools.length, 3)
    assert.equal(breakdown.topTools[0].tool, "read")
    assert.ok(
        breakdown.topTools.some(
            (t) => t.tool === "peer_message" && t.isPeer === true && t.inputTokens === 0,
        ),
    )

    const formatted = formatContextMessage(breakdown)
    assert.match(formatted, /├─ Prompt/)
    assert.match(formatted, /│\s+├─ Instructions/)
    assert.match(formatted, /│\s+├─ Skills \(12\)/)
    assert.match(formatted, /│\s+├─ Agent & Env/)
    assert.match(formatted, /│\s+└─ DCP prompt/)
    assert.match(formatted, /└─ Schemas/)
    assert.match(formatted, /├─ MCP: serena/)
    assert.match(formatted, /├─ MCP: codebase/)
    assert.match(formatted, /├─ Skills \(skill\)/)
    assert.match(formatted, /└─ Core & plugins/)
    assert.match(formatted, /├─ Text/)
    assert.match(formatted, /└─ Reasoning/)
    assert.match(formatted, /├─ Outputs/)
    assert.match(formatted, /├─ Inputs/)
    assert.match(formatted, /└─ Peer msg/)
    assert.match(formatted, /Compressed \(1\)/)
    assert.match(formatted, /Top Active Tools \(in context\):/)
    assert.match(formatted, /peer_message \(user env\)/)
    assert.match(
        formatted,
        /Compressed:\s+1 summary in context \(b1: ~120 tokens replacing 3 messages\)/,
    )

    const parsedPrompt = analyzeRawSystemPrompt(
        [
            [
                "You are Build agent.\n<env>\nWorking directory: /repo\n</env>",
                "Instructions from: /repo/AGENTS.md\nFollow all rules.",
                "<mcp_instructions>\nUse serena tools.\n</mcp_instructions>",
                "Skills provide specialized instructions and workflows for specific tasks.\nUse the skill tool to load a skill when a task matches its description.\n<available_skills>\n  <skill>\n    <name>dcp_prune</name>\n    <description>Prune noisy outputs</description>\n  </skill>\n  <skill>\n    <name>dcp_compress</name>\n    <description>Compress message ranges</description>\n  </skill>\n</available_skills>",
            ].join("\n\n"),
        ],
        "<context-management>\nUse dcp_prune and compress.\n</context-management>",
    )
    assert.ok(parsedPrompt.instructions > 0)
    assert.ok((parsedPrompt.skills ?? 0) > 0)
    assert.equal(parsedPrompt.skillCount, 2)
    assert.ok(parsedPrompt.agentAndEnv > 0)
    assert.ok(parsedPrompt.dcpPrompt > 0)

    const schemaGroups = groupToolSchemas(
        [
            { id: "serena_find_symbol", description: "Find symbol".repeat(20), parameters: { type: "object" } },
            { id: "codebase-memory-mcp_search_graph", description: "Search graph".repeat(10), parameters: { type: "object" } },
            { id: "skill", description: "<available_skills>...</available_skills>", parameters: { type: "object" } },
            { id: "read", description: "Read file", parameters: { type: "object" } },
            { id: "dcp_prune", description: "Prune context", parameters: { type: "object" } },
        ],
        { global: undefined, agents: {}, mcpServers: ["serena", "codebase-memory-mcp"] },
        "build",
    )
    assert.deepEqual(
        schemaGroups.map((g) => g.label),
        ["MCP: serena", "MCP: codebase", "Skills (skill)", "Core & plugins"],
    )

    const schemaGroupsWithoutEmbeddedCatalog = groupToolSchemas(
        [
            { id: "serena_find_symbol", description: "Find symbol".repeat(20), parameters: { type: "object" } },
            { id: "skill", description: "Load a specialized skill that provides domain-specific instructions.", parameters: { type: "object" } },
            { id: "read", description: "Read file", parameters: { type: "object" } },
        ],
        { global: undefined, agents: {}, mcpServers: ["serena"] },
        "build",
    )
    assert.deepEqual(
        schemaGroupsWithoutEmbeddedCatalog.map((g) => g.label),
        ["MCP: serena", "Core & plugins"],
    )
})
