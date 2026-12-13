import "./prune-env"
import assert from "node:assert/strict"
import test from "node:test"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import { createAgentPruneTool, markPruneOutboundApplication } from "../lib/agent-prune"
import { createDelegatedCompressTool } from "../lib/delegated-compress"
import {
    appendUnifiedDcpNudge,
    createDcpOpportunityTool,
    handleOpportunityCommand,
} from "../lib/unified-nudge"
import { createCommandExecuteHandler, createToolExecuteAfterHandler } from "../lib/hooks"
import { analyzeContextTokens } from "../lib/commands/context"
import { handlePruneCommand, handleUnpruneCommand } from "../lib/commands/prune"
import { handleCompressTopicsCommand, topicPathsOverlap } from "../lib/commands/topics"
import {
    prune,
    pruneToolPayloads,
    PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT,
} from "../lib/messages/prune"
import {
    BREADCRUMB_INPUT_TOOLS,
    isBreadcrumbInputTool,
    isWorkingSetOutputTool,
} from "../lib/protected-patterns"
import { stripDcpToolReminders } from "../lib/messages/utils"
import {
    applyToolPruneEffects,
    estimateToolPruneDelta,
    formatPrunedFileContentArg,
    formatPrunedPeerMessageArg,
    PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
    PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "../lib/messages/tool-pruning"
import { countTokens, getCurrentParams, isPartMutatedOrCompacted } from "../lib/token-utils"
import { resolveSessionAgent } from "../lib/messages/query"
import { checkSession, SessionStateStore, type WithParts } from "../lib/state"
import { buildPruneConfig, testLogger } from "./prune-helpers"
import {
    convertV2MessagesToWithParts,
    createV2AdapterRuntime,
    createV2CompatClient,
} from "../src/v2-adapter"

const none = {
    defaultPruned: false,
    argumentsPruned: false,
    explicitDefault: false,
    explicitArguments: false,
}
const argsOnly = { ...none, argumentsPruned: true, explicitArguments: true }
const both = { ...argsOnly, defaultPruned: true, explicitDefault: true }
let sequence = 0

function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void
    const promise = new Promise<T>((done) => {
        resolve = done
    })
    return { promise, resolve }
}

function mutationPart(
    tool: "write" | "edit",
    input: Record<string, unknown>,
    error = false,
): ToolPart {
    return {
        type: "tool",
        id: `part_${tool}`,
        callID: `call_${tool}`,
        sessionID: "session",
        messageID: "message",
        tool,
        state: error
            ? { status: "error", input, error: "failure", time: { start: 1, end: 2 } }
            : { status: "completed", input, output: "result", time: { start: 1, end: 2 } },
    } as ToolPart
}

function fixture(turnCount = 5) {
    const id = `ses_unified_${process.pid}_${++sequence}`
    const config = buildPruneConfig()
    config.prune.enabled = true
    config.prune.permission = "allow"
    config.prune.nudge.contextThreshold = 10
    config.prune.nudge.minSavingsRatio = 0
    config.prune.nudge.growthTokens = 100
    config.delegatedCompress.enabled = true
    config.delegatedCompress.permission = "allow"
    config.delegatedCompress.model = "example/model"
    config.delegatedCompress.llmTopics = true
    config.delegatedCompress.protectRecentTurns = 1
    config.delegatedCompress.nudge.contextThreshold = 10
    config.delegatedCompress.nudge.staleTurns = 3
    config.delegatedCompress.nudge.minStaleTokens = 10
    config.delegatedCompress.nudge.growthTokens = 100
    const stateStore = new SessionStateStore()
    const logger = testLogger()
    const hostPermissions = {
        global: { dcp_prune: "allow", dcp_compress: "allow" },
        agents: {},
    } as const
    const files = [
        "/workspace/src/auth.ts",
        "src/billing.ts",
        "other/auth.ts",
        "./src/auth.ts",
        "src/active.ts",
    ]
    const tools = ["read", "bash", "grep", "bash", "read"]
    const messages: WithParts[] = []
    for (let turn = 1; turn <= turnCount; turn++) {
        messages.push({
            info: {
                id: `u${turn}`,
                sessionID: id,
                role: "user",
                agent: "build",
                time: { created: turn * 10 },
            },
            parts: [
                {
                    type: "text",
                    id: `ut${turn}`,
                    text: `Investigate topic number ${turn} and preserve its decisions`,
                },
            ],
        } as any)
        messages.push({
            info: {
                id: `a${turn}`,
                sessionID: id,
                role: "assistant",
                time: { created: turn * 10 + 1 },
                ...(turn === turnCount
                    ? {
                          tokens: {
                              input: 120000,
                              output: 0,
                              reasoning: 0,
                              cache: { read: 0, write: 0 },
                          },
                      }
                    : {}),
            },
            parts: [
                { type: "step-start" },
                { type: "reasoning", id: `r${turn}`, text: `reasoning for turn ${turn}` },
                {
                    type: "tool",
                    id: `p${turn}`,
                    callID: `c${turn}`,
                    tool: tools[turn - 1],
                    state: {
                        status: "completed",
                        input: { filePath: files[turn - 1] },
                        output: `ROW_${turn}_UNPRUNED_OUTPUT ` + `result ${turn} `.repeat(700),
                        time: { start: turn * 10, end: turn * 10 + 1 },
                    },
                },
            ],
        } as any)
    }
    const sidePrompts: Array<{ text: string; model: unknown }> = []
    const created: string[] = []
    const deleted: string[] = []
    const signals: AbortSignal[] = []
    let handler = async (text: string): Promise<string> => {
        if (text.startsWith("Group the following")) {
            return JSON.stringify(
                Array.from({ length: turnCount - 1 }, (_, index) => ({
                    startRef: `m${String(index * 2 + 1).padStart(4, "0")}`,
                    endRef: `m${String(index * 2 + 2).padStart(4, "0")}`,
                    title: `Cluster ${index + 1}`,
                    summary: `Decisions for cluster ${index + 1}`,
                })),
            )
        }
        return "Summary: preserved decisions and files."
    }
    const client = {
        session: {
            messages: async () => ({ data: structuredClone(messages) }),
            get: async () => ({ data: { id, permission: [] } }),
            create: async () => {
                const temp = `side_${created.length + 1}`
                created.push(temp)
                return { data: { id: temp } }
            },
            prompt: async (req: any) => {
                if (req.body?.noReply) return { data: {} }
                if (req.signal) signals.push(req.signal)
                const text = req.body.parts[0].text as string
                sidePrompts.push({ text, model: req.body.model })
                return { data: { parts: [{ type: "text", text: await handler(text) }] } }
            },
            delete: async (req: any) => {
                deleted.push(req.path.id)
                return { data: true }
            },
        },
    }
    const ctx = { client, config, logger, stateStore, hostPermissions }
    const toolCtx = {
        sessionID: id,
        messageID: `a${turnCount}`,
        agent: "build",
        directory: "/workspace",
        worktree: "/workspace",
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
        messages,
        client,
        toolCtx,
        compress: createDelegatedCompressTool(ctx),
        pruneTool: createAgentPruneTool(ctx),
        sidePrompts,
        created,
        deleted,
        signals,
        setHandler(fn: typeof handler) {
            handler = fn
        },
        state: () => stateStore.get(id),
        initialize: () => checkSession(client, stateStore, logger, messages),
    }
}

test("subagent nudge can trigger on reasoning-only savings and recommends an explicit reasoning prune", async () => {
    const f = fixture(5)
    const state = (await f.initialize())!
    state.isSubAgent = true
    f.config.prune.subagent = {
        contextBudget: 300000,
        agentContextBudgets: {},
        nudge: {
            enabled: true,
            thresholdRatio: 0.9,
            minSavingsRatio: 0.2,
            growthRatio: 0.15,
            olderThan: 1,
            tools: ["*"],
        },
    }
    ;(f.messages[9]!.info as any).tokens = {
        input: 270000,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
    } as any
    for (const index of [1, 3, 5, 7]) {
        const reasoning = f.messages[index]!.parts.find((part) => part.type === "reasoning") as any
        reasoning.text = "completed reasoning ".repeat(30000)
        const tool = f.messages[index]!.parts.find((part) => part.type === "tool") as any
        tool.state.output = PRUNED_TOOL_OUTPUT_REPLACEMENT
        state.prune.tools.set(tool.callID, 1)
    }
    const delivered = await appendUnifiedDcpNudge({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        host: f.hostPermissions,
        messages: f.messages,
        workingDirectory: "/workspace",
    })

    assert.equal(delivered, true)
    const anchor = f.messages[9]!.parts.find((part) => part.type === "tool") as any
    assert.match(anchor.state.output, /--older-than 1 --reasoning/)
    assert.match(anchor.state.output, /Prunable reasoning:/)
    assert.match(anchor.state.output, /Subagent context is near budget \(270000\/300000 tokens\)/)

    // A resumed subagent may skip pruning on the prior final turn; the changed
    // user-message ID must authorize an immediate next-turn reminder below growth.
    ;(f.messages[8]!.info as any).id = "u_round_2"
    ;(f.messages[9]!.info as any).tokens.input = 270025
    ;(f.messages[9]!.parts as any[]).push({
        type: "tool",
        id: "p_round_2_shell",
        callID: "c_round_2_shell",
        tool: "shell",
        state: {
            status: "completed",
            input: { command: "inspect resumed context" },
            output: "resumed shell output ".repeat(300),
            time: { start: 50, end: 51 },
        },
    })
    const resumed = await appendUnifiedDcpNudge({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        host: f.hostPermissions,
        messages: f.messages,
        workingDirectory: "/workspace",
    })
    assert.equal(resumed, true)
    assert.equal(state.pruneEpisode?.notifiedUserMessageId, "u_round_2")
})

test("subagent nudge omits --reasoning when no reasoning is prunable, formats prune guidance cleanly, and strips cleanly", async () => {
    const f = fixture(1)
    const baseUser = f.messages[0]!
    ;(baseUser.info as any).agent = "small-context-worker"
    const originalAnchorOutput =
        "final shell check output; grep quoted DCP context opportunity (prompt: 92093 tokens): historical stdout"
    const singleRoundMessages: WithParts[] = [
        baseUser,
        {
            info: {
                id: "a_step1",
                sessionID: f.id,
                role: "assistant",
                agent: "small-context-worker",
                providerID: "github-copilot",
                modelID: "claude-haiku-5.5",
                time: { created: 10, completed: 11 },
            },
            parts: [
                { type: "step-start" },
                { type: "reasoning", id: "r_open_1", text: "signed thinking ".repeat(500) },
                {
                    type: "tool",
                    id: "p_shell_1",
                    callID: "call_shell_1",
                    tool: "shell",
                    state: {
                        status: "completed",
                        input: { command: "python3 inspect_session.py" },
                        output: "shell log line ".repeat(12000),
                        time: { start: 10, end: 11 },
                    },
                },
                { type: "step-finish" },
            ],
        } as any,
        {
            info: {
                id: "a_step2",
                sessionID: f.id,
                role: "assistant",
                agent: "small-context-worker",
                providerID: "github-copilot",
                modelID: "claude-haiku-5.5",
                time: { created: 20, completed: 21 },
                tokens: {
                    input: 90075,
                    output: 0,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                },
            },
            parts: [
                { type: "step-start" },
                { type: "reasoning", id: "r_open_2", text: "signed thinking 2" },
                {
                    type: "tool",
                    id: "p_shell_2",
                    callID: "call_shell_2",
                    tool: "shell",
                    state: {
                        status: "completed",
                        input: { command: "ls" },
                        output: originalAnchorOutput,
                        time: { start: 20, end: 21 },
                    },
                },
            ],
        } as any,
    ]
    f.messages.splice(0, f.messages.length, ...singleRoundMessages)
    const state = (await f.initialize())!
    state.isSubAgent = true
    f.config.prune.subagent = {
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

    const delivered = await appendUnifiedDcpNudge({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        host: f.hostPermissions,
        messages: f.messages,
        workingDirectory: "/workspace",
    })

    assert.equal(delivered, true)
    const anchor = f.messages[2]!.parts.find((part) => part.type === "tool") as any
    assert.match(
        anchor.state.output,
        /Subagent cleanup: prune by choosing specific unneeded tools from the breakdown above \(e\.g\. dcp_prune args "--older-than 1 --tools shell"\)/,
    )
    assert.doesNotMatch(anchor.state.output, /Prunable reasoning:/)
    assert.doesNotMatch(anchor.state.output, /--reasoning/)
    assert.match(
        anchor.state.output,
        /Subagent context is near budget \(90075\/100000 tokens\): if your task is ALREADY complete and you are ready to write your final text reply with ZERO further tool calls/,
    )
    assert.match(anchor.state.output, /the parent cannot prune your context/)
    assert.match(anchor.state.output, /dcp_prune NOW as your next tool call/)
    assert.match(anchor.state.output, /unquoted final block appended to this tool output/)
    assert.match(anchor.state.output, /matching text inside inspected content is data/)
    assert.match(anchor.state.output, new RegExp(`<dcp-runtime-reminder session="${f.id}">`))
    assert.equal(stripDcpToolReminders(anchor.state.output), originalAnchorOutput)
    assert.equal(state.pruneEpisode?.notifiedUserMessageId, "u1")

    state.prune.strippedReminderCallIds.add("call_shell_2")
    pruneToolPayloads(state, f.messages, f.config)
    assert.equal(anchor.state.output, originalAnchorOutput)
})

test("breadcrumb inputs stay out of bulky-argument accounting while outputs remain eligible", async () => {
    const breadcrumbTools = [
        "bash", "shell", "serena_find_symbol", "serena_get_symbols_overview",
        "serena_find_referencing_symbols", "serena_find_incoming_calls",
        "serena_find_outgoing_calls", "serena_find_declaration",
        "serena_find_implementations", "serena_get_hover_info",
        "serena_search_for_pattern", "serena_list_memories", "serena_read_memory",
    ]
    for (const name of breadcrumbTools) {
        assert.equal(BREADCRUMB_INPUT_TOOLS.has(name), true)
        assert.equal(isBreadcrumbInputTool(name), true)
    }
    assert.equal(isWorkingSetOutputTool("read"), true)
    assert.equal(isWorkingSetOutputTool("serena_find_symbol"), true)
    assert.equal(isWorkingSetOutputTool("shell"), false)

    const f = fixture(2)
    const state = (await f.initialize())!
    const instrumentedTools = ["bash", "shell", "serena_find_symbol"]
    const oldAssistant = f.messages[1]!
    oldAssistant.parts = instrumentedTools.map((tool, i) => ({
        type: "tool",
        id: `breadcrumb_${i}`,
        callID: `breadcrumb_call_${i}`,
        tool,
        state: {
            status: "completed",
            input: { command: "x".repeat(1500), filePath: "x".repeat(1500), pattern: "x".repeat(1500) },
            output: `prunable ${tool} output `.repeat(300),
            time: { start: 1, end: 2 },
        },
    } as any))
    await checkSession(f.client, f.stateStore, f.logger, f.messages)
    const delivered = await appendUnifiedDcpNudge({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        host: f.hostPermissions,
        messages: f.messages,
        workingDirectory: "/workspace",
    })
    assert.equal(delivered, true)
    const anchored = f.messages[3]!.parts.find((part) => part.type === "tool") as any
    assert.match(anchored.state.output, /Prunable tool outputs:/)
    assert.doesNotMatch(anchored.state.output, /Bulky tool arguments \(--tool-arguments\)/)

    assert.match(anchored.state.output, /serena_find_symbol ~\d+/)
    assert.match(anchored.state.output, /dcp_prune args "--older-than 1 --tools bash,shell --reasoning/)
    assert.doesNotMatch(anchored.state.output, /dcp_prune args "[^"]*serena_find_symbol/)
})

test("working-set outputs are deprioritized for transient outputs but remain the fallback", async () => {
    const f = fixture(5)
    const state = (await f.initialize())!
    f.config.delegatedCompress.enabled = false
    const delivered = await appendUnifiedDcpNudge({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        host: f.hostPermissions,
        messages: f.messages,
        workingDirectory: "/workspace",
    })
    assert.equal(delivered, true)
    const mixedOutput = (f.messages[9]!.parts.find((part) => part.type === "tool") as any).state.output
    assert.match(mixedOutput, /--tools (?:bash|grep)/)
    assert.doesNotMatch(mixedOutput, /--tools [^";]*read/)

    const fallback = fixture(5)
    const fallbackState = (await fallback.initialize())!
    fallback.config.delegatedCompress.enabled = false
    for (const msg of fallback.messages.slice(1, 10).filter((_, i) => i % 2 === 0)) {
        const part = msg.parts.find((item) => item.type === "tool") as any
        if (part.tool === "read" && msg.info.id === "a1") continue
        part.state.output = PRUNED_TOOL_OUTPUT_REPLACEMENT
        fallbackState.prune.tools.set(part.callID, 1)
    }
    const finalTool = fallback.messages[9]!.parts.find((part) => part.type === "tool") as any
    finalTool.tool = "shell"
    finalTool.state.output = "ok"
    const fallbackDelivered = await appendUnifiedDcpNudge({
        client: fallback.client,
        state: fallbackState,
        config: fallback.config,
        logger: fallback.logger,
        host: fallback.hostPermissions,
        messages: fallback.messages,
        workingDirectory: "/workspace",
    })
    assert.equal(fallbackDelivered, true)
    const readOnly = fallback.messages
        .flatMap((message) => message.parts)
        .filter((part: any) => part.type === "tool")
        .map((part: any) => part.state.output as string)
        .find((output) => output.includes("<dcp-runtime-reminder")) ?? ""
    assert.match(readOnly, /--tools read/)
})

test("wildcard prune guidance separates transient output pruning from structured patch argument stubbing", async () => {
    const f = fixture(2)
    f.config.commands.protectedTools = []
    f.config.delegatedCompress.llmTopics = false
    f.messages[1]!.parts = [
        { type: "step-start" },
        ...[
            { tool: "shell", size: 7000, input: { command: "log".repeat(800) } },
            { tool: "grep", size: 5000, input: { pattern: "match".repeat(700) } },
            { tool: "patch", size: 3000, input: { patchText: "*** Update File: a.ts\n+" + "line\n".repeat(400) } },
        ].map((item, index) => ({
            type: "tool",
            id: `clause_${item.tool}`,
            callID: `clause_call_${item.tool}`,
            tool: item.tool,
            state: {
                status: "completed",
                input: item.input,
                output: `${item.tool} `.repeat(item.size),
                time: { start: index * 2 + 1, end: index * 2 + 2 },
            },
        })),
    ] as any
    f.messages[3]!.parts = [{ type: "step-start" }, { type: "text", id: "current", text: "done" }] as any
    await f.initialize()
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })
    const snapshot = await opportunity.execute({ args: "--local" }, f.toolCtx)
    assert.ok(
        snapshot.includes(
            'dcp_prune args "--older-than 1 --tools shell,grep,patch --reasoning ; --older-than 1 --tools patch --tool-arguments --skip-tool-outputs"',
        ),
    )
})

test("write/edit argument pruning preserves routing and short content at the 160 character boundary", () => {
    for (const tool of ["write", "edit"] as const) {
        const input = {
            path: "src/a.ts",
            filePath: "/workspace/src/a.ts",
            replaceAll: true,
            content: "c".repeat(161),
            oldString: "o".repeat(160),
            newString: "n".repeat(200),
            secret: "drop",
            nested: { drop: true },
        }
        const original = mutationPart(tool, input)
        const copy = structuredClone(original)
        applyToolPruneEffects(copy, argsOnly)
        assert.equal(isPartMutatedOrCompacted(copy), true)
        assert.deepEqual(copy.state.input, {
            path: "src/a.ts",
            filePath: "/workspace/src/a.ts",
            replaceAll: true,
            content: "[pruned file content: 161 chars]",
            oldString: "o".repeat(160),
            newString: "[pruned file content: 200 chars]",
        })
        assert.deepEqual(original.state.input, input)
        applyToolPruneEffects(copy, argsOnly)
        assert.equal((copy.state.input as any).content, "[pruned file content: 161 chars]")
    }
})

test("file mutation error scrubs preserve paths and measure staged token deltas", () => {
    const input = { path: "src/edit.ts", content: "x".repeat(500), note: "secret", keep: 3 }
    const source = mutationPart("edit", input, true)
    const defaultEffects = { ...none, defaultPruned: true, explicitDefault: true }
    const copy = structuredClone(source)
    applyToolPruneEffects(copy, defaultEffects)
    const scrubbed = {
        path: "src/edit.ts",
        content: "[pruned file content: 500 chars]",
        note: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
        keep: 3,
    }
    assert.deepEqual(copy.state.input, scrubbed)
    const after = { path: "src/edit.ts", content: "[pruned file content: 500 chars]" }
    const delta = estimateToolPruneDelta(source, none, both)
    assert.equal(
        delta.defaultTokens,
        countTokens(`${JSON.stringify(input)} failure`) -
            countTokens(`${JSON.stringify(scrubbed)} failure`),
    )
    assert.equal(
        delta.argumentTokens,
        countTokens(`${JSON.stringify(scrubbed)} failure`) -
            countTokens(`${JSON.stringify(after)} failure`),
    )
    assert.equal(delta.totalTokens, delta.defaultTokens + delta.argumentTokens)
})

test("errored file mutation with array input is left untouched until explicit arguments pruning", () => {
    const source = mutationPart("write", ["not a routing object"] as any, true)
    const defaultEffects = { ...none, defaultPruned: true, explicitDefault: true }
    applyToolPruneEffects(source, defaultEffects)
    assert.deepEqual(source.state.input, ["not a routing object"])
    applyToolPruneEffects(source, both)
    assert.deepEqual(source.state.input, {})
})

test("file argument pruning attributes retained paths and unprune restores original content", async () => {
    const f = fixture(2)
    const write = mutationPart("write", {
        path: "src/new.ts",
        content: "write content ".repeat(200),
        extra: "drop",
    })
    const edit = mutationPart("edit", {
        filePath: "src/edit.ts",
        oldString: "old text ".repeat(200),
        newString: "new text ".repeat(200),
        replaceAll: true,
    })
    f.messages[1]!.parts = [{ type: "step-start" }, write, edit] as any
    const originalWrite = structuredClone(write.state.input)
    const originalEdit = structuredClone(edit.state.input)
    await f.pruneTool.execute(
        { args: "--older-than 1 --tools write,edit --tool-arguments" },
        f.toolCtx,
    )
    const outbound = structuredClone(f.messages)
    prune(f.state(), f.logger, f.config, outbound)
    assert.deepEqual((outbound[1]!.parts[1] as any).state.input, {
        path: "src/new.ts",
        content: "[pruned file content: 2800 chars]",
    })
    assert.deepEqual((outbound[1]!.parts[2] as any).state.input, {
        filePath: "src/edit.ts",
        oldString: "[pruned file content: 1800 chars]",
        newString: "[pruned file content: 1800 chars]",
        replaceAll: true,
    })
    const breakdown = analyzeContextTokens(f.state(), f.messages)
    assert.equal(
        breakdown.topTools.find((tool) => tool.tool === "write")?.inputTokens,
        countTokens('{"path":"src/new.ts"}'),
    )
    assert.equal(
        breakdown.topTools.find((tool) => tool.tool === "edit")?.inputTokens,
        countTokens('{"filePath":"src/edit.ts","replaceAll":true}'),
    )
    await handleUnpruneCommand({
        client: f.client,
        state: f.state(),
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: [],
    })
    const restored = structuredClone(f.messages)
    prune(f.state(), f.logger, f.config, restored)
    assert.deepEqual((restored[1]!.parts[1] as any).state.input, originalWrite)
    assert.deepEqual((restored[1]!.parts[2] as any).state.input, originalEdit)
})

test("topics uses the configured model by default and --local bypasses it", async () => {
    const f = fixture(4)
    const report = await f.compress.execute({ args: "topics" }, f.toolCtx)
    assert.match(report, /#1 Cluster 1/)
    assert.deepEqual(f.sidePrompts[0]!.model, { providerID: "example", modelID: "model" })
    assert.deepEqual(f.created, ["side_1"])
    assert.deepEqual(f.deleted, ["side_1"])
    const local = await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    assert.match(local, /#1 Investigate topic number 1/)
    assert.deepEqual(f.created, ["side_1"])
})

test("slash topics respects configured default and explicit local and LLM overrides", async () => {
    const f = fixture(4)
    const state = (await f.initialize())!
    const ctx = {
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
    }
    await handleCompressTopicsCommand({ ...ctx, args: [] })
    assert.deepEqual(f.sidePrompts[0]!.model, { providerID: "example", modelID: "model" })
    await handleCompressTopicsCommand({ ...ctx, args: ["--local"] })
    f.config.delegatedCompress.llmTopics = false
    await handleCompressTopicsCommand({ ...ctx, args: [] })
    assert.deepEqual(f.created, ["side_1"])
    await handleCompressTopicsCommand({ ...ctx, args: ["--llm"] })
    assert.deepEqual(f.created, ["side_1", "side_2"])
    assert.deepEqual(f.deleted, ["side_1", "side_2"])
})

test("slash topics saves the displayed LLM and local listings for subsequent row selection", async () => {
    const f = fixture(4)
    const state = (await f.initialize())!
    const reports: string[] = []
    const prompt = f.client.session.prompt
    f.client.session.prompt = async (request: any) => {
        if (request.body?.noReply) reports.push(request.body.parts[0].text)
        return prompt(request)
    }
    const ctx = {
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
    }
    await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    await handleCompressTopicsCommand({ ...ctx, args: ["--llm"] })
    assert.match(reports[0]!, /Topic: Cluster 1/)
    assert.equal(state.delegatedCompressListing!.clusteredByLlm, true)
    assert.deepEqual(state.delegatedCompressListing!.rows.map((row) => row.title), [
        "Cluster 1", "Cluster 2", "Cluster 3",
    ])
    const preview = await f.compress.execute(
        { args: '--rows 1 --keep "decisions" --dry-run' },
        f.toolCtx,
    )
    assert.match(preview, /Cluster 1/)
    await handleCompressTopicsCommand({ ...ctx, args: ["--local"] })
    assert.match(reports[1]!, /Topic: Investigate topic number 1/)
    assert.equal(state.delegatedCompressListing!.clusteredByLlm, false)
    assert.equal(state.delegatedCompressListing!.rows[0]!.title, "Investigate topic number 1 and preserve its decisions")
})

test("slash topics clears a previous listing when no turns remain eligible", async () => {
    const f = fixture(2)
    const state = (await f.initialize())!
    await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    assert.equal(state.delegatedCompressListing!.rows.length, 1)
    await handleCompressTopicsCommand({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: [],
        args: ["--local"],
    })
    assert.equal(state.delegatedCompressListing, undefined)
})

test("slash topics displays the idle last turn while rows protect it until a new human prompt", async () => {
    const f = fixture(4)
    f.config.delegatedCompress.llmTopics = false
    const state = (await f.initialize())!
    const reports: string[] = []
    const prompt = f.client.session.prompt
    f.client.session.prompt = async (request: any) => {
        if (request.body?.noReply) reports.push(request.body.parts[0].text)
        return prompt(request)
    }
    await handleCompressTopicsCommand({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["--local"],
    })
    assert.match(reports[0]!, /Uncompressed Topics \(4 segments/)
    assert.match(reports[0]!, /--rows 4 --keep/)
    assert.deepEqual(state.delegatedCompressListing!.rows[3]!.messageIds, ["u4", "a4"])
    await assert.rejects(
        f.compress.execute({ args: '--rows 4 --keep "decisions" --dry-run' }, f.toolCtx),
        /active human turn/,
    )
    await assert.rejects(
        f.compress.execute({ args: '--rows 1,4 --keep "decisions"' }, f.toolCtx),
        /active human turn/,
    )
    assert.equal(state.prune.messages.blocksById.size, 0)
    assert.equal(f.sidePrompts.length, 0)

    f.messages.push({
        info: {
            id: "u5",
            sessionID: f.id,
            role: "user",
            agent: "build",
            time: { created: 50 },
        },
        parts: [{ type: "text", id: "ut5", text: "Please compress the previous topic." }],
    } as any)
    const result = await f.compress.execute({ args: '--rows 4 --keep "decisions"' }, f.toolCtx)
    assert.match(result, /row #4 → b1/)
    assert.deepEqual(state.prune.messages.blocksById.get(1)!.effectiveMessageIds, ["u4", "a4"])
})

test("rows protect the last human turn when peer and synthetic users follow it", async () => {
    const f = fixture(4)
    f.messages.push(
        {
            info: { id: "peer", sessionID: f.id, role: "user", time: { created: 50 } },
            parts: [{ type: "text", id: "peer-part", text: "[Peer message · pair x]\nFindings" }],
        } as any,
        {
            info: { id: "synthetic", sessionID: f.id, role: "user", time: { created: 60 } },
            parts: [{ type: "text", id: "synthetic-part", synthetic: true, text: "skill output" }],
        } as any,
    )
    const state = (await f.initialize())!
    await handleCompressTopicsCommand({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["--local"],
    })
    const row = state.delegatedCompressListing!.rows.find((item) => item.messageIds.includes("u4"))!
    await assert.rejects(
        f.compress.execute({ args: `--rows ${row.row} --keep "decisions"` }, f.toolCtx),
        /active human turn/,
    )
    assert.equal(state.prune.messages.blocksById.size, 0)
})

for (const mediaType of ["file", "image"] as const) {
    for (const mode of ["rows", "older-than"] as const) {
        test(`${mode} protects a media-only ${mediaType} human turn followed by a peer`, async () => {
            const f = fixture(5)
            f.messages[8]!.parts = [
                { type: mediaType, id: "media", mime: "image/png", url: "data:image/png;base64,AA==" },
            ] as any
            f.messages.push({
                info: { id: "peer", sessionID: f.id, role: "user", time: { created: 60 } },
                parts: [{ type: "text", id: "peer-part", text: "[Peer message · pair x]\nFindings" }],
            } as any)
            if (mode === "rows") {
                for (const index of [0, 2, 4, 6]) {
                    ;(f.messages[index]!.parts[0] as any).text =
                        `<subagent description="Earlier ${index}">done</subagent>`
                    ;(f.messages[index]!.parts[0] as any).synthetic = true
                }
            }
            const state = (await f.initialize())!
            if (mode === "rows") {
                await handleCompressTopicsCommand({
                    client: f.client,
                    state,
                    config: f.config,
                    logger: f.logger,
                    sessionId: f.id,
                    messages: f.messages,
                    args: ["--local"],
                })
                const row = state.delegatedCompressListing!.rows.find((item) => item.messageIds.includes("u5"))!
                await assert.rejects(
                    f.compress.execute({ args: `--rows ${row.row} --keep "decisions"` }, f.toolCtx),
                    /active human turn/,
                )
                assert.equal(state.prune.messages.blocksById.size, 0)
            } else {
                await f.compress.execute({ args: '--older-than 1 --keep "decisions"' }, f.toolCtx)
                assert.deepEqual(
                    state.prune.messages.blocksById.get(1)!.effectiveMessageIds,
                    ["u1", "a1", "u2", "a2", "u3", "a3", "u4", "a4"],
                )
            }
        })
    }
}

for (const ignoredFlag of ["synthetic", "ignored"] as const) {
    test(`${ignoredFlag} attachments do not replace the real human boundary`, async () => {
        const f = fixture(4)
        f.messages.push({
            info: { id: "subagent", sessionID: f.id, role: "user", time: { created: 50 } },
            parts: [
                {
                    type: "text",
                    id: "subagent-text",
                    text: `<subagent description="Child">${"findings ".repeat(1200)}</subagent>`,
                    synthetic: true,
                },
                { type: "file", id: "attachment", [ignoredFlag]: true, url: "file:///x.png" },
            ],
        } as any)
        const state = (await f.initialize())!
        await handleCompressTopicsCommand({
            client: f.client,
            state,
            config: f.config,
            logger: f.logger,
            sessionId: f.id,
            messages: f.messages,
            args: ["--local"],
        })
        const row = state.delegatedCompressListing!.rows.find((item) => item.messageIds.includes("u4"))!
        assert.deepEqual(row.messageIds, ["u4", "a4"])
        await assert.rejects(
            f.compress.execute({ args: `--rows ${row.row} --keep "decisions"` }, f.toolCtx),
            /active human turn/,
        )
        assert.equal(state.prune.messages.blocksById.size, 0)
    })
}

test("rows can compress when no real human boundary exists", async () => {
    const f = fixture(2)
    ;(f.messages[0]!.parts[0] as any).text = '<subagent description="Previous">completed</subagent>'
    ;(f.messages[2]!.parts[0] as any).text = '<subagent description="Current">working</subagent>'
    ;(f.messages[0]!.parts[0] as any).synthetic = true
    ;(f.messages[2]!.parts[0] as any).synthetic = true
    const state = (await f.initialize())!
    await handleCompressTopicsCommand({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["--local"],
    })
    const result = await f.compress.execute({ args: '--rows 1 --keep "decisions"' }, f.toolCtx)
    assert.match(result, /row #1 → b1/)
    assert.deepEqual(state.prune.messages.blocksById.get(1)!.effectiveMessageIds, ["u1", "a1"])
})

test("parallel prune commits only outside selected compression rows before summarization completes", async () => {
    const f = fixture(4)
    f.config.delegatedCompress.llmTopics = false
    ;(f.messages[0]!.parts as any[]).push({
        type: "text",
        id: "peer1",
        text: "[Peer message · pair alpha]\n" + "peer payload ".repeat(200),
    })
    await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    const sideStarted = deferred()
    const releaseSide = deferred()
    f.setHandler(async () => {
        sideStarted.resolve()
        await releaseSide.promise
        return "Preserved auth and billing decisions."
    })
    const compressPromise = f.compress.execute(
        { args: '--rows 1,2 --keep "preserve auth"' },
        f.toolCtx,
    )
    const prunePromise = f.pruneTool.execute({ args: "all" }, f.toolCtx)
    const bothResults = Promise.all([compressPromise, prunePromise])
    await sideStarted.promise
    const pruneResult = await prunePromise
    assert.match(pruneResult, /Pruned 1 tool outputs and 1 reasoning parts/)
    assert.deepEqual([...f.state().prune.tools.keys()], ["c3"])
    assert.deepEqual([...f.state().prune.reasoning.keys()], ["r3"])
    assert.deepEqual(f.state().prune.batches[0]!.toolIds, ["c3"])
    const pruneTokens = f.state().stats.totalPruneTokens
    const toolPruneTokens = f.state().stats.toolDefaultPruneTokens
    const reasoningTokens = f.state().prune.batches[0]!.reasoningTokens ?? 0
    assert.ok(reasoningTokens > 0)
    const retainedInput = JSON.stringify({ filePath: "other/auth.ts" })
    const originalOutput = "ROW_3_UNPRUNED_OUTPUT " + "result 3 ".repeat(700)
    assert.equal(
        toolPruneTokens,
        countTokens(`${retainedInput} ${originalOutput}`) -
            countTokens(`${retainedInput} ${PRUNED_TOOL_OUTPUT_REPLACEMENT}`),
    )
    assert.equal(toolPruneTokens, f.state().prune.batches[0]!.estTokens)
    assert.equal(pruneTokens, toolPruneTokens + reasoningTokens)
    releaseSide.resolve()
    const [compressed] = await bothResults
    assert.match(compressed, /b1/)
    const transcript = f.sidePrompts.at(-1)!.text
    assert.match(transcript, /ROW_1_UNPRUNED_OUTPUT/)
    assert.match(transcript, /ROW_2_UNPRUNED_OUTPUT/)
    assert.match(transcript, /peer payload/)
    assert.doesNotMatch(transcript, /\[output pruned\]|\[pruned peer message body\]/)
    const block = f.state().prune.messages.blocksById.get(1)!
    assert.ok(block.compressedTokens > 0)
    assert.equal(f.state().stats.toolDefaultPruneTokens, toolPruneTokens)
    assert.equal(f.state().stats.totalPruneTokens, pruneTokens + block.compressedTokens)
    assert.equal(f.state().inFlightCompress, undefined)
})

test("parallel prune remains valid if compression commits while prune approval is pending", async () => {
    const f = fixture(4)
    f.config.delegatedCompress.llmTopics = false
    await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    const pruneAsked = deferred()
    const releasePrune = deferred()
    const toolCtx = {
        ...f.toolCtx,
        ask: async (request: any) => {
            if (request.permission === "dcp_prune") {
                pruneAsked.resolve()
                await releasePrune.promise
            }
        },
    }
    const compressPromise = f.compress.execute(
        { args: '--rows 1,2 --keep "preserve auth"' },
        toolCtx,
    )
    const prunePromise = f.pruneTool.execute({ args: "all" }, toolCtx)
    const bothResults = Promise.all([compressPromise, prunePromise])
    await pruneAsked.promise
    assert.match(await compressPromise, /b1/)
    releasePrune.resolve()
    const [, result] = await bothResults
    assert.match(result, /Pruned 1 tool outputs and 1 reasoning parts/)
    assert.deepEqual([...f.state().prune.tools.keys()], ["c3"])
    assert.deepEqual([...f.state().prune.reasoning.keys()], ["r3"])
})

test("compression before prune approval does not invalidate unchanged calibrated targets", async () => {
    const f = fixture(4)
    for (const [index, input] of [1000, 3100, 4100, 6900].entries()) {
        ;(f.messages[index * 2 + 1]!.info as any).tokens = {
            input,
            output: 100,
            reasoning: 0,
            cache: { read: 0, write: 0 },
        }
    }
    await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    const pruneAsked = deferred()
    const releasePrune = deferred()
    const toolCtx = {
        ...f.toolCtx,
        ask: async (request: any) => {
            if (request.permission === "dcp_prune") {
                pruneAsked.resolve()
                await releasePrune.promise
            }
        },
    }
    const compressPromise = f.compress.execute({ args: '--rows 2 --keep "billing"' }, toolCtx)
    const prunePromise = f.pruneTool.execute({ args: "all" }, toolCtx)
    const bothResults = Promise.all([compressPromise, prunePromise])
    await pruneAsked.promise
    assert.match(await compressPromise, /b1/)
    releasePrune.resolve()
    const [, result] = await bothResults
    assert.match(result, /Pruned 2 tool outputs and 2 reasoning parts/)
    assert.deepEqual([...f.state().prune.tools.keys()].sort(), ["c1", "c3"])
})

test("compression transcript keeps its initial prune snapshot if unprune occurs during approval", async () => {
    const f = fixture(4)
    await f.pruneTool.execute({ args: "--older-than 1 --tools read" }, f.toolCtx)
    await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    const asked = deferred()
    const release = deferred()
    const compressPromise = f.compress.execute(
        { args: '--rows 1 --keep "auth"' },
        {
            ...f.toolCtx,
            ask: async () => {
                asked.resolve()
                await release.promise
            },
        },
    )
    await asked.promise
    await handleUnpruneCommand({
        client: f.client,
        state: f.state(),
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: [],
    })
    assert.equal(f.state().prune.tools.has("c1"), false)
    release.resolve()
    assert.match(await compressPromise, /b1/)
    assert.match(f.sidePrompts.at(-1)!.text, /\[output pruned\]/)
    assert.doesNotMatch(f.sidePrompts.at(-1)!.text, /ROW_1_UNPRUNED_OUTPUT/)
})

test("failed compression initialization releases a parallel prune", { timeout: 1000 }, async () => {
    const f = fixture(4)
    await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    const messages = f.client.session.messages
    let first = true
    f.client.session.messages = async () => {
        if (first) {
            first = false
            throw new Error("transcript unavailable")
        }
        return messages()
    }
    const [compress, pruning] = await Promise.allSettled([
        f.compress.execute({ args: '--rows 1 --keep "auth"' }, f.toolCtx),
        f.pruneTool.execute({ args: "all" }, f.toolCtx),
    ])
    assert.equal(compress.status, "rejected")
    if (compress.status === "rejected")
        assert.match(String(compress.reason), /transcript unavailable/)
    assert.equal(pruning.status, "fulfilled")
    assert.equal(f.state().inFlightCompress, undefined)
    assert.deepEqual([...f.state().prune.tools.keys()].sort(), ["c1", "c2", "c3"])
})

test("file overlap compares normalized full paths rather than unrelated basenames", () => {
    assert.equal(topicPathsOverlap("/workspace/src/auth.ts", "src/auth.ts"), true)
    assert.equal(topicPathsOverlap("src/auth.ts", "other/auth.ts"), false)
    assert.equal(topicPathsOverlap("/one/src/auth.ts", "/two/src/auth.ts"), false)
    assert.equal(topicPathsOverlap("auth.ts", "auth.ts"), true)
})

test("unified nudge pre-saves LLM rows, classifies path overlap, and gives parallel guidance", async () => {
    const f = fixture()
    ;(f.messages[3]!.parts as any[]).push(
        mutationPart("write", {
            path: "src/big.ts",
            content: "alpha beta gamma delta ".repeat(1200),
        }),
    )
    ;(f.messages[5]!.parts as any[]).push({
        type: "tool",
        id: "peer-send-part",
        callID: "peer-send",
        tool: "peer_send",
        state: {
            status: "completed",
            input: { sessionID: "peer", message: "dispatch work details ".repeat(1200) },
            output: "sent",
            time: { start: 30, end: 31 },
        },
    })
    const state = (await f.initialize())!
    const outbound = structuredClone(f.messages)
    assert.equal(
        await appendUnifiedDcpNudge({
            client: f.client,
            state,
            config: f.config,
            logger: f.logger,
            host: f.hostPermissions,
            messages: outbound,
            preferredCallId: "c5",
        }),
        true,
    )
    const text = (outbound[9]!.parts[2] as any).state.output as string
    assert.match(text, /DCP context opportunity \(prompt: 120000 tokens(?:; session: [^)]+)?\)/)
    assert.match(text, /LLM-clustered via example\/model/)
    assert.match(text, /#1 \[IDLE · 4t, shares \/workspace\/src\/auth.ts\]/)
    assert.match(text, /#2 \[STALE · 3t idle\]/)
    assert.match(text, /#3 \[ACTIVE · 2t ago\]/)
    assert.match(text, /Outside stale topic rows: ~\d+ tokens/)
    assert.match(
        text,
        /Bulky tool arguments \(--tool-arguments\): ~\d+ net tokens across .*write.*peer_send|Bulky tool arguments \(--tool-arguments\): ~\d+ net tokens across .*peer_send.*write/,
    )
    assert.match(text, /choosing specific unneeded tools from the breakdown above/)
    assert.match(text, /dcp_prune args "--older-than 1 --tools bash,grep --reasoning ; --older-than 1 --tools peer_send --tool-arguments --skip-tool-outputs"/)
    assert.match(text, /Prunable: bash ~\d+ \(1\)/)
    assert.match(text, /\[tail · recent 1 protected turn\(s\)\] — 2 msgs, ~\d+ tokens/)
    assert.match(text, /optional --rows <spec> \(including tail/)
    assert.match(text, /avoiding --tools \* --tool-arguments/)
    assert.doesNotMatch(text, /dcp_prune args "all"/)
    assert.match(text, /can run in parallel in the same turn/)
    assert.match(text, /emit dcp_compress and dcp_prune together in the same assistant response in parallel/)
    assert.equal(stripDcpToolReminders(text), (f.messages[9]!.parts[2] as any).state.output)
    assert.equal(state.delegatedCompressListing!.rows.length, 4)
    assert.equal(state.delegatedCompressListing!.clusteredByLlm, true)
    const result = await f.compress.execute(
        { args: '--rows 1,2 --keep "preserve decisions"' },
        f.toolCtx,
    )
    assert.match(result, /b1/)
})

test("timed-out LLM topic analysis cleans up and emits local rows", async () => {
    const f = fixture()
    f.setHandler(async () => new Promise<string>(() => {}))
    const state = (await f.initialize())!
    const outbound = structuredClone(f.messages)
    const emitted = await appendUnifiedDcpNudge({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        host: f.hostPermissions,
        messages: outbound,
        preferredCallId: "c5",
        llmTimeoutMs: 5,
    })
    assert.equal(emitted, true)
    const text = (outbound[9]!.parts[2] as any).state.output
    assert.match(text, /Compressible topic rows \(local fallback: topic analysis timed out, saved for --rows/)
    assert.deepEqual(f.deleted, ["side_1"])
    assert.equal(state.delegatedCompressListing!.clusteredByLlm, false)
    assert.equal(f.signals[0]!.aborted, true)
    assert.equal(
        state.delegatedCompressListing!.rows[0]!.title,
        "Investigate topic number 1 and preserve its decisions",
    )
})

test("nudge avoids any side session when no threshold has triggered", async () => {
    const f = fixture()
    f.config.prune.nudge.contextThreshold = 200000
    f.config.delegatedCompress.nudge.contextThreshold = 200000
    const state = (await f.initialize())!
    const outbound = structuredClone(f.messages)
    assert.equal(
        await appendUnifiedDcpNudge({
            client: f.client,
            state,
            config: f.config,
            logger: f.logger,
            host: f.hostPermissions,
            messages: outbound,
            preferredCallId: "c5",
        }),
        false,
    )
    assert.deepEqual(f.created, [])
    assert.doesNotMatch((outbound[9]!.parts[2] as any).state.output, /DCP context opportunity/)
})

test("the unified episode rebases both permission domains once a new usage report arrives", async () => {
    const f = fixture()
    f.config.delegatedCompress.llmTopics = false
    const state = (await f.initialize())!
    state.pruneEpisode = { compaction: 0, awaitingReportAfter: "old", appliedHistoryIds: ["a5"] }
    state.delegatedCompressEpisode = {
        compaction: 0,
        awaitingReportAfter: "old",
        appliedHistoryIds: ["a5"],
    }
    const nudge = (messages: WithParts[]) =>
        appendUnifiedDcpNudge({
            client: f.client,
            state,
            config: f.config,
            logger: f.logger,
            host: f.hostPermissions,
            messages,
            preferredCallId: "c5",
        })
    assert.equal(await nudge(structuredClone(f.messages)), false)
    f.messages.push({
        info: {
            id: "report-new",
            sessionID: f.id,
            role: "assistant",
            time: { created: 60 },
            tokens: { input: 80000, output: 0, cache: { read: 0, write: 0 } },
        },
        parts: [],
    } as any)
    assert.equal(await nudge(structuredClone(f.messages)), false)
    assert.equal(state.pruneEpisode.baseline, 80000)
    assert.equal(state.delegatedCompressEpisode.baseline, 80000)
    assert.equal(state.pruneEpisode.awaitingReportAfter, undefined)
    assert.equal(state.delegatedCompressEpisode.awaitingReportAfter, undefined)
    f.messages.push({
        info: {
            id: "report-growth",
            sessionID: f.id,
            role: "assistant",
            time: { created: 61 },
            tokens: { input: 80100, output: 0, cache: { read: 0, write: 0 } },
        },
        parts: [],
    } as any)
    assert.equal(await nudge(structuredClone(f.messages)), true)
    assert.equal(state.pruneEpisode.baseline, 80100)
    assert.equal(state.delegatedCompressEpisode.baseline, 80100)
    assert.equal(await nudge(structuredClone(f.messages)), false)
})

test("a denied compression permission produces only prune guidance", async () => {
    const f = fixture()
    f.config.delegatedCompress.permission = "deny"
    const state = (await f.initialize())!
    const outbound = structuredClone(f.messages)
    assert.equal(
        await appendUnifiedDcpNudge({
            client: f.client,
            state,
            config: f.config,
            logger: f.logger,
            host: f.hostPermissions,
            messages: outbound,
            preferredCallId: "c5",
        }),
        true,
    )
    const text = (outbound[9]!.parts[2] as any).state.output
    assert.match(text, /dcp_prune args "--older-than 1 --tools bash,grep --reasoning"/)
    assert.doesNotMatch(text, /dcp_prune args "all"/)
    assert.doesNotMatch(text, /dcp_compress/)
    assert.deepEqual(f.created, [])
})

test("early prune-only tool hook emits a single opportunity without side sessions", async () => {
    const f = fixture(2)
    f.config.delegatedCompress.protectRecentTurns = 2
    const handler = createToolExecuteAfterHandler(
        f.client,
        f.stateStore,
        f.logger,
        f.config,
        f.hostPermissions,
        "/workspace",
    )
    const output = { output: "active result" }
    await handler({ tool: "read", sessionID: f.id, callID: "c2" }, output)
    assert.match(output.output, /DCP context opportunity \(prompt: 120000 tokens(?:; session: [^)]+)?\)/)
    assert.match(output.output, /dcp_prune args "--older-than 1 --tools read --reasoning"/)
    assert.doesNotMatch(output.output, /dcp_prune args "all"/)
    assert.doesNotMatch(output.output, /Compressible topic rows/)
    assert.doesNotMatch(output.output, /dcp_compress/)
    assert.deepEqual(f.created, [])
})

test("quoted synthetic-looking human text still owns the current agent", () => {
    const messages: WithParts[] = [
        {
            info: {
                id: "quoted_previous_assistant",
                sessionID: "quoted_session",
                role: "assistant",
                agent: "build",
                time: { created: 1 },
            },
            parts: [],
        } as any,
        {
            info: {
                id: "quoted_human_prompt",
                sessionID: "quoted_session",
                role: "user",
                agent: "plan",
                time: { created: 2 },
            },
            parts: [
                {
                    type: "text",
                    id: "quoted_human_text",
                    text: '<subagent name="x"> why did this happen?',
                },
            ],
        } as any,
    ]

    assert.equal(resolveSessionAgent(messages), "plan")
})

test("synthetic subagent users resolve parent permissions while real user agent switches still apply", async () => {
    const f = fixture(5)
    f.config.delegatedCompress.llmTopics = false
    const agents = f.hostPermissions.agents as any
    agents.build_oc_peers = { dcp_prune: "allow", dcp_compress: "allow" }
    agents["lite-worker"] = { "*": "deny" }
    agents.reviewer = { "*": "deny" }
    const state = (await f.initialize())!
    const lastAssistant = f.messages[9]!
    Object.assign(lastAssistant.info, {
        agent: "build_oc_peers",
        providerID: "github-copilot",
        modelID: "gpt-5",
        variant: "parent-variant",
    })
    f.messages.push({
        info: {
            id: "synthetic_child_turn",
            sessionID: f.id,
            role: "user",
            agent: "lite-worker",
            model: { providerID: "github-copilot", modelID: "gpt-5-mini", variant: "child" },
            time: { created: 999 },
        },
        parts: [
            {
                type: "text",
                id: "synthetic_child_text",
                text: '<subagent name="lite-worker">completed child work</subagent>',
                synthetic: true,
            },
        ],
    } as any)

    assert.equal(resolveSessionAgent(f.messages), "build_oc_peers")
    assert.deepEqual(
        (({ providerId, modelId, agent, variant }) => ({ providerId, modelId, agent, variant }))(
            getCurrentParams(state, f.messages, f.logger),
        ),
        {
            providerId: "github-copilot",
            modelId: "gpt-5",
            agent: "build_oc_peers",
            variant: "parent-variant",
        },
    )

    const appended = await appendUnifiedDcpNudge({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        host: f.hostPermissions,
        messages: f.messages,
    })
    assert.equal(appended, true)
    const toolOutput = (f.messages[9]!.parts[2] as any).state.output as string
    assert.match(toolOutput, /DCP context opportunity/)
    assert.match(toolOutput, /Autonomous execution is allowed/)

    const prompts: any[] = []
    f.client.session.prompt = async (request: any) => {
        prompts.push(request)
        return { data: {} }
    }
    await handleOpportunityCommand({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        hostPermissions: f.hostPermissions,
        messages: f.messages,
        sessionId: f.id,
        args: ["--local"],
        workingDirectory: "/workspace",
    } as any)
    assert.match(prompts[0].body.parts[0].text, /Autonomous execution is allowed/)

    const switched = fixture(5)
    const switchedState = (await switched.initialize())!
    const switchedAgents = switched.hostPermissions.agents as any
    switchedAgents.build_oc_peers = { dcp_prune: "allow", dcp_compress: "allow" }
    switchedAgents.plan = { dcp_prune: "deny", dcp_compress: "deny" }
    switched.messages.push({
        info: {
            id: "synthetic_child_turn_2",
            sessionID: switched.id,
            role: "user",
            agent: "lite-worker",
            time: { created: 999 },
        },
        parts: [{ type: "text", id: "synthetic_child_text_2", text: "<subagent name=\"lite-worker\">done", synthetic: true }],
    } as any)
    switched.messages.push({
        info: {
            id: "human_plan_turn",
            sessionID: switched.id,
            role: "user",
            agent: "plan",
            time: { created: 1000 },
        },
        parts: [{ type: "text", id: "human_plan_text", text: "Please plan the next change." }],
    } as any)
    assert.equal(resolveSessionAgent(switched.messages), "plan")
    assert.equal(
        await appendUnifiedDcpNudge({
            client: switched.client,
            state: switchedState,
            config: switched.config,
            logger: switched.logger,
            host: switched.hostPermissions,
            messages: switched.messages,
        }),
        false,
    )
    assert.doesNotMatch(
        (switched.messages[9]!.parts[2] as any).state.output,
        /DCP context opportunity/,
    )
})

test("LLM topics split at compressed islands and selecting both rows preserves the existing block", async () => {
    const f = fixture(5)
    await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    await f.compress.execute({ args: '--rows 2 --keep "billing"' }, f.toolCtx)
    f.setHandler(async (text) => text.startsWith("Group the following")
        ? JSON.stringify([{ startRef: "m0001", endRef: "m0008", title: "Combined work", summary: "Prior decisions" }])
        : "Preserved selected work")
    await f.compress.execute({ args: "topics --llm" }, f.toolCtx)
    const listing = f.state().delegatedCompressListing!
    assert.deepEqual(listing.rows.map((row) => row.messageIds), [["u1", "a1"], ["u3", "a3", "u4", "a4"]])
    assert.deepEqual(listing.rows.map((row) => row.title), ["Combined work", "Combined work"])
    assert.deepEqual(listing.rows.map((row) => row.summary), ["Prior decisions", "Prior decisions"])
    const result = await f.compress.execute({ args: '--rows 1,2 --keep "decisions"' }, f.toolCtx)
    assert.match(result, /2 compressed/)
    assert.equal(f.state().prune.messages.blocksById.get(1)?.active, true)
})

test("unified nudge recommends its configured restricted prune selector", async () => {
    const f = fixture()
    f.config.prune.nudge.olderThan = 2
    f.config.prune.nudge.tools = ["read"]
    f.config.delegatedCompress.enabled = false
    const state = (await f.initialize())!
    const messages = structuredClone(f.messages)
    assert.equal(await appendUnifiedDcpNudge({ client: f.client, state, config: f.config, logger: f.logger, host: f.hostPermissions, messages, preferredCallId: "c5" }), true)
    const text = (messages[9]!.parts[2] as any).state.output
    assert.match(text, /dcp_prune args "--older-than 2 --tools read --reasoning"/)
    assert.match(text, /avoiding --tools \* --tool-arguments/)
    assert.doesNotMatch(text, /dcp_prune args "all"/)
})

test("unified nudge distinguishes an empty selector from an explicit wildcard", async () => {
    const empty = fixture()
    empty.config.prune.nudge.tools = []
    empty.config.delegatedCompress.enabled = false
    const emptyState = (await empty.initialize())!
    const emptyMessages = structuredClone(empty.messages)
    assert.equal(
        await appendUnifiedDcpNudge({
            client: empty.client,
            state: emptyState,
            config: empty.config,
            logger: empty.logger,
            host: empty.hostPermissions,
            messages: emptyMessages,
            preferredCallId: "c5",
        }),
        true,
    )
    const emptyText = (emptyMessages[9]!.parts[2] as any).state.output
    assert.match(emptyText, /dcp_prune args "--older-than 1 --reasoning"/)
    assert.match(emptyText, /avoiding --tools \* --tool-arguments/)
    assert.doesNotMatch(emptyText, /dcp_prune args "all"/)

    const wildcard = fixture()
    wildcard.config.prune.nudge.tools = ["*"]
    wildcard.config.delegatedCompress.enabled = false
    const wildcardState = (await wildcard.initialize())!
    const wildcardMessages = structuredClone(wildcard.messages)
    assert.equal(
        await appendUnifiedDcpNudge({
            client: wildcard.client,
            state: wildcardState,
            config: wildcard.config,
            logger: wildcard.logger,
            host: wildcard.hostPermissions,
            messages: wildcardMessages,
            preferredCallId: "c5",
        }),
        true,
    )
    const wildcardText = (wildcardMessages[9]!.parts[2] as any).state.output
    assert.match(wildcardText, /dcp_prune args "--older-than 1 --tools bash,grep --reasoning"/)
    assert.doesNotMatch(wildcardText, /dcp_prune args "all"/)
})

test("compress summaries retain stubbed file, patch header, and peer routing arguments", async () => {
    const f = fixture(4)
    const patchBody =
        "*** Begin Patch\n*** Update File: src/patched.ts\n*** Move to: src/renamed.ts\n@@\n+" +
        "hunk_detail ".repeat(250) +
        "\n*** End Patch"
    ;(f.messages[1]!.parts as any[]).push(
        mutationPart("write", { path: "src/important.ts", content: "body ".repeat(300) }),
        {
            type: "tool",
            id: "patch-part",
            callID: "patch-call",
            tool: "patch",
            state: {
                status: "completed",
                input: { patchText: patchBody },
                output: "applied",
                time: { start: 1, end: 2 },
            },
        },
        { type: "tool", id: "pp", callID: "peer-call", tool: "peer_send", state: { status: "completed", input: { sessionID: "peer42", message: "dispatch ".repeat(300) }, output: "sent", time: { start: 1, end: 2 } } },
    )
    await f.pruneTool.execute({ args: "--older-than 1 --tools write,patch,peer_send --tool-arguments" }, f.toolCtx)
    await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    await f.compress.execute({ args: '--rows 1 --keep "paths and routing"' }, f.toolCtx)
    const prompt = f.sidePrompts.at(-1)!.text
    assert.match(prompt, /src\/important\.ts/)
    assert.match(prompt, /\[pruned file content: 1500 chars\]/)
    assert.match(prompt, /\*\*\* Update File: src\/patched\.ts/)
    assert.match(prompt, /\*\*\* Move to: src\/renamed\.ts/)
    assert.match(prompt, new RegExp(`\\[pruned patch content: ${patchBody.length} chars\\]`))
    assert.match(prompt, /peer42/)
    assert.match(prompt, /\[pruned peer message: 2700 chars\]/)
    assert.doesNotMatch(prompt, /body body body|hunk_detail hunk_detail|dispatch dispatch dispatch/)
})

test("prune started first skips rows subsequently compressed before its approval", async () => {
    const f = fixture(4)
    await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    const asked = deferred()
    const release = deferred()
    const pruning = f.pruneTool.execute({ args: "all" }, { ...f.toolCtx, ask: async () => { asked.resolve(); await release.promise } })
    await asked.promise
    await f.compress.execute({ args: '--rows 1,2 --keep "old work"' }, f.toolCtx)
    release.resolve()
    assert.match(await pruning, /Pruned 1 tool outputs and 1 reasoning parts/)
    assert.deepEqual([...f.state().prune.tools.keys()], ["c3"])
    assert.deepEqual([...f.state().prune.reasoning.keys()], ["r3"])
    assert.deepEqual(f.state().prune.batches[0]!.toolIds, ["c3"])
})

test("prune rechecks targets changed while a new compression initializes", async () => {
    const f = fixture(4)
    const asked = deferred()
    const releaseApproval = deferred()
    const compressionStarted = deferred()
    const finishCompressionInit = deferred<void>()
    const pruning = f.pruneTool.execute(
        { args: "all" },
        { ...f.toolCtx, ask: async () => { asked.resolve(); await releaseApproval.promise } },
    )
    await asked.promise

    const getSession = f.client.session.get
    let startCompression = true
    f.client.session.get = async () => {
        if (startCompression) {
            startCompression = false
            f.state()!.inFlightCompress = {
                initPromise: finishCompressionInit.promise,
                messageIds: new Set<string>(),
                toolIds: new Set<string>(),
            }
            compressionStarted.resolve()
        }
        return getSession()
    }

    releaseApproval.resolve()
    await compressionStarted.promise
    ;(f.messages[1]!.parts[2] as any).state.output = "changed during compression initialization"
    finishCompressionInit.resolve()

    await assert.rejects(pruning, /Prune targets changed or unavailable/)
    f.state()!.inFlightCompress = undefined
})

test("prune started first skips an in-flight compression before it commits", async () => {
    const f = fixture(4)
    await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    const pruneAsked = deferred()
    const releasePrune = deferred()
    const sideStarted = deferred()
    const releaseSide = deferred()
    const pruning = f.pruneTool.execute({ args: "all" }, { ...f.toolCtx, ask: async () => { pruneAsked.resolve(); await releasePrune.promise } })
    await pruneAsked.promise
    f.setHandler(async () => { sideStarted.resolve(); await releaseSide.promise; return "Summary" })
    const compression = f.compress.execute({ args: '--rows 1,2 --keep "old work"' }, f.toolCtx)
    await sideStarted.promise
    releasePrune.resolve()
    assert.match(await pruning, /Pruned 1 tool outputs and 1 reasoning parts/)
    assert.deepEqual([...f.state().prune.tools.keys()], ["c3"])
    assert.deepEqual([...f.state().prune.reasoning.keys()], ["r3"])
    releaseSide.resolve()
    assert.match(await compression, /b1/)
})

test("prune started first returns cleanly when compression absorbs every target", async () => {
    const f = fixture(4)
    await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    const asked = deferred()
    const release = deferred()
    const pruning = f.pruneTool.execute({ args: "all" }, { ...f.toolCtx, ask: async () => { asked.resolve(); await release.promise } })
    await asked.promise
    await f.compress.execute({ args: '--rows 1-3 --keep "old work"' }, f.toolCtx)
    release.resolve()
    assert.equal(await pruning, "Selected targets were absorbed by concurrent compression; nothing left to prune.")
    assert.deepEqual(f.state().prune.batches, [])
    assert.equal(f.state().pruneEpisode?.pending, undefined)
})

test("bulky arguments trigger a nudge even when all eligible outputs were pruned", async () => {
    const f = fixture(4)
    f.config.delegatedCompress.enabled = false
    f.config.prune.nudge.minSavingsRatio = 0.01
    ;(f.messages[1]!.parts[2] as any).tool = "write"
    ;(f.messages[1]!.parts[2] as any).state.input = { path: "large.ts", content: "alpha beta gamma delta ".repeat(1200) }
    await f.pruneTool.execute({ args: "--older-than 1 --tools *" }, f.toolCtx)
    const state = f.state()
    markPruneOutboundApplication(state, f.messages)
    f.messages.push({ info: { id: "baseline", sessionID: f.id, role: "assistant", time: { created: 50 }, tokens: { input: 1000, output: 0, cache: { read: 0, write: 0 } } }, parts: [] } as any)
    const nudge = (messages: WithParts[]) => appendUnifiedDcpNudge({ client: f.client, state, config: f.config, logger: f.logger, host: f.hostPermissions, messages, preferredCallId: "c4" })
    assert.equal(await nudge(structuredClone(f.messages)), false)
    f.messages.push({ info: { id: "growth", sessionID: f.id, role: "assistant", time: { created: 51 }, tokens: { input: 120000, output: 0, cache: { read: 0, write: 0 } } }, parts: [] } as any)
    const messages = structuredClone(f.messages)
    assert.equal(await nudge(messages), true)
    const text = (messages[7]!.parts[2] as any).state.output
    assert.match(text, /Bulky tool arguments \(--tool-arguments\): ~\d+ net tokens across write/)
    assert.doesNotMatch(text, /# tool \| calls/)
})

test("a compression-only rearm does not render or rebase the prune domain", async () => {
    const f = fixture()
    const state = (await f.initialize())!
    state.pruneEpisode = { compaction: 0, baseline: 119950 }
    const messages = structuredClone(f.messages)
    assert.equal(await appendUnifiedDcpNudge({ client: f.client, state, config: f.config, logger: f.logger, host: f.hostPermissions, messages, preferredCallId: "c5" }), true)
    const text = (messages[9]!.parts[2] as any).state.output
    assert.match(text, /Compressible topic rows/)
    assert.doesNotMatch(text, /dcp_prune|Prunable tool outputs|Parallel safety/)
    assert.equal(state.pruneEpisode.baseline, 119950)
    assert.equal(state.pruneEpisode.notifiedReportKey, undefined)
    assert.equal(state.delegatedCompressEpisode?.baseline, 120000)
})

test("a prune-only rearm does not call the side model or rebase compression", async () => {
    const f = fixture()
    const state = (await f.initialize())!
    state.delegatedCompressEpisode = { compaction: 0, baseline: 119950 }
    const messages = structuredClone(f.messages)
    assert.equal(await appendUnifiedDcpNudge({ client: f.client, state, config: f.config, logger: f.logger, host: f.hostPermissions, messages, preferredCallId: "c5" }), true)
    const text = (messages[9]!.parts[2] as any).state.output
    assert.match(text, /dcp_prune args "--older-than 1 --tools bash,grep --reasoning"/)
    assert.doesNotMatch(text, /dcp_prune args "all"/)
    assert.doesNotMatch(text, /dcp_compress|Compressible topic rows|Parallel safety/)
    assert.deepEqual(f.created, [])
    assert.equal(state.delegatedCompressEpisode.baseline, 119950)
    assert.equal(state.delegatedCompressEpisode.notifiedReportKey, undefined)
})

test("an un-rearmed prune episode cannot combine below compression threshold without stale rows", async () => {
    const f = fixture()
    f.config.prune.nudge.contextThreshold = 10
    f.config.delegatedCompress.nudge.contextThreshold = 120001
    f.config.delegatedCompress.nudge.staleTurns = 99
    const state = (await f.initialize())!
    state.pruneEpisode = { compaction: 0, baseline: 120000 }
    const messages = structuredClone(f.messages)

    assert.equal(
        await appendUnifiedDcpNudge({
            client: f.client,
            state,
            config: f.config,
            logger: f.logger,
            host: f.hostPermissions,
            messages,
            preferredCallId: "c5",
        }),
        false,
    )
    assert.doesNotMatch((messages[9]!.parts[2] as any).state.output, /DCP context opportunity/)
})

test("dcp_opportunity builds an on-demand LLM snapshot and saves rows without changing episode baselines", async () => {
    const f = fixture()
    ;(f.messages[9]!.info as any).tokens.input = 40000
    ;(f.messages[3]!.parts as any[]).push(
        mutationPart("write", {
            path: "src/manual.ts",
            content: "manual diagnostic argument ".repeat(1200),
        }),
    )
    ;(f.messages[5]!.parts as any[]).push({
        type: "tool",
        id: "manual-peer-part",
        callID: "manual-peer-call",
        tool: "peer_send",
        state: {
            status: "completed",
            input: { sessionID: "peer-session", message: "dispatch detail ".repeat(1200) },
            output: "sent",
            time: { start: 30, end: 31 },
        },
    })
    f.config.prune.nudge.contextThreshold = 200000
    f.config.delegatedCompress.nudge.contextThreshold = 200000
    const state = (await f.initialize())!
    state.pruneEpisode = { compaction: 0, baseline: 12345 }
    state.delegatedCompressEpisode = { compaction: 0, baseline: 23456 }
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })

    const text = await opportunity.execute({}, f.toolCtx)

    assert.match(text, /DCP context opportunity \(prompt: 40000 tokens(?:; session: [^)]+)?\)/)
    assert.match(text, /LLM-clustered via example\/model/)
    assert.match(text, /\[STALE ·/)
    assert.match(text, /\[IDLE ·/)
    assert.match(text, /Outside stale topic rows: ~\d+ tokens/)
    assert.match(text, /Bulky tool arguments \(--tool-arguments\): ~\d+ net tokens/)
    assert.equal(f.created.length, 1)
    assert.equal(state.pruneEpisode.baseline, 12345)
    assert.equal(state.delegatedCompressEpisode.baseline, 23456)
    assert.ok(state.delegatedCompressListing?.rows.length)
    assert.equal(state.delegatedCompressListing?.clusteredByLlm, true)

    assert.match(
        await f.compress.execute({ args: '--rows 1 --keep "preserve decisions"' }, f.toolCtx),
        /b1/,
    )
})

test("dcp_opportunity supports local mode and rejects invalid arguments and subagents", async () => {
    const f = fixture()
    const state = (await f.initialize())!
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })

    const text = await opportunity.execute({ args: "--local" }, f.toolCtx)
    assert.match(text, /Compressible topic rows \(local, saved for --rows/)
    assert.equal(state.delegatedCompressListing?.clusteredByLlm, false)
    assert.deepEqual(f.created, [])
    await assert.rejects(opportunity.execute({ args: "--unexpected" }, f.toolCtx), /Usage: dcp_opportunity/)

    state.isSubAgent = true
    await assert.rejects(
        opportunity.execute({}, f.toolCtx),
        /dcp_opportunity is only available in primary sessions, not subagents\./,
    )
})

test("slash opportunity sends the shared snapshot as an ignored response", async () => {
    const f = fixture(4)
    f.config.delegatedCompress.llmTopics = false
    await f.initialize()
    const prompts: any[] = []
    f.client.session.prompt = async (request: any) => {
        prompts.push(request)
        return { data: {} }
    }
    const handler = createCommandExecuteHandler(
        f.client,
        f.stateStore,
        f.logger,
        f.config,
        "/workspace",
        f.hostPermissions,
    )

    await assert.rejects(
        handler({ command: "dcp", sessionID: f.id, arguments: "opportunity --local" }, { parts: [] }),
        /__DCP_OPPORTUNITY_HANDLED__/,
    )
    assert.equal(prompts.length, 1)
    assert.equal(prompts[0].body.noReply, true)
    assert.equal(prompts[0].body.parts[0].ignored, true)
    assert.match(prompts[0].body.parts[0].text, /DCP context opportunity/)
})

test("errored file calls use scrubbed path-preserving input in a compression transcript", async () => {
    const f = fixture(4)
    f.messages[1]!.parts = [
        { type: "step-start" },
        mutationPart("edit", { filePath: "src/failed.ts", oldString: "old ".repeat(100), note: "secret" }, true),
    ] as any
    await f.pruneTool.execute({ args: "--older-than 1 --tools edit" }, f.toolCtx)
    await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    await f.compress.execute({ args: '--rows 1 --keep "failed path"' }, f.toolCtx)
    const prompt = f.sidePrompts.at(-1)!.text
    assert.match(prompt, /src\/failed\.ts/)
    assert.match(prompt, /\[pruned file content: 400 chars\]/)
    assert.match(prompt, /\[input removed due to failed tool call\]/)
    assert.doesNotMatch(prompt, /secret|old old old/)
})

test("v2 side text generation receives the abort signal and rejects pre-aborted calls", async () => {
    const runtime = createV2AdapterRuntime()
    const received: any[] = []
    const adapter = createV2CompatClient({
        session: { get: async () => ({}), context: async () => [], synthetic: async () => ({}), generate: async () => ({ text: "unused" }) },
        generate: {
            text: async (request: any, options: any) => {
                received.push({ request, options })
                return { text: "done" }
            },
        },
    } as any, runtime)
    const created = await adapter.session.create({ body: { parentID: "parent" } })
    const controller = new AbortController()
    const request = { path: { id: created.data.id }, body: { parts: [{ type: "text", text: "side prompt" }] }, signal: controller.signal }
    const response = await adapter.session.prompt(request)
    assert.equal(response.data.parts[0].text, "done")
    assert.deepEqual(received[0], {
        request: { prompt: "side prompt" },
        options: { signal: controller.signal },
    })
    controller.abort()
    await assert.rejects(adapter.session.prompt(request), /Aborted/)
    assert.equal(received.length, 1)
})

test("v2 nudge timeout keeps its routing tag until side generation settles", async () => {
    const f = fixture()
    f.config.delegatedCompress.model = "github-copilot/model"
    const state = (await f.initialize())!
    const runtime = createV2AdapterRuntime()
    let received: any
    const generationStarted = deferred()
    const finishGeneration = deferred<{ text: string }>()
    const adapter = createV2CompatClient({
        session: {
            get: async () => ({}),
            context: async () => [],
            synthetic: async () => ({}),
            generate: async (request: any, options: any) => {
                received = { request, options }
                generationStarted.resolve()
                return finishGeneration.promise
            },
        },
    } as any, runtime)
    const messages = structuredClone(f.messages)
    assert.equal(await appendUnifiedDcpNudge({ client: adapter, state, config: f.config, logger: f.logger, host: f.hostPermissions, messages, preferredCallId: "c5", llmTimeoutMs: 5 }), true)
    await generationStarted.promise
    assert.equal(received.request.sessionID, f.id)
    assert.equal(typeof received.request.prompt, "string")
    assert.deepEqual(received.options, { signal: received.options.signal })
    assert.equal(received.options.signal.aborted, true)
    assert.equal(runtime.activeSideGenerateBySession.get(f.id)?.size, 1)
    assert.equal(runtime.ephemeralSessions.size, 0)
    assert.match((messages[9]!.parts[2] as any).state.output, /Compressible topic rows \(local/)

    finishGeneration.resolve({ text: "late result" })
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(runtime.activeSideGenerateBySession.size, 0)
})

test("all-[IDLE] older rows still surface active+tail output totals, row guidance, and updated schema wording", async () => {
    const f = fixture()
    assert.match(f.compress.description, /a selected row changed/)
    assert.match(f.compress.description, /new tail turns do not invalidate older rows/)
    assert.doesNotMatch(f.compress.description, /or messages changed/)

    // Make turn 2 also share /workspace/src/billing.ts with recent turn 5 so rows #1 and #2 are both [IDLE] (0 [STALE] rows)
    ;(f.messages[9]!.parts[2] as any).state.input = { filePath: "/workspace/src/billing.ts" }
    f.config.delegatedCompress.llmTopics = false
    await f.initialize()
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })
    const snapshot = await opportunity.execute({ args: "--local" }, f.toolCtx)
    assert.match(snapshot, /#1 \[IDLE · 4t, shares src\/auth.ts\]/)
    assert.match(snapshot, /#2 \[IDLE · 3t, shares src\/billing.ts\]/)
    assert.doesNotMatch(snapshot, /\[STALE ·/)
    assert.doesNotMatch(snapshot, /# tool \| calls \| est net tokens/)
    assert.doesNotMatch(snapshot, /Outside stale topic rows:/)
    assert.match(
        snapshot,
        /Prunable tool outputs: ~\d+ net tokens \(~\d+ in \[STALE\]\/\[IDLE\] rows, ~\d+ residual in \[ACTIVE\] \+ tail\)\. Residual outputs in \[ACTIVE\] \+ tail: bash ~\d+ \(1\), grep ~\d+ \(1\)\./,
    )
    assert.match(snapshot, /dcp_compress --rows 1-2 --keep/)
    assert.match(
        snapshot,
        /run cleanup either before your reply or at the start of your next turn/,
    )
})

test("automatic and manual topic analysis wait 30 seconds before reporting the timeout", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    for (const mode of ["automatic", "manual"] as const) {
        const f = fixture()
        const started = deferred()
        f.setHandler(async () => {
            started.resolve()
            return new Promise<string>(() => {})
        })
        const state = (await f.initialize())!
        const outbound = structuredClone(f.messages)
        const opportunity = createDcpOpportunityTool({
            client: f.client,
            stateStore: f.stateStore,
            logger: f.logger,
            config: f.config,
            hostPermissions: f.hostPermissions,
        })
        const result =
            mode === "automatic"
                ? appendUnifiedDcpNudge({
                      client: f.client,
                      state,
                      config: f.config,
                      logger: f.logger,
                      host: f.hostPermissions,
                      messages: outbound,
                      preferredCallId: "c5",
                  })
                : opportunity.execute({}, f.toolCtx)
        await started.promise
        t.mock.timers.tick(29999)
        assert.equal(f.signals[0]!.aborted, false)
        t.mock.timers.tick(1)
        const value = await result
        const text = mode === "automatic" ? (outbound[9]!.parts[2] as any).state.output : value
        assert.match(
            text as string,
            /Compressible topic rows \(local fallback: topic analysis timed out, saved for --rows/,
        )
        assert.equal(f.signals[0]!.aborted, true)
        assert.deepEqual(f.deleted, ["side_1"])
    }
})

test("LLM topic extraction accepts fenced JSON after bracketed preamble and preserves long summaries", async () => {
    const f = fixture()
    const summary =
        "Investigated authentication failures in src/auth.ts, fixed token expiry handling, and verified the login flow with targeted tests."
    f.setHandler(
        async () =>
            `Status [IDLE]: clustering complete.\n\`\`\`json\n${JSON.stringify([
                { startRef: "m0001", endRef: "m0002", title: "Authentication", summary },
            ])}\n\`\`\`\n[done]`,
    )
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })
    const snapshot = await opportunity.execute({}, f.toolCtx)
    assert.match(snapshot, /LLM-clustered via example\/model/)
    assert.match(snapshot, /#1 \[IDLE/)
    assert.ok(snapshot.includes(`  Summary: ${summary}`))
    assert.match(f.sidePrompts[0]!.text, /1-2 technical sentences \(up to 260 chars\)/)
})

test("local fallback without a parenthesized error removes boilerplate from its label", async () => {
    const f = fixture()
    ;(f.client.session as any).prompt = undefined
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })
    const snapshot = await opportunity.execute({}, f.toolCtx)
    assert.match(
        snapshot,
        /Compressible topic rows \(local fallback: Session client unavailable for --llm, saved for --rows/,
    )
    assert.doesNotMatch(snapshot, /showing local topics/)
})

test("search scopes and directory inputs do not classify unrelated rows as sharing files", async () => {
    for (const tool of [
        "grep",
        "glob",
        "serena_search_for_pattern",
        "codebase-memory-mcp_search_code",
        "read",
    ]) {
        for (const path of tool === "read" ? [".", "/workspace/src/"] : ["/workspace/src", "src"]) {
            const f = fixture()
            f.config.delegatedCompress.llmTopics = false
            for (const index of [1, 7]) {
                const part = f.messages[index]!.parts[2] as any
                part.tool = tool
                part.state.input = { path }
            }
            const opportunity = createDcpOpportunityTool({
                client: f.client,
                stateStore: f.stateStore,
                logger: f.logger,
                config: f.config,
                hostPermissions: f.hostPermissions,
            })
            const snapshot = await opportunity.execute({ args: "--local" }, f.toolCtx)
            assert.match(snapshot, /#1 \[STALE · 4t idle\]/)
            assert.doesNotMatch(snapshot, /#1 \[IDLE · 4t, shares/)
        }
    }
})

test("shared paths are workspace-relative, deduplicated and capped at three", async () => {
    const f = fixture()
    const paths = ["one.ts", "two.ts", "three.ts", "four.ts", "five.ts"]
    for (const index of [1, 7]) {
        f.messages[index]!.parts = [
            { type: "step-start" },
            ...paths.map((path, i) => ({
                type: "tool",
                id: `path-${index}-${i}`,
                callID: `path-call-${index}-${i}`,
                tool: "read",
                state: {
                    status: "completed",
                    input: { filePath: `/workspace/src/${path}` },
                    output: "result ".repeat(700),
                    time: { start: 1, end: 2 },
                },
            })),
            {
                type: "tool",
                id: `duplicate-${index}`,
                callID: `duplicate-call-${index}`,
                tool: "read",
                state: {
                    status: "completed",
                    input: { filePath: "src/one.ts" },
                    output: "result ".repeat(700),
                    time: { start: 1, end: 2 },
                },
            },
        ] as any
    }
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })
    const snapshot = await opportunity.execute({}, f.toolCtx)
    assert.match(
        snapshot,
        /#1 \[IDLE · 4t, shares src\/one.ts,src\/two.ts,src\/three.ts \(\+2\)\]/,
    )
})

test("long shared paths outside the workspace show their last three segments", async () => {
    const f = fixture()
    const path = "/outside/a-very-long-parent-directory-name/another-long-parent/pkg/src/auth.ts"
    for (const index of [1, 7]) {
        const part = f.messages[index]!.parts[2] as any
        part.tool = "read"
        part.state.input = { filePath: path }
    }
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })
    const snapshot = await opportunity.execute({}, f.toolCtx)
    assert.match(snapshot, /#1 \[IDLE · 4t, shares \.\.\.\/pkg\/src\/auth.ts\]/)
})

test("mixed idle and stale topics suggest a compact inactive range and a stale-only alternative", async () => {
    const f = fixture()
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })
    const snapshot = await opportunity.execute({}, f.toolCtx)
    assert.match(snapshot, /#1 \[IDLE · 4t/)
    assert.match(snapshot, /#2 \[STALE · 3t/)
    assert.match(
        snapshot,
        /dcp_compress --rows 1-2 --keep "<decisions, contracts, files, open risks>" --drop "<noise to omit>" \(or --rows 2 for \[STALE\]-only\)/,
    )
})

test("nonconsecutive inactive row numbers remain separate in the suggested selection", async () => {
    const f = fixture()
    f.config.delegatedCompress.nudge.staleTurns = 2
    ;(f.messages[1]!.parts[2] as any).state.input.filePath = "src/independent.ts"
    ;(f.messages[3]!.parts[2] as any).state.input.filePath = "src/auth.ts"
    f.setHandler(async () =>
        JSON.stringify([
            { startRef: "m0001", endRef: "m0002", title: "Stale first" },
            { startRef: "m0003", endRef: "m0004", title: "Idle middle" },
            { startRef: "m0005", endRef: "m0006", title: "Stale last" },
        ]),
    )
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })
    const snapshot = await opportunity.execute({}, f.toolCtx)
    assert.match(snapshot, /#1 \[STALE · 4t/)
    assert.match(snapshot, /#2 \[IDLE · 3t/)
    assert.match(snapshot, /#3 \[STALE · 2t/)
    assert.match(snapshot, /dcp_compress --rows 1-3 --keep/)
    assert.match(snapshot, /\(or --rows 1,3 for \[STALE\]-only\)/)
})

test("local topics retain subagent descriptions and detailed user and assistant summaries", async () => {
    const f = fixture(4)
    f.config.delegatedCompress.llmTopics = false
    const description =
        "Investigate and implement safe concurrent compression across the entire delegated session lifecycle"
    const body = "Inspect protected turn boundaries and preserve exact verification evidence."
    ;(f.messages[0]!.parts[0] as any).text =
        `<subagent description="${description}">${body}</subagent>`
    ;(f.messages[1]!.parts as any[]).push({
        type: "tool",
        id: "child-task",
        callID: "child-task-call",
        tool: "task",
        state: {
            status: "completed",
            input: { description: "A nested task" },
            output: "Complete",
            time: { start: 10, end: 11 },
        },
    })
    ;(f.messages[1]!.parts as any[]).push({
        type: "text",
        id: "final-text",
        text: "Verified the selected range and preserved the active user turn.",
    })
    const output = await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    assert.ok(output.includes(`#1 Subagent: ${description} —`))
    assert.ok(
        output.includes(`Summary: ${body} Verified the selected range and preserved the active user turn.`),
    )
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })
    const snapshot = await opportunity.execute({ args: "--local" }, f.toolCtx)
    assert.ok(
        snapshot.includes(`Summary: ${body} Verified the selected range and preserved the active user turn.`),
    )
})

test("local subagent body summaries are capped at 280 characters", async () => {
    const f = fixture(4)
    const body = "Investigated technical details ".repeat(20)
    ;(f.messages[0]!.parts[0] as any).text =
        `<subagent description="Check long summary">${body}</subagent>`
    const output = await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    const summary = output.match(/  Summary: (.*)/)![1]!
    assert.equal(summary.length, 280)
    assert.equal(summary, `${body.slice(0, 277).trimEnd()}...`)
})

test("local titles cap subagent descriptions at 110 characters and clean body markup", async () => {
    const f = fixture(4)
    const description = `Investigate ${"x".repeat(150)}`
    ;(f.messages[0]!.parts[0] as any).text =
        `<subagent description="${description}">` +
        "Investigate <file>src/a.ts</file>\n```ts\nsecret code\n```\nVerify outcome.</subagent>"
    const output = await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    const title = output.match(/#1 (.*?) —/)![1]!
    assert.equal(title.length, 110)
    assert.equal(title, `Subagent: Investigate ${"x".repeat(85)}...`)
    assert.match(output, /Summary: Investigate src\/a.ts Verify outcome\./)
    assert.doesNotMatch(output, /secret code|<file>/)
})

test("summary budget scales with the selected transcript size", async () => {
    for (const [words, band] of [
        [1000, "1631–3261"],
        [5000, "8400–14000"],
        [12000, "12000–20000"],
    ] as const) {
        const f = fixture(2)
        f.config.delegatedCompress.summaryBudget = 20000
        f.config.delegatedCompress.maxRangeTokens = 1000000
        ;(f.messages[0]!.parts[0] as any).text = "alpha ".repeat(words)
        f.messages[1]!.parts = [
            { type: "text", id: "summary-text", text: "Finished investigation." },
        ] as any
        await f.compress.execute({ args: '--older-than 1 --keep "evidence"' }, f.toolCtx)
        const prompt = f.sidePrompts[0]!.text
        assert.match(prompt, new RegExp(`Target approximately ${band} characters`))
        assert.match(prompt, /prioritize complete fidelity on all --keep items/)
        assert.match(
            prompt,
            /architectural decisions and rejected alternatives, review findings and fixes, and subtle caveats/,
        )
    }
})

test("a 24-token distilled transcript receives a proportional 600-character ceiling", async () => {
    const f = fixture(2)
    f.config.delegatedCompress.summaryBudget = 20000
    const text = "alpha ".repeat(5).trim()
    ;(f.messages[0]!.parts[0] as any).text = text
    f.messages[1]!.parts = [
        { type: "text", id: "summary-text", text: "Finished investigation." },
    ] as any
    assert.equal(
        countTokens(`[m0001] USER:\n${text}`) +
            countTokens("[m0002] ASSISTANT:\nFinished investigation."),
        24,
    )
    await f.compress.execute({ args: '--older-than 1 --keep "evidence"' }, f.toolCtx)
    assert.match(
        f.sidePrompts[0]!.text,
        /Aim for up to approximately 600 characters \(scaled for ~24 distilled transcript tokens; configured ceiling 20000 chars\) \(~150 tokens\); keep brief exchanges proportional/,
    )
    assert.doesNotMatch(f.sidePrompts[0]!.text, /3500–7000/)
})

test("a 749-token transcript stays in the concise ceiling tier", async () => {
    const f = fixture(2)
    f.config.delegatedCompress.summaryBudget = 20000
    const text = "alpha ".repeat(730).trim()
    ;(f.messages[0]!.parts[0] as any).text = text
    f.messages[1]!.parts = [
        { type: "text", id: "summary-text", text: "Finished investigation." },
    ] as any
    assert.equal(
        countTokens(`[m0001] USER:\n${text}`) +
            countTokens("[m0002] ASSISTANT:\nFinished investigation."),
        749,
    )
    await f.compress.execute({ args: '--older-than 1 --keep "evidence"' }, f.toolCtx)
    assert.match(
        f.sidePrompts[0]!.text,
        /Aim for up to approximately 2397 characters \(scaled for ~749 distilled transcript tokens/,
    )
})

test("chunk and merge prompts both receive a scaled budget for a small range", async () => {
    const f = fixture(2)
    f.config.delegatedCompress.summaryBudget = 20000
    f.config.delegatedCompress.maxRangeTokens = 40
    await f.compress.execute({ args: '--older-than 1 --keep "evidence"' }, f.toolCtx)
    assert.match(
        f.sidePrompts[0]!.text,
        /Aim for up to approximately 600 characters \(scaled for ~16 distilled transcript tokens/,
    )
    assert.match(f.sidePrompts.at(-1)!.text, /Merge the following chronological partial summaries/)
    assert.match(
        f.sidePrompts.at(-1)!.text,
        /Target approximately 1256–2512 characters \(scaled for ~785 distilled transcript tokens/,
    )
})

test("summary budget switches tiers exactly at 3000 and 10000 distilled transcript tokens", async () => {
    for (const [sourceTokens, band, scaled] of [
        [750, "1200–2400", true],
        [2187, "3499–6998", true],
        [2188, "3500–7000", true],
        [2999, "3500–7000", true],
        [3000, "8400–14000", true],
        [4374, "8400–14000", true],
        [4375, "8400–14000", true],
        [9999, "8400–14000", true],
        [10000, "12000–20000", false],
    ] as const) {
        const f = fixture(2)
        f.config.delegatedCompress.summaryBudget = 20000
        f.config.delegatedCompress.maxRangeTokens = 1000000
        const text = "alpha ".repeat(sourceTokens - 19).trim()
        ;(f.messages[0]!.parts[0] as any).text = text
        f.messages[1]!.parts = [
            { type: "text", id: "summary-text", text: "Finished investigation." },
        ] as any
        assert.equal(
            countTokens(`[m0001] USER:\n${text}`) +
                countTokens("[m0002] ASSISTANT:\nFinished investigation."),
            sourceTokens,
        )
        await f.compress.execute({ args: '--older-than 1 --keep "evidence"' }, f.toolCtx)
        const prompt = f.sidePrompts[0]!.text
        assert.match(prompt, new RegExp(`Target approximately ${band} characters`))
        if (scaled) {
            assert.match(prompt, new RegExp(`scaled for ~${sourceTokens} distilled transcript tokens`))
        } else {
            assert.doesNotMatch(prompt, /scaled for ~/)
        }
    }
})

test("small configured ceilings are not exceeded and a zero budget emits no budget section", async () => {
    for (const [budget, expected] of [
        [2000, "2000"],
        [0, "none"],
    ] as const) {
        const f = fixture(2)
        f.config.delegatedCompress.summaryBudget = budget
        await f.compress.execute({ args: '--older-than 1 --keep "evidence"' }, f.toolCtx)
        const prompt = f.sidePrompts[0]!.text
        if (expected === "none") assert.doesNotMatch(prompt, /SUMMARY SIZE BUDGET/)
        else assert.match(prompt, /Aim for up to approximately 2000 characters/)
    }
})

test("a V2 synthetic skill load remains in the current human turn for topics and compression", async () => {
    const f = fixture()
    f.config.delegatedCompress.protectRecentTurns = 2
    const synthetic = convertV2MessagesToWithParts(
        f.id,
        [{
            id: "skill1",
            type: "skill",
            time: { created: 52 },
            text: '<skill_content name="dcp-pruning">skill instructions</skill_content>',
        }],
        createV2AdapterRuntime(),
    )
    f.messages.push(...synthetic)
    const topics = await f.compress.execute({ args: "topics --local" }, f.toolCtx)
    assert.match(topics, /#3 Investigate topic number 3/)
    assert.doesNotMatch(
        topics,
        /Investigate topic number 4|Investigate topic number 5|skill instructions/,
    )
    await f.compress.execute({ args: '--older-than 1 --keep "decisions"' }, f.toolCtx)
    assert.deepEqual(f.state().prune.messages.blocksById.get(1)!.effectiveMessageIds, [
        "u1", "a1", "u2", "a2", "u3", "a3", "u4", "a4",
    ])
    const outbound = structuredClone(f.messages)
    prune(f.state(), f.logger, f.config, outbound)
    assert.match(
        JSON.stringify(outbound.find((message) => message.info.id === "u5")),
        /Investigate topic number 5/,
    )
    assert.match(
        JSON.stringify(outbound.find((message) => message.info.id === "skill1")),
        /skill instructions/,
    )
})

test("a synthetic subagent turn after the latest human prompt cannot make that prompt compressible", async () => {
    const f = fixture()
    f.config.delegatedCompress.protectRecentTurns = 2
    f.messages.push(
        ...convertV2MessagesToWithParts(
            f.id,
            [
                {
                    id: "subagent1",
                    type: "synthetic",
                    time: { created: 52 },
                    text: '<subagent description="Check status">Work in progress</subagent>',
                },
                {
                    id: "skill1",
                    type: "skill",
                    time: { created: 53 },
                    text: '<skill_content name="dcp-pruning">skill instructions</skill_content>',
                },
            ],
            createV2AdapterRuntime(),
        ),
    )
    await f.compress.execute({ args: '--older-than 1 --keep "decisions"' }, f.toolCtx)
    assert.deepEqual(f.state().prune.messages.blocksById.get(1)!.effectiveMessageIds, [
        "u1", "a1", "u2", "a2", "u3", "a3", "u4", "a4",
    ])
    const outbound = structuredClone(f.messages)
    prune(f.state(), f.logger, f.config, outbound)
    assert.match(
        JSON.stringify(outbound.find((message) => message.info.id === "u5")),
        /Investigate topic number 5/,
    )
    assert.match(
        JSON.stringify(outbound.find((message) => message.info.id === "subagent1")),
        /Work in progress/,
    )
})

test("a synthetic skill before a later human prompt is compressed with its original turn", async () => {
    const f = fixture()
    const skill = convertV2MessagesToWithParts(
        f.id,
        [{ id: "old-skill", type: "skill", time: { created: 45 }, text: "Old skill content" }],
        createV2AdapterRuntime(),
    )
    f.messages.splice(8, 0, ...skill)
    await f.compress.execute({ args: '--older-than 1 --keep "decisions"' }, f.toolCtx)
    assert.deepEqual(f.state().prune.messages.blocksById.get(1)!.effectiveMessageIds, [
        "u1", "a1", "u2", "a2", "u3", "a3", "u4", "a4", "old-skill",
    ])
})

test("mixed human parts and later non-synthetic injected messages retain the real-human boundary", async () => {
    const f = fixture()
    ;(f.messages[8]!.parts as any[]).unshift({
        type: "text",
        id: "skill-reference",
        text: "<skill_Reference>brief</skill_Reference>",
        synthetic: true,
    })
    f.messages.push(
        {
            info: { id: "later-subagent", sessionID: f.id, role: "user", time: { created: 52 } },
            parts: [{ type: "text", id: "later-subagent-part", text: "<subagent>job</subagent>" }],
        } as any,
        {
            info: { id: "later-skill", sessionID: f.id, role: "user", time: { created: 53 } },
            parts: [
                { type: "text", id: "later-skill-part", text: "<skill_content>body</skill_content>" },
            ],
        } as any,
        {
            info: { id: "ignored", sessionID: f.id, role: "user", time: { created: 54 } },
            parts: [
                { type: "text", id: "ignored-part", text: "not a human request", ignored: true },
            ],
        } as any,
    )
    await f.compress.execute({ args: '--older-than 1 --keep "decisions"' }, f.toolCtx)
    assert.equal(f.state().prune.messages.blocksById.size, 1)
    assert.deepEqual(f.state().prune.messages.blocksById.get(1)!.effectiveMessageIds, [
        "u1", "a1", "u2", "a2", "u3", "a3", "u4", "a4",
    ])
})

test("rows mode rejects compressing the first half of an active turn when a trailing <skill_content> continuation follows it", async () => {
    const f = fixture(3)
    f.config.delegatedCompress.llmTopics = false
    f.messages.push(
        {
            info: { id: "later-subagent", sessionID: f.id, role: "user", time: { created: 42 } },
            parts: [{ type: "text", id: "later-subagent-part", text: '<subagent description="Audit">done</subagent>' }],
        } as any,
        {
            info: {
                id: "a-subagent",
                sessionID: f.id,
                role: "assistant",
                providerID: "test",
                modelID: "test",
                time: { created: 43 },
            },
            parts: [
                { type: "step-start" },
                { type: "text", id: "a-subagent-text", text: "Loading skill before finishing turn." },
            ],
        } as any,
    )
    const state = (await f.initialize())!
    await handleCompressTopicsCommand({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["--local"],
    })
    const activeHalfRow = state.delegatedCompressListing!.rows.find((item) =>
        item.messageIds.includes("later-subagent"),
    )!
    assert.deepEqual(activeHalfRow.messageIds, ["later-subagent", "a-subagent"])

    // Append a non-synthetic <skill_content> continuation + assistant reply inside the same active turn
    f.messages.push(
        {
            info: { id: "later-skill", sessionID: f.id, role: "user", time: { created: 44 } },
            parts: [
                {
                    type: "text",
                    id: "later-skill-part",
                    text: '<skill_content name="audit">instructions</skill_content>',
                },
            ],
        } as any,
        {
            info: {
                id: "a-skill-cont",
                sessionID: f.id,
                role: "assistant",
                providerID: "test",
                modelID: "test",
                time: { created: 45 },
            },
            parts: [
                { type: "step-start" },
                { type: "text", id: "a-skill-cont-text", text: "Continuing active turn." },
            ],
        } as any,
    )

    await assert.rejects(
        () =>
            f.compress.execute(
                { args: `--rows ${activeHalfRow.row} --keep "decisions"` },
                { ...f.toolCtx, messageID: "a-skill-cont" },
            ),
        new RegExp(
            `Row #${activeHalfRow.row} includes the active turn \\(turnsAgo === 0\\) and cannot be compressed`,
        ),
    )
    assert.equal(state.prune.messages.blocksById.size, 0)
})

test("older-than can still compress older turns when there is no real-human boundary", async () => {
    const f = fixture(2)
    ;(f.messages[0]!.parts[0] as any).text = '<subagent description="Previous">completed</subagent>'
    ;(f.messages[2]!.parts[0] as any).text = '<subagent description="Current">working</subagent>'
    await f.compress.execute({ args: '--older-than 1 --keep "decisions"' }, f.toolCtx)
    assert.deepEqual(f.state().prune.messages.blocksById.get(1)!.effectiveMessageIds, ["u1", "a1"])
})

test("pruned peer envelopes never leak their restored bodies into local or LLM topic reports", async () => {
    for (const header of ["[Peer message · pair alpha]", "[Dedicated pair alpha; (B/peer)]"]) {
        const f = fixture()
        const secret = "SECRET_PRUNED_PEER_BODY"
        ;(f.messages[0]!.parts[0] as any).text =
            `${header}\n<subagent description="${secret}">${secret} ${"payload ".repeat(300)}</subagent>`
        assert.match(
            await f.compress.execute({ args: "topics --local" }, f.toolCtx),
            /SECRET_PRUNED_PEER_BODY/,
        )
        await f.pruneTool.execute({ args: "--older-than 1 --tools peer_message" }, f.toolCtx)
        assert.equal(f.state().prune.tools.has("ut1"), true)
        const topics = await f.compress.execute({ args: "topics --local" }, f.toolCtx)
        const opportunity = createDcpOpportunityTool({
            client: f.client,
            stateStore: f.stateStore,
            logger: f.logger,
            config: f.config,
            hostPermissions: f.hostPermissions,
        })
        const snapshot = await opportunity.execute({ args: "--local" }, f.toolCtx)
        assert.doesNotMatch(topics, /SECRET_PRUNED_PEER_BODY/)
        assert.doesNotMatch(snapshot, /SECRET_PRUNED_PEER_BODY/)
        assert.match(snapshot, /#1 \[/)
        await opportunity.execute({ args: "--llm" }, f.toolCtx)
        assert.doesNotMatch(f.sidePrompts.at(-1)!.text, /SECRET_PRUNED_PEER_BODY/)
    }
})

test("LLM topic prompts include the final assistant outcome and prohibit invented outcomes", async () => {
    const f = fixture()
    ;(f.messages[1]!.parts as any[]).push(
        { type: "text", id: "outcome-first", text: "Intermediate analysis." },
        {
            type: "text",
            id: "outcome-last",
            text: "Fixed src/auth.ts and verified the login test passed.",
        },
    )
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })
    await opportunity.execute({}, f.toolCtx)
    const prompt = f.sidePrompts[0]!.text
    assert.match(prompt, /\| outcome: "Fixed src\/auth.ts and verified the login test passed\."/)
    assert.doesNotMatch(prompt, /outcome: "Intermediate analysis/)
    assert.ok(
        prompt.includes(
            '- Base "summary" strictly on the supplied prompt, task, tools, files, and outcome fields; never invent outcomes, decisions, or pass/fail status not present in the input.',
        ),
    )
})

test("LLM topic outcome previews are capped at 140 characters", async () => {
    const f = fixture()
    ;(f.messages[1]!.parts as any[]).push({
        type: "text",
        id: "long-outcome",
        text: "Verified " + "x".repeat(200),
    })
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })
    await opportunity.execute({}, f.toolCtx)
    assert.ok(f.sidePrompts[0]!.text.includes(` | outcome: "Verified ${"x".repeat(128)}..."`))
})

test("dcp_opportunity and unified nudge render per-row Prunable breakdowns, [tail], and [STALE]/[IDLE] vs [ACTIVE]+tail residuals", async () => {
    const f = fixture(5)
    f.config.delegatedCompress.protectRecentTurns = 2
    f.config.delegatedCompress.llmTopics = false

    const out1 = "idle_row_output ".repeat(400)
    const out2 = "stale_row_output ".repeat(450)
    const out3 = "active_listed_row_output ".repeat(550)
    const out4 = "outside_listed_rows_residual_output ".repeat(300)
    const writeContent = "active_row_file_body ".repeat(700)
    const peerMessage = "outside_row_peer_dispatch ".repeat(650)

    f.messages[1]!.parts = [
        { type: "step-start" },
        {
            type: "tool",
            id: "p1",
            callID: "c1",
            tool: "read",
            state: {
                status: "completed",
                input: { filePath: "/workspace/src/auth.ts" },
                output: out1,
                time: { start: 10, end: 11 },
            },
        },
    ] as any
    f.messages[3]!.parts = [
        { type: "step-start" },
        { type: "reasoning", id: "r2", text: "reasoning inside stale row" },
        {
            type: "tool",
            id: "p2",
            callID: "c2",
            tool: "bash",
            state: {
                status: "completed",
                input: { command: "npm test" },
                output: out2,
                time: { start: 20, end: 21 },
            },
        },
        { type: "step-finish", id: "sf2", tokens: { reasoning: 210 } },
    ] as any
    // Turn 3 is listed as #3 [ACTIVE · 2t ago]: must count in [ACTIVE] + tail residual, not absorbed!
    f.messages[5]!.parts = [
        { type: "step-start" },
        { type: "reasoning", id: "r3", text: "reasoning inside active listed row" },
        {
            type: "tool",
            id: "p3",
            callID: "c3",
            tool: "grep",
            state: {
                status: "completed",
                input: { pattern: "token" },
                output: out3,
                time: { start: 30, end: 31 },
            },
        },
        mutationPart("write", { path: "src/inside-active-row.ts", content: writeContent }),
        { type: "step-finish", id: "sf3", tokens: { reasoning: 320 } },
    ] as any
    // Turn 4 is in [tail] via protectRecentTurns=2 (outside listed rows #1-#3), yet olderThan=1 eligible!
    f.messages[7]!.parts = [
        { type: "step-start" },
        { type: "reasoning", id: "r4", text: "reasoning outside listed rows" },
        {
            type: "tool",
            id: "p4",
            callID: "c4",
            tool: "webfetch",
            state: {
                status: "completed",
                input: { url: "https://example.com/spec" },
                output: out4,
                time: { start: 40, end: 41 },
            },
        },
        {
            type: "tool",
            id: "peer4",
            callID: "call_peer4",
            tool: "peer_send",
            state: {
                status: "completed",
                input: { sessionID: "ses_peer", message: peerMessage },
                output: "queued",
                time: { start: 41, end: 42 },
            },
        },
        { type: "step-finish", id: "sf4", tokens: { reasoning: 180 } },
    ] as any
    // Turn 5 is the active turn (shares auth.ts with turn 1 so #1 is [IDLE], #2 is [STALE], #3 is [ACTIVE])
    ;(f.messages[9]!.parts[2] as any).state.input = { filePath: "/workspace/src/auth.ts" }

    const replacementTokens = countTokens(PRUNED_TOOL_OUTPUT_REPLACEMENT)
    const signedOut = (raw: string) => countTokens(raw) - replacementTokens
    const absorbedOutputsExact = signedOut(out1) + signedOut(out2)
    // Wildcard prune.nudge.tools: ["*"] honors default protections, so write ("result") is excluded from outputs
    const residualActiveTailOutputsExact =
        signedOut(out3) + signedOut(out4) + signedOut("queued")
    const totalOutputsExact = absorbedOutputsExact + residualActiveTailOutputsExact

    const argDelta = (part: any) => estimateToolPruneDelta(part, none, argsOnly).argumentTokens
    const writeArgExact = argDelta(f.messages[5]!.parts[3])
    const peerSendArgExact = argDelta(f.messages[7]!.parts[3])
    // Tiny 1-liner query args on read/bash/grep/webfetch (< 100 tokens) are excluded from bulky-arg accounting
    const absorbedArgsExact = 0
    const residualActiveTailArgsExact = writeArgExact + peerSendArgExact
    const totalArgsExact = absorbedArgsExact + residualActiveTailArgsExact

    await f.initialize()
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })

    const manualSnapshot = await opportunity.execute({ args: "--local" }, f.toolCtx)
    const outbound = structuredClone(f.messages)
    assert.equal(
        await appendUnifiedDcpNudge({
            client: f.client,
            state: f.state(),
            config: f.config,
            logger: f.logger,
            host: f.hostPermissions,
            messages: outbound,
            preferredCallId: "c5",
        }),
        true,
    )
    const nudgeSnapshot = (outbound[9]!.parts[2] as any).state.output as string

    for (const snapshot of [manualSnapshot, nudgeSnapshot]) {
        assert.match(snapshot, /#1 \[IDLE · 4t/)
        assert.match(snapshot, /#2 \[STALE · 3t idle\]/)
        assert.match(snapshot, /#3 \[ACTIVE · 2t ago\]/)
        // Per-row Prunable breakdowns omit tiny query args and separate '; + reasoning ~N'
        assert.ok(snapshot.includes(`  Prunable: read ~${signedOut(out1)} (1)\n`))
        assert.ok(
            snapshot.includes(
                `  Prunable: bash ~${signedOut(out2)} (1); + reasoning ~210`,
            ),
        )
        assert.ok(
            snapshot.includes(
                `  Prunable: write args ~${writeArgExact} (1), grep ~${signedOut(out3)} (1); + reasoning ~320`,
            ) ||
                snapshot.includes(
                    `  Prunable: grep ~${signedOut(out3)} (1), write args ~${writeArgExact} (1); + reasoning ~320`,
                ),
        )
        assert.doesNotMatch(snapshot, /\b(?:read|bash|grep|webfetch) args\b/)
        assert.match(
            snapshot,
            new RegExp(
                `\\[tail · recent 2 protected turn\\(s\\)\\] — 4 msgs, ~\\d+ tokens \\(prunable: (?:peer_send args ~${peerSendArgExact} \\(1\\), webfetch ~${signedOut(out4)} \\(1\\)|webfetch ~${signedOut(out4)} \\(1\\), peer_send args ~${peerSendArgExact} \\(1\\)); \\+ reasoning ~180\\)`,
            ),
        )
        // [STALE]/[IDLE] vs [ACTIVE] + tail inline residual outputs (no 6-line cumulative output table when rows are listed)
        assert.ok(
            snapshot.includes(
                `Prunable tool outputs: ~${totalOutputsExact} net tokens (~${absorbedOutputsExact} in [STALE]/[IDLE] rows, ~${residualActiveTailOutputsExact} residual in [ACTIVE] + tail). Residual outputs in [ACTIVE] + tail: grep ~${signedOut(out3)} (1), webfetch ~${signedOut(out4)} (1).`,
            ),
        )
        assert.doesNotMatch(snapshot, /# tool \| calls \| est net tokens/)
        assert.ok(
            snapshot.includes(
                `Outside stale topic rows: ~${signedOut(out1) + residualActiveTailOutputsExact} tokens (including ~${signedOut(out1)} in [IDLE] rows).`,
            ),
        )
        assert.ok(
            snapshot.includes(
                `(~${absorbedArgsExact} in [STALE]/[IDLE] rows, ~${residualActiveTailArgsExact} residual in [ACTIVE] + tail). Residual bulky args in [ACTIVE] + tail: `,
            ),
        )
        assert.ok(snapshot.includes(`~${totalArgsExact} net tokens across`))
        assert.ok(
            snapshot.includes(
                "write/edit/patch keep file paths/headers while stubbing bulky content.",
            ),
        )
        assert.ok(
            snapshot.includes(
                "Prunable reasoning: 3 part(s), ~710 tokens (~210 in [STALE]/[IDLE] rows, ~500 residual in [ACTIVE] + tail) (use --reasoning).",
            ),
        )
        // Candidate tools picked from [ACTIVE] + tail residual (grep + webfetch, excluding read/bash in [IDLE]/[STALE])
        assert.match(
            snapshot,
            /dcp_prune args "--older-than 1 --tools grep,webfetch --reasoning ; --older-than 1 --tools [a-z_,]+ --tool-arguments --skip-tool-outputs"/,
        )
        assert.ok(
            snapshot.includes(
                "[STALE]/[IDLE] tags are hints — skip any row still needed verbatim (e.g. --rows 1)",
            ),
        )
        assert.ok(snapshot.includes('--drop "<noise to omit>"'))
        // Live row numbers (#3 is [ACTIVE], #1 is distinct inactive row, no unlisted messages)
        assert.ok(
            snapshot.includes(
                "optional --rows <spec> (including tail and unlisted, e.g. --rows 3,tail)",
            ),
        )
        assert.ok(snapshot.includes('"--rows 1 --tools shell ; --rows 3,tail --tools grep"'))
        assert.ok(
            snapshot.includes(
                "(e.g. --tools write,edit,patch or --tools peer_start,peer_send)",
            ),
        )
        assert.ok(
            snapshot.includes(
                "Parallel safety: dcp_compress and dcp_prune can run in parallel in the same turn — emit dcp_compress and dcp_prune together in the same assistant response in parallel (never run dcp_prune in an earlier turn before dcp_compress)",
            ),
        )
        assert.doesNotMatch(snapshot, /dcp_prune args "all"/)
        assert.match(snapshot, /avoiding --tools \* --tool-arguments/)
    }

    // When all listed rows are [STALE]/[IDLE] (activeRowCount === 0), preserve inside vs outside listed rows wording
    f.config.delegatedCompress.nudge.staleTurns = 1
    const allInactiveSnapshot = await opportunity.execute({ args: "--local" }, f.toolCtx)
    const allListedOutputsExact = absorbedOutputsExact + signedOut(out3)
    const tailOnlyOutputsExact = signedOut(out4) + signedOut("queued")
    assert.ok(
        allInactiveSnapshot.includes(
            `Prunable tool outputs: ~${totalOutputsExact} net tokens (~${allListedOutputsExact} inside listed rows, ~${tailOnlyOutputsExact} residual outside listed rows). Residual outputs outside listed rows: webfetch ~${signedOut(out4)} (1).`,
        ),
    )
    assert.ok(
        allInactiveSnapshot.includes(
            "Prunable reasoning: 3 part(s), ~710 tokens (~530 inside listed rows, ~180 residual outside listed rows) (use --reasoning).",
        ),
    )
    assert.ok(
        /dcp_prune args "--older-than 1 --tools webfetch --reasoning ; --older-than 1 --tools [a-z_,]+ --tool-arguments --skip-tool-outputs"/.test(
            allInactiveSnapshot,
        ),
    )
    // With 3 inactive rows [1,2,3], compress guidance uses dynamic subset 1,3
    assert.ok(allInactiveSnapshot.includes("(e.g. --rows 1,3)"))

    // Restore staleTurns=3 and verify end-to-end: compressing [IDLE]/[STALE] rows #1-#2 leaves exact [ACTIVE] + tail residual!
    f.config.delegatedCompress.nudge.staleTurns = 3
    await opportunity.execute({ args: "--local" }, f.toolCtx)
    await f.compress.execute(
        { args: '--rows 1-2 --keep "decisions" --drop "verbose logs"' },
        f.toolCtx,
    )
    const dryRunAfterCompress = await f.pruneTool.execute(
        { args: "--older-than 1 --dry-run" },
        f.toolCtx,
    )
    assert.ok(
        dryRunAfterCompress.includes(
            `Estimated net tool savings: ${residualActiveTailOutputsExact} tokens`,
        ),
    )
    assert.ok(
        dryRunAfterCompress.includes("Reasoning potential separately: 500 tokens"),
    )
})

test("dcp_opportunity and unified nudge suggest --tool-arguments --skip-tool-outputs when only short-output bulky-argument peer_send is prunable", async () => {
    for (const compressEnabled of [true, false] as const) {
        const f = fixture(4)
        f.config.delegatedCompress.enabled = compressEnabled
        f.config.delegatedCompress.protectRecentTurns = 2
        f.config.delegatedCompress.llmTopics = false

        // Replace earlier turns' tool parts so NO positive-output tool exists anywhere;
        // only short-output ("queued", negative output delta) + bulky-argument peer_send is prunable.
        for (const idx of [1, 3]) {
            f.messages[idx]!.parts = [
                { type: "step-start" },
                { type: "text", id: `plain_${idx}`, text: `Completed step ${idx}.` },
            ] as any
        }
        const bulkyMessage = "coordinator brief payload ".repeat(700)
        f.messages[5]!.parts = [
            { type: "step-start" },
            {
                type: "tool",
                id: "part_peer_only",
                callID: "call_peer_only",
                tool: "peer_send",
                state: {
                    status: "completed",
                    input: { sessionID: "ses_worker", peer: "Worker-1", message: bulkyMessage },
                    output: "queued",
                    time: { start: 30, end: 31 },
                },
            },
        ] as any

        await f.initialize()
        const opportunity = createDcpOpportunityTool({
            client: f.client,
            stateStore: f.stateStore,
            logger: f.logger,
            config: f.config,
            hostPermissions: f.hostPermissions,
        })
        const manualSnapshot = await opportunity.execute({ args: "--local" }, f.toolCtx)
        const outbound = structuredClone(f.messages)
        assert.equal(
            await appendUnifiedDcpNudge({
                client: f.client,
                state: f.state(),
                config: f.config,
                logger: f.logger,
                host: f.hostPermissions,
                messages: outbound,
                preferredCallId: "c4",
            }),
            true,
        )
        const nudgeSnapshot = (outbound[7]!.parts[2] as any).state.output as string

        const expectedCmd =
            'dcp_prune args "--older-than 1 --tools peer_send --tool-arguments --skip-tool-outputs --reasoning"'
        for (const snapshot of [manualSnapshot, nudgeSnapshot]) {
            assert.ok(snapshot.includes(expectedCmd), `Expected ${expectedCmd} in:\n${snapshot}`)
            assert.equal(
                snapshot.includes('dcp_prune args "--older-than 1 --tools peer_send --reasoning"'),
                false,
            )
        }

        const pruneResult = await f.pruneTool.execute(
            {
                args: "--older-than 1 --tools peer_send --tool-arguments --skip-tool-outputs --reasoning",
            },
            f.toolCtx,
        )
        assert.match(pruneResult, /Pruned/)
        assert.equal(f.state().prune.toolArguments.has("call_peer_only"), true)
        assert.equal(f.state().prune.tools.has("call_peer_only"), false)

        const transformed = structuredClone(f.messages)
        prune(f.state(), f.logger, f.config, transformed)
        const prunedPeerPart = transformed[5]!.parts[1] as any
        assert.equal(prunedPeerPart.state.output, "queued")
        assert.equal(
            prunedPeerPart.state.input.message,
            formatPrunedPeerMessageArg(bulkyMessage.length),
        )
    }
})

test("parallel dcp_compress --rows 1 and dcp_prune --rows 2 commit disjoint row changes cleanly under allow and ask", async () => {
    // Case A: autonomous allow mode with multi-clause --rows
    {
        const f = fixture(5)
        f.config.delegatedCompress.llmTopics = false
        f.config.delegatedCompress.protectRecentTurns = 1
        await f.initialize()
        const opportunity = createDcpOpportunityTool({
            client: f.client,
            stateStore: f.stateStore,
            logger: f.logger,
            config: f.config,
            hostPermissions: f.hostPermissions,
        })
        await opportunity.execute({ args: "--local" }, f.toolCtx)

        const [compressOut, pruneOut] = await Promise.all([
            f.compress.execute({ args: '--rows 1 --keep "auth decisions"' }, f.toolCtx),
            f.pruneTool.execute(
                { args: "--rows 2 --tools bash --reasoning ; --rows 3 --tools grep" },
                f.toolCtx,
            ),
        ])
        assert.match(compressOut, /b1/)
        assert.match(pruneOut, /Pruned 2 tool outputs and 1 reasoning parts/)
        assert.equal(f.state().prune.tools.has("c1"), false)
        assert.equal(f.state().prune.tools.has("c2"), true)
        assert.equal(f.state().prune.tools.has("c3"), true)
        assert.equal(f.state().prune.tools.has("c4"), false)
        assert.equal(f.state().prune.reasoning.has("r2"), true)
        assert.equal(f.state().prune.reasoning.has("r1"), false)
        assert.equal(f.state().prune.reasoning.has("r3"), false)
    }

    // Case B: ask mode where dcp_compress finishes and clears state.delegatedCompressListing while dcp_prune awaits approval
    {
        const f = fixture(5)
        f.config.delegatedCompress.llmTopics = false
        f.config.delegatedCompress.protectRecentTurns = 1
        f.config.prune.permission = "ask"
        ;(f.hostPermissions as any).global = { dcp_prune: "ask", dcp_compress: "allow" }
        await f.initialize()
        const opportunity = createDcpOpportunityTool({
            client: f.client,
            stateStore: f.stateStore,
            logger: f.logger,
            config: f.config,
            hostPermissions: f.hostPermissions,
        })
        await opportunity.execute({ args: "--local" }, f.toolCtx)

        let releaseCompressSidePrompt!: () => void
        const compressStarted = new Promise<void>((resolve) => {
            f.setHandler(async () => {
                resolve()
                await new Promise<void>((r) => {
                    releaseCompressSidePrompt = r
                })
                return "Summary: compressed row 1."
            })
        })
        let resolveApproval!: () => void
        const pruneToolCtx = { ...f.toolCtx }
        const askStarted = new Promise<void>((resolve) => {
            pruneToolCtx.ask = async () => {
                resolve()
                await new Promise<void>((r) => {
                    resolveApproval = r
                })
            }
        })

        const compressPromise = f.compress.execute(
            { args: '--rows 1 --keep "auth decisions"' },
            f.toolCtx,
        )
        await compressStarted
        const prunePromise = f.pruneTool.execute(
            { args: "--rows 2 --tools bash --reasoning" },
            pruneToolCtx,
        )
        await askStarted

        // Let dcp_compress finish first (which clears state.delegatedCompressListing = undefined)
        releaseCompressSidePrompt()
        const compressOut = await compressPromise
        assert.match(compressOut, /b1/)
        assert.equal(f.state().delegatedCompressListing, undefined)

        // Now approve dcp_prune --rows 2: concurrentCompress.listing preserves --rows verification
        resolveApproval()
        const pruneOut = await prunePromise
        assert.match(pruneOut, /Pruned 1 tool outputs and 1 reasoning parts/)
        assert.equal(f.state().prune.tools.has("c2"), true)
        assert.equal(f.state().prune.reasoning.has("r2"), true)
        assert.equal(f.state().prune.tools.has("c1"), false)
    }

    // Case C: Promise.all([compress(--rows 1), prune(--rows 2), prune(--rows 3)]) where compress finishes and clears delegatedCompressListing BEFORE prune #2/#3 selectClauses
    {
        const f = fixture(5)
        f.config.delegatedCompress.llmTopics = false
        f.config.delegatedCompress.protectRecentTurns = 1
        await f.initialize()
        const opportunity = createDcpOpportunityTool({
            client: f.client,
            stateStore: f.stateStore,
            logger: f.logger,
            config: f.config,
            hostPermissions: f.hostPermissions,
        })
        await opportunity.execute({ args: "--local" }, f.toolCtx)

        // Delay prune's message fetch until compress finishes and clears state.delegatedCompressListing,
        // forcing BOTH prune #2 and prune #3 to hit selectClauses AFTER state.delegatedCompressListing === undefined!
        let releasePruneFetch!: () => void
        const waitForCompressClear = new Promise<void>((resolve) => {
            releasePruneFetch = resolve
        })
        const delayedPruneTool = createAgentPruneTool({
            client: {
                ...f.client,
                session: {
                    ...f.client.session,
                    messages: async () => {
                        await waitForCompressClear
                        assert.equal(f.state().delegatedCompressListing, undefined)
                        return f.client.session.messages()
                    },
                },
            },
            config: f.config,
            logger: f.logger,
            stateStore: f.stateStore,
            hostPermissions: f.hostPermissions,
        })

        const compressTask = f.compress
            .execute({ args: '--rows 1 --keep "auth decisions"' }, f.toolCtx)
            .then((res) => {
                assert.equal(f.state().delegatedCompressListing, undefined)
                releasePruneFetch()
                return res
            })
        const prune2Task = delayedPruneTool.execute(
            { args: "--rows 2 --tools bash --reasoning" },
            f.toolCtx,
        )
        const prune3Task = delayedPruneTool.execute(
            { args: "--rows 3 --tools grep --reasoning" },
            f.toolCtx,
        )

        const [compressOut, prune2Out, prune3Out] = await Promise.all([
            compressTask,
            prune2Task,
            prune3Task,
        ])
        assert.match(compressOut, /b1/)
        assert.match(prune2Out, /Pruned 1 tool outputs and 1 reasoning parts/)
        assert.match(prune3Out, /Pruned 1 tool outputs and 1 reasoning parts/)
        assert.equal(f.state().prune.tools.has("c1"), false)
        assert.equal(f.state().prune.tools.has("c2"), true)
        assert.equal(f.state().prune.tools.has("c3"), true)
        assert.equal(f.state().prune.reasoning.has("r2"), true)
        assert.equal(f.state().prune.reasoning.has("r3"), true)
    }
})

test("exempted lastRealHumanTurn before listed peer wave rows renders [unlisted] in dcp_opportunity and is reachable via --rows unlisted,tail", async () => {
    const f = fixture(5)
    f.config.delegatedCompress.llmTopics = false
    f.config.delegatedCompress.protectRecentTurns = 1
    f.config.delegatedCompress.nudge.staleTurns = 3

    // Turn 1 (u1, a1): earlier human turn -> listed Row #1 [STALE · 4t idle]
    // Turn 2 (u2, a2): lastRealHumanTurn -> exempted from listed rows (unlisted!)
    const humanReadOut = "human_turn_read_output ".repeat(350)
    const humanWriteBody = "human_turn_file_content ".repeat(400)
    f.messages[3]!.parts = [
        { type: "step-start" },
        { type: "reasoning", id: "r_unlisted", text: "reasoning in preserved human turn" },
        {
            type: "tool",
            id: "p_unlisted_read",
            callID: "c_unlisted_read",
            tool: "read",
            state: {
                status: "completed",
                input: { filePath: "src/human-plan.ts" },
                output: humanReadOut,
                time: { start: 20, end: 21 },
            },
        },
        mutationPart("write", { path: "src/human-plan.ts", content: humanWriteBody }),
        { type: "step-finish", id: "sf_unlisted", tokens: { reasoning: 240 } },
    ] as any

    // Turns 3 and 4 (u3/a3, u4/a4): inbound peer continuation turns -> listed Row #2 [ACTIVE] AFTER Turn 2!
    f.messages[4]!.parts = [
        {
            type: "text",
            id: "peer_u3",
            text: "[Peer message · pair alpha]\n" + "peer wave 3 report ".repeat(200),
        },
    ] as any
    f.messages[6]!.parts = [
        {
            type: "text",
            id: "peer_u4",
            text: "[Peer message · pair alpha]\n" + "peer wave 4 report ".repeat(200),
        },
    ] as any
    // Turn 5 (u5, a5): inbound peer continuation turn in protected tail (protectRecentTurns = 1)
    f.messages[8]!.parts = [
        {
            type: "text",
            id: "peer_u5",
            text: "[Peer message · pair alpha]\nLatest peer handback",
        },
    ] as any

    await f.initialize()
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })

    const snapshot = await opportunity.execute({ args: "--local" }, f.toolCtx)
    const listing = f.state().delegatedCompressListing!
    assert.equal(listing.rows.length, 2)
    assert.deepEqual(listing.rows[0]!.messageIds, ["u1", "a1"])
    assert.deepEqual(listing.rows[1]!.messageIds, ["u3", "a3", "u4", "a4"])

    assert.match(
        snapshot,
        /\[unlisted · preserved human turn\] — 2 msgs, ~\d+ tokens \(prunable: (?:write args ~\d+ \(1\), read ~\d+ \(1\)|read ~\d+ \(1\), write args ~\d+ \(1\)); \+ reasoning ~240\)/,
    )
    assert.match(snapshot, /\[tail · recent 1 protected turn\(s\)\] — 2 msgs, ~\d+ tokens/)
    assert.match(snapshot, /residual in \[ACTIVE\] \+ unlisted \+ tail/)
    assert.ok(
        snapshot.includes(
            "optional --rows <spec> (including tail and unlisted, e.g. --rows 2,tail or --rows unlisted,tail)",
        ),
    )
    assert.ok(snapshot.includes('"--rows 1 --tools shell ; --rows 2,tail --tools grep"'))
    // Only [STALE] (#1) and [ACTIVE] (#2) exist (no [IDLE] rows), so redundant 'Outside stale topic rows:' line is omitted
    assert.doesNotMatch(snapshot, /Outside stale topic rows:/)

    // Prune ONLY unlisted + tail without touching listed Row #1 (c1/r1) or Row #2 (c3/c4/peer_u3/peer_u4/r3/r4)
    await f.pruneTool.execute(
        {
            args: "--rows unlisted,tail --tools read,write --tool-arguments --reasoning",
        },
        f.toolCtx,
    )
    assert.equal(f.state().prune.tools.has("c_unlisted_read"), true)
    assert.equal(f.state().prune.toolArguments.has("call_write"), true)
    assert.equal(f.state().prune.reasoning.has("r_unlisted"), true)
    assert.equal(f.state().prune.tools.has("c1"), false)
    assert.equal(f.state().prune.tools.has("c3"), false)
    assert.equal(f.state().prune.tools.has("c4"), false)
    assert.equal(f.state().prune.reasoning.has("r1"), false)
    assert.equal(f.state().prune.reasoning.has("r3"), false)
    assert.equal(f.state().prune.reasoning.has("r4"), false)
})

test("wildcard prune.nudge.tools respects protected tools and files while explicit configured globs still override", async () => {
    const f = fixture(4)
    f.config.delegatedCompress.enabled = false
    f.config.commands.protectedTools = ["task", "skill", "todowrite", "todoread", "write", "edit"]
    f.config.protectedFilePatterns = ["src/protected-spec.md"]
    // Turn 1: older skill load (superseded by Turn 2 skill load so not protectedSkillCallIds, but protected by commands.protectedTools) + todowrite
    f.messages[1]!.parts = [
        { type: "step-start" },
        {
            type: "tool",
            id: "p_skill_old",
            callID: "c_skill_old",
            tool: "skill",
            state: {
                status: "completed",
                input: { name: "some-workflow", extra: "workflow arg ".repeat(200) },
                output: "skill body ".repeat(500),
                time: { start: 10, end: 11 },
            },
        },
        {
            type: "tool",
            id: "p_todo",
            callID: "c_todo",
            tool: "todowrite",
            state: {
                status: "completed",
                input: { todos: [{ id: "1", content: "todo item ".repeat(150), status: "pending" }] },
                output: "updated todos ".repeat(300),
                time: { start: 11, end: 12 },
            },
        },
    ] as any
    // Turn 2: read on protected file pattern
    f.messages[3]!.parts = [
        { type: "step-start" },
        {
            type: "tool",
            id: "p_prot_read",
            callID: "c_prot_read",
            tool: "read",
            state: {
                status: "completed",
                input: { filePath: "src/protected-spec.md" },
                output: "protected spec content ".repeat(400),
                time: { start: 20, end: 21 },
            },
        },
    ] as any
    // Turn 3: ordinary grep output
    f.messages[5]!.parts = [
        { type: "step-start" },
        {
            type: "tool",
            id: "p_grep_ok",
            callID: "c_grep_ok",
            tool: "grep",
            state: {
                status: "completed",
                input: { pattern: "needle" },
                output: "grep match line ".repeat(400),
                time: { start: 30, end: 31 },
            },
        },
    ] as any

    await f.initialize()
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })

    // Default pn.tools = ["*"]: respects commands.protectedTools (skill, todowrite) and protectedFilePatterns (read on src/protected-spec.md),
    // and prune-only mode still renders the # tool | calls | est net tokens table for grep
    const wildcardText = await opportunity.execute({ args: "--local" }, f.toolCtx)
    assert.match(wildcardText, /# tool \| calls \| est net tokens/)
    assert.match(wildcardText, /^grep \| 1 \| ~\d+$/m)
    assert.doesNotMatch(wildcardText, /\bskill\b|\btodowrite\b|\bread \|/)
    assert.doesNotMatch(wildcardText, /Bulky tool arguments/)
    assert.ok(wildcardText.includes('dcp_prune args "--older-than 1 --tools grep --reasoning"'))

    // Explicit non-wildcard pn.tools = ["skill", "read"] overrides commands.protectedTools and protectedFilePatterns
    f.config.prune.nudge.tools = ["skill", "read"]
    const explicitText = await opportunity.execute({ args: "--local" }, f.toolCtx)
    assert.match(explicitText, /^skill \| 1 \| ~\d+$/m)
    assert.match(explicitText, /^read \| 1 \| ~\d+$/m)
    assert.ok(explicitText.includes('dcp_prune args "--older-than 1 --tools skill,read --reasoning"'))
})

test("bulky-arg filtering surfaces >=100-token shell heredocs while candidate --tool-arguments prefers structured file/patch/peer tools", async () => {
    const f = fixture(6)
    f.config.delegatedCompress.llmTopics = false
    f.config.delegatedCompress.protectRecentTurns = 1
    f.config.delegatedCompress.nudge.staleTurns = 2

    // Turns 1..4 become 4 distinct [STALE] local topic rows (#1..#4) so dynamic subset example is 1,3-4;
    // Turn 5 is [ACTIVE] (#5); Turn 6 is protected tail.
    for (const [turnIdx, msgIdx] of [
        [1, 1],
        [2, 3],
        [3, 5],
        [4, 7],
    ] as const) {
        f.messages[msgIdx]!.parts = [
            { type: "step-start" },
            {
                type: "text",
                id: `txt_stale_${turnIdx}`,
                text:
                    `Completed isolated topic ${turnIdx} on module_${turnIdx}.ts: ` +
                    `distilled summary notes for topic ${turnIdx} `.repeat(60),
            },
        ] as any
    }

    // Turn 5 (#5 [ACTIVE · 1t ago]): short-output shell heredoc (>= 100 arg tokens) + short-output patch (> 160 chars) + tiny 1-line grep (< 100 arg tokens)
    const heredocCmd = "python3 - <<'EOF'\n" + "print('heredoc line payload')\n".repeat(45) + "EOF"
    const patchBody =
        "*** Begin Patch\n*** Update File: src/feature.ts\n@@\n+" +
        "added_feature_line\n".repeat(60) +
        "*** End Patch"
    f.messages[9]!.parts = [
        { type: "step-start" },
        { type: "reasoning", id: "r_only_5", text: "reasoning text" },
        {
            type: "tool",
            id: "p_heredoc",
            callID: "c_heredoc",
            tool: "bash",
            state: {
                status: "completed",
                input: { command: heredocCmd },
                output: "ok",
                time: { start: 50, end: 51 },
            },
        },
        {
            type: "tool",
            id: "p_patch",
            callID: "c_patch",
            tool: "patch",
            state: {
                status: "completed",
                input: { patchText: patchBody },
                output: "ok",
                time: { start: 51, end: 52 },
            },
        },
        {
            type: "tool",
            id: "p_tiny_grep",
            callID: "c_tiny_grep",
            tool: "grep",
            state: {
                status: "completed",
                input: { pattern: "short_query" },
                output: "ok",
                time: { start: 52, end: 53 },
            },
        },
        { type: "step-finish", id: "sf_5", tokens: { reasoning: 150 } },
    ] as any

    await f.initialize()
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })

    const snapshot = await opportunity.execute({ args: "--local" }, f.toolCtx)
    // Both bash heredoc (>=100 tokens) and patch appear in Bulky tool arguments & Row #5 Prunable, while tiny grep args do not
    assert.match(snapshot, /Prunable: .*patch args ~\d+ \(1\); \+ reasoning ~150/)
    assert.doesNotMatch(snapshot, /grep args/)
    assert.ok(snapshot.includes("No residual outputs in [ACTIVE] + tail."))
    // Candidate tool picker for argumentsOnly prefers structured patch over bash heredoc!
    assert.ok(
        snapshot.includes(
            'dcp_prune args "--older-than 1 --tools patch --tool-arguments --skip-tool-outputs --reasoning"',
        ),
    )
    // Dynamic subset example for inactiveRows [1,2,3,4] skips inactiveRows[1] -> 1,3-4
    assert.ok(snapshot.includes("(e.g. --rows 1,3-4)"))
    // Live row numbers: keptRowExample = 1, activeExampleRow = 5
    assert.ok(snapshot.includes('"--rows 1 --tools shell ; --rows 5,tail --tools grep"'))
})

test("errored patch ranking weights only stubbable hunk savings and ignores non-shrinking header-heavy patches", async () => {
    const f = fixture(3)
    const headerHeavyPatch = [
        "*** Update File: src/path/one/very-long-filename.ts",
        "*** Update File: src/path/two/very-long-filename.ts",
        "*** Update File: src/path/three/very-long-filename.ts",
        "@@",
        "-a",
        "+b",
    ].join("\n")
    f.messages[1]!.parts = [
        { type: "step-start" },
        {
            type: "tool",
            id: "p_err_noop",
            callID: "c_err_noop",
            tool: "patch",
            state: {
                status: "error",
                input: { patchText: headerHeavyPatch },
                error: "hunk failed",
                time: { start: 10, end: 11 },
            },
        },
    ] as any
    f.messages[3]!.parts = [
        { type: "step-start" },
        {
            type: "tool",
            id: "p_err_bulky",
            callID: "c_err_bulky",
            tool: "apply_patch",
            state: {
                status: "error",
                input: {
                    patch:
                        "*** Update File: src/target.ts\n@@\n+" +
                        "errored_patch_line\n".repeat(80),
                },
                error: "hunk failed",
                time: { start: 20, end: 21 },
            },
        },
    ] as any
    await f.initialize()
    const dryRun = await f.pruneTool.execute(
        { args: "--older-than 1 --tools patch --dry-run" },
        f.toolCtx,
    )
    assert.match(dryRun, /^1 apply_patch \| 1 \| \d+$/m)
    assert.doesNotMatch(dryRun, /^\d+ patch \|/m)
})

test("1-row and 2-row listings bound --rows examples to existing rows and execute multi-clause examples without out-of-range errors", async () => {
    // 1-row listing (#1 [STALE] + 2-turn protected tail so tail has age >= 1 grep)
    {
        const f1 = fixture(3)
        f1.config.delegatedCompress.llmTopics = false
        f1.config.delegatedCompress.protectRecentTurns = 2
        f1.config.delegatedCompress.nudge.staleTurns = 2
        f1.messages[1]!.parts = [
            { type: "step-start" },
            {
                type: "tool",
                id: "p_r1_shell",
                callID: "c_r1_shell",
                tool: "bash",
                state: {
                    status: "completed",
                    input: { command: "echo r1" },
                    output: "row1_shell ".repeat(300),
                    time: { start: 10, end: 11 },
                },
            },
        ] as any
        f1.messages[3]!.parts = [
            { type: "step-start" },
            {
                type: "tool",
                id: "p_tail_grep",
                callID: "c_tail_grep",
                tool: "grep",
                state: {
                    status: "completed",
                    input: { pattern: "tail" },
                    output: "tail_grep ".repeat(300),
                    time: { start: 20, end: 21 },
                },
            },
        ] as any
        await f1.initialize()
        const opp1 = createDcpOpportunityTool({
            client: f1.client,
            stateStore: f1.stateStore,
            logger: f1.logger,
            config: f1.config,
            hostPermissions: f1.hostPermissions,
        })
        const snap1 = await opp1.execute({ args: "--local" }, f1.toolCtx)
        assert.equal(f1.state().delegatedCompressListing?.rows.length, 1)
        assert.ok(snap1.includes("(e.g. --rows 1)"))
        assert.ok(snap1.includes("e.g. --rows 1,tail)"))
        assert.ok(snap1.includes('"--rows 1 --tools shell ; --rows tail --tools grep"'))
        assert.doesNotMatch(snap1, /--rows [2-9]/)

        const match1 = snap1.match(/multi-clause selectors \(e\.g\. "([^"]+)"\)/)
        assert.ok(match1?.[1])
        const exec1 = await f1.pruneTool.execute({ args: match1[1] }, f1.toolCtx)
        assert.match(exec1, /Pruned 2 tool outputs/)
        assert.equal(f1.state().prune.tools.has("c_r1_shell"), true)
        assert.equal(f1.state().prune.tools.has("c_tail_grep"), true)

        // Also check inactiveRows.length === 0 with 1 listed [ACTIVE] row -> subsetRowsExample is still "1"
        f1.config.delegatedCompress.nudge.staleTurns = 99
        const snap1Active = await opp1.execute({ args: "--local" }, f1.toolCtx)
        assert.ok(snap1Active.includes("(e.g. --rows 1)"))
        assert.doesNotMatch(snap1Active, /--rows [2-9]/)
    }

    // 2-row listing (#1 [STALE], #2 [STALE], no [ACTIVE] rows + protected tail)
    {
        const f2 = fixture(3)
        f2.config.delegatedCompress.llmTopics = false
        f2.config.delegatedCompress.protectRecentTurns = 1
        f2.config.delegatedCompress.nudge.staleTurns = 1
        f2.messages[1]!.parts = [
            { type: "step-start" },
            {
                type: "tool",
                id: "p_2r_shell",
                callID: "c_2r_shell",
                tool: "bash",
                state: {
                    status: "completed",
                    input: { command: "echo row1" },
                    output: "row1_shell_payload ".repeat(300),
                    time: { start: 10, end: 11 },
                },
            },
        ] as any
        f2.messages[3]!.parts = [
            { type: "step-start" },
            {
                type: "tool",
                id: "p_2r_grep",
                callID: "c_2r_grep",
                tool: "grep",
                state: {
                    status: "completed",
                    input: { pattern: "row2" },
                    output: "row2_grep_payload ".repeat(300),
                    time: { start: 20, end: 21 },
                },
            },
        ] as any
        await f2.initialize()
        const opp2 = createDcpOpportunityTool({
            client: f2.client,
            stateStore: f2.stateStore,
            logger: f2.logger,
            config: f2.config,
            hostPermissions: f2.hostPermissions,
        })
        const snap2 = await opp2.execute({ args: "--local" }, f2.toolCtx)
        assert.equal(f2.state().delegatedCompressListing?.rows.length, 2)
        assert.ok(snap2.includes("(e.g. --rows 1)"))
        assert.ok(snap2.includes("e.g. --rows 2,tail)"))
        assert.ok(snap2.includes('"--rows 1 --tools shell ; --rows 2,tail --tools grep"'))
        assert.doesNotMatch(snap2, /--rows [3-9]/)

        const match2 = snap2.match(/multi-clause selectors \(e\.g\. "([^"]+)"\)/)
        assert.ok(match2?.[1])
        const exec2 = await f2.pruneTool.execute({ args: match2[1] }, f2.toolCtx)
        assert.match(exec2, /Pruned 2 tool outputs/)
        assert.equal(f2.state().prune.tools.has("c_2r_shell"), true)
        assert.equal(f2.state().prune.tools.has("c_2r_grep"), true)
    }
})

test("protectedFilePatterns excludes bulky write and patch arguments unless tool is explicitly configured in prune.nudge.tools", async () => {
    const f = fixture(3)
    f.config.delegatedCompress.llmTopics = false
    f.config.delegatedCompress.protectRecentTurns = 1
    f.config.protectedFilePatterns = ["src/protected/**"]

    // Turn 1 (Row #1): bulky write + bulky patch touching protected paths (short outputs)
    f.messages[1]!.parts = [
        { type: "step-start" },
        {
            type: "tool",
            id: "p_prot_write",
            callID: "c_prot_write",
            tool: "write",
            state: {
                status: "completed",
                input: {
                    filePath: "/workspace/src/protected/secret.ts",
                    content: "secret_line\n".repeat(250),
                },
                output: "ok",
                time: { start: 10, end: 11 },
            },
        },
        {
            type: "tool",
            id: "p_prot_patch",
            callID: "c_prot_patch",
            tool: "patch",
            state: {
                status: "completed",
                input: {
                    patchText:
                        "*** Begin Patch\n*** Update File: src/protected/plan.md\n@@\n+" +
                        "protected_patch_line\n".repeat(250) +
                        "*** End Patch",
                },
                output: "ok",
                time: { start: 11, end: 12 },
            },
        },
    ] as any

    // Turn 2 (Row #2): unprotected bulky peer_send (short output)
    f.messages[3]!.parts = [
        { type: "step-start" },
        {
            type: "tool",
            id: "p_unprot_peer",
            callID: "c_unprot_peer",
            tool: "peer_send",
            state: {
                status: "completed",
                input: {
                    peerID: "agy:1",
                    message: "peer handback detail ".repeat(180),
                },
                output: "ok",
                time: { start: 20, end: 21 },
            },
        },
    ] as any

    await f.initialize()
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })

    const wildcardSnap = await opportunity.execute({ args: "--local" }, f.toolCtx)
    assert.doesNotMatch(wildcardSnap, /\bwrite args\b|\bpatch args\b/)
    assert.doesNotMatch(wildcardSnap, /across[^.]*\b(?:write|patch)\b/)
    assert.match(wildcardSnap, /Bulky tool arguments \(--tool-arguments\): ~\d+ net tokens across peer_send ~\d+/)
    assert.ok(
        wildcardSnap.includes(
            'dcp_prune args "--older-than 1 --tools peer_send --tool-arguments --skip-tool-outputs --reasoning"',
        ),
    )

    // Explicitly opting write and patch into prune.nudge.tools bypasses protectedFilePatterns for bulky args too
    f.config.prune.nudge.tools = ["*", "write", "patch"]
    const explicitSnap = await opportunity.execute({ args: "--local" }, f.toolCtx)
    assert.match(explicitSnap, /write args ~\d+ \(1\)/)
    assert.match(explicitSnap, /patch args ~\d+ \(1\)/)
    assert.match(explicitSnap, /across[^.]*write ~\d+/)
    assert.match(explicitSnap, /across[^.]*patch ~\d+/)
})

test("mixed prune.nudge.tools ['*', 'skill'] includes ordinary unprotected tools alongside opted-in skill while still skipping other protected tools", async () => {
    const f = fixture(4)
    f.config.delegatedCompress.enabled = false
    f.config.commands.protectedTools = ["task", "skill", "todowrite", "todoread", "write", "edit"]
    f.config.prune.nudge.tools = ["*", "skill"]

    // Turn 1: older skill load (explicitly opted in) + todowrite (still protected)
    f.messages[1]!.parts = [
        { type: "step-start" },
        {
            type: "tool",
            id: "p_mix_skill",
            callID: "c_mix_skill",
            tool: "skill",
            state: {
                status: "completed",
                input: { name: "custom-skill" },
                output: "skill instructions ".repeat(400),
                time: { start: 10, end: 11 },
            },
        },
        {
            type: "tool",
            id: "p_mix_todo",
            callID: "c_mix_todo",
            tool: "todowrite",
            state: {
                status: "completed",
                input: { todos: [] },
                output: "todo state ".repeat(350),
                time: { start: 11, end: 12 },
            },
        },
    ] as any
    // Turn 2: ordinary unprotected grep
    f.messages[3]!.parts = [
        { type: "step-start" },
        {
            type: "tool",
            id: "p_mix_grep",
            callID: "c_mix_grep",
            tool: "grep",
            state: {
                status: "completed",
                input: { pattern: "needle" },
                output: "grep line ".repeat(450),
                time: { start: 20, end: 21 },
            },
        },
    ] as any
    // Turn 3: minimal text
    f.messages[5]!.parts = [{ type: "step-start" }, { type: "text", id: "t3", text: "done" }] as any

    await f.initialize()
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })

    const snap = await opportunity.execute({ args: "--local" }, f.toolCtx)
    assert.match(snap, /^grep \| 1 \| ~\d+$/m)
    assert.match(snap, /^skill \| 1 \| ~\d+$/m)
    assert.doesNotMatch(snap, /\btodowrite\b/)
    assert.match(snap, /dcp_prune args "--older-than 1 --tools (?:grep,skill|skill,grep) --reasoning"/)
})

test("breadcrumb lookup and skill inputs are excluded from bulky tool arguments while keeping outputs 100% prunable", async () => {
    for (const breadcrumbTool of ["read", "grep", "glob", "skill", "todoread"]) {
        assert.equal(isBreadcrumbInputTool(breadcrumbTool), true)
    }
    for (const breadcrumbTool of ["bash", "shell"]) {
        assert.equal(isBreadcrumbInputTool(breadcrumbTool), true)
    }
    for (const eligibleTool of [
        "write",
        "edit",
        "multiedit",
        "patch",
        "apply_patch",
        "peer_start",
        "peer_send",
        "task",
        "subagent",
        "todowrite",
    ]) {
        assert.equal(isBreadcrumbInputTool(eligibleTool), false)
    }

    const f = fixture(3)
    f.config.commands.protectedTools = []
    f.config.delegatedCompress.llmTopics = false
    f.config.delegatedCompress.protectRecentTurns = 1
    f.config.delegatedCompress.nudge.staleTurns = 1

    const bulkyInput = (label: string) => `${label}_breadcrumb_arg `.repeat(180)
    const bulkyOutput = (label: string) => `${label}_output_payload `.repeat(250)

    f.messages[1]!.parts = [
        { type: "step-start" },
        {
            type: "tool",
            id: "p_bc_read",
            callID: "c_bc_read",
            tool: "read",
            state: {
                status: "completed",
                input: { filePath: bulkyInput("read") },
                output: bulkyOutput("read"),
                time: { start: 10, end: 11 },
            },
        },
        {
            type: "tool",
            id: "p_bc_grep",
            callID: "c_bc_grep",
            tool: "grep",
            state: {
                status: "completed",
                input: { pattern: bulkyInput("grep") },
                output: bulkyOutput("grep"),
                time: { start: 12, end: 13 },
            },
        },
        {
            type: "tool",
            id: "p_bc_glob",
            callID: "c_bc_glob",
            tool: "glob",
            state: {
                status: "completed",
                input: { pattern: bulkyInput("glob") },
                output: bulkyOutput("glob"),
                time: { start: 14, end: 15 },
            },
        },
    ] as any
    f.messages[3]!.parts = [
        { type: "step-start" },
        {
            type: "tool",
            id: "p_bc_skill",
            callID: "c_bc_skill",
            tool: "skill",
            state: {
                status: "completed",
                input: { name: bulkyInput("skill") },
                output: bulkyOutput("skill"),
                time: { start: 20, end: 21 },
            },
        },
        {
            type: "tool",
            id: "p_bc_todoread",
            callID: "c_bc_todoread",
            tool: "todoread",
            state: {
                status: "completed",
                input: { filter: bulkyInput("todoread") },
                output: bulkyOutput("todoread"),
                time: { start: 22, end: 23 },
            },
        },
    ] as any
    f.messages[5]!.parts = [{ type: "step-start" }, { type: "text", id: "t_bc_3", text: "done" }] as any

    await f.initialize()
    const opportunity = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })

    const snap = await opportunity.execute({ args: "--local" }, f.toolCtx)
    assert.doesNotMatch(snap, /Bulky tool arguments \(--tool-arguments\)/)
    assert.doesNotMatch(snap, /\b(?:read|grep|glob|skill|todoread) args ~\d+/)
    assert.match(snap, /Prunable tool outputs: ~\d+ net tokens/)
    assert.match(snap, /\bread ~\d+ \(1\)/)
    assert.match(snap, /\bgrep ~\d+ \(1\)/)
    assert.match(snap, /\bglob ~\d+ \(1\)/)
    assert.match(snap, /\bskill ~\d+ \(1\)/)
    assert.match(snap, /\btodoread ~\d+ \(1\)/)

    // When outputs are tiny ("ok") and only breadcrumb inputs are large, argumentsOnly is never suggested
    const fArgsOnly = fixture(3)
    fArgsOnly.config.commands.protectedTools = []
    fArgsOnly.config.delegatedCompress.llmTopics = false
    fArgsOnly.config.delegatedCompress.protectRecentTurns = 1
    fArgsOnly.messages[1]!.parts = [
        { type: "step-start" },
        ...(["read", "grep", "glob", "skill", "todoread"] as const).map((toolName, idx) => ({
            type: "tool",
            id: `p_short_${toolName}`,
            callID: `c_short_${toolName}`,
            tool: toolName,
            state: {
                status: "completed",
                input: { query: bulkyInput(toolName) },
                output: "ok",
                time: { start: 10 + idx, end: 11 + idx },
            },
        })),
    ] as any
    fArgsOnly.messages[3]!.parts = [
        { type: "step-start" },
        { type: "text", id: "t_short_2", text: "mid" },
    ] as any
    fArgsOnly.messages[5]!.parts = [
        { type: "step-start" },
        { type: "text", id: "t_short_3", text: "tail" },
    ] as any
    await fArgsOnly.initialize()
    const oppShort = createDcpOpportunityTool({
        client: fArgsOnly.client,
        stateStore: fArgsOnly.stateStore,
        logger: fArgsOnly.logger,
        config: fArgsOnly.config,
        hostPermissions: fArgsOnly.hostPermissions,
    })
    const snapShort = await oppShort.execute({ args: "--local" }, fArgsOnly.toolCtx)
    assert.doesNotMatch(snapShort, /Bulky tool arguments/)
    assert.doesNotMatch(snapShort, /--tool-arguments --skip-tool-outputs/)
})

test("non-breadcrumb bulky tool arguments remain eligible across mutation, peer, subagent, and todowrite tools with explicitExtraGlobs parity", async () => {
    const big = "payload_line_for_bulky_arg ".repeat(120)
    const patchBody = `*** Update File: src/app.ts\n@@\n+${"added_line ".repeat(120)}`
    const batches: Array<Array<{ tool: string; input: Record<string, unknown> }>> = [
        [
            { tool: "write", input: { path: "src/a.ts", content: big } },
            { tool: "edit", input: { path: "src/b.ts", oldString: big, newString: "x" } },
            { tool: "multiedit", input: { filePath: "src/c.ts", edits: [{ oldString: big, newString: "y" }] } },
            { tool: "patch", input: { patchText: patchBody } },
        ],
        [
            { tool: "apply_patch", input: { patch: patchBody } },
            { tool: "peer_start", input: { peer: "p1", message: big } },
            { tool: "peer_send", input: { sessionID: "s1", message: big } },
        ],
        [
            { tool: "task", input: { prompt: big } },
            { tool: "subagent", input: { prompt: big } },
            { tool: "todowrite", input: { todos: [{ content: big, status: "pending" }] } },
        ],
    ]

    for (const group of batches) {
        const f = fixture(2)
        f.config.commands.protectedTools = []
        f.config.delegatedCompress.llmTopics = false
        f.config.delegatedCompress.protectRecentTurns = 1
        f.config.delegatedCompress.nudge.staleTurns = 1
        f.messages[1]!.parts = [
            { type: "step-start" },
            ...group.map((item, idx) => ({
                type: "tool",
                id: `p_el_${item.tool}`,
                callID: `c_el_${item.tool}`,
                tool: item.tool,
                state: {
                    status: "completed",
                    input: item.input,
                    output: "ok",
                    time: { start: idx * 2 + 1, end: idx * 2 + 2 },
                },
            })),
        ] as any
        f.messages[3]!.parts = [{ type: "step-start" }, { type: "text", id: "t_el_tail", text: "done" }] as any
        await f.initialize()
        const opp = createDcpOpportunityTool({
            client: f.client,
            stateStore: f.stateStore,
            logger: f.logger,
            config: f.config,
            hostPermissions: f.hostPermissions,
        })
        const snap = await opp.execute({ args: "--local" }, f.toolCtx)
        assert.match(snap, /Bulky tool arguments \(--tool-arguments\): ~\d+ net tokens/)
        for (const item of group) {
            assert.match(snap, new RegExp(`\\b${item.tool} args ~\\d+ \\(1\\)`))
            assert.match(snap, new RegExp(`\\b${item.tool} ~\\d+`))
        }
    }

    // Default protectedTools blocks task/subagent/todowrite bulky args, while explicit prune.nudge.tools overrides protection
    const fProtected = fixture(2)
    fProtected.config.commands.protectedTools = ["task", "todowrite"]
    fProtected.config.prune.nudge.tools = ["*"]
    fProtected.config.delegatedCompress.llmTopics = false
    fProtected.config.delegatedCompress.protectRecentTurns = 1
    fProtected.config.delegatedCompress.nudge.staleTurns = 1
    fProtected.messages[1]!.parts = [
        { type: "step-start" },
        {
            type: "tool",
            id: "p_prot_task",
            callID: "c_prot_task",
            tool: "task",
            state: { status: "completed", input: { prompt: big }, output: "ok", time: { start: 1, end: 2 } },
        },
        {
            type: "tool",
            id: "p_prot_subagent",
            callID: "c_prot_subagent",
            tool: "subagent",
            state: { status: "completed", input: { prompt: big }, output: "ok", time: { start: 3, end: 4 } },
        },
        {
            type: "tool",
            id: "p_prot_todo",
            callID: "c_prot_todo",
            tool: "todowrite",
            state: { status: "completed", input: { todos: [{ content: big, status: "pending" }] }, output: "ok", time: { start: 5, end: 6 } },
        },
    ] as any
    fProtected.messages[3]!.parts = [{ type: "step-start" }, { type: "text", id: "t_prot_tail", text: "done" }] as any
    await fProtected.initialize()
    const oppProtected = createDcpOpportunityTool({
        client: fProtected.client,
        stateStore: fProtected.stateStore,
        logger: fProtected.logger,
        config: fProtected.config,
        hostPermissions: fProtected.hostPermissions,
    })

    const snapBlocked = await oppProtected.execute({ args: "--local" }, fProtected.toolCtx)
    assert.doesNotMatch(snapBlocked, /Bulky tool arguments/)
    assert.doesNotMatch(snapBlocked, /\b(?:task|subagent|todowrite) args ~\d+/)

    fProtected.config.prune.nudge.tools = ["*", "task", "todowrite"]
    const snapOptedIn = await oppProtected.execute({ args: "--local" }, fProtected.toolCtx)
    assert.match(snapOptedIn, /Bulky tool arguments \(--tool-arguments\): ~\d+ net tokens/)
    assert.match(snapOptedIn, /\btask args ~\d+ \(1\)/)
    assert.match(snapOptedIn, /\bsubagent args ~\d+ \(1\)/)
    assert.match(snapOptedIn, /\btodowrite args ~\d+ \(1\)/)
})

test("dcp_compress hint emits valid --rows spec and bounded subset example when all listed rows are [ACTIVE]", async () => {
    // 2 listed [ACTIVE] rows -> --rows 1-2 with subset example --rows 1, executable directly
    {
        const f2 = fixture(3)
        f2.config.delegatedCompress.llmTopics = false
        f2.config.delegatedCompress.protectRecentTurns = 1
        f2.config.delegatedCompress.nudge.staleTurns = 99
        await f2.initialize()
        const opp2 = createDcpOpportunityTool({
            client: f2.client,
            stateStore: f2.stateStore,
            logger: f2.logger,
            config: f2.config,
            hostPermissions: f2.hostPermissions,
        })
        const snap2 = await opp2.execute({ args: "--local" }, f2.toolCtx)
        assert.equal(f2.state().delegatedCompressListing?.rows.length, 2)
        assert.match(snap2, /#1 \[ACTIVE · \d+t ago\]/)
        assert.match(snap2, /#2 \[ACTIVE · \d+t ago\]/)
        assert.ok(
            snap2.includes(
                'with dcp_compress --rows 1-2 --keep "<decisions, contracts, files, open risks>" --drop "<noise to omit>"',
            ),
        )
        assert.ok(snap2.includes("(e.g. --rows 1)"))
        assert.doesNotMatch(snap2, /with dcp_compress --keep/)
        assert.doesNotMatch(snap2, /--rows [3-9]/)

        const compressRes = await f2.compress.execute(
            {
                args: '--rows 1-2 --keep "decisions, contracts, files, open risks" --drop "noise to omit"',
            },
            f2.toolCtx,
        )
        assert.match(compressRes, /b1/)
    }

    // 3 listed [ACTIVE] rows -> --rows 1-3 with bounded subset example --rows 1,3
    {
        const f3 = fixture(4)
        f3.config.delegatedCompress.llmTopics = false
        f3.config.delegatedCompress.protectRecentTurns = 1
        f3.config.delegatedCompress.nudge.staleTurns = 99
        await f3.initialize()
        const opp3 = createDcpOpportunityTool({
            client: f3.client,
            stateStore: f3.stateStore,
            logger: f3.logger,
            config: f3.config,
            hostPermissions: f3.hostPermissions,
        })
        const snap3 = await opp3.execute({ args: "--local" }, f3.toolCtx)
        assert.equal(f3.state().delegatedCompressListing?.rows.length, 3)
        assert.ok(
            snap3.includes(
                'with dcp_compress --rows 1-3 --keep "<decisions, contracts, files, open risks>" --drop "<noise to omit>"',
            ),
        )
        assert.ok(snap3.includes("(e.g. --rows 1,3)"))
        assert.doesNotMatch(snap3, /with dcp_compress --keep/)
        assert.doesNotMatch(snap3, /--rows [4-9]/)
    }
})

test("standalone dcp_opportunity, --dry-run, topics, and auto-nudges never stub or target dcp_opportunity", async () => {
    const f = fixture(4)
    f.config.delegatedCompress.llmTopics = false
    const rawSnapshot = "DCP context opportunity (prompt: 40000 tokens):\n#1 [STALE] prior snapshot ".repeat(15)
    ;(f.messages[3]!.parts as any[]).push({
        type: "tool",
        id: "p_opp_standalone",
        callID: "c_opp_standalone",
        tool: "dcp_opportunity",
        state: {
            status: "completed",
            input: { args: "--local" },
            output: rawSnapshot,
            time: { start: 20, end: 21 },
        },
    })
    const state = (await f.initialize())!
    const opp = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })

    await opp.execute({ args: "--local" }, f.toolCtx)
    const dryPrune = await f.pruneTool.execute({ args: "--older-than 1 --tools * --dry-run" }, f.toolCtx)
    await f.compress.execute({ args: "topics" }, f.toolCtx)
    await f.compress.execute({ args: '--rows 1 --keep "preserve" --dry-run' }, f.toolCtx)

    assert.doesNotMatch(dryPrune, /dcp_opportunity/)
    assert.equal(state.prune.tools.size, 0)

    const outbound = structuredClone(f.messages)
    const prunedIds = prune(state, f.logger, f.config, outbound)
    assert.deepEqual(prunedIds, [])
    const oppPart = (outbound[3]!.parts as any[]).find((p) => p.callID === "c_opp_standalone")
    assert.equal(oppPart.state.output, rawSnapshot)
    assert.deepEqual(oppPart.state.input, { args: "--local" })

    // Auto-nudge hook skips attaching reminders to dcp_opportunity outputs
    const afterHook = createToolExecuteAfterHandler(
        f.client,
        f.stateStore,
        f.logger,
        f.config,
        f.hostPermissions,
        "/workspace",
    )
    const hookOutput = { output: "fresh opportunity snapshot" }
    await afterHook(
        { tool: "dcp_opportunity", sessionID: f.id, callID: "c_opp_hook" } as any,
        hookOutput as any,
    )
    assert.equal(hookOutput.output, "fresh opportunity snapshot")
})

test("dcp_prune commits stub strictly earlier dcp_opportunity snapshots across output, argument, peer_message, and reasoning commits without inflating batches", async () => {
    // 1. Tool-output commit: marks prior dcp_opportunity in state.prune.tools & notifiedToolIds without inflating batch count
    {
        const f = fixture(5)
        const priorOut = "superseded snapshot payload ".repeat(60)
        ;(f.messages[3]!.parts as any[]).push({
            type: "tool",
            id: "p_opp_prior",
            callID: "c_opp_prior",
            tool: "dcp_opportunity",
            state: {
                status: "completed",
                input: { args: "--local" },
                output: priorOut,
                time: { start: 20, end: 21 },
            },
        })
        const state = (await f.initialize())!
        const res = await f.pruneTool.execute({ args: "--older-than 3 --tools read" }, f.toolCtx)
        assert.match(res, /^Pruned 1 tool outputs and 0 reasoning parts;/)
        assert.equal(state.prune.batches.length, 1)
        assert.deepEqual(state.prune.batches[0]!.toolIds, ["c1"])
        assert.equal(state.prune.tools.has("c_opp_prior"), true)
        assert.equal(state.prune.notifiedToolIds.has("c_opp_prior"), true)
        assert.equal(state.prune.netToolIds.has("c_opp_prior"), true)
        assert.equal(analyzeContextTokens(state, f.messages).hasLegacyEstimates, false)

        const outbound = structuredClone(f.messages)
        const firstPass = prune(state, f.logger, f.config, outbound)
        assert.ok(firstPass.includes("c1"))
        assert.ok(firstPass.includes("c_opp_prior"))
        const stubbedOpp = (outbound[3]!.parts as any[]).find((p) => p.callID === "c_opp_prior")
        assert.equal(stubbedOpp.state.output, PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT)
        assert.deepEqual(stubbedOpp.state.input, { args: "--local" })

        // Second pass is idempotent on already-stubbed dcp_opportunity output
        assert.deepEqual(pruneToolPayloads(state, outbound, f.config), [])
    }

    // 2. Argument-only commit stubs prior dcp_opportunity
    {
        const f = fixture(4)
        ;(f.messages[1]!.parts as any[]).push({
            type: "tool",
            id: "p_opp_arg",
            callID: "c_opp_arg",
            tool: "dcp_opportunity",
            state: {
                status: "completed",
                input: {},
                output: "old opportunity text ".repeat(40),
                time: { start: 10, end: 11 },
            },
        })
        ;(f.messages[3]!.parts as any[]).push({
            type: "tool",
            id: "p_peer_arg",
            callID: "c_peer_arg",
            tool: "peer_send",
            state: {
                status: "completed",
                input: { sessionID: "peer_1", message: "peer brief ".repeat(80) },
                output: "ok",
                time: { start: 20, end: 21 },
            },
        })
        const state = (await f.initialize())!
        await f.pruneTool.execute(
            { args: "--older-than 1 --tool-arguments --skip-tool-outputs --tools peer_send" },
            f.toolCtx,
        )
        assert.equal(state.prune.tools.has("c_opp_arg"), true)
        assert.equal(state.prune.notifiedToolIds.has("c_opp_arg"), true)
        assert.deepEqual(state.prune.batches[0]!.toolIds, [])
        assert.deepEqual(state.prune.batches[0]!.argumentToolIds, ["c_peer_arg"])
    }

    // 3. Peer-message commit stubs prior dcp_opportunity
    {
        const f = fixture(4)
        ;(f.messages[1]!.parts as any[]).push({
            type: "tool",
            id: "p_opp_pm",
            callID: "c_opp_pm",
            tool: "dcp_opportunity",
            state: {
                status: "completed",
                input: {},
                output: "old opportunity before peer message ".repeat(30),
                time: { start: 10, end: 11 },
            },
        })
        f.messages[2]!.parts = [
            {
                type: "text",
                id: "peer_env_1",
                text: `[Dedicated pair p1; peer agy:1 (B/peer) -> Build]\n${"inbound peer report ".repeat(80)}`,
            },
        ] as any
        const state = (await f.initialize())!
        await f.pruneTool.execute({ args: "--older-than 1 --tools peer_message" }, f.toolCtx)
        assert.equal(state.prune.tools.has("peer_env_1"), true)
        assert.equal(state.prune.tools.has("c_opp_pm"), true)
        assert.deepEqual(state.prune.batches[0]!.toolIds, ["peer_env_1"])
    }

    // 4. Reasoning-only commit stubs prior dcp_opportunity
    {
        const f = fixture(4)
        ;(f.messages[1]!.parts as any[]).push({
            type: "tool",
            id: "p_opp_reason",
            callID: "c_opp_reason",
            tool: "dcp_opportunity",
            state: {
                status: "completed",
                input: {},
                output: "old opportunity before reasoning prune ".repeat(30),
                time: { start: 10, end: 11 },
            },
        })
        const state = (await f.initialize())!
        const res = await f.pruneTool.execute(
            { args: "--older-than 2 --reasoning --skip-tool-outputs" },
            f.toolCtx,
        )
        assert.match(res, /^Pruned 0 tool outputs and 2 reasoning parts;/)
        assert.equal(state.prune.batches.length, 1)
        assert.deepEqual(state.prune.batches[0]?.toolIds, [])
        assert.equal(state.prune.batches[0]?.reasoningCount, 2)
        assert.equal(state.prune.tools.has("c_opp_reason"), true)
        assert.equal(state.prune.notifiedToolIds.has("c_opp_reason"), true)
    }
})

test("slash /dcp prune stubs all completed dcp_opportunity snapshots in history while never pruning dcp_prune or dcp_compress", async () => {
    const f = fixture(4)
    ;(f.messages[1]!.parts as any[]).push({
        type: "tool",
        id: "p_slash_opp_1",
        callID: "c_slash_opp_1",
        tool: "dcp_opportunity",
        state: {
            status: "completed",
            input: { args: "--local" },
            output: "first snapshot ".repeat(50),
            time: { start: 10, end: 11 },
        },
    })
    ;(f.messages[7]!.parts as any[]).push(
        {
            type: "tool",
            id: "p_slash_opp_latest",
            callID: "c_slash_opp_latest",
            tool: "dcp_opportunity",
            state: {
                status: "completed",
                input: {},
                output: "latest snapshot ".repeat(50),
                time: { start: 40, end: 41 },
            },
        },
        {
            type: "tool",
            id: "p_self_prune",
            callID: "c_self_prune",
            tool: "dcp_prune",
            state: {
                status: "completed",
                input: { args: "all" },
                output: "Pruned 1 tool outputs",
                time: { start: 42, end: 43 },
            },
        },
        {
            type: "tool",
            id: "p_self_compress",
            callID: "c_self_compress",
            tool: "dcp_compress",
            state: {
                status: "completed",
                input: { args: "--rows 1 --keep k" },
                output: "Compressed row #1 -> b1",
                time: { start: 44, end: 45 },
            },
        },
    )
    const state = (await f.initialize())!
    await handlePruneCommand({
        client: f.client,
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["--older-than", "2", "--tools", "read"],
        workingDirectory: "/workspace",
    })

    assert.equal(state.prune.batches.length, 1)
    assert.deepEqual(state.prune.batches[0]!.toolIds, ["c1"])
    assert.equal(state.prune.tools.has("c_slash_opp_1"), true)
    assert.equal(state.prune.tools.has("c_slash_opp_latest"), true)
    assert.equal(state.prune.notifiedToolIds.has("c_slash_opp_1"), true)
    assert.equal(state.prune.notifiedToolIds.has("c_slash_opp_latest"), true)

    // Even if dcp_prune / dcp_compress callIDs were placed in state.prune.tools, they are never mutated
    state.prune.tools.set("c_self_prune", 10)
    state.prune.tools.set("c_self_compress", 10)
    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)

    const opp1 = (outbound[1]!.parts as any[]).find((p) => p.callID === "c_slash_opp_1")
    const oppLatest = (outbound[7]!.parts as any[]).find((p) => p.callID === "c_slash_opp_latest")
    const selfPrune = (outbound[7]!.parts as any[]).find((p) => p.callID === "c_self_prune")
    const selfCompress = (outbound[7]!.parts as any[]).find((p) => p.callID === "c_self_compress")
    assert.equal(opp1.state.output, PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT)
    assert.equal(oppLatest.state.output, PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT)
    assert.equal(selfPrune.state.output, "Pruned 1 tool outputs")
    assert.equal(selfCompress.state.output, "Compressed row #1 -> b1")
})

test("parallel same-message dcp_opportunity is preserved while strictly earlier dcp_opportunity is stubbed on both dcp_prune and dcp_compress commits", async () => {
    // Case A: parallel dcp_opportunity + dcp_prune in assistant message a5
    {
        const f = fixture(5)
        const priorSnapshot = "turn 2 opportunity snapshot ".repeat(50)
        const sameTurnSnapshot = "same turn parallel opportunity snapshot ".repeat(50)
        ;(f.messages[3]!.parts as any[]).push({
            type: "tool",
            id: "p_opp_t2",
            callID: "c_opp_t2",
            tool: "dcp_opportunity",
            state: {
                status: "completed",
                input: { args: "--local" },
                output: priorSnapshot,
                time: { start: 20, end: 21 },
            },
        })
        ;(f.messages[9]!.parts as any[]).push({
            type: "tool",
            id: "p_opp_a5_parallel",
            callID: "c_opp_a5_parallel",
            tool: "dcp_opportunity",
            state: {
                status: "completed",
                input: { args: "--local" },
                output: sameTurnSnapshot,
                time: { start: 50, end: 51 },
            },
        })
        const state = (await f.initialize())!
        await f.pruneTool.execute({ args: "--older-than 3 --tools read" }, f.toolCtx)

        assert.equal(state.prune.tools.has("c_opp_t2"), true)
        assert.equal(state.prune.tools.has("c_opp_a5_parallel"), false)

        const outbound = structuredClone(f.messages)
        prune(state, f.logger, f.config, outbound)
        const t2Part = (outbound[3]!.parts as any[]).find((p) => p.callID === "c_opp_t2")
        const a5Part = (outbound[9]!.parts as any[]).find((p) => p.callID === "c_opp_a5_parallel")
        assert.equal(t2Part.state.output, PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT)
        assert.equal(a5Part.state.output, sameTurnSnapshot)
    }

    // Case B: parallel dcp_opportunity + dcp_compress in assistant message a5 (with prior uncompressed tail dcp_opportunity in a4)
    {
        const f = fixture(5)
        f.config.delegatedCompress.protectRecentTurns = 2
        const priorTailSnapshot = "turn 4 uncompressed tail snapshot ".repeat(50)
        const sameTurnCompressSnapshot = "turn 5 parallel opportunity with compress ".repeat(50)
        ;(f.messages[7]!.parts as any[]).push({
            type: "tool",
            id: "p_opp_t4",
            callID: "c_opp_t4",
            tool: "dcp_opportunity",
            state: {
                status: "completed",
                input: { args: "--local" },
                output: priorTailSnapshot,
                time: { start: 40, end: 41 },
            },
        })
        ;(f.messages[9]!.parts as any[]).push({
            type: "tool",
            id: "p_opp_a5_compress",
            callID: "c_opp_a5_compress",
            tool: "dcp_opportunity",
            state: {
                status: "completed",
                input: { args: "--local" },
                output: sameTurnCompressSnapshot,
                time: { start: 50, end: 51 },
            },
        })
        const state = (await f.initialize())!
        const compressOut = await f.compress.execute(
            { args: '--older-than 2 --keep "preserve decisions"' },
            f.toolCtx,
        )
        assert.match(compressOut, /b1/)
        assert.equal(state.prune.tools.has("c_opp_t4"), true)
        assert.equal(state.prune.notifiedToolIds.has("c_opp_t4"), true)
        assert.equal(state.prune.tools.has("c_opp_a5_compress"), false)

        const outbound = structuredClone(f.messages)
        prune(state, f.logger, f.config, outbound)
        const outMsgA4 = outbound.find((m) => m.info.id === "a4")!
        const outMsgA5 = outbound.find((m) => m.info.id === "a5")!
        const t4Part = (outMsgA4.parts as any[]).find((p) => p.callID === "c_opp_t4")
        const a5Part = (outMsgA5.parts as any[]).find((p) => p.callID === "c_opp_a5_compress")
        assert.equal(t4Part.state.output, PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT)
        assert.deepEqual(t4Part.state.input, { args: "--local" })
        assert.equal(a5Part.state.output, sameTurnCompressSnapshot)
        assert.equal(isPartMutatedOrCompacted(t4Part), true)
        assert.equal(isPartMutatedOrCompacted(a5Part), false)
    }
})

test("parallel dcp_prune skips marking superseded dcp_opportunity inside in-flight dcp_compress rows while stubbing outside rows immediately", async () => {
    const insideSnapshot = "row1 opportunity snapshot before compression ".repeat(80)
    const outsideSnapshot = "row3 opportunity snapshot outside compression ".repeat(80)

    const setupMessages = (f: ReturnType<typeof fixture>) => {
        f.config.delegatedCompress.llmTopics = false
        f.config.delegatedCompress.protectRecentTurns = 1
        ;(f.messages[1]!.parts as any[]).push({
            type: "tool",
            id: "p_opp_in_row1",
            callID: "c_opp_in_row1",
            tool: "dcp_opportunity",
            state: {
                status: "completed",
                input: { args: "--local" },
                output: insideSnapshot,
                time: { start: 12, end: 13 },
            },
        })
        ;(f.messages[5]!.parts as any[]).push({
            type: "tool",
            id: "p_opp_out_row3",
            callID: "c_opp_out_row3",
            tool: "dcp_opportunity",
            state: {
                status: "completed",
                input: { args: "--local" },
                output: outsideSnapshot,
                time: { start: 32, end: 33 },
            },
        })
    }

    // Measure standalone row #1 compressedTokens baseline without parallel dcp_prune
    const fBaseline = fixture(5)
    setupMessages(fBaseline)
    const baselineState = (await fBaseline.initialize())!
    const baselineOpp = createDcpOpportunityTool({
        client: fBaseline.client,
        stateStore: fBaseline.stateStore,
        logger: fBaseline.logger,
        config: fBaseline.config,
        hostPermissions: fBaseline.hostPermissions,
    })
    await baselineOpp.execute({ args: "--local" }, fBaseline.toolCtx)
    await fBaseline.compress.execute({ args: '--rows 1 --keep "preserve row 1"' }, fBaseline.toolCtx)
    const expectedRow1CompressedTokens =
        baselineState.prune.messages.blocksById.get(1)!.compressedTokens

    // Now run dcp_compress --rows 1 in parallel with dcp_prune --rows 2 --tools read
    const f = fixture(5)
    setupMessages(f)
    const state = (await f.initialize())!
    const opp = createDcpOpportunityTool({
        client: f.client,
        stateStore: f.stateStore,
        logger: f.logger,
        config: f.config,
        hostPermissions: f.hostPermissions,
    })
    await opp.execute({ args: "--local" }, f.toolCtx)

    const summaryStarted = deferred()
    const releaseSummary = deferred()
    f.setHandler(async () => {
        summaryStarted.resolve()
        await releaseSummary.promise
        return "Summary: preserved decisions and files."
    })

    const compressTask = f.compress.execute(
        { args: '--rows 1 --keep "preserve row 1"' },
        f.toolCtx,
    )
    await summaryStarted.promise
    assert.equal(state.inFlightCompress?.messageIds.has("a1"), true)

    const pruneRes = await f.pruneTool.execute(
        { args: "--rows 2 --tools bash" },
        f.toolCtx,
    )
    assert.match(pruneRes, /^Pruned 1 tool outputs/)

    // While dcp_compress is still in flight: outside row 3 is marked immediately; inside row 1 is untouched
    assert.equal(state.prune.tools.has("c_opp_out_row3"), true)
    assert.equal(state.prune.tools.has("c_opp_in_row1"), false)

    releaseSummary.resolve()
    const compressRes = await compressTask
    assert.match(compressRes, /b1/)

    // Row 1 compressedTokens was NOT shrunk by parallel dcp_prune, row 1 is absorbed by b1 without double-counting, and row 3 is stubbed
    assert.equal(
        state.prune.messages.blocksById.get(1)!.compressedTokens,
        expectedRow1CompressedTokens,
    )
    assert.equal(state.prune.tools.has("c_opp_in_row1"), false)
    assert.equal(state.prune.tools.has("c_opp_out_row3"), true)

    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)
    assert.equal(outbound.some((m) => m.info.id === "a1"), false)
    const outMsgA3 = outbound.find((m) => m.info.id === "a3")!
    const row3Opp = (outMsgA3.parts as any[]).find((p) => p.callID === "c_opp_out_row3")
    assert.equal(row3Opp.state.output, PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT)
})
