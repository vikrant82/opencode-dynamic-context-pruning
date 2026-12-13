import "./prune-env"
import assert from "node:assert/strict"
import test from "node:test"
import { createSessionState, ensureSessionInitialized } from "../lib/state/state"
import { buildForkMessageAlignment, remapPersistedStateForFork } from "../lib/state/fork"
import { loadSessionState, saveSessionState } from "../lib/state/persistence"
import { prune, pruneReasoning } from "../lib/messages/prune"
import { buildPruneConfig, testLogger } from "./prune-helpers"
import type { BlockArtifacts, CompressionBlock, SessionState, WithParts } from "../lib/state/types"

let seq = 0
function nextId(prefix: string): string {
    seq += 1
    return `${prefix}_${process.pid}_${seq}`
}

function userMsg(sessionID: string, id: string, created: number, text: string): WithParts {
    return {
        info: {
            id,
            sessionID,
            role: "user",
            time: { created },
            agent: "build",
            model: { providerID: "github-copilot", modelID: "claude-opus-5.5" },
        } as any,
        parts: [{ id: `${id}_t0`, sessionID, messageID: id, type: "text", text } as any],
    }
}

function assistantMsg(
    sessionID: string,
    id: string,
    created: number,
    options?: {
        text?: string
        reasoning?: Array<{ id: string; text: string }>
        tools?: Array<{ callID: string; tool: string; input: Record<string, any>; output: string }>
    },
): WithParts {
    const parts: any[] = [{ id: `${id}_step_start`, sessionID, messageID: id, type: "step-start" }]
    for (const r of options?.reasoning ?? []) {
        parts.push({ id: r.id, sessionID, messageID: id, type: "reasoning", text: r.text })
    }
    if (options?.text) {
        parts.push({ id: `${id}_text`, sessionID, messageID: id, type: "text", text: options.text })
    }
    for (const t of options?.tools ?? []) {
        parts.push({
            id: `${id}_tool_${t.callID}`,
            sessionID,
            messageID: id,
            type: "tool",
            callID: t.callID,
            tool: t.tool,
            state: {
                status: "completed",
                input: t.input,
                output: t.output,
            },
        })
    }
    parts.push({ id: `${id}_step_finish`, sessionID, messageID: id, type: "step-finish" })
    return {
        info: {
            id,
            sessionID,
            role: "assistant",
            time: { created, completed: created + 100 },
            agent: "build",
            modelID: "claude-opus-5.5",
            providerID: "github-copilot",
        } as any,
        parts,
    }
}

function makeBlock(overrides: Partial<CompressionBlock> & Pick<CompressionBlock, "blockId" | "runId" | "anchorMessageId" | "compressMessageId" | "directMessageIds" | "effectiveMessageIds">): CompressionBlock {
    return {
        active: true,
        deactivatedByUser: false,
        compressedTokens: 12000,
        summaryTokens: 400,
        durationMs: 1000,
        mode: "range",
        topic: `Topic ${overrides.blockId}`,
        startId: "m0001",
        endId: "m0002",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directToolIds: [],
        effectiveToolIds: [],
        createdAt: 1700000000000 + overrides.blockId * 1000,
        summary: `Summary for block ${overrides.blockId}`,
        ...overrides,
    }
}

function makeForkClient(
    sessions: Record<string, { info: Record<string, any>; messages?: WithParts[] }>,
) {
    return {
        session: {
            async get({ path }: { path: { id: string } }) {
                const entry = sessions[path.id]
                return { data: entry?.info ?? { id: path.id, parentID: null } }
            },
            async messages({ path }: { path: { id: string } }) {
                const entry = sessions[path.id]
                return { data: entry?.messages ?? [] }
            },
        },
    }
}

test("tip fork inherits pruned tools, tool arguments, remapped reasoning, and active compression blocks", async () => {
    const logger = testLogger()
    const parentId = nextId("ses_fork_parent")
    const forkId = nextId("ses_fork_tip")

    const parentMsgs: WithParts[] = [
        userMsg(parentId, "p_m1", 1000, "Investigate auth"),
        assistantMsg(parentId, "p_m2", 2000, {
            reasoning: [{ id: "p_m2_reasoning_0", text: "Deep reasoning 1" }],
            tools: [
                {
                    callID: "call_read_1",
                    tool: "read",
                    input: { filePath: "src/auth.ts" },
                    output: "auth source code",
                },
            ],
        }),
        assistantMsg(parentId, "p_m3", 3000, {
            reasoning: [{ id: "p_m3_reasoning_0", text: "Deep reasoning 2" }],
            tools: [
                {
                    callID: "call_write_2",
                    tool: "write",
                    input: { filePath: "src/out.ts", content: "big file payload" },
                    output: "wrote file",
                },
            ],
        }),
        userMsg(parentId, "p_m4", 4000, "Continue from here"),
    ]

    const forkMsgs: WithParts[] = [
        userMsg(forkId, "f_m1", 1000, "Investigate auth"),
        assistantMsg(forkId, "f_m2", 2000, {
            reasoning: [{ id: "f_m2_reasoning_0", text: "Deep reasoning 1" }],
            tools: [
                {
                    callID: "call_read_1",
                    tool: "read",
                    input: { filePath: "src/auth.ts" },
                    output: "auth source code",
                },
            ],
        }),
        assistantMsg(forkId, "f_m3", 3000, {
            reasoning: [{ id: "f_m3_reasoning_0", text: "Deep reasoning 2" }],
            tools: [
                {
                    callID: "call_write_2",
                    tool: "write",
                    input: { filePath: "src/out.ts", content: "big file payload" },
                    output: "wrote file",
                },
            ],
        }),
        userMsg(forkId, "f_m4", 4000, "Continue from here"),
    ]

    const parentState = createSessionState()
    parentState.sessionId = parentId
    parentState.prune.tools.set("call_read_1", 500)
    parentState.prune.netToolIds.add("call_read_1")
    parentState.prune.toolArguments.set("call_write_2", 300)
    parentState.prune.reasoning.set("p_m3_reasoning_0", 700)
    parentState.prune.batches.push({
        id: 1,
        at: "2026-12-11T00:00:00.000Z",
        selector: "--older-than 1 --tools read,write --tool-arguments --reasoning",
        toolIds: ["call_read_1"],
        argumentToolIds: ["call_write_2"],
        defaultEstTokens: 500,
        argumentEstTokens: 300,
        estTokens: 800,
        reasoningCount: 1,
        reasoningTokens: 700,
        accountingVersion: 2,
    })
    const b1 = makeBlock({
        blockId: 1,
        runId: 1,
        compressedTokens: 4000,
        anchorMessageId: "p_m1",
        compressMessageId: "p_m3",
        directMessageIds: ["p_m1", "p_m2"],
        effectiveMessageIds: ["p_m1", "p_m2"],
        directToolIds: ["call_read_1"],
        effectiveToolIds: ["call_read_1"],
    })
    parentState.prune.messages.blocksById.set(1, b1)
    parentState.prune.messages.activeBlockIds.add(1)
    parentState.prune.messages.activeByAnchorMessageId.set("p_m1", 1)
    parentState.prune.messages.byMessageId.set("p_m1", { tokenCount: 2000, allBlockIds: [1], activeBlockIds: [1] })
    parentState.prune.messages.byMessageId.set("p_m2", { tokenCount: 2000, allBlockIds: [1], activeBlockIds: [1] })
    parentState.prune.messages.nextBlockId = 2
    parentState.prune.messages.nextRunId = 2
    parentState.pruneEpisode = { compaction: 0, baseline: 250000 }
    parentState.stats.toolDefaultPruneTokens = 500
    parentState.stats.toolArgumentPruneTokens = 300
    parentState.stats.totalPruneTokens = 5500
    parentState.stats.pruneTokenCounter = 800
    parentState.prune.pendingToolTokens = 800
    await saveSessionState(parentState, logger)

    const client = makeForkClient({
        [parentId]: { info: { id: parentId, parentID: null }, messages: parentMsgs },
        [forkId]: {
            info: {
                id: forkId,
                parentID: null,
                fork: {
                    sessionID: parentId,
                    boundary: { type: "through", messageID: "p_m4" },
                },
            },
            messages: forkMsgs,
        },
    })

    const forkState = createSessionState()
    await ensureSessionInitialized(client, forkState, forkId, logger, forkMsgs)

    assert.equal(forkState.prune.tools.get("call_read_1"), 500)
    assert.equal(forkState.prune.toolArguments.get("call_write_2"), 300)
    assert.equal(forkState.prune.reasoning.has("p_m3_reasoning_0"), false)
    assert.equal(forkState.prune.reasoning.get("f_m3_reasoning_0"), 700)
    assert.deepEqual([...forkState.prune.messages.activeBlockIds], [1])
    assert.equal(forkState.prune.messages.activeByAnchorMessageId.get("f_m1"), 1)
    const inheritedBlock = forkState.prune.messages.blocksById.get(1)!
    assert.equal(inheritedBlock.active, true)
    assert.equal(inheritedBlock.anchorMessageId, "f_m1")
    assert.equal(inheritedBlock.compressMessageId, "f_m3")
    assert.deepEqual(inheritedBlock.effectiveMessageIds, ["f_m1", "f_m2"])
    assert.deepEqual(forkState.prune.messages.byMessageId.get("f_m1")?.activeBlockIds, [1])
    assert.deepEqual(forkState.prune.messages.byMessageId.get("f_m2")?.activeBlockIds, [1])
    assert.equal(forkState.pruneEpisode, undefined)
    assert.equal(forkState.stats.toolDefaultPruneTokens, 500)
    assert.equal(forkState.stats.toolArgumentPruneTokens, 300)
    assert.equal(forkState.stats.totalPruneTokens, 5500)
    assert.equal(forkState.stats.pruneTokenCounter, 0)
    assert.equal(forkState.prune.pendingToolTokens, 0)

    // Persisted immediately to disk so subsequent loads read fork's own JSON directly
    const persistedFork = await loadSessionState(forkId, logger)
    assert.ok(persistedFork !== null)
    assert.deepEqual(persistedFork.prune.messages?.activeBlockIds, [1])
    assert.equal(persistedFork.prune.reasoning?.["f_m3_reasoning_0"], 700)

    // Outbound prune + reasoning prune immediately applies on the fork's first request
    const outbound = structuredClone(forkMsgs)
    prune(forkState, logger, buildPruneConfig(), outbound)
    pruneReasoning(forkState, outbound)
    const f3Parts = outbound[2].parts as any[]
    assert.equal(f3Parts.some((p) => p.type === "reasoning"), false)
})

test("time-travel fork (before boundary) drops post-boundary blocks/tools and re-activates consumed pre-boundary blocks", async () => {
    const logger = testLogger()
    const parentId = nextId("ses_fork_timetravel_parent")
    const forkId = nextId("ses_fork_timetravel_child")

    const parentMsgs: WithParts[] = [
        userMsg(parentId, "p_m1", 1000, "Step 1"),
        assistantMsg(parentId, "p_m2", 2000, {
            tools: [{ callID: "call_early", tool: "shell", input: { command: "ls" }, output: "early output" }],
        }),
        assistantMsg(parentId, "p_m3", 3000, { text: "Compressed b1 here" }),
        userMsg(parentId, "p_m4", 4000, "Step 2 (fork boundary)"),
        assistantMsg(parentId, "p_m5", 5000, {
            reasoning: [{ id: "p_m5_reasoning_0", text: "Post-boundary reasoning" }],
            tools: [{ callID: "call_late", tool: "shell", input: { command: "test" }, output: "late output" }],
        }),
        assistantMsg(parentId, "p_m6", 6000, { text: "Consolidated b2 here" }),
    ]

    // Fork before p_m4: only p_m1..p_m3 copied, then user adds new f_m4
    const forkMsgs: WithParts[] = [
        userMsg(forkId, "f_m1", 1000, "Step 1"),
        assistantMsg(forkId, "f_m2", 2000, {
            tools: [{ callID: "call_early", tool: "shell", input: { command: "ls" }, output: "early output" }],
        }),
        assistantMsg(forkId, "f_m3", 3000, { text: "Compressed b1 here" }),
        userMsg(forkId, "f_m4_new", 9000, "Different branch from step 2"),
    ]

    const parentState = createSessionState()
    parentState.sessionId = parentId
    parentState.prune.tools.set("call_early", 250)
    parentState.prune.tools.set("call_late", 900)
    parentState.prune.netToolIds.add("call_early")
    parentState.prune.netToolIds.add("call_late")
    parentState.prune.reasoning.set("p_m5_reasoning_0", 1200)
    parentState.prune.batches.push({
        id: 1,
        at: "2026-12-11T00:00:00.000Z",
        selector: "--older-than 1 --tools shell",
        toolIds: ["call_early", "call_late"],
        argumentToolIds: [],
        defaultEstTokens: 1150,
        argumentEstTokens: 0,
        estTokens: 1150,
        accountingVersion: 2,
    })

    // b1 compressed p_m1..p_m2 at p_m3, later consumed by b2 at p_m6
    const b1 = makeBlock({
        blockId: 1,
        runId: 1,
        active: false,
        deactivatedByUser: false,
        deactivatedByBlockId: 2,
        compressedTokens: 3000,
        anchorMessageId: "p_m1",
        compressMessageId: "p_m3",
        directMessageIds: ["p_m1", "p_m2"],
        effectiveMessageIds: ["p_m1", "p_m2"],
        parentBlockIds: [2],
        createdAt: 1700000001000,
    })
    const b2 = makeBlock({
        blockId: 2,
        runId: 2,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 5000,
        anchorMessageId: "p_m1",
        compressMessageId: "p_m6",
        includedBlockIds: [1],
        consumedBlockIds: [1],
        directMessageIds: ["p_m4", "p_m5"],
        effectiveMessageIds: ["p_m1", "p_m2", "p_m4", "p_m5"],
        createdAt: 1700000002000,
    })
    parentState.prune.messages.blocksById.set(1, b1)
    parentState.prune.messages.blocksById.set(2, b2)
    parentState.prune.messages.activeBlockIds.add(2)
    parentState.prune.messages.activeByAnchorMessageId.set("p_m1", 2)
    parentState.prune.messages.byMessageId.set("p_m1", { tokenCount: 1500, allBlockIds: [1, 2], activeBlockIds: [2] })
    parentState.prune.messages.byMessageId.set("p_m2", { tokenCount: 1500, allBlockIds: [1, 2], activeBlockIds: [2] })
    parentState.prune.messages.byMessageId.set("p_m4", { tokenCount: 2500, allBlockIds: [2], activeBlockIds: [2] })
    parentState.prune.messages.byMessageId.set("p_m5", { tokenCount: 2500, allBlockIds: [2], activeBlockIds: [2] })
    parentState.prune.messages.nextBlockId = 3
    parentState.prune.messages.nextRunId = 3
    parentState.stats.toolDefaultPruneTokens = 1150
    parentState.stats.totalPruneTokens = 10350
    await saveSessionState(parentState, logger)

    const client = makeForkClient({
        [parentId]: { info: { id: parentId, parentID: null }, messages: parentMsgs },
        [forkId]: {
            info: {
                id: forkId,
                parentID: null,
                fork: {
                    sessionID: parentId,
                    boundary: { type: "before", messageID: "p_m4" },
                },
            },
            messages: forkMsgs,
        },
    })

    const forkState = createSessionState()
    await ensureSessionInitialized(client, forkState, forkId, logger, forkMsgs)

    // Post-boundary items dropped
    assert.equal(forkState.prune.tools.has("call_late"), false)
    assert.equal(forkState.prune.reasoning.size, 0)
    assert.equal(forkState.prune.messages.blocksById.has(2), false)

    // Pre-boundary tool + batch trimmed cleanly
    assert.equal(forkState.prune.tools.get("call_early"), 250)
    assert.deepEqual(forkState.prune.batches[0]?.toolIds, ["call_early"])
    assert.equal(forkState.prune.batches[0]?.estTokens, 250)

    // Consumed pre-boundary b1 automatically re-activated!
    assert.deepEqual([...forkState.prune.messages.activeBlockIds], [1])
    const reactivatedB1 = forkState.prune.messages.blocksById.get(1)!
    assert.equal(reactivatedB1.active, true)
    assert.equal(reactivatedB1.deactivatedByBlockId, undefined)
    assert.deepEqual(reactivatedB1.parentBlockIds, [])
    assert.equal(forkState.prune.messages.activeByAnchorMessageId.get("f_m1"), 1)
    assert.equal(forkState.prune.messages.nextBlockId, 2)
    assert.equal(forkState.prune.messages.nextRunId, 2)

    // Stats reflect only retained pre-boundary items (250 tool + 3000 b1)
    assert.equal(forkState.stats.toolDefaultPruneTokens, 250)
    assert.equal(forkState.stats.totalPruneTokens, 3250)
})

test("user-deactivated blocks remain inactive on fork and chained forks inherit transitively", async () => {
    const logger = testLogger()
    const parentId = nextId("ses_fork_chain_p")
    const fork1Id = nextId("ses_fork_chain_1")
    const fork2Id = nextId("ses_fork_chain_2")

    const makeTimeline = (sid: string, prefix: string): WithParts[] => [
        userMsg(sid, `${prefix}_m1`, 1000, "Topic A"),
        assistantMsg(sid, `${prefix}_m2`, 2000, {
            tools: [{ callID: "call_a", tool: "grep", input: { pattern: "x" }, output: "match" }],
        }),
        assistantMsg(sid, `${prefix}_m3`, 3000, { text: "Done A" }),
    ]
    const parentMsgs = makeTimeline(parentId, "p")
    const fork1Msgs = makeTimeline(fork1Id, "f1")
    const fork2Msgs = makeTimeline(fork2Id, "f2")

    const parentState = createSessionState()
    parentState.sessionId = parentId
    parentState.prune.tools.set("call_a", 400)
    parentState.prune.netToolIds.add("call_a")
    const decompressedBlock = makeBlock({
        blockId: 1,
        runId: 1,
        active: false,
        deactivatedByUser: true,
        compressedTokens: 2000,
        anchorMessageId: "p_m1",
        compressMessageId: "p_m3",
        directMessageIds: ["p_m1", "p_m2"],
        effectiveMessageIds: ["p_m1", "p_m2"],
    })
    parentState.prune.messages.blocksById.set(1, decompressedBlock)
    parentState.prune.messages.byMessageId.set("p_m1", { tokenCount: 1000, allBlockIds: [1], activeBlockIds: [] })
    parentState.prune.messages.byMessageId.set("p_m2", { tokenCount: 1000, allBlockIds: [1], activeBlockIds: [] })
    parentState.stats.toolDefaultPruneTokens = 400
    parentState.stats.totalPruneTokens = 400
    await saveSessionState(parentState, logger)

    const client = makeForkClient({
        [parentId]: { info: { id: parentId, parentID: null }, messages: parentMsgs },
        [fork1Id]: {
            info: {
                id: fork1Id,
                parentID: null,
                fork: { sessionID: parentId, boundary: { type: "through", messageID: "p_m3" } },
            },
            messages: fork1Msgs,
        },
        [fork2Id]: {
            info: {
                id: fork2Id,
                parentID: null,
                fork: { sessionID: fork1Id, boundary: { type: "through", messageID: "f1_m3" } },
            },
            messages: fork2Msgs,
        },
    })

    const fork1State = createSessionState()
    await ensureSessionInitialized(client, fork1State, fork1Id, logger, fork1Msgs)
    assert.equal(fork1State.prune.messages.activeBlockIds.size, 0)
    assert.equal(fork1State.prune.messages.blocksById.get(1)?.deactivatedByUser, true)
    assert.equal(fork1State.stats.totalPruneTokens, 400)

    // Chained fork2 inherits from fork1's persisted state
    const fork2State = createSessionState()
    await ensureSessionInitialized(client, fork2State, fork2Id, logger, fork2Msgs)
    assert.equal(fork2State.prune.tools.get("call_a"), 400)
    assert.equal(fork2State.prune.messages.activeBlockIds.size, 0)
    assert.equal(fork2State.prune.messages.blocksById.get(1)?.anchorMessageId, "f2_m1")
    assert.equal(fork2State.stats.totalPruneTokens, 400)
})

test("fork inheritance fails closed on prefix mismatch, preserves existing fork JSON, and handles missing parent state", async () => {
    const logger = testLogger()

    // 1. Missing parent DCP state -> clean empty state, no fork JSON written
    const emptyParentId = nextId("ses_fork_empty_p")
    const emptyForkId = nextId("ses_fork_empty_c")
    const msgs = [userMsg(emptyForkId, "m1", 1000, "hi")]
    const emptyClient = makeForkClient({
        [emptyParentId]: { info: { id: emptyParentId, parentID: null }, messages: [userMsg(emptyParentId, "pm1", 1000, "hi")] },
        [emptyForkId]: {
            info: {
                id: emptyForkId,
                parentID: null,
                fork: { sessionID: emptyParentId, boundary: { type: "through", messageID: "pm1" } },
            },
            messages: msgs,
        },
    })
    const emptyState = createSessionState()
    await ensureSessionInitialized(emptyClient, emptyState, emptyForkId, logger, msgs)
    assert.equal(emptyState.prune.tools.size, 0)
    assert.equal(await loadSessionState(emptyForkId, logger), null)

    // 2. Misaligned callID between parent and fork -> fails closed
    const badParentId = nextId("ses_fork_bad_p")
    const badForkId = nextId("ses_fork_bad_c")
    const badParentState = createSessionState()
    badParentState.sessionId = badParentId
    badParentState.prune.tools.set("call_orig", 600)
    badParentState.prune.netToolIds.add("call_orig")
    badParentState.stats.toolDefaultPruneTokens = 600
    badParentState.stats.totalPruneTokens = 600
    await saveSessionState(badParentState, logger)

    const badParentMsgs = [
        assistantMsg(badParentId, "pm1", 1000, {
            tools: [{ callID: "call_orig", tool: "read", input: {}, output: "a" }],
        }),
    ]
    const badForkMsgs = [
        assistantMsg(badForkId, "fm1", 1000, {
            tools: [{ callID: "call_different", tool: "read", input: {}, output: "a" }],
        }),
    ]
    const badClient = makeForkClient({
        [badParentId]: { info: { id: badParentId, parentID: null }, messages: badParentMsgs },
        [badForkId]: {
            info: {
                id: badForkId,
                parentID: null,
                fork: { sessionID: badParentId, boundary: { type: "through", messageID: "pm1" } },
            },
            messages: badForkMsgs,
        },
    })
    const badState = createSessionState()
    await ensureSessionInitialized(badClient, badState, badForkId, logger, badForkMsgs)
    assert.equal(badState.prune.tools.size, 0)
    assert.equal(badState.stats.totalPruneTokens, 0)

    // 3. Existing persisted fork JSON takes precedence over parent state
    const existingForkId = nextId("ses_fork_existing_c")
    const existingState = createSessionState()
    existingState.sessionId = existingForkId
    existingState.prune.tools.set("call_fork_own", 123)
    existingState.prune.netToolIds.add("call_fork_own")
    existingState.stats.toolDefaultPruneTokens = 123
    existingState.stats.totalPruneTokens = 123
    await saveSessionState(existingState, logger)

    const existingClient = makeForkClient({
        [badParentId]: { info: { id: badParentId, parentID: null }, messages: badParentMsgs },
        [existingForkId]: {
            info: {
                id: existingForkId,
                parentID: null,
                fork: { sessionID: badParentId, boundary: { type: "through", messageID: "pm1" } },
            },
            messages: badParentMsgs.map((m) => ({ ...m, info: { ...m.info, sessionID: existingForkId } })),
        },
    })
    const reloaded = createSessionState()
    await ensureSessionInitialized(existingClient, reloaded, existingForkId, logger, [])
    assert.equal(reloaded.prune.tools.get("call_fork_own"), 123)
    assert.equal(reloaded.prune.tools.has("call_orig"), false)
})

test("fork inheritance deep-clones block.artifacts and remaps constraint messageId through fork alignment", async () => {
    const logger = testLogger()
    const parentId = nextId("ses_fork_art_p")
    const forkId = nextId("ses_fork_art_c")

    const parentMsgs: WithParts[] = [
        userMsg(parentId, "p_m1", 1000, "Keep v1 JSON"),
        assistantMsg(parentId, "p_m2", 2000, { text: "Understood" }),
        assistantMsg(parentId, "p_m3", 3000, { text: "Compressed b1 here" }),
    ]
    const forkMsgs: WithParts[] = [
        userMsg(forkId, "f_m1", 1000, "Keep v1 JSON"),
        assistantMsg(forkId, "f_m2", 2000, { text: "Understood" }),
        assistantMsg(forkId, "f_m3", 3000, { text: "Compressed b1 here" }),
    ]

    const parentArtifacts: BlockArtifacts = {
        modifiedFiles: [{ path: "lib/state/fork.ts", ops: ["edit"], count: 2 }],
        inspectedFiles: ["lib/state/types.ts"],
        symbols: ["remapPersistedStateForFork"],
        commands: [
            {
                command: "npm run typecheck",
                lastStatus: "ok",
                summaryLine: "0 errors",
                failCount: 0,
                runCount: 1,
            },
        ],
        constraints: [
            { messageRef: "m0001", messageId: "p_m1", text: "Keep v1 JSON" },
            { messageRef: "m0099", messageId: "p_unmapped", text: "Unmapped ref keeps text" },
        ],
    }

    const parentState = createSessionState()
    parentState.sessionId = parentId
    const b1 = makeBlock({
        blockId: 1,
        runId: 1,
        compressedTokens: 3000,
        anchorMessageId: "p_m1",
        compressMessageId: "p_m3",
        directMessageIds: ["p_m1", "p_m2"],
        effectiveMessageIds: ["p_m1", "p_m2"],
        artifacts: parentArtifacts,
    })
    parentState.prune.messages.blocksById.set(1, b1)
    parentState.prune.messages.activeBlockIds.add(1)
    parentState.prune.messages.activeByAnchorMessageId.set("p_m1", 1)
    parentState.prune.messages.byMessageId.set("p_m1", {
        tokenCount: 1500,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    parentState.prune.messages.byMessageId.set("p_m2", {
        tokenCount: 1500,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    parentState.stats.totalPruneTokens = 3000
    await saveSessionState(parentState, logger)

    const parentPersisted = await loadSessionState(parentId, logger)
    assert.ok(parentPersisted !== null)
    const alignment = buildForkMessageAlignment(parentMsgs, forkMsgs, {
        type: "through",
        messageID: "p_m3",
    })
    assert.ok(alignment !== null)

    const remapped = remapPersistedStateForFork(parentPersisted, alignment)
    assert.ok(remapped !== null)
    const remappedBlock = remapped.prune.messages?.blocksById["1"]
    assert.ok(remappedBlock?.artifacts)
    assert.deepEqual(remappedBlock.artifacts, {
        modifiedFiles: [{ path: "lib/state/fork.ts", ops: ["edit"], count: 2 }],
        inspectedFiles: ["lib/state/types.ts"],
        symbols: ["remapPersistedStateForFork"],
        commands: [
            {
                command: "npm run typecheck",
                lastStatus: "ok",
                summaryLine: "0 errors",
                failCount: 0,
                runCount: 1,
            },
        ],
        constraints: [
            { messageRef: "m0001", messageId: "f_m1", text: "Keep v1 JSON" },
            { messageRef: "m0099", text: "Unmapped ref keeps text" },
        ],
    })

    // Mutating the remapped child artifacts must not mutate the parent persisted object
    remappedBlock.artifacts.modifiedFiles[0].ops.push("write")
    remappedBlock.artifacts.inspectedFiles.push("lib/other.ts")
    remappedBlock.artifacts.symbols.push("otherSymbol")
    remappedBlock.artifacts.commands[0].failCount = 9
    remappedBlock.artifacts.constraints[0].text = "mutated"

    const parentBlockAfter = parentPersisted.prune.messages?.blocksById["1"]
    assert.deepEqual(parentBlockAfter?.artifacts, parentArtifacts)
})
