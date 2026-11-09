// --- peer_message envelope indexing, prune, and unprune tests ---
import { test as peerTest } from "node:test"
import assertPeer from "node:assert/strict"
import {
    handlePruneCommand as handlePeerPruneCommand,
    handleUnpruneCommand as handlePeerUnpruneCommand,
    resolvePruneCandidates as resolvePeerPruneCandidates,
    resolveToolPruneWork as resolvePeerToolPruneWork,
} from "../lib/commands/prune"
import {
    prune as prunePeerMessages,
    PRUNED_TOOL_OUTPUT_REPLACEMENT as PEER_PRUNED_REPLACEMENT,
    PEER_MESSAGE_TOOL_NAME,
    isPeerMessageEnvelopePart,
    splitPeerMessageEnvelope,
} from "../lib/messages/prune"
import { syncToolCache as syncPeerToolCache } from "../lib/state/tool-cache"
import { countTokens as countPeerTokens } from "../lib/token-utils"
import { createSessionState, type WithParts as PeerWithParts } from "../lib/state"
import * as pruneHelpers from "./prune-helpers"

const peerNoopLogger: any = (pruneHelpers as any).noopLogger ?? {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
    saveContext: () => {},
}

function buildPeerConfig(): any {
    const h = pruneHelpers as any
    if (typeof h.buildConfig === "function") return h.buildConfig()
    if (typeof h.makeConfig === "function") return h.makeConfig()
    if (typeof h.createConfig === "function") return h.createConfig()
    if (h.defaultConfig && typeof h.defaultConfig === "object") {
        return structuredClone(h.defaultConfig)
    }
    return {
        enabled: true,
        debug: false,
        pruneNotification: "minimal",
        pruneNotificationType: "chat",
        commands: { enabled: true, protectedTools: [] },
        manualMode: { enabled: false, automaticStrategies: true },
        turnProtection: { enabled: false, turns: 0 },
        protectedFilePatterns: [],
        experimental: { allowSubAgents: false, customPrompts: false },
        llm: {},
        tools: { settings: { protectedTools: [] } },
        compress: {
            mode: "range",
            permission: "allow",
            showCompression: false,
            summaryBuffer: true,
            maxContextLimit: "80%",
            minContextLimit: 50000,
            maxProtectedTokens: 50000,
            minSavingsThreshold: 0.5,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            protectUserMessages: false,
            protectedTools: [],
        },
        strategies: {
            deduplication: { enabled: false, protectedTools: [] },
            purgeErrors: { enabled: false, turns: 4, protectedTools: [] },
            staleTools: { enabled: false, turns: 4, protectedTools: [] },
            prune: {
                permission: "ask",
                nudgeEnabled: true,
                nudgeFrequency: 5,
                minContextLimit: 50000,
                minSavingsRatio: 0.2,
            },
        },
    }
}

function buildPeerState(currentTurn = 2): any {
    const h = pruneHelpers as any
    if (typeof h.buildState === "function") return h.buildState(currentTurn)
    if (typeof h.makeState === "function") return h.makeState(currentTurn)
    const st = createSessionState()
    st.sessionId = "ses_test"
    st.currentTurn = currentTurn
    return st
}

function makePeerClient(): { client: any; sent: Array<{ text: string }> } {
    const h = pruneHelpers as any
    if (typeof h.makeClient === "function") return h.makeClient()
    const sent: Array<{ text: string }> = []
    const client = {
        session: {
            prompt: async (arg: any) => {
                const parts = arg?.body?.parts ?? arg?.parts ?? []
                const text = parts.map((p: any) => p.text ?? "").join("\n")
                sent.push({ text })
                return { data: {} }
            },
            messages: async () => ({ data: [] }),
        },
        tui: {
            showToast: async () => ({}),
        },
    }
    return { client, sent }
}

function peerAssistantMsg(id: string, parts: any[], created = 2): PeerWithParts {
    const h = pruneHelpers as any
    if (typeof h.assistantMsg === "function") return h.assistantMsg(id, parts, created)
    return {
        info: {
            id,
            sessionID: "ses_test",
            role: "assistant",
            agent: "build",
            modelID: "gpt-5",
            providerID: "openai",
            time: { created, completed: created },
        } as any,
        parts,
    }
}

function peerToolPart(callID: string, tool: string, status: string, output: string): any {
    const h = pruneHelpers as any
    if (typeof h.toolPart === "function") return h.toolPart(callID, tool, status, output)
    return {
        id: `prt_${callID}`,
        sessionID: "ses_test",
        messageID: "msg_a",
        type: "tool",
        callID,
        tool,
        state: {
            status,
            input: { filePath: "/tmp/file.txt" },
            output,
            time: { start: 1, end: 2 },
        },
    }
}

function peerUserMsg(
    id: string,
    headerLine: string,
    body: string,
    created = 1,
): PeerWithParts {
    const baseId = `${id}_prt`
    return {
        info: {
            id,
            sessionID: "ses_test",
            role: "user",
            agent: "build",
            model: { providerID: "openai", modelID: "gpt-5" },
            time: { created },
        } as any,
        parts: [
            {
                id: baseId,
                sessionID: "ses_test",
                messageID: id,
                type: "text",
                text: `${headerLine}\n`,
                synthetic: false,
                ignored: true,
                metadata: { peerHeader: true },
            } as any,
            {
                id: `${baseId}_env`,
                sessionID: "ses_test",
                messageID: id,
                type: "text",
                text: `${headerLine}\n${body}`,
                synthetic: true,
            } as any,
        ],
    }
}

peerTest("peer_message: recognizes [Peer message · pair ...] and [Dedicated pair ...] envelopes while ignoring Part 0 (ignored: true)", () => {
    const peerHeader = "[Peer message · pair alpha · from critic (claude-opus-4-6) · turn 1/6]"
    const dedicatedHeader = "[Dedicated pair review-1 · from critic (claude-opus-4-6) · turn 2/6]"
    const body = "Detailed review findings ".repeat(80)

    const msg1 = peerUserMsg("msg_u1", peerHeader, body, 1)
    const msg2 = peerUserMsg("msg_u2", dedicatedHeader, body, 3)

    assertPeer.equal(isPeerMessageEnvelopePart(msg1.parts[0]), false)
    assertPeer.equal(isPeerMessageEnvelopePart(msg1.parts[1]), true)
    assertPeer.equal(isPeerMessageEnvelopePart(msg2.parts[0]), false)
    assertPeer.equal(isPeerMessageEnvelopePart(msg2.parts[1]), true)

    const split = splitPeerMessageEnvelope((msg1.parts[1] as any).text)
    assertPeer.equal(split.headerLine, peerHeader)
    assertPeer.equal(split.body, body)

    const messages: PeerWithParts[] = [
        msg1,
        peerAssistantMsg(
            "msg_a1",
            [
                { id: "s1", sessionID: "ses_test", messageID: "msg_a1", type: "step-start" } as any,
                peerToolPart("call_read", "read", "completed", "file output ".repeat(40)),
            ],
            2,
        ),
        msg2,
        peerAssistantMsg(
            "msg_a2",
            [
                { id: "s2", sessionID: "ses_test", messageID: "msg_a2", type: "step-start" } as any,
                {
                    id: "t2",
                    sessionID: "ses_test",
                    messageID: "msg_a2",
                    type: "text",
                    text: "Addressed dedicated pair feedback.",
                } as any,
            ],
            4,
        ),
    ]

    const state = buildPeerState(2)
    const config = buildPeerConfig()
    syncPeerToolCache(state, config, peerNoopLogger, messages)

    assertPeer.equal(state.toolParameters.has("msg_u1_prt"), false)
    assertPeer.equal(state.toolParameters.has("msg_u2_prt"), false)

    const entry1 = state.toolParameters.get("msg_u1_prt_env")
    const entry2 = state.toolParameters.get("msg_u2_prt_env")
    const expectedNetTokens = Math.max(
        0,
        countPeerTokens(body) - countPeerTokens(PEER_PRUNED_REPLACEMENT),
    )

    assertPeer.equal(entry1?.tool, PEER_MESSAGE_TOOL_NAME)
    assertPeer.equal(entry1?.status, "completed")
    assertPeer.equal(entry1?.turn, 0)
    assertPeer.equal(entry1?.tokenCount, expectedNetTokens)

    assertPeer.equal(entry2?.tool, PEER_MESSAGE_TOOL_NAME)
    assertPeer.equal(entry2?.status, "completed")
    assertPeer.equal(entry2?.turn, 1)
    assertPeer.equal(entry2?.tokenCount, expectedNetTokens)
})

peerTest("peer_message: prunes answered peer_message parts via /dcp prune and /dcp prune all while preserving headerLine and restoring via /dcp unprune", async () => {
    const peerHeader = "[Peer message · pair alpha · from critic (claude-opus-4-6) · turn 1/6]"
    const dedicatedHeader = "[Dedicated pair review-1 · from critic (claude-opus-4-6) · turn 2/6]"
    const body1 = "First peer review body with actionable notes. ".repeat(60)
    const body2 = "Second dedicated pair review body with detailed notes. ".repeat(60)
    const unansweredHeader = "[Peer message · pair alpha · from critic (claude-opus-4-6) · turn 3/6]"
    const unansweredBody = "Unanswered tail peer message body that must stay intact. ".repeat(50)

    const makeMessages = (): PeerWithParts[] => [
        peerUserMsg("msg_u1", peerHeader, body1, 1),
        peerAssistantMsg(
            "msg_a1",
            [
                { id: "s1", sessionID: "ses_test", messageID: "msg_a1", type: "step-start" } as any,
                peerToolPart("call_read", "read", "completed", "read content ".repeat(30)),
            ],
            2,
        ),
        peerUserMsg("msg_u2", dedicatedHeader, body2, 3),
        peerAssistantMsg(
            "msg_a2",
            [
                { id: "s2", sessionID: "ses_test", messageID: "msg_a2", type: "step-start" } as any,
                {
                    id: "t2",
                    sessionID: "ses_test",
                    messageID: "msg_a2",
                    type: "text",
                    text: "Applied second round changes.",
                } as any,
            ],
            4,
        ),
        peerUserMsg("msg_u3_tail", unansweredHeader, unansweredBody, 5),
    ]

    const state = buildPeerState(3)
    const config = buildPeerConfig()
    const { client, sent } = makePeerClient()
    const messages = makeMessages()

    await handlePeerPruneCommand({
        client,
        state,
        config,
        logger: peerNoopLogger,
        sessionId: "ses_test",
        messages,
        args: ["--older-than", "1", "--tools", "peer_message"],
        workingDirectory: "/tmp",
    })

    assertPeer.equal(state.prune.tools.has("msg_u1_prt_env"), true)
    assertPeer.equal(state.prune.tools.has("msg_u2_prt_env"), true)
    assertPeer.equal(state.prune.tools.has("msg_u3_tail_prt_env"), false)
    assertPeer.ok(sent.at(-1)?.text.includes("Pruned 2 tool(s)"))

    const outbound = makeMessages()
    const prunedIds = prunePeerMessages(state, peerNoopLogger, config, outbound)
    assertPeer.ok(prunedIds.includes("msg_u1_prt_env"))
    assertPeer.ok(prunedIds.includes("msg_u2_prt_env"))
    assertPeer.ok(!prunedIds.includes("msg_u3_tail_prt_env"))

    assertPeer.equal(
        (outbound[0].parts[1] as any).text,
        `${peerHeader}\n${PEER_PRUNED_REPLACEMENT}`,
    )
    assertPeer.equal(
        (outbound[2].parts[1] as any).text,
        `${dedicatedHeader}\n${PEER_PRUNED_REPLACEMENT}`,
    )
    assertPeer.equal((outbound[4].parts[1] as any).text, `${unansweredHeader}\n${unansweredBody}`)

    await handlePeerUnpruneCommand({
        client,
        state,
        config,
        logger: peerNoopLogger,
        sessionId: "ses_test",
        messages,
        args: [],
    })

    assertPeer.equal(state.prune.tools.has("msg_u1_prt_env"), false)
    assertPeer.equal(state.prune.tools.has("msg_u2_prt_env"), false)

    const restoredOutbound = makeMessages()
    prunePeerMessages(state, peerNoopLogger, config, restoredOutbound)
    assertPeer.equal((restoredOutbound[0].parts[1] as any).text, `${peerHeader}\n${body1}`)
    assertPeer.equal((restoredOutbound[2].parts[1] as any).text, `${dedicatedHeader}\n${body2}`)

    // Also verify /dcp prune all includes peer_message
    await handlePeerPruneCommand({
        client,
        state,
        config,
        logger: peerNoopLogger,
        sessionId: "ses_test",
        messages,
        args: ["all"],
        workingDirectory: "/tmp",
    })
    assertPeer.equal(state.prune.tools.has("msg_u1_prt_env"), true)
    assertPeer.equal(state.prune.tools.has("msg_u2_prt_env"), true)
    assertPeer.equal(state.prune.tools.has("msg_u3_tail_prt_env"), false)
})

peerTest("peer_message: computes token delta from body only, respects excludeActiveTurn, and skips --skip-tool-outputs", () => {
    const header = "[Peer message · pair alpha · from critic (claude-opus-4-6) · turn 1/6]"
    const body = "Peer review payload body ".repeat(50)
    const messages: PeerWithParts[] = [
        peerUserMsg("msg_u1", header, body, 1),
        peerAssistantMsg(
            "msg_a1",
            [
                { id: "s1", sessionID: "ses_test", messageID: "msg_a1", type: "step-start" } as any,
                { id: "t1", sessionID: "ses_test", messageID: "msg_a1", type: "text", text: "ok" } as any,
            ],
            2,
        ),
        peerUserMsg("msg_u2_active", header, body, 3),
        peerAssistantMsg(
            "msg_a2_in_progress",
            [
                { id: "s2", sessionID: "ses_test", messageID: "msg_a2_in_progress", type: "step-start" } as any,
                peerToolPart("call_dcp", "dcp_prune", "running", ""),
            ],
            4,
        ),
    ]
    const state = buildPeerState(2)
    const config = buildPeerConfig()
    syncPeerToolCache(state, config, peerNoopLogger, messages)

    // With excludeActiveTurnPeerMessages: true (as used by dcp_prune), msg_u2_active at the active turn is protected
    const activeExcluded = resolvePeerPruneCandidates(state, config, messages, {
        olderThan: 1,
        toolGlobs: ["peer_message"],
        excludeActiveTurnPeerMessages: true,
    })
    assertPeer.deepEqual(
        activeExcluded.candidates.map((c) => c.id),
        ["msg_u1_prt_env"],
    )

    const work = resolvePeerToolPruneWork(state, messages, activeExcluded.candidates, false, true)
    const expected = Math.max(0, countPeerTokens(body) - countPeerTokens(PEER_PRUNED_REPLACEMENT))
    assertPeer.equal(work.length, 1)
    assertPeer.deepEqual(work[0].delta, {
        defaultTokens: expected,
        argumentTokens: 0,
        totalTokens: expected,
        defaultChanged: true,
        argumentsChanged: false,
    })

    const skippedRes = resolvePeerPruneCandidates(state, config, messages, {
        olderThan: 1,
        toolGlobs: ["peer_message"],
        skipToolOutputs: true,
    })
    assertPeer.equal(skippedRes.candidates.length, 0)
    assertPeer.equal(skippedRes.excludedToolIds?.has("msg_u1_prt_env"), true)
})
