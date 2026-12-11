import assert from "node:assert/strict"
import test from "node:test"
import type { ToolPart } from "@opencode-ai/sdk/v2"
import {
    canonicalizeToolName,
    getFilePathsFromParameters,
    isFilePathProtected,
    isPeerDispatchToolName,
    isToolNameProtected,
} from "../lib/protected-patterns"
import {
    applyToolPruneEffects,
    estimateToolPruneDelta,
    formatPrunedPeerMessageArg,
    isPrunedPeerMessageArg,
    PEER_MESSAGE_ARG_MIN_PRUNE_CHARS,
    PEER_ROUTING_INPUT_KEYS,
    PRUNED_PEER_MESSAGE_ARG_RE,
    PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
    PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "../lib/messages/tool-pruning"
import { isPeerMessageEnvelopePart } from "../lib/messages/query"
import { prune } from "../lib/messages/prune"
import {
    resolvePruneCandidates,
    handlePruneCommand,
    handleUnpruneCommand,
} from "../lib/commands/prune"
import { countTokens, extractToolContent, isPartMutatedOrCompacted } from "../lib/token-utils"
import { syncToolCache } from "../lib/state/tool-cache"
import { createAgentPruneTool } from "../lib/agent-prune"
import { SessionStateStore } from "../lib/state"
import { setupDcpServer } from "../src/server"
import { analyzeContextTokens } from "../lib/commands/context"
import {
    addTool,
    buildPruneConfig,
    buildState,
    fakeClient,
    testLogger,
} from "./prune-helpers"
import type { WithParts } from "../lib/state"

const none = {
    defaultPruned: false,
    argumentsPruned: false,
    explicitDefault: false,
    explicitArguments: false,
}

const aliases = [
    ["peer_start", "mcp_opencode-peer_peer_start"],
    ["peer_send", "mcp_opencode-peer_peer_send"],
] as const

function peerPart(
    tool: string,
    input: Record<string, unknown>,
    status: "completed" | "error" = "completed",
): ToolPart {
    return {
        id: `part-${tool}`,
        sessionID: "ses_peer_test",
        messageID: "msg_peer_test",
        type: "tool",
        callID: `call-${tool}`,
        tool,
        state: (status === "completed"
            ? { status, input, output: "peer result", title: "peer", metadata: {}, time: { start: 1 } }
            : { status, input, error: "peer failed", metadata: {}, time: { start: 1 } }) as any,
    }
}

function routingInput(message: string): Record<string, unknown> {
    return {
        sessionID: "ses_target",
        peer: "reviewer",
        peerID: "peer_1",
        ownerID: "owner_1",
        title: "review change",
        task: "Review the patch",
        backend: "claude-code",
        model: "claude-sonnet-4",
        variant: "thinking",
        agent: "reviewer",
        duration: 300,
        report: "findings.md",
        message,
        mcpServers: "should be removed",
        plugins: "should also be removed",
    }
}

function readHistory(sessionID: string, paths: string[]): WithParts[] {
    const calls = paths.map((path, index) => {
        const part = peerPart("read", { path })
        part.id = `part-read-${index}`
        part.callID = `read-call-${index}`
        part.sessionID = sessionID
        part.messageID = "msg_read"
        ;(part.state as any).output = "File contents and useful findings. ".repeat(80)
        return part
    })
    return [
        {
            info: {
                id: "msg_user_1",
                sessionID,
                role: "user",
                time: { created: 1 },
            },
            parts: [{ type: "text", id: "text-1", text: "Start" }],
        } as unknown as WithParts,
        {
            info: {
                id: "msg_read",
                sessionID,
                role: "assistant",
                time: { created: 2 },
            },
            parts: [{ type: "step-start" }, ...calls],
        } as unknown as WithParts,
        {
            info: {
                id: "msg_user_2",
                sessionID,
                role: "user",
                time: { created: 3 },
            },
            parts: [{ type: "text", id: "text-2", text: "Next" }],
        } as unknown as WithParts,
        {
            info: {
                id: "msg_assistant_2",
                sessionID,
                role: "assistant",
                time: { created: 4 },
            },
            parts: [{ type: "step-start" }],
        } as unknown as WithParts,
    ]
}

function tokenDelta(before: ToolPart, after: ToolPart): number {
    return countTokens(extractToolContent(before).join(" ")) -
        countTokens(extractToolContent(after).join(" "))
}

for (const [canonical, mcpName] of aliases) {
    test(`${canonical} alias group protects and canonicalizes its MCP tool`, () => {
        assert.equal(canonicalizeToolName(mcpName), canonical)
        assert.equal(isToolNameProtected(canonical, [mcpName]), true)
        assert.equal(isToolNameProtected(mcpName, [canonical]), true)
        assert.equal(isPeerDispatchToolName(canonical), true)
        assert.equal(isPeerDispatchToolName(mcpName), true)
    })
}

test("peer argument pruning retains all routing keys and strips other fields across tool aliases", () => {
    assert.deepEqual(PEER_ROUTING_INPUT_KEYS, [
        "sessionID",
        "peer",
        "peerID",
        "ownerID",
        "title",
        "task",
        "backend",
        "model",
        "variant",
        "agent",
        "duration",
        "report",
    ])
    for (const tool of aliases.flat()) {
        const source = peerPart(tool, routingInput("x".repeat(161)))
        const outbound = structuredClone(source)
        applyToolPruneEffects(outbound, {
            ...none,
            argumentsPruned: true,
            explicitArguments: true,
        })
        assert.deepEqual(outbound.state.input, {
            ...Object.fromEntries(
                PEER_ROUTING_INPUT_KEYS.map((key) => [key, routingInput("")[key]]),
            ),
            message: "[pruned peer message: 161 chars]",
        })
        assert.notEqual(outbound.state.input, source.state.input)
        assert.deepEqual(source.state.input, routingInput("x".repeat(161)))
    }
})

test("peer_start, peer_send and MCP aliases are selected by --tools and all-style explicit globs", () => {
    const state = buildState(200)
    const tools = aliases.flat()
    const messages = tools.map((tool, index) => {
        const id = `peer-call-${index}`
        addTool(state, id, tool, { turn: 1, parameters: routingInput("x".repeat(161)) })
        return {
            info: {
                id: `msg-${id}`,
                sessionID: state.sessionId!,
                role: "assistant",
                time: { created: 1 },
            },
            parts: [{ ...peerPart(tool, routingInput("x".repeat(161))), callID: id }],
        } as unknown as WithParts
    })
    const config = buildPruneConfig()
    const selected = resolvePruneCandidates(state, config, messages, {
        olderThan: 1,
        toolGlobs: ["peer_start", "peer_send"],
        toolArguments: true,
    })
    assert.deepEqual(selected.candidates.map((candidate) => candidate.id).sort(), [
        "peer-call-0",
        "peer-call-1",
        "peer-call-2",
        "peer-call-3",
    ])
    assert.deepEqual(
        resolvePruneCandidates(state, config, messages, {
            olderThan: 1,
            toolGlobs: ["*"],
            toolArguments: true,
        }).candidates.map((candidate) => candidate.id).sort(),
        selected.candidates.map((candidate) => candidate.id).sort(),
    )
})

test("peer message stubbing has a strict 160-character boundary and stable placeholders", () => {
    for (const [length, expected] of [
        [160, "x".repeat(160)],
        [161, "[pruned peer message: 161 chars]"],
        [2400, "[pruned peer message: 2400 chars]"],
    ] as const) {
        const outbound = structuredClone(peerPart("peer_send", { message: "x".repeat(length) }))
        applyToolPruneEffects(outbound, {
            ...none,
            argumentsPruned: true,
            explicitArguments: true,
        })
        assert.deepEqual(outbound.state.input, { message: expected })
    }
    assert.equal(PEER_MESSAGE_ARG_MIN_PRUNE_CHARS, 160)
    assert.equal(formatPrunedPeerMessageArg(2400), "[pruned peer message: 2400 chars]")
    assert.equal(PRUNED_PEER_MESSAGE_ARG_RE.test("[pruned peer message: 2400 chars]"), true)
    assert.equal(isPrunedPeerMessageArg("[pruned peer message: 2400 chars]"), true)
    assert.equal(isPrunedPeerMessageArg("[pruned peer message: 2400 chars] trailing"), false)
})

test("skip-output argument-only estimation reports no change for a short routed peer message", () => {
    const source = peerPart("peer_start", {
        sessionID: "ses_target",
        peer: "reviewer",
        message: "x".repeat(160),
    })
    const delta = estimateToolPruneDelta(source, none, {
        ...none,
        argumentsPruned: true,
        explicitArguments: true,
    })
    assert.deepEqual(delta, {
        defaultTokens: 0,
        argumentTokens: 0,
        totalTokens: 0,
        defaultChanged: false,
        argumentsChanged: false,
    })
})

test("errored peer default scrub preserves routing, copies input, and upgrades without re-stubbing", () => {
    const input = routingInput("x".repeat(2400))
    const source = peerPart("peer_start", input, "error")
    const originalInput = source.state.input
    const defaultEffects = { ...none, defaultPruned: true }
    const scrubbed = structuredClone(source)
    applyToolPruneEffects(scrubbed, defaultEffects)
    assert.notEqual(scrubbed.state.input, originalInput)
    assert.deepEqual(source.state.input, input)
    assert.deepEqual(scrubbed.state.input, {
        ...Object.fromEntries(
            PEER_ROUTING_INPUT_KEYS.map((key) => [key, input[key]]),
        ),
        message: "[pruned peer message: 2400 chars]",
        mcpServers: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
        plugins: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
    })

    const upgrade = estimateToolPruneDelta(source, defaultEffects, {
        ...defaultEffects,
        argumentsPruned: true,
        explicitArguments: true,
    })
    const expected = tokenDelta(
        scrubbed,
        {
            ...scrubbed,
            state: {
                ...scrubbed.state,
                input: {
                    ...Object.fromEntries(
                        PEER_ROUTING_INPUT_KEYS.map((key) => [key, input[key]]),
                    ),
                    message: "[pruned peer message: 2400 chars]",
                },
            },
        },
    )
    assert.equal(upgrade.defaultTokens, 0)
    assert.equal(upgrade.argumentTokens, expected)
    assert.equal(
        estimateToolPruneDelta(source, defaultEffects, {
            ...defaultEffects,
            argumentsPruned: true,
            explicitArguments: true,
        }).defaultTokens,
        0,
    )
})

test("completed peer defaults remove output while retaining input", () => {
    const outbound = structuredClone(peerPart("peer_send", routingInput("payload")))
    applyToolPruneEffects(outbound, { ...none, defaultPruned: true })
    assert.equal((outbound.state as any).output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual(outbound.state.input, routingInput("payload"))
})

test("context attribution counts retained peer routing input but excludes a lone pruned message stub", () => {
    const state = buildState(10)
    const routing = {
        sessionID: "ses_route",
        peer: "reviewer",
        task: "Review this patch",
    }
    const routed = peerPart("peer_send", {
        ...routing,
        message: "large peer payload ".repeat(100),
        plugins: "discarded plugin settings",
    })
    routed.callID = "call-routed"
    state.prune.tools.set(routed.callID, 300)
    state.prune.toolArguments.set(routed.callID, 200)
    const routedMessage = {
        info: {
            id: "msg-routed",
            sessionID: state.sessionId!,
            role: "assistant",
            time: { created: 1 },
        },
        parts: [routed],
    } as unknown as WithParts
    const routedBreakdown = analyzeContextTokens(state, [routedMessage])
    const routedSummary = routedBreakdown.topTools.find((tool) => tool.tool === "peer_send")
    assert.equal(routedBreakdown.toolsInContextCount, 1)
    assert.equal(routedSummary?.inputTokens, countTokens(JSON.stringify(routing)))
    assert.equal(routedSummary?.outputTokens, 0)

    const messageOnlyState = buildState(10)
    const messageOnly = peerPart("peer_send", { message: "x".repeat(240) })
    messageOnly.callID = "call-message-only"
    messageOnlyState.prune.tools.set(messageOnly.callID, 100)
    messageOnlyState.prune.toolArguments.set(messageOnly.callID, 50)
    const messageOnlyBreakdown = analyzeContextTokens(messageOnlyState, [
        {
            info: {
                id: "msg-message-only",
                sessionID: messageOnlyState.sessionId!,
                role: "assistant",
                time: { created: 1 },
            },
            parts: [messageOnly],
        } as unknown as WithParts,
    ])
    assert.equal(messageOnlyBreakdown.toolsInContextCount, 0)
    assert.equal(
        messageOnlyBreakdown.topTools.some((tool) => tool.tool === "peer_send"),
        false,
    )
})

test("peer argument estimates equal the exact retained-routing and stubbed-payload token delta", () => {
    const source = peerPart("mcp_opencode-peer_peer_send", routingInput("p".repeat(2400)))
    const outbound = structuredClone(source)
    const target = { ...none, argumentsPruned: true, explicitArguments: true }
    applyToolPruneEffects(outbound, target)
    const delta = estimateToolPruneDelta(source, none, target)
    assert.equal(delta.totalTokens, tokenDelta(source, outbound))
    assert.equal(delta.defaultTokens, 0)
    assert.equal(delta.argumentsChanged, true)
})

test("/dcp prune applies exact peer argument savings and /dcp unprune restores the original payload", async () => {
    const state = buildState(200)
    const config = buildPruneConfig()
    const input = routingInput("message payload ".repeat(200))
    const original = peerPart("peer_start", input)
    original.callID = "call-peer"
    addTool(state, "call-peer", "peer_start", { turn: 1, parameters: input })
    const messages = [
        {
            info: {
                id: "msg-peer",
                sessionID: state.sessionId!,
                role: "assistant",
                time: { created: 1 },
            },
            parts: [original],
        },
    ] as WithParts[]
    const expected = estimateToolPruneDelta(original, none, {
        ...none,
        defaultPruned: true,
        argumentsPruned: true,
        explicitDefault: true,
        explicitArguments: true,
    })
    const sent: string[] = []
    const ctx = {
        client: fakeClient(sent),
        state,
        config,
        logger: testLogger(),
        sessionId: state.sessionId!,
        messages,
        args: ["--older-than", "1", "--tools", "peer_start,peer_send", "--tool-arguments"],
        workingDirectory: "/tmp",
    }
    await handlePruneCommand(ctx)
    assert.equal(state.prune.tools.has("call-peer"), true)
    assert.equal(state.prune.toolArguments.has("call-peer"), true)
    assert.equal(state.prune.batches[0].estTokens, expected.totalTokens)

    const outbound = structuredClone(messages)
    prune(state, testLogger(), config, outbound)
    assert.deepEqual((outbound[0].parts[0] as ToolPart).state.input, {
        ...Object.fromEntries(PEER_ROUTING_INPUT_KEYS.map((key) => [key, input[key]])),
        message: `[pruned peer message: ${String(input.message).length} chars]`,
    })
    assert.equal(state.stats.totalPruneTokens, expected.totalTokens)

    await handleUnpruneCommand({ ...ctx, args: ["--all"] })
    assert.equal(state.prune.tools.has("call-peer"), false)
    assert.equal(state.prune.toolArguments.has("call-peer"), false)
    const restored = structuredClone(messages)
    prune(state, testLogger(), config, restored)
    assert.deepEqual((restored[0].parts[0] as ToolPart).state.input, input)
    assert.equal(state.stats.totalPruneTokens, 0)
})

test("dcp_prune selection and context pruning round-trip peer message arguments exactly", async () => {
    const config = buildPruneConfig()
    config.prune.enabled = true
    const logger = testLogger()
    const sessionID = "ses_peer_agent_prune"
    const input = routingInput("peer payload ".repeat(220))
    const tool = peerPart("peer_send", input)
    tool.callID = "call-agent-peer"
    const messages = [
        {
            info: {
                id: "msg_user_1",
                sessionID,
                role: "user",
                time: { created: 1 },
            },
            parts: [{ type: "text", id: "user-text-1", text: "Review this" }],
        },
        {
            info: {
                id: "msg_assistant_1",
                sessionID,
                role: "assistant",
                time: { created: 2 },
            },
            parts: [{ type: "step-start" }, tool],
        },
        {
            info: {
                id: "msg_user_2",
                sessionID,
                role: "user",
                time: { created: 3 },
            },
            parts: [{ type: "text", id: "user-text-2", text: "Continue" }],
        },
        {
            info: {
                id: "msg_assistant_2",
                sessionID,
                role: "assistant",
                time: { created: 4 },
            },
            parts: [{ type: "step-start" }],
        },
    ] as unknown as WithParts[]
    const client = {
        session: {
            messages: async () => ({ data: structuredClone(messages) }),
            get: async () => ({ data: { id: sessionID, permission: [] } }),
        },
    }
    const stateStore = new SessionStateStore()
    const hostPermissions = { global: { dcp_prune: "ask" as const }, agents: {} }
    const pruneTool = createAgentPruneTool({ client, stateStore, logger, config, hostPermissions })
    const toolCtx = {
        sessionID,
        messageID: "msg_assistant_2",
        agent: "build",
        directory: "/tmp",
        worktree: "/tmp",
        abort: new AbortController().signal,
        metadata() {},
        async ask() {},
    }
    const before = estimateToolPruneDelta(tool, none, {
        ...none,
        defaultPruned: true,
        argumentsPruned: true,
        explicitDefault: true,
        explicitArguments: true,
    })
    await pruneTool.execute(
        { args: "--older-than 1 --tools peer_start,peer_send --tool-arguments" },
        toolCtx as any,
    )
    const state = stateStore.get(sessionID)
    assert.equal(state.prune.tools.has("call-agent-peer"), true)
    assert.equal(state.prune.toolArguments.has("call-agent-peer"), true)
    assert.equal(state.prune.batches.at(-1)?.estTokens, before.totalTokens)

    const outbound = structuredClone(messages)
    prune(state, logger, config, outbound)
    assert.deepEqual((outbound[1].parts[1] as ToolPart).state.input, {
        ...Object.fromEntries(PEER_ROUTING_INPUT_KEYS.map((key) => [key, input[key]])),
        message: `[pruned peer message: ${String(input.message).length} chars]`,
    })
    assert.equal(state.stats.totalPruneTokens, before.totalTokens)

    await handleUnpruneCommand({
        client: fakeClient([]),
        state,
        config,
        logger,
        sessionId: sessionID,
        messages,
        args: ["--all"],
    })
    const restored = structuredClone(messages)
    prune(state, logger, config, restored)
    assert.deepEqual((restored[1].parts[1] as ToolPart).state.input, input)
    assert.equal(state.stats.totalPruneTokens, 0)
})

test("peer stubs are recognized as mutated and synced parameters are detached from input objects", () => {
    const stub = peerPart("peer_send", { message: "[pruned peer message: 2400 chars]" })
    assert.equal(isPartMutatedOrCompacted(stub), true)

    const state = buildState(10)
    const config = buildPruneConfig()
    const input = { message: "original" }
    const message = {
        info: { id: "msg_cache", role: "assistant", time: { created: 1 } },
        parts: [
            {
                ...peerPart("peer_send", input),
                callID: "call_cache",
            },
        ],
    } as WithParts
    syncToolCache(state, config, testLogger(), [message], 1)
    input.message = "later mutation"
    assert.deepEqual(state.toolParameters.get("call_cache")?.parameters, { message: "original" })
})

test("v2, v1, multiedit, patch, move, and Serena parameter shapes yield unique normalized paths", () => {
    for (const tool of ["read", "edit", "write", "glob", "grep"]) {
        assert.deepEqual(getFilePathsFromParameters(tool, { path: " src/a.ts " }), ["src/a.ts"])
    }
    assert.deepEqual(getFilePathsFromParameters("edit", { filePath: " src/v1.ts " }), ["src/v1.ts"])
    assert.deepEqual(
        getFilePathsFromParameters("multiedit", {
            path: "src/top.ts",
            edits: [{ path: " src/one.ts " }, { filePath: "src/two.ts" }],
        }),
        ["src/one.ts", "src/two.ts", "src/top.ts"],
    )
    const patchText = "*** Update File: src/a.ts\n*** Move to: src/b.ts\n"
    assert.deepEqual(
        getFilePathsFromParameters("apply_patch", { patchText, patch: "*** Add File: src/c.ts\n" }),
        ["src/a.ts", "src/b.ts", "src/c.ts"],
    )
    assert.deepEqual(
        getFilePathsFromParameters("serena_find_symbol", { relative_path: " src/symbol.ts " }),
        ["src/symbol.ts"],
    )
    assert.equal(isFilePathProtected(["src/a.ts"], ["src/*.ts"]), true)
    assert.equal(isFilePathProtected(["./src/protected.ts"], ["src/protected.ts"]), true)
    assert.equal(
        isFilePathProtected(["/workspace/src/protected.ts"], ["src/protected.ts"], "/workspace"),
        true,
    )
    assert.equal(
        isFilePathProtected(
            ["/workspace/src/protected.ts"],
            ["src/*.ts", "**/protected.ts", "/workspace/src/protected.ts"],
            "/workspace",
        ),
        true,
    )
    assert.equal(
        isFilePathProtected(
            ["/other-workspace/src/protected.ts"],
            ["src/protected.ts", "/workspace/src/protected.ts"],
            "/workspace",
        ),
        false,
    )
    assert.equal(isFilePathProtected(["/repo/./src/protected.ts"], ["/repo/src/protected.ts"]), true)
    assert.equal(
        isFilePathProtected(
            ["src/protected.ts"],
            ["/workspace/project/src/protected.ts"],
            "/workspace/project",
        ),
        true,
    )
    assert.equal(
        isFilePathProtected(
            ["../project/src/protected.ts"],
            ["src/protected.ts"],
            "/workspace/project",
        ),
        true,
    )
})

test("prune resolution protects relative paths after resolving them against the workspace", () => {
    for (const [filePath, pattern] of [
        ["src/protected.ts", "/workspace/project/src/protected.ts"],
        ["../project/src/protected.ts", "src/protected.ts"],
    ]) {
        const state = buildState(200)
        const config = buildPruneConfig({ protectedFilePatterns: [pattern] })
        addTool(state, "read-call-0", "read", { turn: 1, parameters: { path: filePath } })
        const result = resolvePruneCandidates(
            state,
            config,
            readHistory(state.sessionId!, [filePath]),
            { olderThan: 1, workingDirectory: "/workspace/project" },
        )
        assert.deepEqual(result.candidates, [])
        assert.equal(result.skips.protected, 1)
    }
})

test("protected paths skip ordinary resolution but explicit tools and all-style globs override them", () => {
    const state = buildState(200)
    const config = buildPruneConfig({ protectedFilePatterns: ["src/protected.ts"] })
    const input = { path: "src/protected.ts" }
    addTool(state, "read-call", "read", { turn: 1, parameters: input })
    const messages: WithParts[] = [
        {
            info: { id: "msg_read", role: "assistant", time: { created: 1 } },
            parts: [
                {
                    ...peerPart("read", input),
                    callID: "read-call",
                },
            ],
        } as WithParts,
    ]
    const ordinary = resolvePruneCandidates(state, config, messages, { olderThan: 1 })
    assert.deepEqual(ordinary.candidates, [])
    assert.equal(ordinary.skips.protected, 1)
    assert.deepEqual(
        resolvePruneCandidates(state, config, messages, {
            olderThan: 1,
            toolGlobs: ["read"],
        }).candidates.map((candidate) => candidate.id),
        ["read-call"],
    )
    assert.deepEqual(
        resolvePruneCandidates(state, config, messages, {
            olderThan: 1,
            toolGlobs: ["*"],
        }).candidates.map((candidate) => candidate.id),
        ["read-call"],
    )
})

test("workspace-relative protected paths filter candidates in resolution and /dcp prune", async () => {
    const sessionID = "ses_protected_workspace"
    const paths = [
        "./src/protected.ts",
        "/workspace/src/protected.ts",
        "/other-workspace/src/protected.ts",
    ]
    const state = buildState(200)
    const config = buildPruneConfig({ protectedFilePatterns: ["src/protected.ts"] })
    const messages = readHistory(sessionID, paths)
    paths.forEach((path, index) => {
        addTool(state, `read-call-${index}`, "read", { turn: 1, parameters: { path } })
    })

    const resolution = resolvePruneCandidates(state, config, messages, {
        olderThan: 1,
        workingDirectory: "/workspace",
    })
    assert.deepEqual(
        resolution.candidates.map((candidate) => candidate.id),
        ["read-call-2"],
    )
    assert.equal(resolution.skips.protected, 2)

    const sent: string[] = []
    const context = {
        client: fakeClient(sent),
        state,
        config,
        logger: testLogger(),
        sessionId: state.sessionId!,
        messages,
        args: ["--older-than", "1", "--dry-run"],
        workingDirectory: "/workspace",
    }
    await handlePruneCommand(context)
    assert.match(sent.at(-1) ?? "", /2 protected/)
    assert.match(sent.at(-1) ?? "", /Eligible: 1 tool\(s\)/)
    assert.match(sent.at(-1) ?? "", /1\s+read\s+×\s+1/)

    context.args = ["--older-than", "1", "--tools", "read", "--dry-run"]
    await handlePruneCommand(context)
    assert.match(sent.at(-1) ?? "", /Eligible: 3 tool\(s\)/)
})

test("/dcp prune reports protected file skips in ordinary mode and explicit tools select them", async () => {
    const state = buildState(200)
    const config = buildPruneConfig({ protectedFilePatterns: ["src/protected.ts"] })
    const input = { path: "src/protected.ts" }
    addTool(state, "read-call", "read", { turn: 1, parameters: input })
    const messages = [
        {
            info: { id: "msg_read", role: "assistant", time: { created: 1 } },
            parts: [
                {
                    ...peerPart("read", input),
                    callID: "read-call",
                },
            ],
        },
    ] as WithParts[]
    const sent: string[] = []
    const ctx = {
        client: fakeClient(sent),
        state,
        config,
        logger: testLogger(),
        sessionId: state.sessionId!,
        messages,
        args: ["--older-than", "1", "--dry-run"],
        workingDirectory: "/tmp",
    }
    await handlePruneCommand(ctx)
    assert.match(sent.at(-1) ?? "", /1 protected/)
    assert.doesNotMatch(sent.at(-1) ?? "", /\bread\s+1\b/)

    ctx.args = ["--older-than", "1", "--tools", "read", "--dry-run"]
    await handlePruneCommand(ctx)
    assert.match(sent.at(-1) ?? "", /\bread\b/)
})

test("dcp_prune ordinary selection respects protected files while all and explicit tools override", async () => {
    const config = buildPruneConfig({ protectedFilePatterns: ["src/protected.ts"] })
    config.prune.enabled = true
    const sessionID = "ses_protected_file_agent_prune"
    const readPart = peerPart("read", { path: "src/protected.ts" })
    readPart.callID = "call-protected-read"
    const messages = [
        {
            info: {
                id: "msg_user_1",
                sessionID,
                role: "user",
                time: { created: 1 },
            },
            parts: [{ type: "text", id: "text-1", text: "Start" }],
        },
        {
            info: {
                id: "msg_read",
                sessionID,
                role: "assistant",
                time: { created: 2 },
            },
            parts: [{ type: "step-start" }, readPart],
        },
        {
            info: {
                id: "msg_user_2",
                sessionID,
                role: "user",
                time: { created: 3 },
            },
            parts: [{ type: "text", id: "text-2", text: "Next" }],
        },
        {
            info: {
                id: "msg_assistant_2",
                sessionID,
                role: "assistant",
                time: { created: 4 },
            },
            parts: [{ type: "step-start" }],
        },
    ] as unknown as WithParts[]
    const client = {
        session: {
            messages: async () => ({ data: structuredClone(messages) }),
            get: async () => ({ data: { id: sessionID, permission: [] } }),
        },
    }
    const pruneTool = createAgentPruneTool({
        client,
        stateStore: new SessionStateStore(),
        logger: testLogger(),
        config,
        hostPermissions: { global: { dcp_prune: "ask" }, agents: {} },
    })
    const toolCtx = {
        sessionID,
        messageID: "msg_assistant_2",
        agent: "build",
        abort: new AbortController().signal,
        async ask() {},
    }
    const ordinary = await pruneTool.execute(
        { args: "--older-than 1 --dry-run" },
        toolCtx as any,
    )
    assert.doesNotMatch(ordinary, /\bread\b/)

    const explicit = await pruneTool.execute(
        { args: "--older-than 1 --tools read --dry-run" },
        toolCtx as any,
    )
    assert.match(explicit, /\bread\b/)
    assert.doesNotMatch(explicit, /1 protected/)

    const all = await pruneTool.execute({ args: "all --dry-run" }, toolCtx as any)
    assert.match(all, /\bread\b/)
    assert.doesNotMatch(all, /1 protected/)
})

test("dcp_prune applies workspace-relative paths for ./ and absolute file paths only in its workspace", async () => {
    const config = buildPruneConfig({ protectedFilePatterns: ["src/protected.ts"] })
    config.prune.enabled = true
    const sessionID = "ses_protected_workspace_agent"
    const messages = readHistory(sessionID, [
        "./src/protected.ts",
        "/workspace/src/protected.ts",
        "/other-workspace/src/protected.ts",
    ])
    const client = {
        session: {
            messages: async () => ({ data: structuredClone(messages) }),
            get: async () => ({ data: { id: sessionID, permission: [] } }),
        },
    }
    const pruneTool = createAgentPruneTool({
        client,
        stateStore: new SessionStateStore(),
        logger: testLogger(),
        config,
        hostPermissions: { global: { dcp_prune: "ask" }, agents: {} },
    })
    const toolCtx = {
        sessionID,
        messageID: "msg_assistant_2",
        agent: "build",
        directory: "/workspace",
        abort: new AbortController().signal,
        async ask() {},
    }

    const ordinary = await pruneTool.execute(
        { args: "--older-than 1 --dry-run" },
        toolCtx as any,
    )
    assert.match(ordinary, /1 read \| 1 \|/)
    assert.doesNotMatch(ordinary, /read \| 3 \|/)

    const explicit = await pruneTool.execute(
        { args: "--older-than 1 --tools read --dry-run" },
        toolCtx as any,
    )
    assert.match(explicit, /1 read \| 3 \|/)

    const all = await pruneTool.execute({ args: "all --dry-run" }, toolCtx as any)
    assert.match(all, /1 read \| 3 \|/)
})

test("peer envelope recognition depends on the single-line header, and DCP must follow re-expansion", () => {
    const headers = [
        "[Dedicated pair pair_1; (B/peer)]",
        "[Peer message · pair pair_2 · from reviewer]",
    ]
    for (const header of headers) {
        assert.equal(isPeerMessageEnvelopePart({ id: "p", type: "text", text: `${header}\nbody` }), true)
        assert.equal(isPeerMessageEnvelopePart({ id: "p", type: "text", text: header }), false)
        assert.equal(
            isPeerMessageEnvelopePart({
                id: "p",
                type: "text",
                text: `${header}\nUnrelated internal prose\nbody`,
            }),
            true,
        )
    }

    const header = headers[0]
    const originalText = `${header}\nreview findings without the reminder prose`
    const peerPartId = "peer-envelope"
    const history = [
        {
            info: {
                id: "msg_peer_user",
                sessionID: "ses_peer_test",
                role: "user",
                time: { created: 1 },
            },
            parts: [{ id: peerPartId, type: "text", text: originalText }],
        },
        {
            info: {
                id: "msg_answer",
                sessionID: "ses_peer_test",
                role: "assistant",
                time: { created: 2, completed: 3 },
            },
            parts: [{ id: "step-finish", type: "step-finish" }],
        },
        {
            info: {
                id: "msg_unanswered",
                sessionID: "ses_peer_test",
                role: "user",
                time: { created: 4 },
            },
            parts: [{ id: "tail", type: "text", text: "unanswered tail message" }],
        },
    ] as unknown as WithParts[]

    // The pair hook runs first and restores the pre-transform body from its snapshot.
    const reexpanded = structuredClone(history)
    ;(reexpanded[0].parts[0] as any).text = originalText
    const state = buildState(4)
    state.prune.tools.set(peerPartId, 20)
    prune(state, testLogger(), buildPruneConfig(), reexpanded)
    assert.equal(
        (reexpanded[0].parts[0] as any).text,
        `${header}\n${PRUNED_TOOL_OUTPUT_REPLACEMENT}`,
    )
    assert.equal((reexpanded[2].parts[0] as any).text, "unanswered tail message")

    // If DCP runs before the pair hook, header-only storage is not an envelope and is missed.
    const wrongOrder = structuredClone(history)
    ;(wrongOrder[0].parts[0] as any).text = header
    prune(state, testLogger(), buildPruneConfig(), wrongOrder)
    assert.equal((wrongOrder[0].parts[0] as any).text, header)

    state.prune.tools.clear()
    const restored = structuredClone(history)
    ;(restored[0].parts[0] as any).text = originalText
    prune(state, testLogger(), buildPruneConfig(), restored)
    assert.equal((restored[0].parts[0] as any).text, originalText)
    assert.equal(state.stats.totalPruneTokens, 0)
})

test("v2 dcp_prune hydrates a header-only stored peer message from the pre-transform context snapshot", async () => {
    const header = "[Dedicated pair pair_1; (B/peer)]"
    const fullEnvelope = `${header}\n${"Findings without FULL_DISPATCH_REMINDER prose. ".repeat(200)}`
    const sessionID = "ses_peer_header_hydration"
    let contextHook: ((input: any) => Promise<void>) | undefined
    const tools = new Map<string, any>()
    const commands = new Map<string, any>()
    const dispatchInput = routingInput("peer context payload ".repeat(120))
    const dispatchPart = peerPart("peer_send", dispatchInput)
    dispatchPart.callID = "call-peer-context"
    dispatchPart.sessionID = sessionID
    dispatchPart.messageID = "msg_peer_answer"
    const fullContext = [
        {
            info: {
                id: "msg_peer_inbound",
                sessionID,
                role: "user",
                model: { providerID: "anthropic", modelID: "claude-sonnet-4" },
                time: { created: 1 },
            },
            parts: [{ id: "part-peer-envelope", type: "text", text: fullEnvelope }],
        },
        {
            info: {
                id: "msg_peer_answer",
                sessionID,
                role: "assistant",
                providerID: "anthropic",
                modelID: "claude-sonnet-4",
                time: { created: 2, completed: 3 },
            },
            parts: [
                { id: "answer-step", type: "step-start" },
                { id: "answer-text", type: "text", text: "Thanks, applied." },
                dispatchPart,
            ],
        },
        {
            info: {
                id: "msg_latest_user",
                sessionID,
                role: "user",
                model: { providerID: "anthropic", modelID: "claude-sonnet-4" },
                time: { created: 4 },
            },
            parts: [{ id: "latest-text", type: "text", text: "Continue." }],
        },
        {
            info: {
                id: "msg_latest_assistant",
                sessionID,
                role: "assistant",
                providerID: "anthropic",
                modelID: "claude-sonnet-4",
                time: { created: 5 },
            },
            parts: [{ id: "latest-step", type: "step-start" }],
        },
    ] as unknown as WithParts[]
    const headerOnlyContext = structuredClone(fullContext)
    ;(headerOnlyContext[0].parts[0] as any).text = header
    const headerOnlyTurn = () => {
        const messages = structuredClone(fullContext)
        ;(messages[0].parts[0] as any).text = header
        return messages
    }
    const simulateAgentPairContextExpand = (messages: WithParts[]) => {
        const peerMessage = messages.find((message) => message.info.id === "msg_peer_inbound")
        const headerPart = peerMessage?.parts.find(
            (part) => part.type === "text" && (part as any).text.trim() === header,
        )
        if (headerPart) (headerPart as any).text = fullEnvelope
        return messages
    }
    const context: any = {
        location: { directory: process.cwd(), worktree: process.cwd() },
        tool: {
            hook: async () => ({ dispose: async () => {} }),
            transform: async (register: (editor: any) => void) => {
                register({ add: (definition: any) => tools.set(definition.name, definition) })
                return { dispose: async () => {} }
            },
        },
        command: {
            transform: async (register: (editor: any) => void) => {
                register({ add: (definition: any) => commands.set(definition.name, definition) })
                return { dispose: async () => {} }
            },
        },
        session: {
            hook: async (name: string, callback: (input: any) => Promise<void>) => {
                if (name === "context") contextHook = callback
                return { dispose: async () => {} }
            },
            get: async ({ sessionID: id }: any) => ({ id, permission: [] }),
            context: async () => structuredClone(headerOnlyContext),
            todo: async () => [],
            prompt: async () => ({}),
            synthetic: async () => ({}),
            generate: async () => ({ text: "" }),
            abort: async () => {},
        },
        permission: {
            assert: async () => {},
            check: async () => "allow",
            list: async () => [],
            hook: async () => ({ dispose: async () => {} }),
        },
        agent: { list: async () => [], get: async () => undefined },
        skill: { list: async () => [], get: async () => undefined },
        mcp: { list: async () => [] },
        event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
        storage: {
            read: async () => undefined,
            write: async () => {},
            remove: async () => {},
            list: async () => [],
        },
    }
    const configOverride = buildPruneConfig()
    configOverride.prune.enabled = true
    const configured = await setupDcpServer(context, { configOverride })
    try {
        assert.ok(contextHook)
        const turn1Input: any = {
            sessionID,
            agent: "build",
            model: { providerID: "anthropic", id: "claude-sonnet-4", limit: { context: 200_000 } },
            system: [],
            messages: simulateAgentPairContextExpand(headerOnlyTurn()),
            tools: {},
            skills: [],
        }
        await contextHook!(turn1Input)
        const turn1PeerText = turn1Input.messages
            .find((message: any) => message.id === "msg_peer_inbound")
            ?.content.find((part: any) => part.type === "text")?.text
        assert.equal(turn1PeerText, fullEnvelope)
        const turn1Call = turn1Input.messages
            .find((message: any) => message.id === "msg_peer_answer")
            ?.content.find((part: any) => part.type === "tool-call")
        assert.deepEqual(turn1Call?.input, dispatchInput)

        const pruneTool = tools.get("dcp_prune")
        assert.ok(pruneTool)
        const result = await pruneTool.execute(
            { args: "--older-than 1 --tools peer_message,peer_send --tool-arguments" },
            {
                sessionID,
                messageID: "msg_latest_user",
                id: "call_dcp_prune_hydration",
                agent: "build",
                signal: new AbortController().signal,
                progress: async () => {},
            },
        )
        const text = result.content.map((part: any) => part.text).join("\n")
        assert.match(text, /peer_message/)
        assert.match(text, /peer_send/)
        const state = configured.store!.peek(sessionID)!
        assert.equal(state.prune.toolArguments.has("call-peer-context"), true)

        const turn2Input: any = {
            sessionID,
            agent: "build",
            model: { providerID: "anthropic", id: "claude-sonnet-4", limit: { context: 200_000 } },
            system: [],
            messages: simulateAgentPairContextExpand(headerOnlyTurn()),
            tools: {},
            skills: [],
        }
        await contextHook!(turn2Input)
        const turn2PeerText = turn2Input.messages
            .find((message: any) => message.id === "msg_peer_inbound")
            ?.content.find((part: any) => part.type === "text")?.text
        assert.equal(turn2PeerText, `${header}\n${PRUNED_TOOL_OUTPUT_REPLACEMENT}`)
        const outboundCall = turn2Input.messages
            .find((message: any) => message.id === "msg_peer_answer")
            ?.content.find((part: any) => part.type === "tool-call")
        assert.deepEqual(outboundCall?.input, {
            ...Object.fromEntries(
                PEER_ROUTING_INPUT_KEYS.map((key) => [key, dispatchInput[key]]),
            ),
            message: `[pruned peer message: ${String(dispatchInput.message).length} chars]`,
        })

        const dcpCommand = commands.get("dcp")
        assert.ok(dcpCommand)
        await dcpCommand.execute({ sessionID, prompt: { text: "unprune" }, delivery: "steer" })
        assert.equal(state.stats.totalPruneTokens, 0)
        const turn3Input: any = {
            sessionID,
            agent: "build",
            model: { providerID: "anthropic", id: "claude-sonnet-4", limit: { context: 200_000 } },
            system: [],
            messages: simulateAgentPairContextExpand(headerOnlyTurn()),
            tools: {},
            skills: [],
        }
        await contextHook!(turn3Input)
        const turn3PeerText = turn3Input.messages
            .find((message: any) => message.id === "msg_peer_inbound")
            ?.content.find((part: any) => part.type === "text")?.text
        assert.equal(turn3PeerText, fullEnvelope)
        const restoredCall = turn3Input.messages
            .find((message: any) => message.id === "msg_peer_answer")
            ?.content.find((part: any) => part.type === "tool-call")
        assert.deepEqual(restoredCall?.input, dispatchInput)
    } finally {
        await configured.cleanup()
    }
})
