import "./prune-env"
import assert from "node:assert/strict"
import test from "node:test"
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
    addTool,
    buildPruneConfig,
    buildState,
    fakeClient,
    testLogger,
    toolMessage,
} from "./prune-helpers"
import { countTokens, scaleTokenCount } from "../lib/token-utils"
import { handlePruneCommand, handleUnpruneCommand } from "../lib/commands/prune"
import { buildStatsReport, formatStatsMessage } from "../lib/commands/stats"
import {
    analyzeContextTokens,
    analyzeRawSystemPrompt,
    formatContextMessage,
    groupToolSchemas,
    handleContextCommand,
    resolveAgentPromptSourcePath,
} from "../lib/commands/context"
import { createAgentPruneTool } from "../lib/agent-prune"
import { createSessionState, ensureSessionInitialized, SessionStateStore, type WithParts } from "../lib/state"
import { saveSessionState, loadAllSessionStats } from "../lib/state/persistence"
import { prune, PRUNED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/prune"
import { resetOnCompaction, takeUnnotifiedPrunedToolIds } from "../lib/state/utils"
import { sendUnifiedNotification } from "../lib/ui/notification"
import { getSessionStatsSnapshot } from "../lib/ui/utils"
import { applyCompressionState } from "../lib/compress/state"
import { handleDecompressCommand } from "../lib/commands/decompress"
import { estimateToolPruneDelta } from "../lib/messages/tool-pruning"

function fixture(input: unknown = { giant: "retained ".repeat(1000) }, output = "small") {
    const state = buildState(20)
    const config = buildPruneConfig()
    const logger = testLogger()
    const sent: string[] = []
    const source = toolMessage("old", "webfetch", output)
    ;(source.info as any).sessionID = state.sessionId
    ;(source.parts[0] as any).state.input = input
    source.parts.unshift({ type: "step-start" } as any)
    addTool(state, "old", "webfetch", { turn: 1, tokenCount: 99999, parameters: input })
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

test("manual and agent agree on net output-only estimates without retained-input inflation", async () => {
    const manual = fixture()
    const agent = fixture()
    await handlePruneCommand(manual.ctx)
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
    assert.equal(store.get(agent.ctx.sessionId).stats.totalPruneTokens, manual.expected)
    assert.doesNotMatch(manual.sent.join("\n"), /additional arguments|argument contribution/)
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

test("compression and decompress preserve signed tool contributions", async () => {
    const f = fixture()
    await handlePruneCommand(f.ctx)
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
        instructions: 240,
        skills: 60,
        skillCount: 12,
        agentAndEnv: 100,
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
        instructions: 240,
        skills: 60,
        skillCount: 12,
        agentAndEnv: 100,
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
    assert.match(formatted, /│\s+└─ Agent & Env/)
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

    const parsedPrompt = analyzeRawSystemPrompt([
        [
            "You are Build agent.\n<env>\nWorking directory: /repo\n</env>",
            "Instructions from: /repo/AGENTS.md\nFollow all rules.",
            "<mcp_instructions>\nUse serena tools.\n</mcp_instructions>",
            "Skills provide specialized instructions and workflows for specific tasks.\nUse the skill tool to load a skill when a task matches its description.\n<available_skills>\n  <skill>\n    <name>dcp_prune</name>\n    <description>Prune noisy outputs</description>\n  </skill>\n  <skill>\n    <name>dcp_compress</name>\n    <description>Compress message ranges</description>\n  </skill>\n</available_skills>",
        ].join("\n\n"),
    ])
    assert.ok(parsedPrompt.instructions > 0)
    assert.ok((parsedPrompt.skills ?? 0) > 0)
    assert.equal(parsedPrompt.skillCount, 2)
    assert.ok(parsedPrompt.agentAndEnv > 0)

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

test("detailed system prompt and schema breakdown: per-file instructions without env overrun, per-skill and MCP rows, per-tool schemas, loaded skills, top-8 truncation vs --full, child sum invariant, and legacy persisted state compatibility", async () => {
    const agentPromptPart = [
        "You are **OpenCode**, an interactive CLI coding agent.",
        "",
        "## Subagent Delegation & Execution Policy",
        "Keep primary context lean and delegate bounded slices to workers.",
    ].join("\n")

    const modelBlockPart = [
        "# Your Model",
        "- Name: Claude Opus 4.6",
        "- Provider ID: github-copilot",
        "- Model ID: claude-opus-4.6",
    ].join("\n")

    const codeModeBlock = [
        "# Code Mode",
        "",
        "The tools listed below are available only through the `execute` tool (Code Mode), not as direct tool calls.",
        "",
        "## Code Mode tools (call only inside `execute`)",
        "",
        "- serena (24 tools) // symbolic code navigation",
        "- tools.serena.find_symbol(input: { name_path_pattern: string }): Promise<string>",
        "- tools.serena.get_symbols_overview(input: { relative_path: string }): Promise<string>",
    ].join("\n")

    const mcpInstructionsBlock = [
        "<mcp_instructions>",
        '  <server name="serena">',
        "    CRITICAL: Activate project before calling symbolic tools. ".repeat(12).trim(),
        "  </server>",
        '  <server name="codebase-memory-mcp">',
        "    Use search_graph and trace_path for cross-file call graph queries.",
        "  </server>",
        "</mcp_instructions>",
    ].join("\n")

    const skillDefs = [
        { name: "serena-memory-management", repeat: 18 },
        { name: "spec-kit-workflow", repeat: 16 },
        { name: "design-and-plan-workflow", repeat: 14 },
        { name: "writing-effective-tests", repeat: 12 },
        { name: "inspecting-opencode-sessions", repeat: 10 },
        { name: "systematic-debugging", repeat: 9 },
        { name: "codebase-memory", repeat: 8 },
        { name: "peer-worker", repeat: 7 },
        { name: "brainstorming", repeat: 4 },
        { name: "pause-session", repeat: 2 },
    ]
    const skillsBlock = [
        "Skills provide specialized instructions and workflows for specific tasks.",
        "Use the skill tool to load a skill when a task matches its description.",
        "The user may also invoke a skill directly. When that happens, its instructions appear in the conversation as a <skill_content> block, the same shape the skill tool returns. A skill that is already present this way does not need to be invoked again.",
        "<available_skills>",
        ...skillDefs.flatMap((s) => [
            "  <skill>",
            `    <id>${s.name}</id>`,
            `    <name>${s.name}</name>`,
            `    <description>${`Detailed workflow guidance for ${s.name}. `.repeat(s.repeat).trim()}</description>`,
            "  </skill>",
        ]),
        "</available_skills>",
    ].join("\n")

    const globalInstructionsBlock = [
        "Instructions from: /workspace/config/opencode/AGENTS.md",
        "## Global Agent Instructions",
        "Follow authority hierarchy, invariants, and test effectiveness rules. ".repeat(16).trim(),
    ].join("\n")

    const repoInstructionsBlock = [
        "Instructions from: /workspace/repo/AGENTS.md",
        "## Repository Instructions",
        "Run build and typecheck before claiming completion. ".repeat(6).trim(),
    ].join("\n")

    const dateAndEnvBlock = [
        "Today's date: Tue Nov 10 2026",
        "",
        "Here is some useful information about the environment you are running in:",
        "<env>",
        "  Working directory: /workspace/repo",
        "  Workspace root folder: /workspace/repo",
        "  Is directory a git repo: yes",
        "  Platform: darwin",
        "  Prefer /private/var/folders/tmp/opencode over generic system temporary directories such as /tmp; it is pre-created and approved for external access.",
        "</env>",
    ].join("\n")

    const unmatchedReferencesBlock = [
        "Project references provide additional directories that can be accessed when relevant.",
        "<available_references>",
        '  <reference name="shared-docs">/workspace/shared-docs</reference>',
        "</available_references>",
    ].join("\n")

    const worktreeNotePart =
        "When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider using `execute` to call `tools.opencode.session_move` and make the worktree the session's working directory."

    const instructionStatePart = [
        codeModeBlock,
        mcpInstructionsBlock,
        skillsBlock,
        globalInstructionsBlock,
        repoInstructionsBlock,
        dateAndEnvBlock,
        unmatchedReferencesBlock,
    ].join("\n\n")

    const systemParts = [agentPromptPart, modelBlockPart, instructionStatePart, worktreeNotePart]
    const parsed = analyzeRawSystemPrompt(systemParts)

    // 1. Per-file instructions & env after AGENTS.md not counted as Instructions
    const expectedInstructionsTokens = countTokens(
        [globalInstructionsBlock, repoInstructionsBlock].join("\n"),
    )
    assert.equal(parsed.instructions, expectedInstructionsTokens)
    assert.equal(parsed.instructionFiles?.length, 2)
    assert.equal(parsed.instructionFiles?.[0].label, "/workspace/config/opencode/AGENTS.md")
    assert.equal(parsed.instructionFiles?.[1].label, "/workspace/repo/AGENTS.md")
    assert.ok(parsed.instructionFiles![0].tokens > parsed.instructionFiles![1].tokens)
    assert.equal(
        parsed.instructionFiles!.reduce((sum, f) => sum + f.tokens, 0),
        parsed.instructions,
    )

    const expectedEnvAndModelTokens = countTokens(
        [modelBlockPart, dateAndEnvBlock, worktreeNotePart].join("\n"),
    )
    assert.equal(parsed.envAndModel, expectedEnvAndModelTokens)

    // 2. Per-skill rows in <available_skills>, sorted by size
    assert.equal(parsed.skillCount, 10)
    assert.equal(parsed.skillItems?.length, 10)
    assert.equal(parsed.skillItems?.[0].label, "serena-memory-management")
    assert.equal(parsed.skillItems?.[9].label, "pause-session")
    for (let i = 1; i < parsed.skillItems!.length; i++) {
        assert.ok(
            parsed.skillItems![i - 1].tokens >= parsed.skillItems![i].tokens,
            `expected skillItems[${i - 1}] >= skillItems[${i}]`,
        )
    }
    assert.equal(
        parsed.skillItems!.reduce((sum, s) => sum + s.tokens, 0),
        parsed.skills,
    )

    // 3. Separate rows replacing Agent & Env: Agent prompt, Code Mode catalog, MCP instructions, Env & model, Other
    assert.equal(parsed.agentPrompt, countTokens(agentPromptPart))
    assert.equal(parsed.codeMode, countTokens(codeModeBlock))
    assert.equal(parsed.mcpInstructions, countTokens(mcpInstructionsBlock))
    assert.deepEqual(
        parsed.mcpInstructionItems?.map((m) => m.label),
        ["serena", "codebase-memory-mcp"],
    )
    assert.ok(parsed.mcpInstructionItems![0].tokens > parsed.mcpInstructionItems![1].tokens)
    assert.equal(
        parsed.mcpInstructionItems!.reduce((sum, m) => sum + m.tokens, 0),
        parsed.mcpInstructions,
    )
    assert.equal(parsed.other, countTokens(unmatchedReferencesBlock))
    assert.equal(
        parsed.agentAndEnv,
        parsed.agentPrompt! +
            parsed.codeMode! +
            parsed.mcpInstructions! +
            parsed.envAndModel! +
            parsed.other!,
    )

    // 4. Core & plugins schemas: one row per tool, sorted by size
    const toolDefs = [
        { id: "serena_find_symbol", description: "MCP serena tool ".repeat(25), parameters: { type: "object" } },
        { id: "dcp_prune", description: "Prune context tools and arguments ".repeat(22), parameters: { type: "object" } },
        { id: "dcp_compress", description: "Compress conversation ranges ".repeat(18), parameters: { type: "object" } },
        { id: "bash", description: "Execute shell command ".repeat(16), parameters: { type: "object" } },
        { id: "edit", description: "Edit file contents ".repeat(14), parameters: { type: "object" } },
        { id: "read", description: "Read file from disk ".repeat(12), parameters: { type: "object" } },
        { id: "write", description: "Write file to disk ".repeat(10), parameters: { type: "object" } },
        { id: "grep", description: "Search file contents ".repeat(8), parameters: { type: "object" } },
        { id: "glob", description: "Find files by pattern ".repeat(6), parameters: { type: "object" } },
        { id: "subagent", description: "Delegate task ".repeat(4), parameters: { type: "object" } },
        { id: "todowrite", description: "Update todo list", parameters: { type: "object" } },
    ]
    const groups = groupToolSchemas(
        toolDefs,
        { global: undefined, agents: {}, mcpServers: ["serena"] },
        "build",
    )
    const coreGroup = groups.find((g) => g.label === "Core & plugins")
    assert.ok(coreGroup)
    assert.equal(coreGroup.toolCount, 10)
    assert.equal(coreGroup.tools?.length, 10)
    assert.equal(coreGroup.tools?.[0].label, "dcp_prune")
    assert.equal(coreGroup.tools?.[9].label, "todowrite")
    for (let i = 1; i < coreGroup.tools!.length; i++) {
        assert.ok(coreGroup.tools![i - 1].tokens >= coreGroup.tools![i].tokens)
    }
    assert.equal(
        coreGroup.tools!.reduce((sum, t) => sum + t.tokens, 0),
        coreGroup.tokens,
    )

    // 5 & 6. Full end-to-end analyzeContextTokens + formatContextMessage (loaded skills, top-8 truncation vs --full, children sum to parent)
    const state = buildState(5)
    state.rawSystemPromptTokens = countTokens(systemParts.join("\n"))
    state.rawSystemPromptBreakdown = parsed
    state.rawToolSchemaGroups = groups

    const userText = "Check context breakdown and loaded skills."
    const firstUserTokens = countTokens(userText)
    // Use a scaled provider total to exercise proportional scaling + rounding remainder handling
    const providerSystemTokens = 3333

    const loadedSkillPayloads = [
        { name: "systematic-debugging", content: "Root cause investigation steps. ".repeat(30) },
        { name: "writing-effective-tests", content: "Behavior-focused test rules. ".repeat(20) },
        { name: "peer-worker", content: "Dedicated peer handback protocol. ".repeat(10) },
    ]

    const messages: WithParts[] = [
        {
            info: {
                id: "u1",
                sessionID: state.sessionId!,
                role: "user",
                agent: "build",
                model: { providerID: "anthropic", modelID: "claude-3-5-sonnet" },
                time: { created: 1 },
            } as any,
            parts: [
                {
                    id: "u1_p1",
                    sessionID: state.sessionId!,
                    messageID: "u1",
                    type: "text",
                    text: userText,
                } as any,
            ],
        },
        {
            info: {
                id: "a1",
                sessionID: state.sessionId!,
                role: "assistant",
                agent: "build",
                modelID: "claude-3-5-sonnet",
                providerID: "anthropic",
                time: { created: 2, completed: 3 },
                tokens: {
                    input: 333,
                    output: 250,
                    reasoning: 0,
                    cache: { read: 0, write: providerSystemTokens + firstUserTokens - 333 },
                },
            } as any,
            parts: [
                { id: "a1_s", sessionID: state.sessionId!, messageID: "a1", type: "step-start" } as any,
                ...loadedSkillPayloads.map((sk, idx) => ({
                    id: `a1_sk_${idx}`,
                    sessionID: state.sessionId!,
                    messageID: "a1",
                    type: "tool",
                    callID: `call_skill_${idx}`,
                    tool: "skill",
                    state: {
                        status: "completed",
                        input: { name: sk.name },
                        output: `<skill_content name="${sk.name}">\n${sk.content}\n</skill_content>`,
                        time: { start: 2, end: 3 },
                    },
                })) as any[],
                {
                    id: "a1_read",
                    sessionID: state.sessionId!,
                    messageID: "a1",
                    type: "tool",
                    callID: "call_read_1",
                    tool: "read",
                    state: {
                        status: "completed",
                        input: { filePath: "lib/commands/context.ts" },
                        output: "export function analyzeRawSystemPrompt() {}\n".repeat(15),
                        time: { start: 2, end: 3 },
                    },
                } as any,
                {
                    id: "a1_t",
                    sessionID: state.sessionId!,
                    messageID: "a1",
                    type: "text",
                    text: "Context analysis complete.",
                } as any,
            ],
        },
    ]

    const breakdown = analyzeContextTokens(state, messages)
    assert.equal(breakdown.system, providerSystemTokens)
    assert.equal(breakdown.systemPrompt! + breakdown.toolSchemas!, breakdown.system)

    // Verify children sum to parent across scaled breakdown
    const pb = breakdown.promptBreakdown!
    assert.equal(
        pb.instructions +
            (pb.skills ?? 0) +
            (pb.agentPrompt ?? 0) +
            (pb.codeMode ?? 0) +
            (pb.mcpInstructions ?? 0) +
            (pb.envAndModel ?? 0) +
            (pb.other ?? 0),
        breakdown.systemPrompt,
    )
    assert.equal(
        pb.instructionFiles!.reduce((sum, f) => sum + f.tokens, 0),
        pb.instructions,
    )
    assert.equal(
        pb.skillItems!.reduce((sum, s) => sum + s.tokens, 0),
        pb.skills,
    )
    assert.equal(
        pb.mcpInstructionItems!.reduce((sum, m) => sum + m.tokens, 0),
        pb.mcpInstructions,
    )
    assert.equal(
        breakdown.schemaGroups!.reduce((sum, g) => sum + g.tokens, 0),
        breakdown.toolSchemas,
    )
    const scaledCoreGroup = breakdown.schemaGroups!.find((g) => g.label === "Core & plugins")!
    assert.equal(
        scaledCoreGroup.tools!.reduce((sum, t) => sum + t.tokens, 0),
        scaledCoreGroup.tokens,
    )

    // Verify loaded skills in Tools section
    assert.deepEqual(
        breakdown.loadedSkills?.map((s) => s.label),
        ["systematic-debugging", "writing-effective-tests", "peer-worker"],
    )
    const skillToolSummary = breakdown.topTools.find((t) => t.tool === "skill")!
    assert.equal(
        breakdown.loadedSkills!.reduce((sum, s) => sum + s.tokens, 0),
        skillToolSummary.totalTokens,
    )

    // Verify default (top-8 truncated) output vs --full output
    const defaultOutput = formatContextMessage(breakdown)
    const fullOutput = formatContextMessage(breakdown, { full: true })

    // Per-file instructions & new prompt rows appear, and old "Agent & Env" does not
    assert.match(defaultOutput, /├─ Instructions/)
    assert.match(defaultOutput, /├─ \/workspace\/config\/opencode\/AGENTS\.md/)
    assert.match(defaultOutput, /└─ \/workspace\/repo\/AGENTS\.md/)
    assert.match(defaultOutput, /├─ Skills \(10\)/)
    assert.match(defaultOutput, /├─ Agent prompt/)
    assert.match(defaultOutput, /├─ Code Mode catalog/)
    assert.match(defaultOutput, /├─ MCP instructions/)
    assert.match(defaultOutput, /├─ serena/)
    assert.match(defaultOutput, /└─ codebase-memory-mcp/)
    assert.match(defaultOutput, /├─ Env & model/)
    assert.match(defaultOutput, /└─ Other/)
    assert.doesNotMatch(defaultOutput, /Agent & Env/)

    // Top-8 truncation in defaultOutput for Skills (10) and Core & plugins (10)
    assert.match(defaultOutput, /├─ serena-memory-management/)
    assert.match(defaultOutput, /├─ peer-worker/)
    assert.doesNotMatch(defaultOutput, /├─ brainstorming/)
    assert.doesNotMatch(defaultOutput, /pause-session/)
    const expectedSkillsMoreTokens =
        pb.skills! - pb.skillItems!.slice(0, 8).reduce((sum, s) => sum + s.tokens, 0)
    assert.match(
        defaultOutput,
        new RegExp(`└─ 2 more\\s+\\d+\\.\\d+%\\s+│[^│]*│\\s+~${expectedSkillsMoreTokens} tokens`),
    )

    assert.match(defaultOutput, /├─ dcp_prune/)
    assert.match(defaultOutput, /├─ glob/)
    assert.doesNotMatch(defaultOutput, /├─ subagent/)
    assert.doesNotMatch(defaultOutput, /todowrite/)
    const expectedCoreMoreTokens =
        scaledCoreGroup.tokens -
        scaledCoreGroup.tools!.slice(0, 8).reduce((sum, t) => sum + t.tokens, 0)
    assert.match(
        defaultOutput,
        new RegExp(`└─ 2 more\\s+\\d+\\.\\d+%\\s+│[^│]*│\\s+~${expectedCoreMoreTokens} tokens`),
    )

    // Loaded skills under Tools section
    assert.match(defaultOutput, /└─ Skills \(3\)/)
    assert.match(defaultOutput, /├─ systematic-debugging/)
    assert.match(defaultOutput, /├─ writing-effective-tests/)
    assert.match(defaultOutput, /└─ peer-worker/)

    // --full output shows all 10 skills and all 10 core tools with no "2 more" line
    assert.match(fullOutput, /├─ brainstorming/)
    assert.match(fullOutput, /└─ pause-session/)
    assert.match(fullOutput, /├─ subagent/)
    assert.match(fullOutput, /└─ todowrite/)
    assert.doesNotMatch(fullOutput, /└─ 2 more/)

    // Also verify handleContextCommand passes --full through
    const sentMessages: string[] = []
    await handleContextCommand({
        client: fakeClient(sentMessages),
        state,
        config: buildPruneConfig(),
        logger: testLogger(),
        sessionId: state.sessionId!,
        messages,
        args: ["--full"],
    })
    assert.equal(sentMessages.length, 1)
    assert.match(sentMessages[0], /└─ pause-session/)
    assert.match(sentMessages[0], /└─ todowrite/)
    assert.doesNotMatch(sentMessages[0], /└─ 2 more/)

    // 7. Old persisted session state from older versions loads and renders flat breakdown
    const legacySessionId = `legacy-context-session-${process.pid}-${Date.now()}`
    const legacyToSave = createSessionState()
    legacyToSave.sessionId = legacySessionId
    legacyToSave.rawSystemPromptTokens = 600
    legacyToSave.rawSystemPromptBreakdown = {
        instructions: 300,
        skills: 120,
        skillCount: 15,
        agentAndEnv: 180,
    }
    legacyToSave.rawToolSchemaGroups = [
        { label: "MCP: serena", tokens: 250, toolCount: 14 },
        { label: "Core & plugins", tokens: 150, toolCount: 10 },
    ]
    await saveSessionState(legacyToSave, testLogger())

    const reloadedState = createSessionState()
    await ensureSessionInitialized(
        { session: { get: async () => ({ data: { parentID: null } }) } },
        reloadedState,
        legacySessionId,
        testLogger(),
        messages,
    )
    assert.deepEqual(reloadedState.rawSystemPromptBreakdown, {
        instructions: 300,
        skills: 120,
        skillCount: 15,
        agentAndEnv: 180,
    })
    const legacyBreakdown = analyzeContextTokens(reloadedState, messages)
    const legacyOutput = formatContextMessage(legacyBreakdown)
    assert.match(legacyOutput, /├─ Instructions/)
    assert.match(legacyOutput, /├─ Skills \(15\)/)
    assert.match(legacyOutput, /└─ Agent & Env/)
    assert.doesNotMatch(legacyOutput, /Agent prompt/)
    assert.doesNotMatch(legacyOutput, /Env & model/)
})

test("v2 context accounting: assistant text after compression, calibrated agent prompt with agent name/path, Code Mode namespace breakdown, skill id (name) labels, pruned-output tool inputs, separate Pruned/Compressed/net-reduction summary, immediate compressed tokens, and explicit estimate gap", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "dcp-context-accounting-"))
    const agentsDir = join(tempDir, ".opencode", "agents")
    const skillsDir = join(tempDir, ".agents", "skills", "session-cleanup")
    await mkdir(agentsDir, { recursive: true })
    await mkdir(skillsDir, { recursive: true })

    const agentPromptBody = (
        "You are build_peer, the collaborative OpenCode peer agent.\n" +
        "Follow all peer rules. ".repeat(40)
    ).trim()
    const agentPromptFile = join(agentsDir, "build_peer.md")
    await writeFile(
        agentPromptFile,
        `---\ndescription: Peer agent\n---\n${agentPromptBody}`,
        "utf8",
    )
    const skillFile = join(skillsDir, "SKILL.md")
    await writeFile(
        skillFile,
        `---\nname: qwen-deepseek-zai-session-cleanup\ndescription: Clean up sessions\n---\nBody`,
        "utf8",
    )

    const codeModeSection = [
        "# Code Mode",
        "",
        "The tools listed below are available only through the `execute` tool (Code Mode).",
        "",
        "## Code Mode tools (call only inside `execute`)",
        "",
        "- opencode (8 tools) // session & agent control",
        "- tools.opencode.session_list(input: {}): Promise<string>",
        "- tools.opencode.session_get(input: { id: string }): Promise<string>",
        "- tui (2 tools) // terminal UI notifications",
        "- tools.tui.show_toast(input: { message: string }): Promise<string>",
    ].join("\n")

    const skillsSection = [
        "Skills provide specialized instructions and workflows for specific tasks.",
        "<available_skills>",
        "  <skill>",
        "    <name>OpenCode</name>",
        "    <description>Built-in OpenCode guide.</description>",
        "    <location></location>",
        "  </skill>",
        "  <skill>",
        "    <name>qwen-deepseek-zai-session-cleanup</name>",
        "    <description>Session cleanup workflow.</description>",
        `    <location>file://${skillFile}</location>`,
        "  </skill>",
        "  <skill>",
        "    <id>peer-worker</id>",
        "    <name>peer-worker</name>",
        "    <description>Peer collaboration protocol.</description>",
        "  </skill>",
        "</available_skills>",
    ].join("\n")

    const instructionsSection = "Instructions from: /workspace/AGENTS.md\nFollow rules."
    const envSection = "<env>\nWorking directory: /workspace\n</env>"
    const rawSystemParts = [
        agentPromptBody,
        [codeModeSection, skillsSection, instructionsSection, envSection].join("\n\n"),
    ]

    const parsedPrompt = analyzeRawSystemPrompt(rawSystemParts, {
        agentName: "build_peer",
        workingDirectory: tempDir,
    })

    // Issue 3: Agent prompt tokens equal unscaled countTokens(agentPromptBody), with agentName and agentPromptPath
    const expectedAgentPromptTokens = countTokens(agentPromptBody)
    const realAgentPromptFile = await realpath(agentPromptFile)
    assert.equal(parsedPrompt.agentPrompt, expectedAgentPromptTokens)
    assert.equal(parsedPrompt.agentName, "build_peer")
    assert.equal(parsedPrompt.agentPromptPath, realAgentPromptFile)

    // Issue 4: Code Mode catalog broken down by namespace + Preamble
    assert.ok(parsedPrompt.codeModeItems)
    assert.deepEqual(
        parsedPrompt.codeModeItems.map((i) => i.label),
        ["opencode (8 tools)", "tui (2 tools)", "Preamble"],
    )
    assert.equal(
        parsedPrompt.codeModeItems.reduce((sum, i) => sum + i.tokens, 0),
        parsedPrompt.codeMode,
    )

    // Issue 5: Skill rows show ID or "id (name)" when they differ
    assert.ok(parsedPrompt.skillItems)
    const skillLabels = parsedPrompt.skillItems.map((i) => i.label).sort()
    assert.deepEqual(
        skillLabels,
        [
            "opencode (OpenCode)",
            "peer-worker",
            "session-cleanup (qwen-deepseek-zai-session-cleanup)",
        ].sort(),
    )

    // Build session state with Claude 1.5x calibration scale where Turn 1 had a large System total (49,100)
    // and Turn 1 (u_1, a_1) was later compressed into b1
    const state = buildState(5)
    const rawSystemPromptTotal =
        parsedPrompt.instructions + (parsedPrompt.skills ?? 0) + parsedPrompt.agentAndEnv
    state.rawSystemPromptTokens = rawSystemPromptTotal
    state.rawSystemPromptBreakdown = parsedPrompt

    const u1Text = "Initial request before compression"
    const a1Text = "Initial assistant reply before compression"
    const u2Text = "Follow-up request after compression"
    const a2VisibleReply = "Detailed assistant analysis after compression. ".repeat(40)
    const serenaInput = { memory_name: "core", content: "updated memory body ".repeat(50) }
    const serenaOutput = "Memory updated successfully ".repeat(60)

    const scale = 1.5
    const u1ScaledTokens = scaleTokenCount(countTokens(u1Text), scale)
    const systemTurn1Tokens = 49100

    // Mark u_1 and a_1 as compressed into b1
    const b1Summary = "Compressed summary of turn 1"
    const b1SummaryTokens = 2700
    const b1GrossTokens = 18000
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.byMessageId.set("u_1", {
        tokenCount: 100,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.prune.messages.byMessageId.set("a_1", {
        tokenCount: 17900,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.prune.messages.blocksById.set(1, {
        blockId: 1,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: b1GrossTokens,
        summaryTokens: b1SummaryTokens,
        durationMs: 250,
        mode: "range",
        topic: "turn 1 work",
        startId: "m0001",
        endId: "m0002",
        anchorMessageId: "u_1",
        compressMessageId: "a_2",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: ["u_1", "a_1"],
        directToolIds: ["call_old_1"],
        effectiveMessageIds: ["u_1", "a_1"],
        effectiveToolIds: ["call_old_1"],
        createdAt: 1,
        summary: b1Summary,
    })

    // Prune output of call_serena_1 (in active turn 2), leaving its large input unpruned
    const serenaPruneSaved = 400
    state.prune.tools.set("call_serena_1", serenaPruneSaved)
    state.prune.netToolIds.add("call_serena_1")
    state.stats.toolDefaultPruneTokens = serenaPruneSaved
    state.stats.totalPruneTokens = b1GrossTokens + serenaPruneSaved
    state.toolParameters.set("call_serena_1", {
        tool: "serena_edit_memory",
        parameters: serenaInput,
        status: "completed",
        turn: 2,
        tokenCount: 500,
    })

    // Right after dcp_compress: provider reported total (49,600) is smaller than System (49,100) + User + Tools (52,400)
    const reportedCurrentTotal = 49600
    const messages: WithParts[] = [
        {
            info: {
                id: "u_1",
                sessionID: state.sessionId!,
                role: "user",
                agent: "build_peer",
                model: { providerID: "github-copilot", modelID: "claude-opus-4.6" },
                time: { created: 1 },
            } as any,
            parts: [{ id: "u_1_t", type: "text", text: u1Text } as any],
        },
        {
            info: {
                id: "a_1",
                sessionID: state.sessionId!,
                role: "assistant",
                agent: "build_peer",
                providerID: "github-copilot",
                modelID: "claude-opus-4.6",
                time: { created: 2, completed: 3 },
                tokens: {
                    input: systemTurn1Tokens + u1ScaledTokens,
                    output: 200,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                },
            } as any,
            parts: [
                { type: "step-start" } as any,
                {
                    id: "call_old_1",
                    callID: "call_old_1",
                    type: "tool",
                    tool: "read",
                    state: {
                        status: "completed",
                        input: { filePath: "old.ts" },
                        output: "old content",
                        time: { start: 2, end: 3 },
                    },
                } as any,
                { id: "a_1_t", type: "text", text: a1Text } as any,
            ],
        },
        {
            info: {
                id: "u_2",
                sessionID: state.sessionId!,
                role: "user",
                agent: "build_peer",
                model: { providerID: "github-copilot", modelID: "claude-opus-4.6" },
                time: { created: 4 },
            } as any,
            parts: [{ id: "u_2_t", type: "text", text: u2Text } as any],
        },
        {
            info: {
                id: "a_2",
                sessionID: state.sessionId!,
                role: "assistant",
                agent: "build_peer",
                providerID: "github-copilot",
                modelID: "claude-opus-4.6",
                time: { created: 5, completed: 6 },
                tokens: {
                    input: reportedCurrentTotal - 300,
                    output: 300,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                },
            } as any,
            parts: [
                { type: "step-start" } as any,
                {
                    id: "call_serena_1",
                    callID: "call_serena_1",
                    type: "tool",
                    tool: "serena_edit_memory",
                    state: {
                        status: "completed",
                        // Simulate v2 hydrated tool part where input was omitted on part but cached in state.toolParameters
                        input: {},
                        output: serenaOutput,
                        time: { start: 5, end: 6 },
                    },
                } as any,
                { id: "a_2_t", type: "text", text: a2VisibleReply } as any,
            ],
        },
    ]

    const breakdown = analyzeContextTokens(state, messages, { workingDirectory: tempDir })

    // Issue 1: Assistant Text is counted from visible post-compression assistant replies, never clamped to 0
    const expectedAssistantText = scaleTokenCount(countTokens(a2VisibleReply), scale)
    assert.ok(expectedAssistantText > 0)
    assert.equal(breakdown.assistantText, expectedAssistantText)
    assert.equal(breakdown.assistant, expectedAssistantText)

    // Issue 3: System prompt uses calibrated basis (min(system, scaleTokenCount(rawSystemPromptTotal, scale))) and agentPrompt is scaled accordingly
    const expectedScaledSystemPrompt = Math.min(
        systemTurn1Tokens,
        scaleTokenCount(rawSystemPromptTotal, scale),
    )
    const expectedScaledAgentPrompt = scaleTokenCount(expectedAgentPromptTokens, scale)
    assert.equal(breakdown.system, systemTurn1Tokens)
    assert.equal(breakdown.systemPrompt, expectedScaledSystemPrompt)
    assert.equal(breakdown.toolSchemas, systemTurn1Tokens - expectedScaledSystemPrompt)
    assert.equal(breakdown.promptBreakdown?.agentPrompt, expectedScaledAgentPrompt)
    assert.equal(breakdown.promptBreakdown?.agentName, "build_peer")
    assert.equal(breakdown.promptBreakdown?.agentPromptPath, realAgentPromptFile)

    // Issue 6: Pruned-output tool call (serena_edit_memory) still counts remaining input in toolInputs, toolsInContextCount, and topTools
    const expectedSerenaInputTokens = scaleTokenCount(
        countTokens(JSON.stringify(serenaInput)),
        scale,
    )
    const expectedSerenaPrunedOutputTokens = scaleTokenCount(
        countTokens(PRUNED_TOOL_OUTPUT_REPLACEMENT),
        scale,
    )
    assert.equal(breakdown.toolInputs, expectedSerenaInputTokens)
    assert.equal(breakdown.toolOutputs, expectedSerenaPrunedOutputTokens)
    assert.equal(breakdown.toolsInContextCount, 1)
    assert.equal(breakdown.topTools.length, 1)
    assert.equal(breakdown.topTools[0]!.tool, "serena_edit_memory")
    assert.equal(breakdown.topTools[0]!.inputTokens, expectedSerenaInputTokens)
    assert.equal(breakdown.topTools[0]!.outputTokens, 0)

    // Issue 8: Right after dcp_compress, Compressed (1) immediately counts b1's scaled summary tokens even when System + User + Tools > Current
    const expectedCompressedTokens = scaleTokenCount(b1SummaryTokens, scale)
    assert.equal(breakdown.compressed, expectedCompressedTokens)

    // Issue 2: Totals reconcile via explicit estimateGap without clamping any row
    const attributedSum =
        breakdown.system +
        breakdown.user +
        breakdown.assistant +
        breakdown.tools +
        breakdown.compressed
    assert.equal(breakdown.total, reportedCurrentTotal)
    assert.equal(breakdown.estimateGap, reportedCurrentTotal - attributedSum)
    assert.ok(breakdown.estimateGap! < 0)
    assert.equal(attributedSum + breakdown.estimateGap!, breakdown.total)

    // Issue 7: Pruned counts ONLY tool/reasoning prunes (1 tool, 600 scaled tokens), separate from Compressed (2 messages, 1 tool)
    const expectedScaledToolPrune = scaleTokenCount(serenaPruneSaved, scale)
    const expectedScaledGross = scaleTokenCount(b1GrossTokens, scale)
    const expectedScaledNetCompress = expectedScaledGross - expectedCompressedTokens
    assert.equal(breakdown.prunedToolCount, 1)
    assert.equal(breakdown.prunedTokens, expectedScaledToolPrune)
    assert.equal(breakdown.compressedMessageCount, 2)
    assert.equal(breakdown.compressedToolCount, 1)
    assert.equal(breakdown.compressedGrossTokens, expectedScaledGross)
    assert.equal(breakdown.compressedNetTokens, expectedScaledNetCompress)

    const formatted = formatContextMessage(breakdown, { full: true })
    assert.match(formatted, /├─ Agent prompt \(build_peer\)/)
    assert.ok(formatted.includes(`└─ ${realAgentPromptFile}`))
    assert.match(formatted, /├─ Code Mode catalog/)
    assert.match(formatted, /├─ opencode \(8 tools\)/)
    assert.match(formatted, /├─ tui \(2 tools\)/)
    assert.match(formatted, /└─ Preamble/)
    assert.match(formatted, /opencode \(OpenCode\)/)
    assert.match(formatted, /session-cleanup \(qwen-deepseek-zai-session-cleanup\)/)
    assert.match(formatted, /Unattributed\/estimate gap/)
    assert.match(formatted, /serena_edit_memory/)
    assert.match(
        formatted,
        /Compressed:\s+1 summary in context \(b1: ~4K tokens replacing 2 messages\), 1 tools — ~27K tokens gross → net ~22\.9K tokens/,
    )
    assert.match(formatted, /Pruned:\s+1 tools \(~600 tokens\)/)
    assert.doesNotMatch(formatted, /Pruned:.*messages/)
    assert.match(formatted, /Known estimated net tool-payload reduction: ~600 tokens/)
    assert.match(
        formatted,
        /Known estimated net compression reduction: ~22\.9K tokens \(~27K tokens gross → ~4K tokens summaries\)/,
    )
    assert.match(formatted, /Known estimated net reduction: ~23\.6K tokens/)

    // Pruned reasoning tokens are scaled on the same 1.5x basis so totalNetReduction adds values on one basis
    state.prune.reasoning.set("r_1", 200)
    const breakdownWithReasoning = analyzeContextTokens(state, messages, {
        workingDirectory: tempDir,
    })
    assert.equal(breakdownWithReasoning.prunedReasoningCount, 1)
    assert.equal(breakdownWithReasoning.prunedReasoningTokens, 300)
    assert.equal(breakdownWithReasoning.prunedTokens, 900)
    const formattedWithReasoning = formatContextMessage(breakdownWithReasoning, { full: true })
    assert.match(formattedWithReasoning, /Pruned:\s+1 tools, 1 reasoning \(~900 tokens\)/)
    assert.match(formattedWithReasoning, /Known estimated net reduction: ~23\.9K tokens/)
})

test("resolveAgentPromptSourcePath probes ../../agents only when parent of configDir is profiles", async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), "dcp-agent-prompt-path-"))
    const prevConfigDir = process.env.OPENCODE_CONFIG_DIR
    try {
        // 1. Standard ~/.config/opencode layout (parent basename is ".config", NOT "profiles"):
        //    must never probe <tempRoot>/agents/<agent>.md (which would be ~/agents/<agent>.md)
        const standardConfigDir = join(tempRoot, ".config", "opencode")
        const strayHomeAgentsDir = join(tempRoot, "agents")
        await mkdir(standardConfigDir, { recursive: true })
        await mkdir(strayHomeAgentsDir, { recursive: true })
        await writeFile(join(strayHomeAgentsDir, "stray_agent.md"), "Prompt body", "utf8")

        process.env.OPENCODE_CONFIG_DIR = standardConfigDir
        assert.equal(resolveAgentPromptSourcePath("stray_agent"), undefined)

        // 2. Profile layout (<root>/profiles/work, parent basename is "profiles"):
        //    probes <root>/agents/<agent>.md
        const profileRoot = join(tempRoot, "opencode-root")
        const profileConfigDir = join(profileRoot, "profiles", "work")
        const sharedAgentsDir = join(profileRoot, "agents")
        await mkdir(profileConfigDir, { recursive: true })
        await mkdir(sharedAgentsDir, { recursive: true })
        const sharedAgentFile = join(sharedAgentsDir, "profile_agent.md")
        await writeFile(sharedAgentFile, "Profile prompt body", "utf8")
        const realSharedAgentFile = await realpath(sharedAgentFile)

        process.env.OPENCODE_CONFIG_DIR = profileConfigDir
        assert.equal(resolveAgentPromptSourcePath("profile_agent"), realSharedAgentFile)
    } finally {
        if (prevConfigDir === undefined) {
            delete process.env.OPENCODE_CONFIG_DIR
        } else {
            process.env.OPENCODE_CONFIG_DIR = prevConfigDir
        }
    }
})
