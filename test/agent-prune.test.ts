import "./prune-env"
import assert from "node:assert/strict"
import test from "node:test"
import { createAgentPruneTool, appendPruneNudge, reportedPrompt } from "../lib/agent-prune"
import {
    SessionStateStore,
    createSessionState,
    ensureSessionInitialized,
    saveSessionState,
    type WithParts,
} from "../lib/state"
import { resetOnCompaction } from "../lib/state/utils"
import { prune, PRUNED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/prune"
import {
    appendReminderToToolPart,
    DCP_REMINDER_MARKER,
    stripDcpToolReminders,
} from "../lib/messages/utils"
import { buildPruneConfig, testLogger } from "./prune-helpers"
import { countTokens } from "../lib/token-utils"
import { register } from "node:module"
import { createChatMessageTransformHandler, createToolExecuteAfterHandler } from "../lib/hooks"
import { appendUnifiedDcpNudge } from "../lib/unified-nudge"
import { handlePruneCommand, handleUnpruneCommand, parsePruneArgs } from "../lib/commands/prune"
import { handleStatsCommand } from "../lib/commands/stats"
import { fakeClient } from "./prune-helpers"

// Match the existing config integration tests: load the library's published ESM source.
register(
    `data:text/javascript,${encodeURIComponent(`
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
export async function load(url, context, next) {
    if (url.includes("/node_modules/jsonc-parser/lib/esm/") && url.endsWith(".js")) {
        return { format: "module", source: await readFile(fileURLToPath(url), "utf-8"), shortCircuit: true }
    }
    return next(url, context)
}`)}`,
)
const { validateConfigTypes, getInvalidConfigKeys, resolveSubagentPruneConfig } =
    await import("../lib/config")

let sequence = 0
function fixture() {
    const id = `ses_agent_prune_${process.pid}_${++sequence}`
    const config = buildPruneConfig({ protectedTools: ["edit", "skill"] })
    config.prune.enabled = true
    config.prune.nudge.contextThreshold = 100
    config.prune.nudge.minSavingsRatio = 0.2
    config.prune.nudge.growthTokens = 50
    const logger = testLogger()
    const stateStore = new SessionStateStore()
    const hostPermissions = { global: { dcp_prune: "ask" as const }, agents: {} }
    let messages: WithParts[] = [
        {
            info: {
                id: "user1",
                sessionID: id,
                role: "user",
                agent: "build",
                time: { created: 1 },
            },
            parts: [{ type: "text", text: "start" }],
        } as any,
        {
            info: {
                id: "assistant1",
                sessionID: id,
                role: "assistant",
                time: { created: 2 },
                tokens: {
                    input: 110,
                    output: 999999,
                    reasoning: 888888,
                    cache: { read: 20, write: 10 },
                },
            },
            parts: [
                { type: "step-start" },
                { type: "reasoning", id: "reason1", text: "old thinking ".repeat(50) },
                {
                    type: "tool",
                    id: "part1",
                    callID: "call1",
                    tool: "read",
                    state: {
                        status: "completed",
                        input: { giant: "input ".repeat(5000) },
                        output: "output ".repeat(200),
                        time: { start: 1, end: 2 },
                    },
                },
            ],
        } as any,
        {
            info: {
                id: "user2",
                sessionID: id,
                role: "user",
                agent: "build",
                time: { created: 3 },
            },
            parts: [{ type: "text", text: "next" }],
        } as any,
        {
            info: { id: "assistant2", sessionID: id, role: "assistant", time: { created: 4 } },
            parts: [{ type: "step-start" }],
        } as any,
    ]
    const client = {
        session: {
            messages: async () => ({ data: structuredClone(messages) }),
            get: async () => ({ data: {} }),
        },
    }
    const ctx = { client, config, logger, stateStore, hostPermissions }
    const tool = createAgentPruneTool(ctx)
    const toolCtx = {
        sessionID: id,
        messageID: "current",
        agent: "build",
        directory: "/tmp",
        worktree: "/tmp",
        abort: new AbortController().signal,
        metadata() {},
        ask: async (_request: any) => {},
    }
    return {
        id,
        config,
        logger,
        stateStore,
        hostPermissions,
        client,
        tool,
        toolCtx,
        get messages() {
            return messages
        },
        set messages(v) {
            messages = v
        },
    }
}

function buildRowScopedMessages(sessionID: string): WithParts[] {
    const messages: WithParts[] = []
    for (let row = 1; row <= 5; row++) {
        messages.push({
            info: {
                id: `u${row}`,
                sessionID,
                role: "user",
                time: { created: row * 10 },
            },
            parts: [
                { type: "text", id: `ut${row}`, text: `Question for row ${row}` },
                ...(row === 2
                    ? [{ type: "text", id: "peer_row2", text: "[Peer message · pair row2]\nPeer findings" }]
                    : []),
            ],
        } as any)
        messages.push({
            info: {
                id: `a${row}`,
                sessionID,
                role: "assistant",
                time: { created: row * 10 + 1 },
            },
            parts: [
                { type: "step-start", id: `step${row}` },
                { type: "reasoning", id: `r${row}`, text: `Reasoning for row ${row}` },
                {
                    type: "tool",
                    id: `p${row}`,
                    callID: `c${row}`,
                    tool: row === 2 ? "shell" : "grep",
                    state: {
                        status: "completed",
                        input: { command: `inspect row ${row}` },
                        output: `output for row ${row} `.repeat(100),
                        time: { start: row * 10 + 2, end: row * 10 + 3 },
                    },
                },
                { type: "step-finish", id: `finish${row}`, tokens: { reasoning: 20 } },
            ],
        } as any)
    }
    messages.push({
        info: { id: "u6", sessionID, role: "user", time: { created: 61 } },
        parts: [{ type: "text", id: "ut6", text: "Continue after the final listed turn" }],
    } as any)
    messages.push({
        info: { id: "a6", sessionID, role: "assistant", time: { created: 62 } },
        parts: [{ type: "step-start", id: "step6" }],
    } as any)
    return messages
}

function attachMockListing(state: ReturnType<typeof createSessionState>, compaction: number): void {
    state.delegatedCompressListing = {
        id: "listing_test",
        createdAt: Date.now(),
        compaction,
        rows: [1, 2, 3, 4].map((row) => ({
            row,
            title: `Row ${row}`,
            messageIds: [`u${row}`, `a${row}`],
            startMessageId: `u${row}`,
            endMessageId: `a${row}`,
            messageCount: 2,
            turnCount: 1,
            remainingTokens: 1000,
            lastActiveTurnsAgo: 5 - row,
            topTools: [],
            topFiles: [],
            fingerprints: {},
        })),
    }
}

test("dry run estimates removed output only and changes no pruning state or permission", async () => {
    const f = fixture()
    const result = await f.tool.execute(
        { args: "--dry-run" },
        {
            ...f.toolCtx,
            ask: async () => {
                throw new Error("must not ask")
            },
        },
    )
    const state = f.stateStore.get(f.id)
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.prune.reasoning.size, 0)
    assert.deepEqual(state.prune.batches, [])
    assert.equal(state.prune.preview, null)
    assert.equal(state.stats.totalPruneTokens, 0)
    assert.equal(state.pruneEpisode, undefined)
    assert.deepEqual(f.hostPermissions.global, { dcp_prune: "ask" })
    assert.match(
        result,
        new RegExp(
            `Estimated net tool savings: ${countTokens("output ".repeat(200)) - countTokens(PRUNED_TOOL_OUTPUT_REPLACEMENT)} tokens`,
        ),
    )
    assert.match(result, /Last reported prompt: 140 tokens/)
    assert.doesNotMatch(result, /input input/)
})

test("approval freezes IDs and excludes outputs arriving while waiting", async () => {
    const f = fixture()
    let request: any
    await f.tool.execute(
        { args: "--indexes 1" },
        {
            ...f.toolCtx,
            ask: async (r) => {
                request = r
                f.messages[1].parts.push({
                    ...structuredClone(f.messages[1].parts[2] as any),
                    id: "part_new",
                    callID: "new",
                })
            },
        },
    )
    const state = f.stateStore.get(f.id)
    assert.deepEqual([...state.prune.tools.keys()], ["call1"])
    assert.deepEqual(state.prune.batches[0].toolIds, ["call1"])
    assert.deepEqual(request.always, [])
    assert.equal(request.permission, "dcp_prune")
    assert.match(request.patterns[0], /^batch:/)
    assert.deepEqual(
        request.metadata.selection.map((g: any) => [g.tool, g.count]),
        [["read", 1]],
    )
    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)
    assert.equal((outbound[1].parts[2] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.equal((outbound[1].parts[3] as any).state.output, "output ".repeat(200))
})

test("target mutation after approval fails closed", async () => {
    const f = fixture()
    await assert.rejects(
        f.tool.execute(
            { args: "" },
            {
                ...f.toolCtx,
                ask: async () => {
                    ;(f.messages[1].parts[2] as any).state.output = "changed"
                },
            },
        ),
        /changed or unavailable/,
    )
    assert.equal(f.stateStore.get(f.id).prune.tools.size, 0)
    assert.deepEqual(f.stateStore.get(f.id).prune.batches, [])
})

test("permission rejection prunes nothing and rearms only after reported growth", async () => {
    const f = fixture()
    await assert.rejects(
        f.tool.execute(
            { args: "" },
            {
                ...f.toolCtx,
                ask: async () => {
                    throw Object.assign(new Error("declined"), { name: "RejectedError" })
                },
            },
        ),
    )
    const state = f.stateStore.get(f.id)
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.stats.totalPruneTokens, 0)
    let outbound = structuredClone(f.messages)
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, outbound)
    assert.equal(outbound.length, 4)
    assert.doesNotMatch((outbound[1].parts[2] as any).state.output, /DCP prune opportunity/)
    ;(f.messages[1].info as any).tokens.input = 160
    outbound = structuredClone(f.messages)
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, outbound)
    assert.equal(outbound.length, 4)
    assert.match((outbound[1].parts[2] as any).state.output, /DCP prune opportunity/)
})

test("nonpermission failures do not record a decline baseline", async () => {
    const f = fixture()
    await assert.rejects(
        f.tool.execute(
            { args: "" },
            {
                ...f.toolCtx,
                ask: async () => {
                    throw new Error("transport")
                },
            },
        ),
    )
    assert.equal(f.stateStore.get(f.id).pruneEpisode?.baseline, undefined)
    assert.equal(f.stateStore.get(f.id).prune.tools.size, 0)
})

test("all matches slash defaults and includes eligible reasoning implicitly", async () => {
    const f = fixture()
    await f.tool.execute({ args: "all" }, f.toolCtx)
    assert.deepEqual([...f.stateStore.get(f.id).prune.tools.keys()], ["call1"])
    assert.deepEqual([...f.stateStore.get(f.id).prune.reasoning.keys()], ["reason1"])
})

for (const args of ["all", "all --tool-arguments", "all --tool-arguments --tools task"]) {
    test(`agent shorthand preserves task components: ${args}`, async () => {
        const f = fixture()
        f.messages[1].parts.push({
            type: "tool",
            id: "worker-part",
            callID: "worker",
            tool: "task",
            state: {
                status: "completed",
                input: { prompt: "brief" },
                output: "finding",
                time: { start: 1, end: 2 },
            },
        } as any)
        const source = structuredClone(f.messages)
        await f.tool.execute({ args }, f.toolCtx)
        const state = f.stateStore.get(f.id)
        assert.equal(state.prune.tools.has("worker"), false)
        assert.equal(state.prune.toolArguments.has("worker"), false)
        assert.deepEqual([...state.prune.reasoning.keys()], ["reason1"])
        const outbound = structuredClone(f.messages)
        prune(state, f.logger, f.config, outbound)
        const worker = outbound[1].parts.find(
            (part) => part.type === "tool" && part.callID === "worker",
        )
        assert.deepEqual(worker, source[1].parts[3])
        assert.deepEqual(f.messages, source)
    })
}

test("agent explicit task arguments-only selection retains findings after approval refetch", async () => {
    const f = fixture()
    const part = f.messages[1].parts[2] as any
    part.tool = "task"
    part.state.input = { prompt: "brief" }
    part.state.output = "finding"
    const source = structuredClone(f.messages)
    await f.tool.execute(
        { args: "--tools task --tool-arguments --skip-subagents-outputs --skip-subagents-outputs" },
        f.toolCtx,
    )
    const state = f.stateStore.get(f.id)
    assert.deepEqual(state.prune.batches[0].toolIds, [])
    assert.deepEqual(state.prune.batches[0].argumentToolIds, ["call1"])
    assert.equal(state.prune.batches[0].defaultEstTokens, 0)
    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)
    assert.deepEqual((outbound[1].parts[2] as any).state.input, {})
    assert.equal((outbound[1].parts[2] as any).state.output, "finding")
    assert.deepEqual(f.messages, source)
})

test("agent explicit non-all task selection removes both components", async () => {
    const f = fixture()
    const part = f.messages[1].parts[2] as any
    part.tool = "task"
    part.state.input = { prompt: "brief" }
    part.state.output = "finding"
    await f.tool.execute({ args: "--tools task --tool-arguments" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    assert.deepEqual(state.prune.batches[0].toolIds, ["call1"])
    assert.deepEqual(state.prune.batches[0].argumentToolIds, ["call1"])
    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)
    assert.deepEqual((outbound[1].parts[2] as any).state.input, {})
    assert.equal((outbound[1].parts[2] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
})

test("agent output skip without arguments rejects no-op tools but can select reasoning", async () => {
    const f = fixture()
    await assert.rejects(
        f.tool.execute({ args: "--skip-tool-outputs" }, f.toolCtx),
        /No meaningful eligible selection/,
    )
    const state = f.stateStore.get(f.id)
    assert.deepEqual(state.prune.batches, [])
    assert.equal(state.stats.totalPruneTokens, 0)
    await f.tool.execute({ args: "--tools * --skip-tool-outputs --reasoning" }, f.toolCtx)
    const reasoningBatch = f.stateStore.get(f.id).prune.batches.at(-1) as any
    assert.deepEqual([...state.prune.reasoning.keys()], ["reason1"])
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.prune.toolArguments.size, 0)
    assert.equal(state.prune.batches.length, 1)
    assert.deepEqual(reasoningBatch.toolIds, [])
    assert.equal(reasoningBatch.reasoningCount, 1)
    assert.ok(reasoningBatch.reasoningTokens > 0)
    assert.equal(state.stats.totalPruneTokens, reasoningBatch.reasoningTokens)
    assert.equal(state.stats.pruneTokenCounter, 0)
    const unpruneNotice: string[] = []
    await handleUnpruneCommand({
        client: fakeClient(unpruneNotice),
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: [],
    })
    assert.match(unpruneNotice.join("\n"), /No manual prunes to revert/)
    assert.equal(state.prune.batches.length, 1)
    assert.equal(state.prune.reasoning.has("reason1"), true)
    assert.equal(state.stats.totalPruneTokens, reasoningBatch.reasoningTokens)
})

test("agent parser rejects the unapproved positive output flag", async () => {
    const f = fixture()
    await assert.rejects(
        f.tool.execute({ args: "--tool-outputs" }, f.toolCtx),
        /Unknown option: --tool-outputs/,
    )
    assert.deepEqual(f.stateStore.get(f.id).prune.batches, [])
})

test("agent task input exclusion retains completed briefs while removing findings", async () => {
    const f = fixture()
    const part = f.messages[1].parts[2] as any
    part.tool = "task"
    part.state.input = { prompt: "brief" }
    part.state.output = "finding"
    await f.tool.execute(
        { args: "--tools task --tool-arguments --skip-subagents-inputs" },
        f.toolCtx,
    )
    const state = f.stateStore.get(f.id)
    assert.deepEqual(state.prune.batches[0].toolIds, ["call1"])
    assert.deepEqual(state.prune.batches[0].argumentToolIds, [])
    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)
    assert.deepEqual((outbound[1].parts[2] as any).state.input, { prompt: "brief" })
    assert.equal((outbound[1].parts[2] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
})

test("agent task input exclusion prevents errored scrubs even with argument opt-in", async () => {
    const f = fixture()
    const part = f.messages[1].parts[2] as any
    part.tool = "task"
    part.state = {
        status: "error",
        input: { prompt: "brief", timeout: 1 },
        error: "retained error",
        time: { start: 1, end: 2 },
    }
    const source = structuredClone(f.messages)
    await assert.rejects(
        f.tool.execute(
            { args: "--tools task --tool-arguments --skip-subagents-inputs" },
            f.toolCtx,
        ),
        /No meaningful eligible selection/,
    )
    const state = f.stateStore.get(f.id)
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.prune.toolArguments.size, 0)
    assert.deepEqual(state.prune.batches, [])
    assert.equal(state.stats.totalPruneTokens, 0)
    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)
    assert.deepEqual(outbound, source)
    assert.deepEqual(f.messages, source)
})

test("agent approval refetch invalidates a completed task that becomes errored under input protection", async () => {
    const f = fixture()
    const part = f.messages[1].parts[2] as any
    part.tool = "task"
    part.state.input = { prompt: "brief", timeout: 1 }
    part.state.output = "finding"
    await assert.rejects(
        f.tool.execute(
            { args: "--tools task --tool-arguments --skip-subagents-inputs" },
            {
                ...f.toolCtx,
                ask: async () => {
                    part.state = {
                        status: "error",
                        input: { prompt: "brief", timeout: 1 },
                        error: "retained error",
                        time: { start: 1, end: 2 },
                    }
                },
            },
        ),
        /changed or unavailable/,
    )
    const state = f.stateStore.get(f.id)
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.prune.toolArguments.size, 0)
    assert.deepEqual(state.prune.batches, [])
    assert.equal(state.stats.totalPruneTokens, 0)
})

test("agent arguments-only approval rejects changed retained output rather than reusing its estimate", async () => {
    const f = fixture()
    const part = f.messages[1].parts[2] as any
    part.tool = "task"
    part.state.input = { prompt: "brief" }
    part.state.output = "finding"
    await assert.rejects(
        f.tool.execute(
            { args: "--tools task --tool-arguments --skip-subagents-outputs" },
            {
                ...f.toolCtx,
                ask: async () => {
                    part.state.output = "changed retained finding"
                },
            },
        ),
        /changed or unavailable/,
    )
    const state = f.stateStore.get(f.id)
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.prune.toolArguments.size, 0)
    assert.deepEqual(state.prune.batches, [])
    assert.equal(state.stats.totalPruneTokens, 0)
})

test("agent approval and commit counts omit skipped tasks and preserve frozen ordinary IDs", async () => {
    const f = fixture()
    ;(f.messages[1].parts[2] as any).tool = "webfetch"
    f.messages[1].parts.push({
        type: "tool",
        id: "worker-part",
        callID: "worker",
        tool: "task",
        state: {
            status: "completed",
            input: { prompt: "brief" },
            output: "finding",
            time: { start: 1, end: 2 },
        },
    } as any)
    let approval: any
    const result = await f.tool.execute(
        { args: "--tools * --tool-arguments --skip-subagents" },
        {
            ...f.toolCtx,
            ask: async (request) => {
                approval = request
                f.messages[1].parts.push({
                    ...structuredClone(f.messages[1].parts[2] as any),
                    id: "unseen-part",
                    callID: "unseen",
                })
            },
        },
    )
    const state = f.stateStore.get(f.id)
    assert.deepEqual(
        approval.metadata.selection.map(({ tool, count }: any) => [tool, count]),
        [["webfetch", 1]],
    )
    assert.equal(approval.metadata.savings, state.prune.batches[0].estTokens)
    assert.deepEqual(state.prune.batches[0].toolIds, ["call1"])
    assert.deepEqual(state.prune.batches[0].argumentToolIds, ["call1"])
    assert.match(result, /Pruned 1 tool outputs/)
    assert.equal(state.prune.tools.has("worker"), false)
    assert.equal(state.prune.toolArguments.has("worker"), false)
    assert.equal(state.prune.tools.has("unseen"), false)
    assert.equal(state.prune.toolArguments.has("unseen"), false)
})

test("aborted argument-only approval commits no component marks", async () => {
    const f = fixture()
    ;(f.messages[1].parts[2] as any).tool = "webfetch"
    const controller = new AbortController()
    await assert.rejects(
        f.tool.execute(
            { args: "--tool-arguments --skip-tool-outputs" },
            { ...f.toolCtx, abort: controller.signal, ask: async () => controller.abort() },
        ),
        /invalidated/,
    )
    const state = f.stateStore.get(f.id)
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.prune.toolArguments.size, 0)
    assert.deepEqual(state.prune.batches, [])
    assert.equal(state.stats.totalPruneTokens, 0)
})

test("nudge preview remains tied to its advertised explicit wildcard request, not the alternative all alias", async () => {
    const f = fixture()
    f.messages[1].parts.push({
        type: "tool",
        id: "worker-part",
        callID: "worker",
        tool: "task",
        state: {
            status: "completed",
            input: { prompt: "brief" },
            output: "finding ".repeat(1000),
            time: { start: 1, end: 2 },
        },
    } as any)
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const outbound = structuredClone(f.messages)
    await appendPruneNudge(f.stateStore.get(f.id), f.config, f.logger, f.hostPermissions, outbound)
    assert.equal(outbound.length, 4)
    const text = (outbound[1].parts[3] as any).state.output
    assert.match(text, /task \| 1 \|/)
    assert.match(text, /Use args "--older-than 1 --tools \* --reasoning"/)
    assert.match(
        text,
        /Alternatively args "all" selects only the top 5 eligible tool groups plus reasoning while preserving task inputs and outputs/,
    )
    const aliasPreview = await f.tool.execute({ args: "all --dry-run" }, f.toolCtx)
    assert.doesNotMatch(aliasPreview, /task \|/)
})

test("agent rank preserves original output weights for flagged pruning and argument upgrades", async () => {
    const f = fixture()
    f.messages[1].parts.push({
        ...structuredClone(f.messages[1].parts[2] as any),
        id: "output-heavy-part",
        callID: "output-heavy",
        tool: "webfetch",
        state: {
            status: "completed",
            input: { flag: true },
            output: "other output ".repeat(1000),
            time: { start: 1, end: 2 },
        },
    })
    const preview = await f.tool.execute({ args: "--top-1 --tool-arguments --dry-run" }, f.toolCtx)
    const expected =
        countTokens('{"flag":true} ' + "other output ".repeat(1000)) -
        countTokens("{} " + PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.match(preview, new RegExp(`1 webfetch \\| 1 \\| ${expected}(?:\\n|$)`))
    await f.tool.execute({ args: "--top-1 --tool-arguments" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    assert.deepEqual([...state.prune.tools.keys()], ["output-heavy"])
    assert.deepEqual([...state.prune.toolArguments.keys()], ["output-heavy"])
    ;(f.messages[2].info as any).model = { providerID: "test", modelID: "test" }
    await handleUnpruneCommand({
        client: { session: { prompt: async () => ({}) } },
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: [],
    })
    await f.tool.execute({ args: "--tools *" }, f.toolCtx)
    await f.tool.execute({ args: "--top-1 --tool-arguments" }, f.toolCtx)
    assert.deepEqual(state.prune.batches.at(-1)?.toolIds, [])
    assert.deepEqual(state.prune.batches.at(-1)?.argumentToolIds, ["output-heavy"])
})

test("agent default preview rows exclude retained large arguments", async () => {
    const f = fixture()
    const expected =
        countTokens(
            JSON.stringify({ giant: "input ".repeat(5000) }) + " " + "output ".repeat(200),
        ) -
        countTokens(
            JSON.stringify({ giant: "input ".repeat(5000) }) + " " + PRUNED_TOOL_OUTPUT_REPLACEMENT,
        )
    const result = await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    assert.match(result, new RegExp(`1 read \\| 1 \\| ${expected}(?:\\n|$)`))
})

test("agent all requires explicit argument opt-in and records signed component totals", async () => {
    const f = fixture()
    const source = f.messages[1].parts[2] as any
    source.tool = "webfetch"
    source.state.output = "small"
    const input = JSON.stringify(source.state.input)
    const expectedDefault =
        countTokens(input + " small") - countTokens(input + " " + PRUNED_TOOL_OUTPUT_REPLACEMENT)
    const expectedArguments =
        countTokens(input + " " + PRUNED_TOOL_OUTPUT_REPLACEMENT) -
        countTokens("{} " + PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.ok(expectedDefault < 0)
    await f.tool.execute({ args: "all --tool-arguments" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    assert.deepEqual(state.prune.batches[0].toolIds, ["call1"])
    assert.deepEqual(state.prune.batches[0].argumentToolIds, ["call1"])
    assert.equal(state.prune.batches[0].defaultEstTokens, expectedDefault)
    assert.equal(state.prune.batches[0].argumentEstTokens, expectedArguments)
    const reasoningTokens = state.prune.batches[0].reasoningTokens ?? 0
    assert.ok(reasoningTokens > 0)
    assert.equal(state.stats.totalPruneTokens, expectedDefault + expectedArguments + reasoningTokens)
    assert.equal(state.stats.toolDefaultPruneTokens, expectedDefault)
    assert.equal(state.stats.toolArgumentPruneTokens, expectedArguments)
})

test("agent argument dry-run leaves both component ledgers and counters untouched", async () => {
    const f = fixture()
    await f.tool.execute(
        { args: "all --tool-arguments --dry-run" },
        {
            ...f.toolCtx,
            ask: async () => {
                throw new Error("dry-run must not ask")
            },
        },
    )
    const state = f.stateStore.get(f.id)
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.prune.toolArguments.size, 0)
    assert.deepEqual(state.prune.batches, [])
    assert.equal(state.stats.totalPruneTokens, 0)
    assert.equal(state.stats.toolDefaultPruneTokens, 0)
    assert.equal(state.stats.toolArgumentPruneTokens, 0)
})

test("agent argument changes during approval fail closed without partial component marks", async () => {
    const f = fixture()
    ;(f.messages[1].parts[2] as any).tool = "webfetch"
    await assert.rejects(
        f.tool.execute(
            { args: "--tool-arguments" },
            {
                ...f.toolCtx,
                ask: async () => {
                    ;(f.messages[1].parts[2] as any).state.input = { new: "changed" }
                },
            },
        ),
        /changed or unavailable/,
    )
    const state = f.stateStore.get(f.id)
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.prune.toolArguments.size, 0)
    assert.deepEqual(state.prune.batches, [])
    assert.equal(state.stats.totalPruneTokens, 0)
})

test("agent argument upgrade records only newly owned arguments and remains idempotent", async () => {
    const f = fixture()
    ;(f.messages[1].parts[2] as any).tool = "webfetch"
    await f.tool.execute({ args: "all" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    const defaultTotal = state.stats.totalPruneTokens
    assert.equal(state.prune.toolArguments.size, 0)
    await f.tool.execute({ args: "--tools webfetch --tool-arguments" }, f.toolCtx)
    assert.deepEqual(state.prune.batches[1].toolIds, [])
    assert.deepEqual(state.prune.batches[1].argumentToolIds, ["call1"])
    assert.equal(state.prune.batches[1].defaultEstTokens, 0)
    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)
    const outboundTool = outbound
        .flatMap((message) => message.parts)
        .find((part) => part.type === "tool" && part.callID === "call1") as any
    assert.deepEqual(outboundTool.state.input, {})
    assert.deepEqual((f.messages[1].parts[2] as any).state.input, { giant: "input ".repeat(5000) })
    await assert.rejects(
        f.tool.execute({ args: "--tools webfetch --tool-arguments" }, f.toolCtx),
        /No meaningful/,
    )
    assert.equal(state.prune.batches.length, 2)
    ;(f.messages[2].info as any).model = { providerID: "test", modelID: "test" }
    await handleUnpruneCommand({
        client: { session: { prompt: async () => ({}) } },
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: [],
    })
    assert.equal(state.stats.totalPruneTokens, defaultTotal)
    assert.equal(state.prune.tools.has("call1"), true)
    assert.equal(state.prune.toolArguments.size, 0)
})

test("host-cleared completed output contributes no nudge savings or prune stats", async () => {
    const f = fixture()
    ;(f.messages[1].parts[2] as any).state.time.compacted = 9
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    const outbound = structuredClone(f.messages)
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, outbound)
    assert.equal(outbound.length, 4)
    await assert.rejects(f.tool.execute({ args: "" }, f.toolCtx), /No meaningful/)
    assert.equal(state.stats.totalPruneTokens, 0)
})

test("late pre-prune usage cannot establish baseline before the pruned request report", async () => {
    const f = fixture()
    ;(f.messages[0].info as any).model = { providerID: "test", modelID: "test" }
    ;(f.messages[2].info as any).model = { providerID: "test", modelID: "test" }
    await f.tool.execute({ args: "" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    ;(f.messages[3].info as any).tokens = { input: 260000, cache: { read: 0, write: 0 } }
    await appendPruneNudge(
        state,
        f.config,
        f.logger,
        f.hostPermissions,
        structuredClone(f.messages),
    )
    assert.equal(state.pruneEpisode?.baseline, undefined)
    const history = structuredClone(f.messages)
    f.messages.push({
        info: { id: "assistant_pruned", sessionID: f.id, role: "assistant", time: { created: 5 } },
        parts: [],
    } as any)
    const handler = createChatMessageTransformHandler(
        f.client,
        f.stateStore,
        f.logger,
        f.config,
        f.hostPermissions,
        "/tmp",
    )
    await handler({}, { messages: history })
    assert.equal(state.pruneEpisode?.baseline, undefined)
    ;(f.messages[4].info as any).tokens = { input: 190000, cache: { read: 0, write: 0 } }
    await appendPruneNudge(
        state,
        f.config,
        f.logger,
        f.hostPermissions,
        structuredClone(f.messages),
    )
    assert.equal(state.pruneEpisode?.baseline, 190000)
})

test("explicit reasoning removes eligible reasoning and leaves tools alone", async () => {
    const f = fixture()
    await f.tool.execute({ args: "--reasoning" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    assert.deepEqual([...state.prune.reasoning.keys()], ["reason1"])
    assert.equal(state.prune.tools.size, 0)
    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)
    assert.deepEqual(
        outbound[1].parts.map((p) => p.type),
        ["step-start", "tool"],
    )
})

test("reported prompt totals exclude generation and honor compaction cutoff", () => {
    const f = fixture()
    const state = createSessionState()
    assert.equal(reportedPrompt(state, f.messages)?.tokens, 140)
    state.lastCompaction = 3
    assert.equal(reportedPrompt(state, f.messages), undefined)
})

test("nudge is delivered inside tool result, persists in that same tool result across later requests without moving, and disappears when pruned or compressed", async () => {
    const f = fixture()
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    const first = structuredClone(f.messages)
    await Promise.all([
        appendPruneNudge(state, f.config, f.logger, f.hostPermissions, first),
        appendPruneNudge(state, f.config, f.logger, f.hostPermissions, structuredClone(f.messages)),
    ])
    assert.equal(first.length, 4)
    assert.equal(f.messages.length, 4)
    assert.match(
        (first[1].parts[2] as any).state.output,
        /Native approval is required before pruning/,
    )
    // On a later request with a new tool call (below growthTokens), reminder stays in call1 and does not move to call2
    const next = structuredClone(first)
    next[3].parts.push({
        type: "tool",
        id: "part2",
        callID: "call2",
        tool: "grep",
        state: {
            status: "completed",
            input: { pattern: "foo" },
            output: "grep output",
            time: { start: 3, end: 4 },
        },
    } as any)
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, next, [], "call2")
    assert.equal(next.length, 4)
    assert.match(
        (next[1].parts[2] as any).state.output,
        /Native approval is required before pruning/,
    )
    assert.doesNotMatch((next[3].parts[1] as any).state.output, /DCP prune opportunity/)
    // When call1 is pruned, the reminder disappears with that tool output
    state.prune.tools.set("call1", 100)
    const prunedOutbound = structuredClone(first)
    prune(state, f.logger, f.config, prunedOutbound)
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, prunedOutbound)
    assert.equal((prunedOutbound[1].parts[2] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.doesNotMatch((prunedOutbound[1].parts[2] as any).state.output, /DCP prune opportunity/)

    const other = createSessionState()
    other.currentTurn = 2
    const isolated = structuredClone(f.messages)
    await appendPruneNudge(other, f.config, f.logger, f.hostPermissions, isolated)
    assert.equal(isolated.length, 4)
    assert.match((isolated[1].parts[2] as any).state.output, /DCP prune opportunity/)
})

test("strict threshold excludes equality and permits first notification above", async () => {
    const f = fixture()
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    f.config.prune.nudge.contextThreshold = 140
    const state = f.stateStore.get(f.id)
    const equal = structuredClone(f.messages)
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, equal)
    assert.equal(equal.length, 4)
    assert.doesNotMatch((equal[1].parts[2] as any).state.output, /DCP prune opportunity/)
    ;(f.messages[1].info as any).tokens.input = 111
    const above = structuredClone(f.messages)
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, above)
    assert.equal(above.length, 4)
    assert.match((above[1].parts[2] as any).state.output, /DCP prune opportunity/)
})

test("approval baseline waits for a subsequent report rather than old prompt", async () => {
    const f = fixture()
    await f.tool.execute({ args: "" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    await appendPruneNudge(
        state,
        f.config,
        f.logger,
        f.hostPermissions,
        structuredClone(f.messages),
    )
    assert.equal(state.pruneEpisode?.baseline, undefined)
    ;(f.messages[0].info as any).model = { providerID: "test", modelID: "test" }
    ;(f.messages[2].info as any).model = { providerID: "test", modelID: "test" }
    const handler = createChatMessageTransformHandler(
        f.client,
        f.stateStore,
        f.logger,
        f.config,
        f.hostPermissions,
        "/tmp",
    )
    await handler({}, { messages: structuredClone(f.messages) })
    f.messages.push({
        info: {
            id: "post_prune",
            sessionID: f.id,
            role: "assistant",
            time: { created: 5 },
            tokens: { input: 90, cache: { read: 0, write: 0 } },
        },
        parts: [],
    } as any)
    await appendPruneNudge(
        state,
        f.config,
        f.logger,
        f.hostPermissions,
        structuredClone(f.messages),
    )
    assert.equal(state.pruneEpisode?.baseline, 90)
})

test("notification suppression survives restart and resets on compaction", async () => {
    const f = fixture()
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    await appendPruneNudge(
        state,
        f.config,
        f.logger,
        f.hostPermissions,
        structuredClone(f.messages),
    )
    await saveSessionState(state, f.logger)
    const restarted = createSessionState()
    await ensureSessionInitialized(
        { session: { get: async () => ({ data: {} }) } },
        restarted,
        f.id,
        f.logger,
        f.messages,
    )
    const outbound = structuredClone(f.messages)
    await appendPruneNudge(restarted, f.config, f.logger, f.hostPermissions, outbound)
    assert.equal(outbound.length, 4)
    resetOnCompaction(restarted)
    assert.equal(restarted.pruneEpisode, undefined)
})

test("effective host allow and deny block tool execution and nudges when config is ask", async () => {
    for (const permission of ["allow", "deny"] as const) {
        const f = fixture()
        ;(f.hostPermissions.global as any).dcp_prune = permission
        await assert.rejects(f.tool.execute({ args: "" }, f.toolCtx), /requires host ask/)
        const outbound = structuredClone(f.messages)
        await appendPruneNudge(
            f.stateStore.get(f.id),
            f.config,
            f.logger,
            f.hostPermissions,
            outbound,
        )
        assert.equal(outbound.length, 4)
        assert.equal(f.stateStore.get(f.id).prune.tools.size, 0)
    }
})

test("config prune.permission allow mutates state with host allow while calling toolCtx.ask and preserving invariants", async () => {
    const f = fixture()
    f.config.prune.permission = "allow"
    ;(f.hostPermissions.global as any).dcp_prune = "allow"
    const asks: any[] = []
    await f.tool.execute(
        { args: "" },
        {
            ...f.toolCtx,
            ask: async (req: any) => {
                asks.push(req)
            },
        },
    )
    assert.equal(asks.length, 1)
    assert.equal(asks[0].permission, "dcp_prune")
    assert.equal(f.stateStore.get(f.id).prune.tools.has("call1"), true)

    // Subagent prune-only execution succeeds in allow mode and persists pruned tool state
    const subF = fixture()
    subF.config.prune.permission = "allow"
    ;(subF.hostPermissions.global as any).dcp_prune = "allow"
    subF.client.session.get = async () => ({ data: { parentID: "parent" } }) as any
    const subResult = await subF.tool.execute({ args: "" }, subF.toolCtx)
    assert.match(subResult, /Pruned 1 tool outputs/)
    assert.equal(subF.stateStore.get(subF.id).isSubAgent, true)
    assert.equal(subF.stateStore.get(subF.id).prune.tools.has("call1"), true)

    // Frozen target hash drift during toolCtx.ask still aborts commit in allow mode
    const driftF = fixture()
    driftF.config.prune.permission = "allow"
    ;(driftF.hostPermissions.global as any).dcp_prune = "allow"
    await assert.rejects(
        driftF.tool.execute(
            { args: "" },
            {
                ...driftF.toolCtx,
                ask: async () => {
                    ;(driftF.messages[1].parts[2] as any).state.output = "mutated output during ask"
                },
            },
        ),
        /changed or unavailable/,
    )
    assert.equal(driftF.stateStore.get(driftF.id).prune.tools.size, 0)

    // Abort signal during toolCtx.ask still aborts commit in allow mode
    const abortF = fixture()
    abortF.config.prune.permission = "allow"
    ;(abortF.hostPermissions.global as any).dcp_prune = "allow"
    const controller = new AbortController()
    await assert.rejects(
        abortF.tool.execute(
            { args: "" },
            {
                ...abortF.toolCtx,
                abort: controller.signal,
                ask: async () => {
                    controller.abort()
                },
            },
        ),
        /invalidated/,
    )
    assert.equal(abortF.stateStore.get(abortF.id).prune.tools.size, 0)
})

test("config prune.permission allow respects explicit ask and deny overrides and nudge visibility", async () => {
    // Explicit session ask override still prompts via toolCtx.ask and honours rejection
    const askF = fixture()
    askF.config.prune.permission = "allow"
    ;(askF.hostPermissions.global as any).dcp_prune = "allow"
    askF.client.session.get = async () =>
        ({
            data: { permission: [{ permission: "dcp_prune", pattern: "*", action: "ask" }] },
        }) as any
    const asks: any[] = []
    await assert.rejects(
        askF.tool.execute(
            { args: "" },
            {
                ...askF.toolCtx,
                ask: async (req: any) => {
                    asks.push(req)
                    throw new Error("user rejected prompt")
                },
            },
        ),
        /user rejected prompt/,
    )
    assert.equal(asks.length, 1)
    assert.equal(askF.stateStore.get(askF.id).prune.tools.size, 0)

    // Explicit host deny override blocks before toolCtx.ask
    const denyF = fixture()
    denyF.config.prune.permission = "allow"
    ;(denyF.hostPermissions.global as any).dcp_prune = "deny"
    let denyAsked = false
    await assert.rejects(
        denyF.tool.execute(
            { args: "" },
            {
                ...denyF.toolCtx,
                ask: async () => {
                    denyAsked = true
                },
            },
        ),
        /requires host ask/,
    )
    assert.equal(denyAsked, false)

    // Config prune.permission = deny blocks even if host is allow
    const configDenyF = fixture()
    configDenyF.config.prune.permission = "deny"
    ;(configDenyF.hostPermissions.global as any).dcp_prune = "allow"
    let configDenyAsked = false
    await assert.rejects(
        configDenyF.tool.execute(
            { args: "" },
            {
                ...configDenyF.toolCtx,
                ask: async () => {
                    configDenyAsked = true
                },
            },
        ),
        /DCP prune disabled/,
    )
    assert.equal(configDenyAsked, false)

    // Nudge is visible when config is allow and effective permission is allow or ask, blocked on deny
    const nudgeAllowF = fixture()
    assert.match(nudgeAllowF.tool.description, /Configured prune permission: ask\./)
    nudgeAllowF.config.prune.permission = "allow"
    ;(nudgeAllowF.hostPermissions.global as any).dcp_prune = "allow"
    const allowTool = createAgentPruneTool({
        client: nudgeAllowF.client,
        stateStore: nudgeAllowF.stateStore,
        logger: nudgeAllowF.logger,
        config: nudgeAllowF.config,
        hostPermissions: nudgeAllowF.hostPermissions,
    })
    assert.match(allowTool.description, /Configured prune permission: allow\./)
    assert.match(allowTool.description, /Primary follows dcp-pruning/)
    assert.match(allowTool.description, /subagents act on reminders \(no dcp-pruning\/--dry-run\)/)
    assert.match(allowTool.description, /Prune shell,grep first; keep active read\/serena_find_symbol/)
    assert.ok(allowTool.description.length <= 800, `dcp_prune description too long: ${allowTool.description.length}`)
    assert.doesNotMatch(allowTool.description, /not compress|manual compression|<compress triggered manually>/)
    await nudgeAllowF.tool.execute({ args: "--dry-run" }, nudgeAllowF.toolCtx)
    const outboundAllow = structuredClone(nudgeAllowF.messages)
    await appendPruneNudge(
        nudgeAllowF.stateStore.get(nudgeAllowF.id),
        nudgeAllowF.config,
        nudgeAllowF.logger,
        nudgeAllowF.hostPermissions,
        outboundAllow,
    )
    assert.equal(outboundAllow.length, 4)
    const allowNudgeText = (outboundAllow[1].parts[2] as any).state.output
    assert.match(allowNudgeText, /load the dcp-pruning skill and use dcp_prune\. Use args/)
    assert.match(
        allowNudgeText,
        /Autonomous pruning is enabled\. Decide whether this substantial batch is no longer needed, then execute without asking the human for a separate go-ahead\./,
    )
    assert.doesNotMatch(allowNudgeText, /Native approval is required/)
    assert.doesNotMatch(allowNudgeText, /not compress|manual compression|<compress triggered manually>/)

    // When config is allow and session rule overrides to ask, nudge retains native approval guidance
    const nudgeAskOverrideF = fixture()
    nudgeAskOverrideF.config.prune.permission = "allow"
    ;(nudgeAskOverrideF.hostPermissions.global as any).dcp_prune = "allow"
    await nudgeAskOverrideF.tool.execute({ args: "--dry-run" }, nudgeAskOverrideF.toolCtx)
    const outboundAskOverride = structuredClone(nudgeAskOverrideF.messages)
    await appendPruneNudge(
        nudgeAskOverrideF.stateStore.get(nudgeAskOverrideF.id),
        nudgeAskOverrideF.config,
        nudgeAskOverrideF.logger,
        nudgeAskOverrideF.hostPermissions,
        outboundAskOverride,
        [{ permission: "dcp_prune", pattern: "*", action: "ask" }],
    )
    assert.equal(outboundAskOverride.length, 4)
    const askNudgeText = (outboundAskOverride[1].parts[2] as any).state.output
    assert.match(askNudgeText, /load the dcp-pruning skill and use dcp_prune\. Use args/)
    assert.match(
        askNudgeText,
        /Native approval is required before pruning; this opportunity does not grant approval\./,
    )
    assert.doesNotMatch(askNudgeText, /Autonomous pruning is enabled/)
    assert.doesNotMatch(askNudgeText, /not compress|manual compression|<compress triggered manually>/)

    const nudgeDenyF = fixture()
    nudgeDenyF.config.prune.permission = "allow"
    await nudgeDenyF.tool.execute({ args: "--dry-run" }, nudgeDenyF.toolCtx)
    ;(nudgeDenyF.hostPermissions.global as any).dcp_prune = "deny"
    const outboundDeny = structuredClone(nudgeDenyF.messages)
    await appendPruneNudge(
        nudgeDenyF.stateStore.get(nudgeDenyF.id),
        nudgeDenyF.config,
        nudgeDenyF.logger,
        nudgeDenyF.hostPermissions,
        outboundDeny,
    )
    assert.equal(outboundDeny.length, 4)
    assert.doesNotMatch((outboundDeny[1].parts[2] as any).state.output, /DCP prune opportunity/)
})

test("config validates opt-in fields and accepts allow while rejecting invalid permissions and ratios", () => {
    const f = fixture()
    assert.deepEqual(validateConfigTypes({ prune: f.config.prune }), [])
    assert.deepEqual(getInvalidConfigKeys({ prune: f.config.prune }), [])
    assert.deepEqual(
        validateConfigTypes({
            prune: { permission: "allow" },
        }),
        [],
    )
    assert.deepEqual(
        validateConfigTypes({
            prune: { permission: "invalid", nudge: { minSavingsRatio: 1.1 } },
        }).map((e) => e.key),
        ["prune.permission", "prune.nudge.minSavingsRatio"],
    )
})

test("missing targets after approval fail closed", async () => {
    const f = fixture()
    await assert.rejects(
        f.tool.execute(
            { args: "" },
            {
                ...f.toolCtx,
                ask: async () => {
                    f.messages[1].parts.splice(2, 1)
                },
            },
        ),
        /changed or unavailable/,
    )
    assert.equal(f.stateStore.get(f.id).prune.tools.size, 0)
})

test("pending approval prevents overlapping proposals and nudges", async () => {
    const f = fixture()
    let release!: () => void
    let asked!: () => void
    const ready = new Promise<void>((resolve) => {
        asked = resolve
    })
    const pending = new Promise<void>((resolve) => {
        release = resolve
    })
    const first = f.tool.execute(
        { args: "" },
        {
            ...f.toolCtx,
            ask: async () => {
                asked()
                await pending
            },
        },
    )
    await ready
    await assert.rejects(f.tool.execute({ args: "" }, f.toolCtx), /already pending/)
    const outbound = structuredClone(f.messages)
    await appendPruneNudge(f.stateStore.get(f.id), f.config, f.logger, f.hostPermissions, outbound)
    assert.equal(outbound.length, 4)
    release()
    await first
})

test("self-protected dcp_prune outputs survive wildcard selection and automatic pruning", async () => {
    const f = fixture()
    ;(f.messages[1].parts[2] as any).tool = "dcp_prune"
    await assert.rejects(f.tool.execute({ args: "--tools *" }, f.toolCtx), /No meaningful/)
    const state = f.stateStore.get(f.id)
    state.prune.tools.set("call1", 200)
    state.prune.explicitTools.add("call1")
    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)
    assert.equal((outbound[1].parts[2] as any).state.output, "output ".repeat(200))
})

test("session permission allows and denies are rejected before approval", async () => {
    for (const action of ["allow", "deny"] as const) {
        const f = fixture()
        f.client.session.get = async () =>
            ({
                data: { permission: [{ permission: "dcp_prune", pattern: "batch:*", action }] },
            }) as any
        await assert.rejects(
            f.tool.execute(
                { args: "" },
                {
                    ...f.toolCtx,
                    ask: async () => {
                        throw new Error("unexpected ask")
                    },
                },
            ),
            /requires host ask/,
        )
        assert.equal(f.stateStore.get(f.id).prune.tools.size, 0)
    }
})

test("session permission changes while waiting fail closed", async () => {
    const f = fixture()
    await assert.rejects(
        f.tool.execute(
            { args: "" },
            {
                ...f.toolCtx,
                ask: async () => {
                    f.client.session.get = async () =>
                        ({
                            data: {
                                permission: [
                                    { permission: "dcp_prune", pattern: "*", action: "allow" },
                                ],
                            },
                        }) as any
                },
            },
        ),
        /requires host ask/,
    )
    assert.equal(f.stateStore.get(f.id).prune.tools.size, 0)
    assert.equal(f.stateStore.get(f.id).stats.totalPruneTokens, 0)
})

test("unavailable session permissions fail closed without recording a decline", async () => {
    const f = fixture()
    f.client.session.get = async () => {
        throw new Error("transport unavailable")
    }
    await assert.rejects(f.tool.execute({ args: "" }, f.toolCtx), /transport unavailable/)
    assert.equal(f.stateStore.get(f.id).prune.tools.size, 0)
    assert.equal(f.stateStore.get(f.id).pruneEpisode, undefined)
})

test("custom nudge selectors propose direct scoped pruning and optional preview", async () => {
    const f = fixture()
    f.config.prune.nudge.tools = ["read"]
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const outbound = structuredClone(f.messages)
    await appendPruneNudge(f.stateStore.get(f.id), f.config, f.logger, f.hostPermissions, outbound)
    const text = (outbound[1].parts[2] as any).state.output
    assert.match(text, /Use args "--older-than 1 --tools read --reasoning"/)
    assert.match(text, /Use --dry-run only when a fresh estimate is needed/)
    assert.doesNotMatch(text, /args "all"|--tools \*/)
})

test("custom nudge age is retained without recommending broader all alias", async () => {
    const f = fixture()
    f.messages[3].parts.push({ type: "step-start" } as any)
    f.config.prune.nudge.olderThan = 2
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const outbound = structuredClone(f.messages)
    await appendPruneNudge(f.stateStore.get(f.id), f.config, f.logger, f.hostPermissions, outbound)
    const text = (outbound[1].parts[2] as any).state.output
    assert.match(text, /Use args "--older-than 2 --tools \* --reasoning"/)
    assert.doesNotMatch(text, /args "all"/)
})

test("post-prune application boundary survives restart before usage report", async () => {
    const f = fixture()
    ;(f.messages[0].info as any).model = { providerID: "test", modelID: "test" }
    ;(f.messages[2].info as any).model = { providerID: "test", modelID: "test" }
    await f.tool.execute({ args: "" }, f.toolCtx)
    const handler = createChatMessageTransformHandler(
        f.client,
        f.stateStore,
        f.logger,
        f.config,
        f.hostPermissions,
        "/tmp",
    )
    await handler({}, { messages: structuredClone(f.messages) })
    const restarted = createSessionState()
    await ensureSessionInitialized(f.client, restarted, f.id, f.logger, f.messages)
    ;(f.messages[3].info as any).tokens = { input: 260000, cache: { read: 0, write: 0 } }
    await appendPruneNudge(
        restarted,
        f.config,
        f.logger,
        f.hostPermissions,
        structuredClone(f.messages),
    )
    assert.equal(restarted.pruneEpisode?.baseline, undefined)
    f.messages.push({
        info: {
            id: "new_report",
            sessionID: f.id,
            role: "assistant",
            time: { created: 5 },
            tokens: { input: 190000, cache: { read: 0, write: 0 } },
        },
        parts: [],
    } as any)
    await appendPruneNudge(
        restarted,
        f.config,
        f.logger,
        f.hostPermissions,
        structuredClone(f.messages),
    )
    assert.equal(restarted.pruneEpisode?.baseline, 190000)
})

test("default nudge distinguishes top-five alias from all wildcard groups", async () => {
    const f = fixture()
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const outbound = structuredClone(f.messages)
    await appendPruneNudge(f.stateStore.get(f.id), f.config, f.logger, f.hostPermissions, outbound)
    const text = (outbound[1].parts[2] as any).state.output
    assert.match(text, /Use args "--older-than 1 --tools \* --reasoning"/)
    assert.match(
        text,
        /args "all" selects only the top 5 eligible tool groups plus reasoning while preserving task inputs and outputs/,
    )
})

test("host-cleared question output still allows independently effective input savings", async () => {
    const f = fixture()
    const part = f.messages[1].parts[2] as any
    part.tool = "question"
    part.state.time.compacted = 9
    part.state.input = { questions: ["question ".repeat(100)] }
    await f.tool.execute({ args: "--tools question" }, f.toolCtx)
    assert.equal(
        f.stateStore.get(f.id).stats.totalPruneTokens,
        countTokens(JSON.stringify({ questions: ["question ".repeat(100)] })) -
            countTokens(
                JSON.stringify({
                    questions: "[questions removed - see output for user's answers]",
                }),
            ),
    )
})

test("all defaults to top-five groups while explicit wildcard flags keep all groups", async () => {
    const f = fixture()
    for (const tool of ["bash", "grep", "glob", "list", "webfetch"]) {
        const part = structuredClone(f.messages[1].parts[2] as any)
        part.tool = tool
        part.callID = `call_${tool}`
        part.id = `part_${tool}`
        f.messages[1].parts.push(part)
    }
    const result = await f.tool.execute({ args: "all --dry-run" }, f.toolCtx)
    assert.match(result, /5 read \| 1/)
    assert.doesNotMatch(result, /webfetch \|/)
    const explicit = await f.tool.execute(
        { args: "--older-than 1 --tools * --reasoning --dry-run" },
        f.toolCtx,
    )
    assert.match(explicit, /6 webfetch \| 1/)
    await f.tool.execute({ args: "all --tools webfetch --top-1" }, f.toolCtx)
    assert.deepEqual([...f.stateStore.get(f.id).prune.tools.keys()], ["call_webfetch"])
    assert.deepEqual([...f.stateStore.get(f.id).prune.reasoning.keys()], ["reason1"])
})

test("outbound hook suppresses nudges for effective session allow", async () => {
    const f = fixture()
    ;(f.messages[0].info as any).model = { providerID: "test", modelID: "test" }
    ;(f.messages[2].info as any).model = { providerID: "test", modelID: "test" }
    f.client.session.get = async () =>
        ({
            data: { permission: [{ permission: "dcp_prune", pattern: "*", action: "allow" }] },
        }) as any
    const handler = createChatMessageTransformHandler(
        f.client,
        f.stateStore,
        f.logger,
        f.config,
        f.hostPermissions,
        "/tmp",
    )
    const outbound = { messages: structuredClone(f.messages) }
    await handler({}, outbound)
    assert.equal(outbound.messages.length, 4)
})

test("error savings count only replaced string inputs and preserve error text", async () => {
    const f = fixture()
    const part = f.messages[1].parts[2] as any
    part.tool = "webfetch"
    part.state = {
        status: "error",
        input: { a: "errorinput ".repeat(200), keep: 42 },
        error: "error ".repeat(5000),
        time: { start: 1, end: 2 },
    }
    const result = await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    assert.match(
        result,
        new RegExp(
            `Estimated net tool savings: ${countTokens(JSON.stringify({ a: "errorinput ".repeat(200), keep: 42 }) + " " + "error ".repeat(5000)) - countTokens(JSON.stringify({ a: "[input removed due to failed tool call]", keep: 42 }) + " " + "error ".repeat(5000))} tokens`,
        ),
    )
    await f.tool.execute({ args: "" }, f.toolCtx)
    const outbound = structuredClone(f.messages)
    prune(f.stateStore.get(f.id), f.logger, f.config, outbound)
    assert.equal((outbound[1].parts[2] as any).state.error, "error ".repeat(5000))
    assert.equal((outbound[1].parts[2] as any).state.input.keep, 42)
})

test("reported invalid latest totals fall back to last valid report", () => {
    const f = fixture()
    ;(f.messages[3].info as any).tokens = { input: NaN, cache: { read: 0, write: 0 } }
    assert.equal(reportedPrompt(createSessionState(), f.messages)?.tokens, 140)
})

test("subagents can preview and execute dcp_prune while legacy appendPruneNudge remains primary-only", async () => {
    const f = fixture()
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    state.isSubAgent = true
    let asks = 0
    const subagentToolCtx = {
        ...f.toolCtx,
        ask: async () => {
            asks += 1
        },
    }
    const preview = await f.tool.execute({ args: "--dry-run" }, subagentToolCtx)
    assert.match(preview, /DCP prune opportunity \(dry-run\)/)
    const applied = await f.tool.execute({ args: "" }, subagentToolCtx)
    assert.match(applied, /Pruned 1 tool outputs/)
    assert.equal(asks, 1)
    assert.equal(state.prune.tools.has("call1"), true)
    const outbound = structuredClone(f.messages)
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, outbound)
    assert.equal(outbound.length, 4)
})

test("tool.execute.after appends opportunity inside completed tool result, skips errored tool parts without consuming episode, and context transform preserves persisted output without delivering nudges", async () => {
    const f = fixture()
    ;(f.messages[0].info as any).model = { providerID: "test", modelID: "test" }
    ;(f.messages[2].info as any).model = { providerID: "test", modelID: "test" }
    const afterHandler = createToolExecuteAfterHandler(
        f.client,
        f.stateStore,
        f.logger,
        f.config,
        f.hostPermissions,
    )
    const transformHandler = createChatMessageTransformHandler(
        f.client,
        f.stateStore,
        f.logger,
        f.config,
        f.hostPermissions,
        "/tmp",
    )

    // 1. Context transform alone does not deliver a reminder
    const preAfter = { messages: structuredClone(f.messages) }
    await transformHandler({}, preAfter)
    assert.doesNotMatch((preAfter.messages[1].parts[2] as any).state.output, /DCP context opportunity/)

    // 2. An errored tool part in session messages is ignored by tool.execute.after without consuming the episode
    f.messages[3].parts.push({
        type: "tool",
        id: "part_err",
        callID: "call_err",
        tool: "bash",
        state: {
            status: "error",
            input: { command: "false" },
            error: "command failed",
            time: { start: 3, end: 4 },
        },
    } as any)
    const errOut = { output: "" }
    await afterHandler({ tool: "bash", sessionID: f.id, callID: "call_err" }, errOut)
    assert.equal(errOut.output, "")
    assert.equal(f.stateStore.get(f.id).pruneEpisode?.baseline, undefined)

    // 3. Completed tool call receives the reminder in output.output
    const completedOut = { output: "output ".repeat(200) }
    await afterHandler({ tool: "read", sessionID: f.id, callID: "call1" }, completedOut)
    assert.match(completedOut.output, /DCP context opportunity \(prompt: 140 tokens(?:; session: [^)]+)?\)/)
    ;(f.messages[1].parts[2] as any).state.output = completedOut.output

    // 4. Subsequent context transforms preserve the persisted reminder in call1
    const postAfter = { messages: structuredClone(f.messages) }
    await transformHandler({}, postAfter)
    assert.equal(postAfter.messages.length, 4)
    assert.match((postAfter.messages[1].parts[2] as any).state.output, /DCP context opportunity/)
    assert.equal(f.stateStore.get(f.id).prune.tools.size, 0)
})

test("generation updates alone cannot establish a post-prune prompt baseline", async () => {
    const f = fixture()
    await f.tool.execute({ args: "" }, f.toolCtx)
    ;(f.messages[1].info as any).tokens.output += 10
    await appendPruneNudge(
        f.stateStore.get(f.id),
        f.config,
        f.logger,
        f.hostPermissions,
        structuredClone(f.messages),
    )
    assert.equal(f.stateStore.get(f.id).pruneEpisode?.baseline, undefined)
})

test("question explicit savings include changed questions but default selection protects it", async () => {
    const f = fixture()
    const part = f.messages[1].parts[2] as any
    part.tool = "question"
    part.state.input = { questions: ["question ".repeat(100)] }
    await assert.rejects(f.tool.execute({ args: "" }, f.toolCtx), /No meaningful/)
    const result = await f.tool.execute({ args: "--tools question --dry-run" }, f.toolCtx)
    const expected =
        countTokens(
            JSON.stringify({ questions: ["question ".repeat(100)] }) + " " + "output ".repeat(200),
        ) -
        countTokens(
            JSON.stringify({ questions: "[questions removed - see output for user's answers]" }) +
                " " +
                PRUNED_TOOL_OUTPUT_REPLACEMENT,
        )
    assert.match(result, new RegExp(`Estimated net tool savings: ${expected} tokens`))
})

test("plain selection respects protections while explicit wildcard overrides them", async () => {
    const f = fixture()
    ;(f.messages[1].parts[2] as any).tool = "edit"
    await assert.rejects(f.tool.execute({ args: "" }, f.toolCtx), /No meaningful/)
    await f.tool.execute({ args: "--tools *" }, f.toolCtx)
    assert.deepEqual([...f.stateStore.get(f.id).prune.explicitTools], ["call1"])
})

test("ignored nudge rearms at growth boundary but never repeats the same report", async () => {
    const f = fixture()
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    await appendPruneNudge(
        state,
        f.config,
        f.logger,
        f.hostPermissions,
        structuredClone(f.messages),
    )
    ;(f.messages[1].info as any).tokens.input = 159
    const below = structuredClone(f.messages)
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, below)
    assert.equal(below.length, 4)
    assert.doesNotMatch((below[1].parts[2] as any).state.output, /Last reported prompt: 189 tokens/)
    ;(f.messages[1].info as any).tokens.input = 160
    const equal = structuredClone(f.messages)
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, equal)
    assert.equal(equal.length, 4)
    assert.match((equal[1].parts[2] as any).state.output, /Last reported prompt: 190 tokens/)
    f.config.prune.nudge.growthTokens = 0
    const repeated = structuredClone(f.messages)
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, repeated)
    assert.equal(repeated.length, 4)
    assert.doesNotMatch((repeated[1].parts[2] as any).state.output, /DCP prune opportunity/)
})

test("savings ratio permits equality but rejects a value above estimated ratio", async () => {
    const f = fixture()
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    const savings = countTokens("output ".repeat(200)) - countTokens(PRUNED_TOOL_OUTPUT_REPLACEMENT)
    ;(f.messages[1].info as any).tokens = { input: savings * 5, cache: { read: 0, write: 0 } }
    f.config.prune.nudge.minSavingsRatio = 0.2001
    const below = structuredClone(f.messages)
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, below)
    assert.equal(below.length, 4)
    assert.doesNotMatch((below[1].parts[2] as any).state.output, /DCP prune opportunity/)
    f.config.prune.nudge.minSavingsRatio = 0.2
    const equal = structuredClone(f.messages)
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, equal)
    assert.equal(equal.length, 4)
    assert.match((equal[1].parts[2] as any).state.output, /DCP prune opportunity/)
})

test("tool batches remain compatible with existing unprune refunds", async () => {
    const f = fixture()
    ;(f.messages[2].info as any).model = { providerID: "test", modelID: "test" }
    await f.tool.execute({ args: "" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    await handleUnpruneCommand({
        client: { session: { prompt: async () => ({}) } },
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: [],
    })
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.stats.totalPruneTokens, 0)
    assert.deepEqual(state.prune.batches, [])
})

test("compaction while awaiting approval invalidates the entire frozen proposal", async () => {
    const f = fixture()
    await assert.rejects(
        f.tool.execute(
            { args: "" },
            {
                ...f.toolCtx,
                ask: async () => {
                    f.messages.push({
                        info: {
                            id: "compact",
                            sessionID: f.id,
                            role: "assistant",
                            summary: true,
                            time: { created: 10 },
                        },
                        parts: [],
                    } as any)
                },
            },
        ),
        /invalidated/,
    )
    assert.equal(f.stateStore.get(f.id).prune.tools.size, 0)
    assert.deepEqual(f.stateStore.get(f.id).prune.batches, [])
})

test("reminder-stripping regex strips both legacy and updated prune reminder wording from tool outputs", () => {
    const legacyOutput =
        'file contents\n\nDCP prune opportunity (dry-run)\n# tool | calls | estimated net tokens\n1 read | 2 | 500\nDCP pruning opportunity: load the dcp-pruning skill and use dcp_prune, not compress. Use args "--older-than 1 --tools * --reasoning" for all matching tool groups plus eligible reasoning. Preserve content still needed for the active work. A pruning opportunity does not authorize manual compression.'
    const updatedOutput =
        'file contents\n\nDCP prune opportunity (dry-run)\n# tool | calls | estimated net tokens\n1 read | 2 | 500\nDCP pruning opportunity: load the dcp-pruning skill and use dcp_prune. Use args "--older-than 1 --tools * --reasoning" for all matching tool groups plus eligible reasoning. Preserve content still needed for the active work.'

    assert.equal(stripDcpToolReminders(legacyOutput), "file contents")
    assert.equal(stripDcpToolReminders(updatedOutput), "file contents")
})

test("built-in dcp-pruning skill load is protected under all, --tools *, --tools skill, and --indexes", async () => {
    for (const inputShape of [{ id: "dcp-pruning" }, { name: "dcp-pruning" }] as const) {
        const f = fixture()
        ;(f.messages[1].parts as any).splice(1, 1) // remove reasoning so tool selection is isolated
        ;(f.messages[1].parts[1] as any) = {
            type: "tool",
            id: "part_skill",
            callID: "call_dcp_pruning",
            tool: "skill",
            state: {
                status: "completed",
                input: { ...inputShape },
                output: "dcp-pruning skill instructions ".repeat(120),
                time: { start: 1, end: 2 },
            },
        }

        for (const args of [
            "all --tool-arguments",
            "--tools * --tool-arguments",
            "--tools skill --tool-arguments",
            "--indexes 1 --tool-arguments",
        ]) {
            await assert.rejects(
                f.tool.execute({ args }, f.toolCtx),
                /No meaningful|Index out of range/,
            )
        }

        const state = f.stateStore.get(f.id)
        const sent: string[] = []
        for (const slashArgs of [
            ["all", "--tool-arguments"],
            ["--older-than", "1", "--tools", "skill", "--tool-arguments"],
            ["--older-than", "1", "--tools", "*", "--dry-run"],
            ["--older-than", "1", "--indexes", "1", "--tool-arguments"],
        ]) {
            await handlePruneCommand({
                client: fakeClient(sent),
                state,
                config: f.config,
                logger: f.logger,
                sessionId: f.id,
                messages: f.messages,
                args: slashArgs,
                workingDirectory: "/tmp",
            })
        }
        assert.equal(state.prune.tools.size, 0)
        assert.equal(state.prune.toolArguments.size, 0)

        // Even if marks were forcibly injected into state, outbound prune() preserves both output and arguments
        state.prune.tools.set("call_dcp_pruning", 200)
        state.prune.toolArguments.set("call_dcp_pruning", 50)
        state.prune.explicitTools.add("call_dcp_pruning")
        state.prune.explicitToolArguments.add("call_dcp_pruning")
        const outbound = structuredClone(f.messages)
        prune(state, f.logger, f.config, outbound)
        assert.equal(
            (outbound[1].parts[1] as any).state.output,
            "dcp-pruning skill instructions ".repeat(120),
        )
        assert.deepEqual((outbound[1].parts[1] as any).state.input, inputShape)
    }

    // Also verify --indexes 1 when skill group has both dcp-pruning and an unprotected skill
    const fIdx = fixture()
    ;(fIdx.messages[1].parts as any).splice(
        1,
        2,
        {
            type: "tool",
            id: "part_dcp",
            callID: "call_dcp_pruning",
            tool: "skill",
            state: {
                status: "completed",
                input: { id: "dcp-pruning" },
                output: "dcp-pruning skill instructions ".repeat(120),
                time: { start: 1, end: 2 },
            },
        },
        {
            type: "tool",
            id: "part_other",
            callID: "call_other_skill",
            tool: "skill",
            state: {
                status: "completed",
                input: { id: "writing-plans" },
                output: "writing-plans skill instructions ".repeat(120),
                time: { start: 1, end: 2 },
            },
        },
    )
    await fIdx.tool.execute({ args: "--tools skill --indexes 1 --tool-arguments" }, fIdx.toolCtx)
    const stateIdx = fIdx.stateStore.get(fIdx.id)
    assert.deepEqual([...stateIdx.prune.tools.keys()], ["call_other_skill"])
    assert.deepEqual([...stateIdx.prune.toolArguments.keys()], [])

    // Unprune and verify slash /dcp prune --indexes 1 also keeps dcp-pruning protected
    const sentIdx: string[] = []
    await handleUnpruneCommand({
        client: fakeClient(sentIdx),
        state: stateIdx,
        config: fIdx.config,
        logger: fIdx.logger,
        sessionId: fIdx.id,
        messages: fIdx.messages,
        args: ["--all"],
    })
    await handlePruneCommand({
        client: fakeClient(sentIdx),
        state: stateIdx,
        config: fIdx.config,
        logger: fIdx.logger,
        sessionId: fIdx.id,
        messages: fIdx.messages,
        args: ["--older-than", "1", "--tools", "skill", "--tool-arguments", "--dry-run"],
        workingDirectory: "/tmp",
    })
    await handlePruneCommand({
        client: fakeClient(sentIdx),
        state: stateIdx,
        config: fIdx.config,
        logger: fIdx.logger,
        sessionId: fIdx.id,
        messages: fIdx.messages,
        args: ["--older-than", "1", "--indexes", "1", "--tool-arguments"],
        workingDirectory: "/tmp",
    })
    assert.deepEqual([...stateIdx.prune.tools.keys()], ["call_other_skill"])
    assert.deepEqual([...stateIdx.prune.toolArguments.keys()], [])
})

test("configured prune.protectedSkills globs protect matching skills while unlisted skills are pruned", async () => {
    assert.deepEqual(
        getInvalidConfigKeys({ prune: { protectedSkills: ["speckit-*", "brainstorming"] } }),
        [],
    )
    assert.deepEqual(
        validateConfigTypes({ prune: { protectedSkills: ["speckit-*", "brainstorming"] } }),
        [],
    )
    assert.deepEqual(
        validateConfigTypes({ prune: { protectedSkills: [123] } }).map((e) => e.key),
        ["prune.protectedSkills"],
    )

    const f = fixture()
    ;(f.config.prune as any).protectedSkills = ["speckit-*", "brainstorming"]
    ;(f.messages[1].parts as any).splice(
        1,
        2,
        {
            type: "tool",
            id: "part_glob",
            callID: "call_glob",
            tool: "skill",
            state: {
                status: "completed",
                input: { id: "speckit-retro" },
                output: "speckit retro body ".repeat(80),
                time: { start: 1, end: 2 },
            },
        },
        {
            type: "tool",
            id: "part_exact",
            callID: "call_exact",
            tool: "skill",
            state: {
                status: "completed",
                input: { name: "brainstorming" },
                output: "brainstorming body ".repeat(80),
                time: { start: 1, end: 2 },
            },
        },
        {
            type: "tool",
            id: "part_unlisted",
            callID: "call_unlisted",
            tool: "skill",
            state: {
                status: "completed",
                input: { id: "writing-plans" },
                output: "writing plans body ".repeat(80),
                time: { start: 1, end: 2 },
            },
        },
    )

    await f.tool.execute({ args: "--tools skill --tool-arguments" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    assert.deepEqual([...state.prune.tools.keys()], ["call_unlisted"])
    assert.deepEqual([...state.prune.toolArguments.keys()], [])

    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)
    assert.equal((outbound[1].parts[1] as any).state.output, "speckit retro body ".repeat(80))
    assert.deepEqual((outbound[1].parts[1] as any).state.input, { id: "speckit-retro" })
    assert.equal((outbound[1].parts[2] as any).state.output, "brainstorming body ".repeat(80))
    assert.deepEqual((outbound[1].parts[2] as any).state.input, { name: "brainstorming" })
    assert.equal((outbound[1].parts[3] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual((outbound[1].parts[3] as any).state.input, { id: "writing-plans" })
})

test("older duplicate loads of protected skills are pruned while the latest load of each is kept", async () => {
    const f = fixture()
    ;(f.config.prune as any).protectedSkills = ["speckit-*"]
    ;(f.messages[1].parts as any).splice(
        1,
        2,
        {
            type: "tool",
            id: "part_old_dcp",
            callID: "call_old_dcp",
            tool: "skill",
            state: {
                status: "completed",
                input: { id: "dcp-pruning" },
                output: "older dcp-pruning load ".repeat(80),
                time: { start: 1, end: 2 },
            },
        },
        {
            type: "tool",
            id: "part_old_spec",
            callID: "call_old_spec",
            tool: "skill",
            state: {
                status: "completed",
                input: { name: "speckit-retro" },
                output: "older speckit-retro load ".repeat(80),
                time: { start: 1, end: 2 },
            },
        },
        { type: "step-start" },
        {
            type: "tool",
            id: "part_latest_dcp",
            callID: "call_latest_dcp",
            tool: "skill",
            state: {
                status: "completed",
                input: { id: "dcp-pruning" },
                output: "latest dcp-pruning load ".repeat(80),
                time: { start: 3, end: 4 },
            },
        },
        {
            type: "tool",
            id: "part_latest_spec",
            callID: "call_latest_spec",
            tool: "skill",
            state: {
                status: "completed",
                input: { name: "speckit-retro" },
                output: "latest speckit-retro load ".repeat(80),
                time: { start: 3, end: 4 },
            },
        },
    )

    await f.tool.execute({ args: "--tools skill --tool-arguments" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    assert.deepEqual([...state.prune.tools.keys()].sort(), ["call_old_dcp", "call_old_spec"])
    assert.deepEqual([...state.prune.toolArguments.keys()], [])

    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)
    assert.equal((outbound[1].parts[1] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual((outbound[1].parts[1] as any).state.input, { id: "dcp-pruning" })
    assert.equal((outbound[1].parts[2] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual((outbound[1].parts[2] as any).state.input, { name: "speckit-retro" })
    assert.equal((outbound[1].parts[4] as any).state.output, "latest dcp-pruning load ".repeat(80))
    assert.deepEqual((outbound[1].parts[4] as any).state.input, { id: "dcp-pruning" })
    assert.equal(
        (outbound[1].parts[5] as any).state.output,
        "latest speckit-retro load ".repeat(80),
    )
    assert.deepEqual((outbound[1].parts[5] as any).state.input, { name: "speckit-retro" })
})

test("compressed older protected skill load does not steal protection from the latest active load", async () => {
    const f = fixture()
    ;(f.config.prune as any).protectedSkills = ["speckit-*"]
    f.messages = [
        {
            info: {
                id: "user1",
                sessionID: f.id,
                role: "user",
                agent: "build",
                time: { created: 1 },
            },
            parts: [{ type: "text", text: "first turn" }],
        } as any,
        {
            info: {
                id: "assistant_compressed",
                sessionID: f.id,
                role: "assistant",
                time: { created: 2 },
            },
            parts: [
                { type: "step-start" },
                {
                    type: "tool",
                    id: "part_compressed_dcp",
                    callID: "call_compressed_dcp",
                    tool: "skill",
                    state: {
                        status: "completed",
                        input: { id: "dcp-pruning" },
                        output: "compressed dcp-pruning load ".repeat(80),
                        time: { start: 1, end: 2 },
                    },
                },
                {
                    type: "tool",
                    id: "part_compressed_spec",
                    callID: "call_compressed_spec",
                    tool: "skill",
                    state: {
                        status: "completed",
                        input: { name: "speckit-retro" },
                        output: "compressed speckit-retro load ".repeat(80),
                        time: { start: 1, end: 2 },
                    },
                },
            ],
        } as any,
        {
            info: {
                id: "user2",
                sessionID: f.id,
                role: "user",
                agent: "build",
                time: { created: 3 },
            },
            parts: [{ type: "text", text: "second turn" }],
        } as any,
        {
            info: {
                id: "assistant_active",
                sessionID: f.id,
                role: "assistant",
                time: { created: 4 },
                tokens: {
                    input: 110,
                    output: 10,
                    reasoning: 0,
                    cache: { read: 20, write: 10 },
                },
            },
            parts: [
                { type: "step-start" },
                {
                    type: "tool",
                    id: "part_active_read",
                    callID: "call_active_read",
                    tool: "read",
                    state: {
                        status: "completed",
                        input: { filePath: "/tmp/file.txt" },
                        output: "file output ".repeat(120),
                        time: { start: 3, end: 4 },
                    },
                },
                {
                    type: "tool",
                    id: "part_active_dcp",
                    callID: "call_active_dcp",
                    tool: "skill",
                    state: {
                        status: "completed",
                        input: { id: "dcp-pruning" },
                        output: "active dcp-pruning load ".repeat(80),
                        time: { start: 3, end: 4 },
                    },
                },
                {
                    type: "tool",
                    id: "part_active_spec",
                    callID: "call_active_spec",
                    tool: "skill",
                    state: {
                        status: "completed",
                        input: { name: "speckit-retro" },
                        output: "active speckit-retro load ".repeat(80),
                        time: { start: 3, end: 4 },
                    },
                },
            ],
        } as any,
        {
            info: {
                id: "user3",
                sessionID: f.id,
                role: "user",
                agent: "build",
                time: { created: 5 },
            },
            parts: [{ type: "text", text: "third turn" }],
        } as any,
        {
            info: {
                id: "assistant_current",
                sessionID: f.id,
                role: "assistant",
                time: { created: 6 },
            },
            parts: [{ type: "step-start" }],
        } as any,
    ]

    // Initialize session state and mark assistant_compressed as inside an active compression block
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    state.prune.messages.byMessageId.set("assistant_compressed", {
        tokenCount: 500,
        allBlockIds: [1],
        activeBlockIds: [1],
    })

    const sent: string[] = []
    await handlePruneCommand({
        client: fakeClient(sent),
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["all", "--tool-arguments"],
        workingDirectory: "/tmp",
    })
    assert.deepEqual([...state.prune.tools.keys()], ["call_active_read"])
    assert.deepEqual([...state.prune.toolArguments.keys()], [])

    await handleUnpruneCommand({
        client: fakeClient(sent),
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["--all"],
    })

    await f.tool.execute({ args: "all --tool-arguments" }, f.toolCtx)
    assert.deepEqual([...state.prune.tools.keys()], ["call_active_read"])
    assert.deepEqual([...state.prune.toolArguments.keys()], [])

    // Even if marks were present for active protected loads, outbound prune() after filterCompressedRanges keeps them
    state.prune.tools.set("call_active_dcp", 200)
    state.prune.toolArguments.set("call_active_dcp", 50)
    state.prune.tools.set("call_active_spec", 200)
    state.prune.toolArguments.set("call_active_spec", 50)
    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)
    const activeMsg = outbound.find((m) => m.info.id === "assistant_active")!
    assert.equal((activeMsg.parts[1] as any).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual((activeMsg.parts[1] as any).state.input, { filePath: "/tmp/file.txt" })
    assert.equal((activeMsg.parts[2] as any).state.output, "active dcp-pruning load ".repeat(80))
    assert.deepEqual((activeMsg.parts[2] as any).state.input, { id: "dcp-pruning" })
    assert.equal((activeMsg.parts[3] as any).state.output, "active speckit-retro load ".repeat(80))
    assert.deepEqual((activeMsg.parts[3] as any).state.input, { name: "speckit-retro" })
})

test("prune estimates, dry-run tables, opportunity reminders, and /dcp stats exclude protected skill loads", async () => {
    const f = fixture()
    ;(f.config.prune as any).protectedSkills = ["speckit-*"]
    const readPart = f.messages[1].parts[2] as any
    const expectedReadSavings =
        countTokens(`${readPart.state.input.giant} ${readPart.state.output}`) -
        countTokens(`${readPart.state.input.giant} ${PRUNED_TOOL_OUTPUT_REPLACEMENT}`)

    ;(f.messages[1].parts as any).push({
        type: "tool",
        id: "part_prot_skill",
        callID: "call_prot_skill",
        tool: "skill",
        state: {
            status: "completed",
            input: { id: "speckit-retro" },
            output: "huge protected skill body ".repeat(400),
            time: { start: 1, end: 2 },
        },
    })

    const dryRunOut = await f.tool.execute({ args: "--tools * --dry-run" }, f.toolCtx)
    assert.match(dryRunOut, new RegExp(`1 read \\| 1 \\| ${expectedReadSavings}`))
    assert.doesNotMatch(dryRunOut, /\bskill\b/)
    assert.match(
        dryRunOut,
        new RegExp(`Estimated net tool savings: ${expectedReadSavings} tokens`),
    )

    const state = f.stateStore.get(f.id)
    const sent: string[] = []
    await handlePruneCommand({
        client: fakeClient(sent),
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["--older-than", "1", "--tools", "*", "--dry-run"],
        workingDirectory: "/tmp",
    })
    assert.match(
        sent.at(-1) ?? "",
        new RegExp(`Estimated savings: ~${expectedReadSavings.toLocaleString()} tokens`),
    )
    assert.doesNotMatch(sent.at(-1) ?? "", /\bskill\b/)

    const outboundNudge = structuredClone(f.messages)
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, outboundNudge)
    const anchorOut = (outboundNudge[1].parts[3] as any).state.output
    assert.match(
        anchorOut,
        new RegExp(`Estimated net tool savings: ${expectedReadSavings} tokens`),
    )
    assert.doesNotMatch(anchorOut, /\d+\s+skill\s+\|/)

    await f.tool.execute({ args: "--tools *" }, f.toolCtx)
    // Even if a pre-existing mark exists for the configured protected skill, /dcp stats excludes it via config + messages
    state.prune.tools.set("call_prot_skill", 500)
    state.prune.toolArguments.set("call_prot_skill", 50)
    await handleStatsCommand({
        client: fakeClient(sent),
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
    })
    const statsOut = sent.at(-1) ?? ""
    assert.match(statsOut, /Tools:\s+1\b/)
    assert.match(
        statsOut,
        new RegExp(`Mixed reduction\\|summaries: ~${expectedReadSavings} tokens \\| ~0 tokens`),
    )
})

test("reasoning target mutation or removal during approval fails closed without partial marks", async () => {
    const mutatedF = fixture()
    await assert.rejects(
        mutatedF.tool.execute(
            { args: "--reasoning" },
            {
                ...mutatedF.toolCtx,
                ask: async () => {
                    ;(mutatedF.messages[1].parts[1] as any).text = "mutated thinking during ask"
                },
            },
        ),
        /changed or unavailable/,
    )
    assert.equal(mutatedF.stateStore.get(mutatedF.id).prune.reasoning.size, 0)
    assert.equal(mutatedF.stateStore.get(mutatedF.id).prune.tools.size, 0)

    const removedF = fixture()
    await assert.rejects(
        removedF.tool.execute(
            { args: "all" },
            {
                ...removedF.toolCtx,
                ask: async () => {
                    removedF.messages[1].parts.splice(1, 1)
                },
            },
        ),
        /changed or unavailable/,
    )
    assert.equal(removedF.stateStore.get(removedF.id).prune.reasoning.size, 0)
    assert.equal(removedF.stateStore.get(removedF.id).prune.tools.size, 0)
    assert.deepEqual(removedF.stateStore.get(removedF.id).prune.batches, [])
})

test("slash prune or unprune changing target prune state during approval fails closed without partial marks", async () => {
    const unpruneF = fixture()
    ;(unpruneF.messages[1].parts[2] as any).tool = "webfetch"
    await unpruneF.tool.execute({ args: "--tools webfetch" }, unpruneF.toolCtx)
    const state1 = unpruneF.stateStore.get(unpruneF.id)
    assert.equal(state1.prune.tools.has("call1"), true)
    assert.equal(state1.prune.toolArguments.has("call1"), false)

    await assert.rejects(
        unpruneF.tool.execute(
            { args: "--tools webfetch --tool-arguments" },
            {
                ...unpruneF.toolCtx,
                ask: async () => {
                    await handleUnpruneCommand({
                        client: fakeClient([]),
                        state: state1,
                        config: unpruneF.config,
                        logger: unpruneF.logger,
                        sessionId: unpruneF.id,
                        messages: unpruneF.messages,
                        args: [],
                    })
                },
            },
        ),
        /changed or unavailable/,
    )
    assert.equal(state1.prune.tools.size, 0)
    assert.equal(state1.prune.toolArguments.size, 0)
    assert.equal(state1.prune.batches.length, 0)

    const pruneF = fixture()
    ;(pruneF.messages[1].parts[2] as any).tool = "webfetch"
    await assert.rejects(
        pruneF.tool.execute(
            { args: "--tools webfetch --tool-arguments" },
            {
                ...pruneF.toolCtx,
                ask: async () => {
                    await handlePruneCommand({
                        client: fakeClient([]),
                        state: pruneF.stateStore.get(pruneF.id),
                        config: pruneF.config,
                        logger: pruneF.logger,
                        sessionId: pruneF.id,
                        messages: pruneF.messages,
                        args: ["--older-than", "1", "--tools", "webfetch"],
                        workingDirectory: "/tmp",
                    })
                },
            },
        ),
        /changed or unavailable/,
    )
    const state2 = pruneF.stateStore.get(pruneF.id)
    assert.deepEqual([...state2.prune.tools.keys()], ["call1"])
    assert.equal(state2.prune.toolArguments.size, 0)
    assert.equal(state2.prune.batches.length, 1)
})

test("tool transitioning from running to completed recomputes cached tokenCount for group ranking", async () => {
    const f = fixture()
    const readPart = f.messages[1].parts[2] as any
    readPart.state = {
        status: "running",
        input: { filePath: "tiny.ts" },
        time: { start: 1 },
    }
    ;(f.messages[1].parts as any).push({
        type: "tool",
        id: "part_grep",
        callID: "call_grep",
        tool: "grep",
        state: {
            status: "completed",
            input: { pattern: "needle" },
            output: "matched line content\n".repeat(40),
            time: { start: 1, end: 2 },
        },
    })

    // First sync while readPart is still running (caches input-only tokenCount)
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    const runningTokens = state.toolParameters.get("call1")?.tokenCount ?? 0

    // Now readPart finishes with a large output that outweighs call_grep
    readPart.state = {
        status: "completed",
        input: { filePath: "tiny.ts" },
        output: "completed read body with substantial content\n".repeat(250),
        time: { start: 1, end: 3 },
    }

    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const completedTokens = state.toolParameters.get("call1")?.tokenCount ?? 0
    assert.ok(
        completedTokens > (state.toolParameters.get("call_grep")?.tokenCount ?? 0),
        `expected completed read tokenCount (${completedTokens}) > grep tokenCount (${state.toolParameters.get("call_grep")?.tokenCount}), was ${runningTokens}`,
    )

    const sent: string[] = []
    await handlePruneCommand({
        client: fakeClient(sent),
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["--older-than", "1", "--top-1"],
        workingDirectory: "/tmp",
    })
    assert.deepEqual([...state.prune.tools.keys()], ["call1"])
})

test("obsolete Tier 1 auto-reasoning config is rejected while subagent budgets remain supported", () => {
    assert.deepEqual(
        getInvalidConfigKeys({ prune: { subagentReasoningThreshold: 240000 } }),
        ["prune.subagentReasoningThreshold"],
    )
    assert.deepEqual(
        getInvalidConfigKeys({ prune: { subagent: { reasoning: { thresholdRatio: 0.8 } } } }),
        ["prune.subagent.reasoning", "prune.subagent.reasoning.thresholdRatio"],
    )
    assert.equal(
        resolveSubagentPruneConfig({
            ...buildPruneConfig(),
            prune: {
                ...buildPruneConfig().prune,
                subagent: { ...buildPruneConfig().prune.subagent!, contextBudget: 123000 },
            },
        }).budget,
        123000,
    )
})

function buildSubagentMessages(
    sessionID: string,
    promptTokens: number,
    options?: { agent?: string; priorReasoningTokens?: number },
): WithParts[] {
    const agent = options?.agent ?? "implementer"
    const priorReasoningTokens = options?.priorReasoningTokens ?? 40000
    return [
        {
            info: {
                id: "sub_u1",
                sessionID,
                role: "user",
                agent,
                time: { created: 10 },
            },
            parts: [{ type: "text", id: "sub_ut1", text: "Inspect module A" }],
        } as any,
        {
            info: {
                id: "sub_a1",
                sessionID,
                role: "assistant",
                time: { created: 20 },
            },
            parts: [
                { type: "step-start" },
                { type: "reasoning", id: "r_sub_old", text: "deep prior reasoning ".repeat(120) },
                {
                    type: "tool",
                    id: "sub_p1",
                    callID: "sub_call_1",
                    tool: "read",
                    state: {
                        status: "completed",
                        input: { filePath: "src/module-a.ts", note: "preserve arg ".repeat(50) },
                        output: "module A source ".repeat(100),
                        time: { start: 20, end: 21 },
                    },
                },
                {
                    type: "step-finish",
                    id: "sub_sf1",
                    tokens: {
                        input: 50000,
                        output: 200,
                        reasoning: priorReasoningTokens,
                        cache: { read: 0, write: 0 },
                    },
                },
            ],
        } as any,
        {
            info: {
                id: "sub_u2",
                sessionID,
                role: "user",
                agent,
                time: { created: 30 },
            },
            parts: [{ type: "text", id: "sub_ut2", text: "Follow up on module B" }],
        } as any,
        {
            info: {
                id: "sub_a2",
                sessionID,
                role: "assistant",
                time: { created: 40 },
                tokens: {
                    input: promptTokens,
                    output: 100,
                    reasoning: 300,
                    cache: { read: 0, write: 0 },
                },
            },
            parts: [
                { type: "step-start" },
                {
                    type: "reasoning",
                    id: "r_sub_active",
                    text: "active turn reasoning must stay",
                },
                {
                    type: "tool",
                    id: "sub_p2",
                    callID: "sub_call_2",
                    tool: "grep",
                    state: {
                        status: "completed",
                        input: { pattern: "moduleB" },
                        output: "grep match ".repeat(80),
                        time: { start: 40, end: 41 },
                    },
                },
            ],
        } as any,
    ]
}

test("subagent transforms preserve reasoning until explicitly selected for pruning", async () => {
    const sessionID = `ses_subagent_explicit_reasoning_${process.pid}_${++sequence}`
    const config = buildPruneConfig()
    config.prune.enabled = true
    const logger = testLogger()
    const store = new SessionStateStore()
    const client = {
        session: {
            get: async () => ({ data: { id: sessionID, parentID: "ses_parent" } }),
            messages: async () => ({ data: [] }),
        },
        tui: { showToast: async () => {} },
    }
    const transform = createChatMessageTransformHandler(
        client,
        store,
        logger,
        config,
        { global: {}, agents: {} },
        "/workspace",
    )
    const messages = buildSubagentMessages(sessionID, 300000)
    await transform({}, { messages })
    const state = store.get(sessionID)
    assert.equal(state.prune.reasoning.size, 0)
    assert.equal(messages[1]!.parts.some((part: any) => part.type === "reasoning"), true)

    state.prune.reasoning.set("r_sub_old", 40000)
    const explicit = buildSubagentMessages(sessionID, 300000)
    await transform({}, { messages: explicit })
    assert.equal(
        explicit[1]!.parts.some((part: any) => part.type === "reasoning" && part.id === "r_sub_old"),
        false,
    )
    assert.equal(
        explicit[3]!.parts.some((part: any) => part.type === "reasoning" && part.id === "r_sub_active"),
        true,
    )
})

test("parsePruneArgs validates --rows numbers, ranges, case-insensitive unlisted/tail, and rejects invalid tokens", () => {
    assert.deepEqual(parsePruneArgs(["--older-than", "1", "--rows", "2"]).rowsSpec, {
        rows: [2],
        includeTail: false,
    })
    assert.deepEqual(parsePruneArgs(["--older-than", "1", "--rows", "4,2-3,TAIL"]).rowsSpec, {
        rows: [2, 3, 4],
        includeTail: true,
    })
    assert.deepEqual(parsePruneArgs(["--older-than", "1", "--rows", "4,2-3,UNLISTED,TAIL"]).rowsSpec, {
        rows: [2, 3, 4],
        includeTail: true,
        includeUnlisted: true,
    })
    assert.deepEqual(parsePruneArgs(["--older-than", "1", "--rows", "unlisted"]).rowsSpec, {
        rows: [],
        includeTail: false,
        includeUnlisted: true,
    })
    assert.deepEqual(parsePruneArgs(["--older-than", "1", "--rows", "tail"]).rowsSpec, {
        rows: [],
        includeTail: true,
    })
    for (const invalid of ["", "0", "4-2", "foo", "2,", ",2", "1,,3"]) {
        const parsed = parsePruneArgs(["--older-than", "1", "--rows", invalid])
        assert.ok(parsed.error, `Expected error for --rows "${invalid}"`)
    }
    assert.ok(parsePruneArgs(["--older-than", "1", "--rows"]).error)
})

test("dcp_prune and /dcp prune --rows scope tool, peer_message, and reasoning pruning to selected rows and tail", async () => {
    const f = fixture()
    f.messages = buildRowScopedMessages(f.id)

    // Missing listing fails with actionable guidance
    await assert.rejects(
        f.tool.execute({ args: "--rows 2 --tools shell" }, f.toolCtx),
        /No active topics listing found for --rows/,
    )

    const state = f.stateStore.get(f.id)
    // Stale compaction fails closed
    attachMockListing(state, 999)
    await assert.rejects(
        f.tool.execute({ args: "--rows 2 --tools shell" }, f.toolCtx),
        /No active topics listing found for --rows/,
    )

    // Valid listing, out-of-range row fails clearly
    attachMockListing(state, state.lastCompaction)
    await assert.rejects(
        f.tool.execute({ args: "--rows 5 --tools grep" }, f.toolCtx),
        /Row #5 is out of range \(listing has 4 row\(s\)\)\./,
    )

    // --rows 2 prunes ONLY row 2's shell, peer_message, and reasoning
    await f.tool.execute(
        { args: "--rows 2 --tools shell,peer_message --reasoning" },
        f.toolCtx,
    )
    assert.deepEqual([...state.prune.tools.keys()].sort(), ["c2", "peer_row2"])
    assert.deepEqual([...state.prune.reasoning.keys()], ["r2"])

    // /dcp prune --rows 3,tail --tools grep --reasoning prunes row 3 + tail (turn 5), sparing row 4!
    const sent: string[] = []
    await handlePruneCommand({
        client: fakeClient(sent),
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["--older-than", "1", "--rows", "3,tail", "--tools", "grep", "--reasoning"],
        workingDirectory: "/tmp",
    })
    assert.deepEqual([...state.prune.tools.keys()].sort(), ["c2", "c3", "c5", "peer_row2"])
    assert.deepEqual([...state.prune.reasoning.keys()].sort(), ["r2", "r3", "r5"])
    assert.equal(state.prune.tools.has("c1"), false)
    assert.equal(state.prune.tools.has("c4"), false)
    assert.equal(state.prune.reasoning.has("r1"), false)
    assert.equal(state.prune.reasoning.has("r4"), false)
})

test("dcp_prune supports ';'-separated multi-clause selectors across rows and merges same-row output + argument clauses into one unprunable batch", async () => {
    const f = fixture()
    f.messages = buildRowScopedMessages(f.id)
    const writeContent = "bulky_write_body ".repeat(250)
    const writeOutput = "wrote src/row2.ts with diagnostics ".repeat(80)
    // Add a extra shell in row 4 and grep + write in row 2 to verify per-row per-clause scoping
    ;(f.messages[3]!.parts as any[]).push(
        {
            type: "tool",
            id: "p2_grep",
            callID: "c2_grep",
            tool: "grep",
            state: {
                status: "completed",
                input: { pattern: "keep_row2_grep" },
                output: "row2_grep_keep ".repeat(150),
                time: { start: 21, end: 22 },
            },
        },
        {
            type: "tool",
            id: "p2_write",
            callID: "c2_write",
            tool: "write",
            state: {
                status: "completed",
                input: { path: "src/row2.ts", content: writeContent },
                output: writeOutput,
                time: { start: 22, end: 23 },
            },
        },
    )
    ;(f.messages[7]!.parts as any[]).push({
        type: "tool",
        id: "p4_shell",
        callID: "c4_shell",
        tool: "shell",
        state: {
            status: "completed",
            input: { command: "keep_row4_shell" },
            output: "row4_shell_keep ".repeat(150),
            time: { start: 41, end: 42 },
        },
    })

    // Initialize state and attach 4-row listing (turn 5 is tail)
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    attachMockListing(state, state.lastCompaction)

    // Empty clauses around ';' fail clearly
    await assert.rejects(f.tool.execute({ args: "--tools shell ;" }, f.toolCtx), /Empty clause/)
    await assert.rejects(f.tool.execute({ args: "; --tools shell" }, f.toolCtx), /Empty clause/)

    // Any clause with --dry-run treats the entire call as dry-run
    const dryText = await f.tool.execute(
        { args: "--rows 2 --tools shell ; --rows 4,tail --tools grep --dry-run" },
        f.toolCtx,
    )
    assert.match(dryText, /DCP prune opportunity \(dry-run\)/)
    assert.equal(state.prune.tools.size, 0)

    // 1. Multi-clause across different rows: row 2 shell + row 4 & tail grep
    await f.tool.execute(
        { args: "--rows 2 --tools shell ; --rows 4,tail --tools grep" },
        f.toolCtx,
    )
    assert.deepEqual([...state.prune.tools.keys()].sort(), ["c2", "c4", "c5"])
    assert.equal(state.prune.tools.has("c2_grep"), false)
    assert.equal(state.prune.tools.has("c4_shell"), false)
    assert.equal(state.prune.batches.length, 1)

    // 2. Overlapping clauses on the SAME tool call in row 2: output + arguments-only
    await f.tool.execute(
        {
            args: "--rows 2 --tools write ; --rows 2 --tools write --tool-arguments --skip-tool-outputs",
        },
        f.toolCtx,
    )
    assert.equal(state.prune.tools.has("c2_write"), true)
    assert.equal(state.prune.toolArguments.has("c2_write"), true)
    assert.equal(state.prune.batches.length, 2)
    assert.deepEqual(state.prune.batches[1]!.toolIds, ["c2_write"])
    assert.deepEqual(state.prune.batches[1]!.argumentToolIds, ["c2_write"])

    const prunedOutbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, prunedOutbound)
    const prunedWrite = (prunedOutbound[3]!.parts as any[]).find((p) => p.callID === "c2_write")
    assert.equal(prunedWrite.state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.equal(
        prunedWrite.state.input.content,
        `[pruned file content: ${writeContent.length} chars]`,
    )
    assert.equal(prunedWrite.state.input.path, "src/row2.ts")

    // Single /dcp unprune reverts BOTH output and arguments of that merged batch
    const unpruneSent: string[] = []
    await handleUnpruneCommand({
        client: fakeClient(unpruneSent),
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: [],
    })
    assert.equal(state.prune.tools.has("c2_write"), false)
    assert.equal(state.prune.toolArguments.has("c2_write"), false)
    const restoredOutbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, restoredOutbound)
    const restoredWrite = (restoredOutbound[3]!.parts as any[]).find((p) => p.callID === "c2_write")
    assert.equal(restoredWrite.state.output, writeOutput)
    assert.equal(restoredWrite.state.input.content, writeContent)
})

test("parallel dcp_prune calls serialize sequentially under autonomous allow while ask still rejects overlapping pending approvals", async () => {
    const f = fixture()
    f.config.prune.permission = "allow"
    ;(f.hostPermissions.global as any).dcp_prune = "allow"
    const writeContent = "parallel_write_content ".repeat(250)
    ;(f.messages[1]!.parts as any[]).push(
        {
            type: "tool",
            id: "part_bash",
            callID: "call_bash",
            tool: "bash",
            state: {
                status: "completed",
                input: { command: "ls -la" },
                output: "bash_output ".repeat(200),
                time: { start: 2, end: 3 },
            },
        },
        {
            type: "tool",
            id: "part_write",
            callID: "call_write",
            tool: "write",
            state: {
                status: "completed",
                input: { path: "src/parallel.ts", content: writeContent },
                output: "wrote file ".repeat(120),
                time: { start: 3, end: 4 },
            },
        },
    )

    // Emit three parallel autonomous dcp_prune calls in the same turn (including sequential upgrade on write!)
    const [res1, res2, res3] = await Promise.all([
        f.tool.execute({ args: "--tools read,write" }, f.toolCtx),
        f.tool.execute({ args: "--tools bash" }, f.toolCtx),
        f.tool.execute(
            { args: "--tools write --tool-arguments --skip-tool-outputs" },
            f.toolCtx,
        ),
    ])
    assert.match(res1, /Pruned 2 tool outputs/)
    assert.match(res2, /Pruned 1 tool outputs/)
    assert.match(res3, /Pruned 1 tool outputs/)

    const state = f.stateStore.get(f.id)
    assert.equal(state.pruneEpisode?.pending, undefined)
    assert.deepEqual([...state.prune.tools.keys()].sort(), ["call1", "call_bash", "call_write"])
    assert.deepEqual([...state.prune.toolArguments.keys()], ["call_write"])
    assert.equal(state.prune.batches.length, 3)

    // When host permissions narrow config "allow" down to effective "ask", overlapping calls STILL reject immediately
    const askFixture = fixture()
    askFixture.config.prune.permission = "allow"
    ;(askFixture.hostPermissions.global as any).dcp_prune = "ask"
    let markAsked!: () => void
    let releaseAsk!: () => void
    const askedPromise = new Promise<void>((resolve) => {
        markAsked = resolve
    })
    const holdAskPromise = new Promise<void>((resolve) => {
        releaseAsk = resolve
    })
    const firstAsk = askFixture.tool.execute(
        { args: "--tools read" },
        {
            ...askFixture.toolCtx,
            ask: async () => {
                markAsked()
                await holdAskPromise
            },
        },
    )
    await askedPromise
    await assert.rejects(
        askFixture.tool.execute({ args: "--tools read" }, askFixture.toolCtx),
        /A prune approval is already pending/,
    )
    releaseAsk()
    await firstAsk
})

test("/dcp prune preview records rowsSpec and listingId so global previews and row-scoped applies never cross-contaminate", async () => {
    // 1. Global /dcp prune --dry-run followed by /dcp prune all --rows 2 prunes ONLY row 2
    {
        const f = fixture()
        f.messages = buildRowScopedMessages(f.id)
        await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
        const state = f.stateStore.get(f.id)
        attachMockListing(state, state.lastCompaction)
        const sent: string[] = []

        await handlePruneCommand({
            client: fakeClient(sent),
            state,
            config: f.config,
            logger: f.logger,
            sessionId: f.id,
            messages: f.messages,
            args: ["--older-than", "1", "--tools", "*", "--dry-run"],
            workingDirectory: "/tmp",
        })
        assert.equal(state.prune.preview?.rowsSpec, undefined)

        await handlePruneCommand({
            client: fakeClient(sent),
            state,
            config: f.config,
            logger: f.logger,
            sessionId: f.id,
            messages: f.messages,
            args: ["all", "--rows", "2"],
            workingDirectory: "/tmp",
        })
        assert.deepEqual([...state.prune.tools.keys()].sort(), ["c2", "peer_row2"])
        assert.deepEqual([...state.prune.reasoning.keys()], ["r2"])
        assert.equal(state.prune.tools.has("c1"), false)
        assert.equal(state.prune.tools.has("c3"), false)
        assert.equal(state.prune.tools.has("c4"), false)
    }

    // 2. --rows 2 --dry-run followed by --indexes 1 without --rows OR after listingId changes rejects cleanly
    {
        const f = fixture()
        f.messages = buildRowScopedMessages(f.id)
        await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
        const state = f.stateStore.get(f.id)
        attachMockListing(state, state.lastCompaction)
        const sent: string[] = []

        await handlePruneCommand({
            client: fakeClient(sent),
            state,
            config: f.config,
            logger: f.logger,
            sessionId: f.id,
            messages: f.messages,
            args: ["--older-than", "1", "--rows", "2", "--dry-run"],
            workingDirectory: "/tmp",
        })
        assert.deepEqual(state.prune.preview?.rowsSpec, { rows: [2], includeTail: false })
        assert.equal(state.prune.preview?.listingId, "listing_test")

        // Omitting --rows on --indexes 1 must reject rather than applying row 2 preview as global
        sent.length = 0
        await handlePruneCommand({
            client: fakeClient(sent),
            state,
            config: f.config,
            logger: f.logger,
            sessionId: f.id,
            messages: f.messages,
            args: ["--older-than", "1", "--indexes", "1"],
            workingDirectory: "/tmp",
        })
        assert.match(sent.join("\n"), /Prune preview does not match .*--rows/)
        assert.equal(state.prune.tools.size, 0)

        // Matching --rows 2 + same listingId succeeds on --indexes 1
        sent.length = 0
        await handlePruneCommand({
            client: fakeClient(sent),
            state,
            config: f.config,
            logger: f.logger,
            sessionId: f.id,
            messages: f.messages,
            args: ["--older-than", "1", "--rows", "2", "--indexes", "1"],
            workingDirectory: "/tmp",
        })
        assert.equal(state.prune.tools.size, 1)

        // Changing listingId invalidates an earlier --rows preview
        await handlePruneCommand({
            client: fakeClient(sent),
            state,
            config: f.config,
            logger: f.logger,
            sessionId: f.id,
            messages: f.messages,
            args: ["--older-than", "1", "--rows", "3", "--dry-run"],
            workingDirectory: "/tmp",
        })
        state.delegatedCompressListing = {
            ...state.delegatedCompressListing!,
            id: "listing_test_regenerated",
        }
        sent.length = 0
        await handlePruneCommand({
            client: fakeClient(sent),
            state,
            config: f.config,
            logger: f.logger,
            sessionId: f.id,
            messages: f.messages,
            args: ["--older-than", "1", "--rows", "3", "--indexes", "1"],
            workingDirectory: "/tmp",
        })
        assert.match(sent.join("\n"), /Prune preview does not match .*--rows/)
        assert.equal(state.prune.tools.has("c3"), false)
    }
})

test("applied dcp_prune renders applied receipt with pre-prune baseline prompt and removed reasoning instead of dry-run labels", async () => {
    const f = fixture()
    f.config.prune.permission = "allow"
    ;(f.hostPermissions.global as any).dcp_prune = "allow"

    const dryOut = await f.tool.execute({ args: "--tools read --reasoning --dry-run" }, f.toolCtx)
    assert.match(dryOut, /DCP prune opportunity \(dry-run\)/)
    assert.match(dryOut, /Last reported prompt: 140 tokens/)
    assert.match(dryOut, /Reasoning potential separately:/)

    const appliedOut = await f.tool.execute({ args: "--tools read --reasoning" }, f.toolCtx)
    assert.match(appliedOut, /DCP prune summary \(applied\)/)
    assert.doesNotMatch(appliedOut, /DCP prune opportunity \(dry-run\)/)
    assert.doesNotMatch(appliedOut, /Last reported prompt:/)
    assert.match(
        appliedOut,
        /Pre-prune baseline prompt: 140 tokens \(this prune and any parallel dcp_compress reduce the outbound prompt starting on the next request\)/,
    )
    assert.match(appliedOut, /Reasoning removed separately: 1 part\(s\), ~\d+ tokens/)
})

test("prune.subagent config validates dynamic budgets and resolves the single 90% nudge threshold", () => {
    const valid = {
        prune: {
            subagent: {
                contextBudget: 300000,
                agentContextBudgets: { "small-context-worker": 100000, disabled: 0 },
                nudge: {
                    enabled: true,
                    thresholdRatio: 0.9,
                    minSavingsRatio: 0.2,
                    growthRatio: 0.15,
                    olderThan: 0,
                    tools: ["*"],
                },
            },
        },
    }
    assert.deepEqual(getInvalidConfigKeys(valid), [])
    assert.deepEqual(validateConfigTypes(valid), [])

    assert.deepEqual(
        validateConfigTypes({
            prune: {
                subagent: {
                    contextBudget: -1,
                    agentContextBudgets: { bad: -5 },
                    nudge: {
                        enabled: "yes",
                        thresholdRatio: 2,
                        minSavingsRatio: -1,
                        growthRatio: 1.1,
                        olderThan: -1,
                        tools: [42],
                    },
                },
            },
        }).map((e) => e.key),
        [
            "prune.subagent.contextBudget",
            "prune.subagent.agentContextBudgets.bad",
            "prune.subagent.nudge.enabled",
            "prune.subagent.nudge.thresholdRatio",
            "prune.subagent.nudge.minSavingsRatio",
            "prune.subagent.nudge.growthRatio",
            "prune.subagent.nudge.olderThan",
            "prune.subagent.nudge.tools",
        ],
    )

    const config = buildPruneConfig()
    config.prune.subagent = {
        contextBudget: 300000,
        agentContextBudgets: { "small-context-worker": 100000, disabled: 0 },
        nudge: {
            enabled: true,
            thresholdRatio: 0.9,
            minSavingsRatio: 0.2,
            growthRatio: 0.15,
            olderThan: 1,
            tools: ["*"],
        },
    }

    const defaultResolved = resolveSubagentPruneConfig(config, "implementer")
    assert.equal(defaultResolved.budget, 300000)
    assert.equal(defaultResolved.nudge.enabled, true)
    assert.equal(defaultResolved.nudge.contextThreshold, 270000)
    assert.equal(defaultResolved.nudge.minSavingsRatio, 0.2)
    assert.equal(defaultResolved.nudge.growthTokens, 45000)

    const smallResolved = resolveSubagentPruneConfig(config, "small-context-worker")
    assert.equal(smallResolved.budget, 100000)
    assert.equal(smallResolved.nudge.contextThreshold, 90000)
    assert.equal(smallResolved.nudge.growthTokens, 15000)

    const disabledResolved = resolveSubagentPruneConfig(config, "disabled")
    assert.equal(disabledResolved.budget, 0)
    assert.equal(disabledResolved.nudge.enabled, false)
})

function buildSubagentTwoTierMessages(
    sessionID: string,
    promptTokens: number,
    options: {
        agent?: string
        oldToolOutputWords: number
        reportMessageId?: string
        priorReasoningTokens?: number
    },
): WithParts[] {
    const oldOutput = "output ".repeat(options.oldToolOutputWords)
    const priorReasoningText =
        options.priorReasoningTokens && options.priorReasoningTokens > 0
            ? "reason ".repeat(options.priorReasoningTokens)
            : undefined
    return [
        {
            info: {
                id: "m_sub_u1",
                sessionID,
                role: "user",
                agent: options.agent ?? "implementer",
                time: { created: 100 },
            },
            parts: [{ type: "text", id: "p_sub_u1", text: "Inspect module A" }],
        } as any,
        {
            info: {
                id: "m_sub_a1",
                sessionID,
                role: "assistant",
                time: { created: 200 },
                tokens: { input: 20000, output: 500, cache: { read: 0, write: 0 } },
            },
            parts: [
                { type: "step-start" },
                ...(priorReasoningText
                    ? [{ type: "reasoning", id: "r_sub_tier1", text: priorReasoningText }]
                    : []),
                {
                    type: "tool",
                    id: "p_sub_t1",
                    callID: "call_sub_old",
                    tool: "read",
                    state: {
                        status: "completed",
                        input: { filePath: "/workspace/a.ts" },
                        output: oldOutput,
                        time: { start: 201, end: 202 },
                    },
                },
            ],
        } as any,
        {
            info: {
                id: "m_sub_u2",
                sessionID,
                role: "user",
                agent: options.agent ?? "implementer",
                time: { created: 300 },
            },
            parts: [{ type: "text", id: "p_sub_u2", text: "Continue inspecting" }],
        } as any,
        {
            info: {
                id: options.reportMessageId ?? "m_sub_a2",
                sessionID,
                role: "assistant",
                time: { created: 400 },
                tokens: { input: promptTokens, output: 500, cache: { read: 0, write: 0 } },
            },
            parts: [
                { type: "step-start" },
                {
                    type: "tool",
                    id: "p_sub_t2",
                    callID: "call_sub_latest",
                    tool: "grep",
                    state: {
                        status: "completed",
                        input: { pattern: "foo" },
                        output: "match line 1",
                        time: { start: 401, end: 402 },
                    },
                },
            ],
        } as any,
    ]
}

test("single-tier subagent prune nudge fires at >= 90% with >= 20% savings and scales per-agent budgets", async () => {
    const runScenario = async (agent: string, budget: number) => {
        const sessionID = `ses_sub_tier2_${agent}_${process.pid}_${++sequence}`
        const config = buildPruneConfig()
        config.prune.enabled = true
        config.prune.permission = "allow"
        config.prune.subagent = {
            contextBudget: 300000,
            agentContextBudgets: { "small-context-worker": 100000 },
            nudge: {
                enabled: true,
                thresholdRatio: 0.9,
                minSavingsRatio: 0.2,
                growthRatio: 0.15,
                olderThan: 1,
                tools: ["*"],
            },
        }
        // Enable delegatedCompress + llmTopics globally to prove subagents forcefully disable both
        config.delegatedCompress.enabled = true
        config.delegatedCompress.permission = "allow"
        config.delegatedCompress.llmTopics = true
        config.delegatedCompress.nudge.enabled = true

        const threshold = Math.round(budget * 0.9)
        const growth = Math.round(budget * 0.15)
        // "output " is ~1 token per repetition, so 30% of threshold gives >= 20% reclaimable savings
        const oldToolOutputWords = Math.round(threshold * 0.3)

        let llmCalls = 0
        let currentMessages: WithParts[] = []
        const client = {
            session: {
                get: async () => ({
                    data: { id: sessionID, parentID: "ses_parent", permission: [] },
                }),
                messages: async () => ({ data: currentMessages }),
                create: async () => {
                    llmCalls += 1
                    throw new Error("subagent must never invoke side-LLM topic clustering")
                },
                prompt: async () => {
                    llmCalls += 1
                    throw new Error("subagent must never invoke side-LLM topic clustering")
                },
            },
        }
        const store = new SessionStateStore()
        const logger = testLogger()
        const host = { global: { dcp_prune: "allow" as const }, agents: {} }
        const afterHook = createToolExecuteAfterHandler(
            client,
            store,
            logger,
            config,
            host,
            "/workspace",
        )

        // 1. Below 90% threshold (threshold - 1): no nudge
        currentMessages = buildSubagentTwoTierMessages(sessionID, threshold - 1, {
            agent,
            oldToolOutputWords,
            reportMessageId: "m_sub_below",
        })
        const belowOut = { output: "match line 1" }
        await afterHook(
            { tool: "grep", sessionID, callID: "call_sub_latest", agent },
            belowOut,
        )
        assert.equal(belowOut.output, "match line 1")

        // 2. At >= 90% threshold with < 20% reclaimable savings: no nudge
        currentMessages = buildSubagentTwoTierMessages(sessionID, threshold, {
            agent,
            oldToolOutputWords: Math.round(threshold * 0.05),
            reportMessageId: "m_sub_low_savings",
        })
        const lowSavingsOut = { output: "match line 1" }
        await afterHook(
            { tool: "grep", sessionID, callID: "call_sub_latest", agent },
            lowSavingsOut,
        )
        assert.equal(lowSavingsOut.output, "match line 1")

        // 3. At exact 90% threshold with >= 20% reclaimable savings: prune-only nudge fires
        currentMessages = buildSubagentTwoTierMessages(sessionID, threshold, {
            agent,
            oldToolOutputWords,
            reportMessageId: "m_sub_at_90",
        })
        const atOut = { output: "match line 1" }
        await afterHook(
            { tool: "grep", sessionID, callID: "call_sub_latest", agent },
            atOut,
        )
        assert.match(atOut.output, /DCP context opportunity/)
        assert.match(atOut.output, /Prunable tool outputs:/)
        assert.match(atOut.output, /dcp_prune args/)
        assert.match(atOut.output, /Subagent context is near budget/)
        assert.match(atOut.output, /call dcp_prune NOW as your next tool call/)
        assert.match(atOut.output, /Prune noisy transient outputs first/)
        assert.doesNotMatch(atOut.output, /--rows/)
        assert.doesNotMatch(atOut.output, /dcp_compress/)
        assert.doesNotMatch(atOut.output, /Compressible topic rows/)
        assert.equal(llmCalls, 0)

        // 4. Growth < 15% of budget (threshold + growth - 1): suppressed
        currentMessages = buildSubagentTwoTierMessages(sessionID, threshold + growth - 1, {
            agent,
            oldToolOutputWords: Math.round((threshold + growth) * 0.35),
            reportMessageId: "m_sub_below_growth",
        })
        const belowGrowthOut = { output: "match line 1" }
        await afterHook(
            { tool: "grep", sessionID, callID: "call_sub_latest", agent },
            belowGrowthOut,
        )
        assert.equal(belowGrowthOut.output, "match line 1")

        // 5. Growth == 15% of budget (threshold + growth): re-nudge fires
        currentMessages = buildSubagentTwoTierMessages(sessionID, threshold + growth, {
            agent,
            oldToolOutputWords: Math.round((threshold + growth) * 0.35),
            reportMessageId: "m_sub_at_growth",
        })
        const atGrowthOut = { output: "match line 1" }
        await afterHook(
            { tool: "grep", sessionID, callID: "call_sub_latest", agent },
            atGrowthOut,
        )
        assert.match(atGrowthOut.output, /DCP context opportunity/)
        assert.doesNotMatch(atGrowthOut.output, /--rows/)
        assert.equal(llmCalls, 0)
    }

    await runScenario("implementer", 300000)
    await runScenario("small-context-worker", 100000)
})

test("subagent dcp_prune records explicit reasoning per batch and outbound applies both prune marks", async () => {
    const sessionID = `ses_sub_e2e_${process.pid}_${++sequence}`
    const config = buildPruneConfig()
    config.prune.enabled = true
    config.prune.permission = "allow"
    config.prune.subagent = {
        contextBudget: 300000,
        agentContextBudgets: { "small-context-worker": 100000 },
        nudge: {
            enabled: true,
            thresholdRatio: 0.9,
            minSavingsRatio: 0.2,
            growthRatio: 0.15,
            olderThan: 1,
            tools: ["*"],
        },
    }
    const messages = buildSubagentTwoTierMessages(sessionID, 80000, {
        agent: "small-context-worker",
        oldToolOutputWords: 2000,
        priorReasoningTokens: 13000,
    })
    const remindedOutput = messages[1]!.parts.find(
        (part: any) => part.type === "tool" && part.callID === "call_sub_old",
    ) as any
    assert.equal(
        appendReminderToToolPart(
            remindedOutput,
            "DCP context opportunity (prompt: 80000 tokens):\nPrunable tool outputs: ~2000 tokens.\n" +
                "Subagent context is near budget (80000/100000 tokens): call dcp_prune NOW as your next tool call.",
        ),
        true,
    )
    assert.ok(remindedOutput.state.output.includes(DCP_REMINDER_MARKER))
    const store = new SessionStateStore()
    const logger = testLogger()
    const hostPermissions = { global: { dcp_prune: "allow" as const }, agents: {} }
    const client = {
        session: {
            get: async () => ({
                data: { id: sessionID, parentID: "ses_parent", permission: [] },
            }),
            messages: async () => ({ data: messages }),
        },
    }
    const pruneTool = createAgentPruneTool({
        client,
        stateStore: store,
        logger,
        config,
        hostPermissions,
    })
    await pruneTool.execute(
        { args: "--older-than 1 --tools read --reasoning --dry-run" },
        {
            sessionID,
            messageID: "m_sub_a2",
            agent: "small-context-worker",
            directory: "/workspace",
            worktree: "/workspace",
            abort: new AbortController().signal,
            metadata: () => {},
            ask: async () => {},
        },
    )
    assert.equal(store.get(sessionID).prune.strippedReminderCallIds.size, 0)
    const result = await pruneTool.execute(
        { args: "--older-than 1 --tools read --reasoning" },
        {
            sessionID,
            messageID: "m_sub_a2",
            agent: "small-context-worker",
            directory: "/workspace",
            worktree: "/workspace",
            abort: new AbortController().signal,
            metadata: () => {},
            ask: async () => {},
        },
    )
    assert.match(result, /Pruned 1 tool outputs/)
    assert.equal(store.get(sessionID).prune.tools.has("call_sub_old"), true)
    assert.equal(store.get(sessionID).prune.strippedReminderCallIds.has("call_sub_old"), true)
    assert.equal(store.get(sessionID).prune.batches.at(-1)?.reasoningCount, 1)
    assert.ok((store.get(sessionID).prune.batches.at(-1)?.reasoningTokens ?? 0) > 0)

    // Reload from disk in a fresh store and run transform:
    // - pruneToolPayloads replaces call_sub_old output
    // - Explicitly selected reasoning remains stripped in the fresh outbound copy
    const reloadedStore = new SessionStateStore()
    const transform = createChatMessageTransformHandler(
        client,
        reloadedStore,
        logger,
        config,
        hostPermissions,
        "/workspace",
    )
    const outbound = structuredClone(messages)
    await transform({}, { messages: outbound })
    const oldToolPart = outbound[1]!.parts.find((p: any) => p.callID === "call_sub_old") as any
    assert.equal(oldToolPart.state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.equal(
        outbound[1]!.parts.some((p: any) => p.type === "reasoning" && p.id === "r_sub_tier1"),
        false,
    )
    assert.ok(reloadedStore.get(sessionID).pruneEpisode?.appliedHistoryIds?.length)
})

test("root prune-only nudge (delegatedCompress disabled) omits --rows and multi-clause row examples", async () => {
    const f = fixture()
    f.config.prune.permission = "allow"
    f.config.delegatedCompress.enabled = false
    f.config.delegatedCompress.nudge.enabled = false
    ;(f.hostPermissions.global as any).dcp_prune = "allow"
    await f.tool.execute({ args: "--dry-run" }, f.toolCtx)
    const state = f.stateStore.get(f.id)
    const outbound = structuredClone(f.messages)
    const delivered = await appendUnifiedDcpNudge({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        host: f.hostPermissions,
        messages: outbound,
        workingDirectory: "/workspace",
    })
    assert.equal(delivered, true)
    const toolPart = outbound[1]!.parts.find((p: any) => p.callID === "call1") as any
    assert.match(toolPart.state.output, /DCP context opportunity/)
    assert.match(toolPart.state.output, /Prunable tool outputs:/)
    assert.doesNotMatch(toolPart.state.output, /--rows/)
    assert.doesNotMatch(toolPart.state.output, /dcp_compress/)
})

test("dcp_prune rejects all-no-op --skip-tool-outputs clauses and warns on partial no-op clauses without blocking valid clauses", async () => {
    const f = fixture()
    const shellPart = structuredClone(f.messages[1].parts[2] as any)
    shellPart.tool = "shell"
    shellPart.callID = "call_shell"
    shellPart.id = "part_shell"
    f.messages[1].parts.push(shellPart)

    // Tool schema documents that --skip-tool-outputs is used with --tool-arguments/--reasoning
    assert.match(f.tool.description, /--skip-tool-outputs \(with --tool-arguments\/--reasoning\)/)

    // 1. All-no-op call throws an actionable error without mutating state
    await assert.rejects(
        () => f.tool.execute({ args: "--older-than 1 --tools read --skip-tool-outputs" }, f.toolCtx),
        /No meaningful eligible selection: no-op dcp_prune clause.*--skip-tool-outputs/,
    )
    assert.equal(f.stateStore.get(f.id).prune.tools.size, 0)

    // 2. Partial multi-clause call applies valid shell clause and appends explicit warning for no-op read clause
    const dryRun = await f.tool.execute(
        { args: "--older-than 1 --tools shell ; --older-than 1 --tools read --skip-tool-outputs --dry-run" },
        f.toolCtx,
    )
    assert.match(dryRun, /Warning: ignored no-op clause\(s\) \(--older-than 1 --tools read --skip-tool-outputs --dry-run\)/)

    const applied = await f.tool.execute(
        { args: "--older-than 1 --tools shell ; --older-than 1 --tools read --skip-tool-outputs" },
        f.toolCtx,
    )
    assert.match(applied, /Pruned 1 tool outputs/)
    assert.match(applied, /Warning: ignored no-op clause\(s\) \(--older-than 1 --tools read --skip-tool-outputs\)/)
    assert.deepEqual([...f.stateStore.get(f.id).prune.tools.keys()], ["call_shell"])
})
