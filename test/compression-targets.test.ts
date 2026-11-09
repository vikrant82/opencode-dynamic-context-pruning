import assert from "node:assert/strict"
import test from "node:test"
import { getActiveCompressionTargets } from "../lib/commands/compression-targets"
import { handleDecompressCommand } from "../lib/commands/decompress"
import { applyCompressionState } from "../lib/compress/state"
import { createSessionState, type CompressionBlock, type WithParts } from "../lib/state"
import { buildPruneConfig, fakeClient, testLogger } from "./prune-helpers"

function buildBlock(
    blockId: number,
    runId: number,
    mode: "range" | "message",
    durationMs: number,
): CompressionBlock {
    return {
        blockId,
        runId,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 10,
        summaryTokens: 5,
        durationMs,
        mode,
        topic: `topic-${blockId}`,
        batchTopic: mode === "message" ? `batch-${runId}` : `topic-${blockId}`,
        startId: `m${blockId}`,
        endId: `m${blockId}`,
        anchorMessageId: `msg-${blockId}`,
        compressMessageId: `origin-${runId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [`msg-${blockId}`],
        directToolIds: [],
        effectiveMessageIds: [`msg-${blockId}`],
        effectiveToolIds: [],
        createdAt: blockId,
        summary: `summary-${blockId}`,
    }
}

test("active compression targets count a grouped message run once", () => {
    const state = createSessionState()
    const first = buildBlock(1, 10, "message", 225)
    const second = buildBlock(2, 10, "message", 225)
    const third = buildBlock(3, 11, "range", 80)

    state.prune.messages.blocksById.set(1, first)
    state.prune.messages.blocksById.set(2, second)
    state.prune.messages.blocksById.set(3, third)
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.activeBlockIds.add(2)
    state.prune.messages.activeBlockIds.add(3)

    const targets = getActiveCompressionTargets(state.prune.messages)
    const totalDurationMs = targets.reduce((total, target) => total + target.durationMs, 0)

    assert.equal(targets.length, 2)
    assert.equal(totalDurationMs, 305)
})

test("inactive grouped message runs no longer contribute compression time", () => {
    const state = createSessionState()
    const first = buildBlock(1, 10, "message", 225)
    const second = buildBlock(2, 10, "message", 225)
    const third = buildBlock(3, 11, "range", 80)

    first.active = false
    second.active = false

    state.prune.messages.blocksById.set(1, first)
    state.prune.messages.blocksById.set(2, second)
    state.prune.messages.blocksById.set(3, third)
    state.prune.messages.activeBlockIds.add(3)

    const targets = getActiveCompressionTargets(state.prune.messages)
    const totalDurationMs = targets.reduce((total, target) => total + target.durationMs, 0)

    assert.equal(targets.length, 1)
    assert.equal(totalDurationMs, 80)
})

test("range mode blocks decompress individually without group metadata", async () => {
    const sessionID = `ses_range_group_${Date.now()}`
    const state = createSessionState()
    state.sessionId = sessionID
    const sent: string[] = []
    const messages: WithParts[] = [
        {
            info: {
                id: "msg-1",
                role: "user",
                sessionID,
                agent: "assistant",
                model: { providerID: "anthropic", modelID: "claude-test" },
                time: { created: 1 },
            } as WithParts["info"],
            parts: [{ id: "p1", messageID: "msg-1", sessionID, type: "text", text: "Message 1" }],
        },
        {
            info: {
                id: "msg-2",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [{ id: "p2", messageID: "msg-2", sessionID, type: "text", text: "Message 2" }],
        },
    ]
    applyCompressionState(
        state,
        {
            mode: "range",
            runId: 1,
            summaryTokens: 10,
            topic: "Range chunk",
            batchTopic: undefined,
            startId: "m0001",
            endId: "m0002",
            compressMessageId: "msg-2",
        },
        {
            messageIds: ["msg-1", "msg-2"],
            toolIds: [],
            messageTokenById: new Map([
                ["msg-1", 40],
                ["msg-2", 40],
            ]),
        } as any,
        "msg-1",
        1,
        "[Compressed conversation section]\nRange summary\n\n<dcp-message-id>b1</dcp-message-id>",
        [],
    )

    assert.equal(state.prune.messages.blocksById.get(1)?.batchTopic, undefined)
    assert.equal(state.prune.messages.blocksById.get(1)?.mode, "range")

    await handleDecompressCommand({
        client: fakeClient(sent),
        state,
        logger: testLogger(),
        sessionId: sessionID,
        messages,
        args: ["b1"],
    })

    assert.equal(state.prune.messages.activeBlockIds.has(1), false)
    assert.match(sent.at(-1) ?? "", /Restored compression 1\.\nRestored 2 message\(s\) \(~80 tokens\)\./)
})
