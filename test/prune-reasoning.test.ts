import assert from "node:assert/strict"
import test from "node:test"
import type { WithParts } from "../lib/state"
import { handlePruneCommand, resolveReasoningCandidates } from "../lib/commands/prune"
import { pruneReasoning } from "../lib/messages/prune"
import { loadSessionState, saveSessionState } from "../lib/state/persistence"
import { resetOnCompaction } from "../lib/state/utils"
import { buildPruneConfig, buildState, fakeClient, testLogger } from "./prune-helpers"

let activeSessionId = ""

function message(id: string, role: "assistant" | "user", parts: any[], created = 1): WithParts {
    return {
        info: {
            id,
            sessionID: activeSessionId,
            role,
            time: { created },
            ...(role === "user"
                ? { model: { providerID: "test", modelID: "test" }, agent: "test" }
                : {}),
        } as any,
        parts,
    }
}

test("reasoning candidate eligibility observes age, existing marks, compaction, and active-loop boundary", () => {
    const state = buildState(5)
    activeSessionId = state.sessionId!
    state.prune.reasoning.set("r_pruned", 8)
    const messages = [
        message("old", "assistant", [
            { type: "step-start" },
            { type: "reasoning", id: "r_eligible", text: "old" },
            { type: "reasoning", id: "r_pruned", text: "already done" },
            { type: "step-finish", tokens: { reasoning: 14 } },
            { type: "text", text: "answer" },
        ]),
        message("recent", "assistant", [
            { type: "step-start" },
            { type: "reasoning", id: "r_recent", text: "recent" },
            { type: "text", text: "answer" },
        ]),
        message("user", "user", [{ type: "text", text: "next" }]),
        message("active", "assistant", [{ type: "reasoning", id: "r_active", text: "active" }]),
    ]
    assert.deepEqual(resolveReasoningCandidates(state, messages, 4), [
        { id: "r_eligible", tokenCount: 7, providerReported: true },
    ])
    state.lastCompaction = 2
    assert.deepEqual(resolveReasoningCandidates(state, messages, 1), [])
})

test("ignored DCP notifications do not move the real-user reasoning boundary", () => {
    const state = buildState(10)
    const priorUser = message("prior-user", "user", [{ type: "text", text: "start" }])
    const assistant = message("assistant", "assistant", [
        { type: "step-start" },
        { type: "reasoning", id: "r_old", text: "old reasoning" },
        { type: "step-finish", tokens: { reasoning: 12 } },
    ])
    const notification = message("notification", "user", [
        { type: "text", text: "╭─── DCP Prune ───╮", ignored: true },
    ])
    const messagesWithNotification = [priorUser, assistant, notification]
    assert.deepEqual(resolveReasoningCandidates(state, messagesWithNotification, 1), [])
    state.prune.reasoning.set("r_old", 12)
    const outboundWithNotification = messagesWithNotification.map((msg) => ({
        ...msg,
        parts: msg.parts.map((part) => ({ ...part })),
    }))
    pruneReasoning(state, outboundWithNotification)
    assert.deepEqual(outboundWithNotification[1].parts, assistant.parts)

    const genuineUser = message("genuine-user", "user", [{ type: "text", text: "continue" }])
    assert.deepEqual(
        resolveReasoningCandidates(state, [priorUser, assistant, notification, genuineUser], 1),
        [],
    )
    state.prune.reasoning.clear()
    assert.deepEqual(
        resolveReasoningCandidates(state, [priorUser, assistant, notification, genuineUser], 1),
        [{ id: "r_old", tokenCount: 12, providerReported: true }],
    )
    state.prune.reasoning.set("r_old", 12)
    const outboundWithGenuineUser = [
        priorUser,
        { ...assistant, parts: assistant.parts.map((part) => ({ ...part })) },
        notification,
        genuineUser,
    ]
    pruneReasoning(state, outboundWithGenuineUser)
    assert.deepEqual(outboundWithGenuineUser[1].parts, [
        { type: "step-start" },
        { type: "step-finish", tokens: { reasoning: 12 } },
    ])
})

test("reasoning requires a real user boundary and remains intact without one", () => {
    const state = buildState(10)
    const assistant = message("assistant", "assistant", [
        { type: "step-start" },
        { type: "reasoning", id: "r_orphan", text: "reasoning without user" },
        { type: "step-finish", tokens: { reasoning: 12 } },
    ])
    state.prune.reasoning.set("r_orphan", 12)
    const notification = message("notification", "user", [
        { type: "text", text: "DCP notification", ignored: true },
    ])
    for (const messages of [[assistant], [assistant, notification]]) {
        assert.deepEqual(resolveReasoningCandidates(state, messages, 1), [])
        const outbound = messages.map((msg) => ({
            ...msg,
            parts: msg.parts.map((part) => ({ ...part })),
        }))
        pruneReasoning(state, outbound)
        assert.deepEqual(outbound[0].parts, assistant.parts)
    }
})

test("non-Anthropic subagent reasoning can be selected mid-round only after its step completes", () => {
    const state = buildState(3)
    state.isSubAgent = true
    const old = message("old-model-step", "assistant", [
        { type: "step-start" },
        { type: "reasoning", id: "r_completed", text: "completed reasoning" },
        { type: "step-finish", tokens: { reasoning: 18 } },
    ])
    ;(old.info as any).providerID = "OpenAI"
    ;(old.info as any).modelID = "GPT-4o"
    const current = message("current-model-step", "assistant", [
        { type: "step-start" },
        { type: "reasoning", id: "r_current", text: "still in progress" },
    ])
    ;(current.info as any).model = { providerID: "google", modelID: "gemini-2.5-pro" }

    assert.deepEqual(resolveReasoningCandidates(state, [old, current], 1), [
        { id: "r_completed", tokenCount: 18, providerReported: true },
    ])
    assert.deepEqual(resolveReasoningCandidates(state, [old, current], 0), [
        { id: "r_completed", tokenCount: 18, providerReported: true },
    ])
    state.prune.reasoning.set("r_completed", 18)
    const outbound = [old, current].map((msg) => ({
        ...msg,
        parts: msg.parts.map((part) => ({ ...part })),
    }))
    pruneReasoning(state, outbound)
    assert.equal(outbound[0].parts.some((part: any) => part.id === "r_completed"), false)
    assert.equal(outbound[1].parts.some((part: any) => part.id === "r_current"), true)
})

test("Anthropic subagent reasoning retains the user boundary for open tool-use turns", () => {
    const state = buildState(3)
    state.isSubAgent = true
    const priorUser = message("anthropic-user", "user", [{ type: "text", text: "continue" }])
    const active = message("anthropic-active", "assistant", [
        { type: "step-start" },
        { type: "reasoning", id: "r_signed", text: "signed thinking" },
        { type: "tool", callID: "call-tool", tool: "dcp_prune", state: { status: "running" } },
    ])
    ;(active.info as any).providerID = "AnThRoPiC"
    ;(active.info as any).modelID = "cLaUdE-3-7-sonnet"
    state.prune.reasoning.set("r_signed", 20)

    assert.deepEqual(resolveReasoningCandidates(state, [priorUser, active], 1), [])
    const outbound = [priorUser, { ...active, parts: active.parts.map((part) => ({ ...part })) }]
    pruneReasoning(state, outbound)
    assert.equal(outbound[1].parts.some((part: any) => part.id === "r_signed"), true)
})

test("reasoning-only commit is persisted and fresh outbound copies lose only selected reasoning", async () => {
    const state = buildState(10)
    activeSessionId = state.sessionId!
    const sent: string[] = []
    const messages = [
        message("old", "assistant", [
            { type: "step-start", id: "step", metadata: { keep: true } },
            { type: "reasoning", id: "r1", text: "old", metadata: { signature: "sig" } },
            { type: "text", id: "t1", text: "answer", metadata: { keep: "text" } },
            {
                type: "tool",
                callID: "c1",
                tool: "bash",
                state: { status: "completed", output: "kept" },
            },
            { type: "step-finish", id: "finish", tokens: { reasoning: 27 } },
        ]),
        message("user", "user", [{ type: "text", text: "next" }]),
        message("active", "assistant", [{ type: "reasoning", id: "active", text: "keep active" }]),
    ]
    const ctx = {
        client: fakeClient(sent),
        state,
        config: buildPruneConfig(),
        logger: testLogger(),
        sessionId: state.sessionId!,
        messages,
        args: ["--older-than", "2", "--reasoning"],
        workingDirectory: "/tmp",
    }
    await handlePruneCommand(ctx)
    assert.equal(state.prune.reasoning.get("r1"), 27)
    assert.equal(state.stats.totalPruneTokens, 27)
    assert.equal(state.stats.pruneTokenCounter, 0)
    assert.ok(sent.join("\n").includes("Pruned 1 reasoning part(s)"))

    const { analyzeContextTokens } = await import("../lib/commands/context")
    const breakdown = analyzeContextTokens(state, messages, { workingDirectory: "/tmp" })
    assert.equal(breakdown.prunedReasoningCount, 1)
    assert.equal(breakdown.prunedReasoningTokens, 27)
    assert.equal(breakdown.prunedTokens, 27)

    const fresh = messages.map((msg) => ({ ...msg, parts: msg.parts.map((part) => ({ ...part })) }))
    const text = fresh[0].parts[2]
    const tool = fresh[0].parts[3]
    const step = fresh[0].parts[0]
    const finish = fresh[0].parts[4]
    pruneReasoning(state, fresh)
    assert.deepEqual(fresh[0].parts, [step, text, tool, finish])
    assert.deepEqual(text, { type: "text", id: "t1", text: "answer", metadata: { keep: "text" } })
    assert.deepEqual(tool, messages[0].parts[3])
    assert.deepEqual(fresh[2].parts, messages[2].parts)
})

test("reasoning prune state round-trips and compaction clears it", async () => {
    const state = buildState(10)
    state.prune.reasoning.set("r_saved", 42)
    const logger = testLogger()
    await saveSessionState(state, logger)
    const loaded = await loadSessionState(state.sessionId!, logger)
    assert.deepEqual(loaded?.prune.reasoning, { r_saved: 42 })
    resetOnCompaction(state)
    assert.equal(state.prune.reasoning.size, 0)
})

test("older persisted prune state without reasoning restores an empty map", async () => {
    const { loadPruneMap } = await import("../lib/state/utils")
    assert.deepEqual(loadPruneMap(undefined), new Map())
})

test("unprune leaves reasoning pruning intact", async () => {
    const state = buildState(10)
    state.prune.reasoning.set("r_one_way", 12)
    state.prune.batches.push({
        id: 1,
        at: "now",
        selector: "older-than 1",
        toolIds: [],
        estTokens: 0,
    })
    const sent: string[] = []
    const { handleUnpruneCommand } = await import("../lib/commands/prune")
    await handleUnpruneCommand({
        client: fakeClient(sent),
        state,
        config: buildPruneConfig(),
        logger: testLogger(),
        sessionId: state.sessionId!,
        messages: [],
        args: [],
    })
    assert.equal(state.prune.reasoning.get("r_one_way"), 12)
})

test("reasoning-only assistant messages are eligible because OpenCode omits them after step-marker filtering", () => {
    const state = buildState(10)
    const messages = [
        message("empty-after-prune", "assistant", [
            { type: "step-start" },
            { type: "reasoning", id: "r_only", text: "would be only sendable part" },
            { type: "step-finish", tokens: { reasoning: 19 } },
        ]),
        message("user", "user", [{ type: "text", text: "next" }]),
    ]
    assert.deepEqual(resolveReasoningCandidates(state, messages, 1), [
        { id: "r_only", tokenCount: 19, providerReported: true },
    ])
})
