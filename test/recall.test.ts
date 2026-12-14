import "./prune-env"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { createAgentPruneTool } from "../lib/agent-prune"
import { applyCompressionState, wrapCompressedSummary } from "../lib/compress/state"
import { assignMessageRefs } from "../lib/message-ids"
import { prune } from "../lib/messages/prune"
import { appendReminderToToolPart } from "../lib/messages/utils"
import {
    compileRecallQuery,
    createDcpRecallTool,
    DCP_RECALL_DESCRIPTION,
    executeRecallQuery,
    MAX_RECALL_LINE_CHARS,
    MAX_RECALL_OUTPUT_CHARS,
    normalizeRecallRef,
    parseLineRange,
} from "../lib/recall"
import {
    createSessionState,
    saveSessionState,
    SessionStateStore,
    type SessionState,
    type WithParts,
} from "../lib/state"
import { resetOnCompaction } from "../lib/state/utils"
import { buildPruneConfig, testLogger } from "./prune-helpers"

function makeUserMsg(
    sessionID: string,
    id: string,
    text: string,
    created: number,
    opts?: { partId?: string; synthetic?: boolean; agent?: string },
): WithParts {
    return {
        info: {
            id,
            sessionID,
            role: "user",
            agent: opts?.agent ?? "build",
            model: { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
            time: { created },
        } as any,
        parts: [
            {
                id: opts?.partId ?? `${id}_text`,
                sessionID,
                messageID: id,
                type: "text",
                text,
                ...(opts?.synthetic ? { synthetic: true } : {}),
            } as any,
        ],
    } as WithParts
}

function makeAssistantToolMsg(
    sessionID: string,
    id: string,
    created: number,
    tools: Array<{
        callID: string
        tool: string
        input?: Record<string, unknown>
        output?: string
        status?: "completed" | "error"
        error?: string
    }>,
    assistantText?: string,
    agent = "build",
): WithParts {
    const parts: any[] = [{ id: `${id}_step`, sessionID, messageID: id, type: "step-start" }]
    for (const t of tools) {
        parts.push({
            id: `${id}_tool_${t.callID}`,
            sessionID,
            messageID: id,
            type: "tool",
            callID: t.callID,
            tool: t.tool,
            state:
                t.status === "error"
                    ? {
                          status: "error",
                          input: t.input ?? {},
                          error: t.error ?? "Command failed",
                          time: { start: created, end: created + 1 },
                      }
                    : {
                          status: "completed",
                          input: t.input ?? {},
                          output: t.output ?? "",
                          time: { start: created, end: created + 1 },
                      },
        })
    }
    if (assistantText) {
        parts.push({
            id: `${id}_text`,
            sessionID,
            messageID: id,
            type: "text",
            text: assistantText,
        })
    }
    return {
        info: {
            id,
            sessionID,
            role: "assistant",
            agent,
            mode: agent,
            providerID: "anthropic",
            modelID: "claude-sonnet-4-5",
            time: { created, completed: created + 2 },
        } as any,
        parts,
    } as WithParts
}

function addBlock(
    state: SessionState,
    opts: {
        blockId: number
        topic: string
        messageIds: string[]
        toolIds?: string[]
        consumedBlockIds?: number[]
        compressMessageId?: string
    },
): void {
    const anchor = opts.messageIds[0]!
    const messageTokenById = new Map(opts.messageIds.map((id) => [id, 200]))
    applyCompressionState(
        state,
        {
            topic: opts.topic,
            startId: "m0001",
            endId: "m0002",
            mode: "range",
            runId: opts.blockId,
            compressMessageId: opts.compressMessageId ?? "a_compress",
            summaryTokens: 40,
        },
        {
            startReference: { kind: "message", rawIndex: 0, messageId: anchor },
            endReference: {
                kind: "message",
                rawIndex: opts.messageIds.length - 1,
                messageId: opts.messageIds[opts.messageIds.length - 1],
            },
            messageIds: opts.messageIds,
            messageTokenById,
            toolIds: opts.toolIds ?? [],
            requiredBlockIds: opts.consumedBlockIds ?? [],
        },
        anchor,
        opts.blockId,
        wrapCompressedSummary(opts.blockId, `Summary of ${opts.topic}`, opts.topic),
        opts.consumedBlockIds ?? [],
    )
}

function makeStubClient(
    messagesBySession: Map<string, WithParts[]>,
    sessionInfoBySession: Map<string, any>,
) {
    return {
        session: {
            async messages({ path }: { path: { id: string } }) {
                return { data: structuredClone(messagesBySession.get(path.id) ?? []) }
            },
            async get({ path }: { path: { id: string } }) {
                return {
                    data: sessionInfoBySession.get(path.id) ?? {
                        id: path.id,
                        parentID: null,
                        permission: [],
                    },
                }
            },
        },
    }
}

function makeToolCtx(sessionID: string, opts?: { agent?: string; onAsk?: () => void }) {
    return {
        sessionID,
        messageID: "a_current",
        agent: opts?.agent ?? "build",
        directory: "/repo",
        worktree: "/repo",
        abort: new AbortController().signal,
        metadata() {},
        async ask() {
            opts?.onAsk?.()
            throw new Error("toolCtx.ask must not be called by read-only dcp_recall")
        },
    } as any
}

test("tool description stays within 500 chars and documents all 4 example forms", () => {
    assert.ok(
        DCP_RECALL_DESCRIPTION.length <= 500,
        `expected <= 500 chars, got ${DCP_RECALL_DESCRIPTION.length}`,
    )
    assert.match(DCP_RECALL_DESCRIPTION, /substring or \/regex\//)
    assert.match(DCP_RECALL_DESCRIPTION, /\{\}/)
    assert.match(DCP_RECALL_DESCRIPTION, /"query": "AssertionError"/)
    assert.match(DCP_RECALL_DESCRIPTION, /"ref": "b1", "query": "pytest"/)
    assert.match(DCP_RECALL_DESCRIPTION, /"lines": "tail:40"/)
})

test("normalizeRecallRef handles forgiving block, message, global, pruned, and item refs", () => {
    assert.deepEqual(normalizeRecallRef(undefined), { kind: "all" })
    assert.deepEqual(normalizeRecallRef("  "), { kind: "all" })
    assert.deepEqual(normalizeRecallRef("ALL"), { kind: "all" })
    assert.deepEqual(normalizeRecallRef("Pruned"), { kind: "pruned" })
    assert.deepEqual(normalizeRecallRef("(b1)"), { kind: "block", blockId: "b1", blockNum: 1 })
    assert.deepEqual(normalizeRecallRef("B12"), { kind: "block", blockId: "b12", blockNum: 12 })
    assert.deepEqual(normalizeRecallRef("(b1 — Auth refactor)"), {
        kind: "block",
        blockId: "b1",
        blockNum: 1,
    })
    assert.deepEqual(normalizeRecallRef("[m4]"), { kind: "message", messageRef: "m0004" })
    assert.deepEqual(normalizeRecallRef("M0004"), { kind: "message", messageRef: "m0004" })
    assert.deepEqual(normalizeRecallRef("call_abc12345"), { kind: "item", id: "call_abc12345" })
})

test("parseLineRange parses spans, open ends, single lines, tail:N, and rejects invalid specs cleanly", () => {
    assert.deepEqual(parseLineRange(undefined), { ok: true, range: undefined })
    assert.deepEqual(parseLineRange("1-80"), { ok: true, range: { kind: "span", start: 1, end: 80 } })
    assert.deepEqual(parseLineRange("80-"), {
        ok: true,
        range: { kind: "span", start: 80, end: Infinity },
    })
    assert.deepEqual(parseLineRange("42"), { ok: true, range: { kind: "span", start: 42, end: 42 } })
    assert.deepEqual(parseLineRange("TAIL:40"), { ok: true, range: { kind: "tail", count: 40 } })

    for (const bad of ["abc", "0-10", "50-20", "tail:0", "-5"]) {
        const res = parseLineRange(bad)
        assert.equal(res.ok, false, `expected invalid lines for ${bad}`)
        if (!res.ok) {
            assert.match(res.error, /Invalid lines format/)
        }
    }
})

test("compileRecallQuery supports substring and safe regex while rejecting overlong, bad-flag, syntax-error, and ReDoS patterns", () => {
    const sub = compileRecallQuery("AssertionError")
    assert.equal(sub.ok, true)
    if (sub.ok && sub.matcher) {
        const hit = sub.matcher.match("  assertionerror: expected 1")
        assert.equal(hit.matched, true)
        assert.equal(hit.matchIndex, 2)
    }

    const rx = compileRecallQuery("/(error|warn):\\s+\\d+/i")
    assert.equal(rx.ok, true)
    if (rx.ok && rx.matcher) {
        assert.equal(rx.matcher.match("WARN: 42 failed").matched, true)
    }

    const overlong = compileRecallQuery("x".repeat(257))
    assert.equal(overlong.ok, false)

    const badFlags = compileRecallQuery("/foo/g")
    assert.equal(badFlags.ok, false)

    const syntaxErr = compileRecallQuery("/[unclosed/")
    assert.equal(syntaxErr.ok, false)

    for (const redos of ["/(a+)+$/", "/(\\w+)+/", "/(.*)*/", "/(a|aa)+/"]) {
        const res = compileRecallQuery(redos)
        assert.equal(res.ok, false, `expected ReDoS rejection for ${redos}`)
    }
})

test("overview ({}) and ref='pruned' list active bN blocks and standalone pruned tools/peers chronologically without duplicating bN tools", () => {
    const sid = "ses_overview"
    const state = createSessionState()
    state.sessionId = sid

    const messages: WithParts[] = [
        makeUserMsg(sid, "u1", "Investigate auth failure", 10),
        makeAssistantToolMsg(sid, "a1", 20, [
            {
                callID: "call_in_block_01",
                tool: "bash",
                input: { command: "pytest tests/auth.py" },
                output: "FAILED tests/auth.py::test_login - TokenExpiredError",
            },
        ]),
        makeUserMsg(
            sid,
            "u_peer",
            "[Peer message · pair agy:1 -> build]\nDetailed peer handback with root cause line 99",
            30,
            { partId: "prt_peer_01" },
        ),
        makeAssistantToolMsg(sid, "a2", 40, [
            {
                callID: "call_standalone_01",
                tool: "shell",
                input: { command: "npm test" },
                output: "line1\nline2\nAssertionError: mismatch",
            },
        ]),
    ]

    assignMessageRefs(state, messages)
    // Tool inside b1 was ALSO pruned before compression — must not duplicate under standalone pruned
    state.prune.tools.set("call_in_block_01", 50)
    addBlock(state, {
        blockId: 1,
        topic: "Auth investigation",
        messageIds: ["u1", "a1"],
        toolIds: [], // intentionally empty as resolveSelection skips already-pruned tools
    })
    state.prune.tools.set("prt_peer_01", 60)
    state.prune.tools.set("call_standalone_01", 80)

    const overview = executeRecallQuery(state, messages, {})
    assert.match(overview, /1 active block\(s\), 2 standalone pruned item\(s\)/)
    assert.match(overview, /b1 \| Auth investigation \| 2 msgs, 1 tools/)
    assert.match(overview, /prt_peer_01 \| peer_message\(/)
    assert.match(overview, /call_standalone_01 \| shell\(npm test\) \| output/)
    assert.doesNotMatch(overview, /call_in_block_01/)

    const prunedOnly = executeRecallQuery(state, messages, { ref: "pruned" })
    assert.match(prunedOnly, /2 standalone item\(s\)/)
    assert.match(prunedOnly, /prt_peer_01/)
    assert.match(prunedOnly, /call_standalone_01/)
    assert.doesNotMatch(prunedOnly, /call_in_block_01/)

    // Index pagination with lines
    const page1 = executeRecallQuery(state, messages, { ref: "pruned", lines: "1-1" })
    assert.match(page1, /L1:.*prt_peer_01/)
    assert.doesNotMatch(page1, /call_standalone_01/)

    // Empty state returns friendly non-throwing message
    const emptyState = createSessionState()
    emptyState.sessionId = "ses_empty"
    const emptyOut = executeRecallQuery(emptyState, [makeUserMsg("ses_empty", "u0", "hi", 1)], {})
    assert.match(emptyOut, /No compressed blocks or pruned tool calls/)
})

test("global { query } and scoped { ref: 'b1', query } find tools pruned BEFORE compression into bN, merge ±2 windows, and cap at 8 windows per item", () => {
    const sid = "ses_search"
    const state = createSessionState()
    state.sessionId = sid

    const manyHits = Array.from({ length: 120 }, (_, i) =>
        i % 10 === 0 ? `NEEDLE hit #${i / 10 + 1}` : `filler line ${i + 1}`,
    ).join("\n")

    const messages: WithParts[] = [
        makeUserMsg(sid, "u1", "Check payment logs", 10),
        makeAssistantToolMsg(sid, "a1", 20, [
            {
                callID: "call_prepruned_in_b1",
                tool: "bash",
                input: { command: "pytest tests/pay.py" },
                output: "setup ok\ncontext before\nNEEDLE inside pre-pruned b1 tool\ncontext after\ndone",
            },
        ]),
        makeUserMsg(sid, "u2", "Run full suite", 30),
        makeAssistantToolMsg(sid, "a2", 40, [
            {
                callID: "call_noisy_pruned",
                tool: "shell",
                input: { command: "grep NEEDLE" },
                output: manyHits,
            },
        ]),
    ]

    assignMessageRefs(state, messages)
    state.prune.tools.set("call_prepruned_in_b1", 100)
    // effectiveToolIds intentionally omits call_prepruned_in_b1 (matching lib/compress/search.ts)
    addBlock(state, {
        blockId: 1,
        topic: "Payment check",
        messageIds: ["u1", "a1"],
        toolIds: [],
    })
    state.prune.tools.set("call_noisy_pruned", 500)

    const globalRes = executeRecallQuery(state, messages, { query: "needle" })
    assert.match(globalRes, /b1 \| call_prepruned_in_b1 \| bash\(pytest tests\/pay\.py\)/)
    assert.match(globalRes, /L2: context before/)
    assert.match(globalRes, /L3: NEEDLE inside pre-pruned b1 tool/)
    assert.match(globalRes, /L4: context after/)
    assert.match(globalRes, /pruned \| call_noisy_pruned/)
    assert.match(globalRes, /\[\+4 more matches in call_noisy_pruned/)

    const b1Scoped = executeRecallQuery(state, messages, { ref: "(b1 — Payment check)", query: "/NEEDLE inside/i" })
    assert.match(b1Scoped, /call_prepruned_in_b1/)
    assert.doesNotMatch(b1Scoped, /call_noisy_pruned/)

    const prunedScoped = executeRecallQuery(state, messages, { ref: "pruned", query: "NEEDLE" })
    assert.match(prunedScoped, /call_noisy_pruned/)
    assert.doesNotMatch(prunedScoped, /call_prepruned_in_b1/)
})

test("multi-hop consolidated blocks (b1 -> b2 -> b4) resolve transitively with note, and decompressed blocks report already active", () => {
    const sid = "ses_rollup"
    const state = createSessionState()
    state.sessionId = sid

    const messages: WithParts[] = [
        makeUserMsg(sid, "u1", "First milestone requirements", 10),
        makeAssistantToolMsg(
            sid,
            "a1",
            20,
            [
                {
                    callID: "call_m1_01",
                    tool: "bash",
                    input: { command: "echo milestone1" },
                    output: "milestone1-secret-token",
                },
            ],
            "Completed milestone 1",
        ),
        makeUserMsg(sid, "u2", "Second milestone", 30),
        makeAssistantToolMsg(sid, "a2", 40, [], "Completed milestone 2"),
        makeUserMsg(sid, "u3", "Decompressed section", 50),
        makeAssistantToolMsg(sid, "a3", 60, [], "Now live again"),
    ]
    assignMessageRefs(state, messages)

    // b1 covers u1..a1; b2 consumes b1 + u2..a2; b4 consumes b2
    addBlock(state, { blockId: 1, topic: "M1", messageIds: ["u1", "a1"], toolIds: ["call_m1_01"] })
    addBlock(state, {
        blockId: 2,
        topic: "M1+M2",
        messageIds: ["u1", "a1", "u2", "a2"],
        toolIds: ["call_m1_01"],
        consumedBlockIds: [1],
    })
    addBlock(state, {
        blockId: 4,
        topic: "Rollup M1-M2",
        messageIds: ["u1", "a1", "u2", "a2"],
        toolIds: ["call_m1_01"],
        consumedBlockIds: [2],
    })
    // b5 was decompressed by user
    addBlock(state, { blockId: 5, topic: "Decompressed", messageIds: ["u3", "a3"] })
    const b5 = state.prune.messages.blocksById.get(5)!
    b5.active = false
    b5.deactivatedByUser = true
    state.prune.messages.activeBlockIds.delete(5)

    const b1Toc = executeRecallQuery(state, messages, { ref: "b1" })
    assert.match(b1Toc, /\(note: b1 was consolidated into b4\)/)
    assert.match(b1Toc, /call_m1_01/)

    const b1Transcript = executeRecallQuery(state, messages, { ref: "(b1)", lines: "1-20" })
    assert.match(b1Transcript, /\(note: b1 was consolidated into b4\)/)
    assert.match(b1Transcript, /milestone1-secret-token/)

    const b5Out = executeRecallQuery(state, messages, { ref: "b5" })
    assert.match(b5Out, /b5 was decompressed — its original messages are already active/)

    const b99Out = executeRecallQuery(state, messages, { ref: "b99" })
    assert.match(b99Out, /Block b99 not found/)
    assert.match(b99Out, /b4/)
    assert.match(b99Out, /dcp_recall\(\{\}\)/)
})

test("direct recall supports pruned --tool-arguments (patch/write/edit/peer_send), peer_message part.id, [mNNNN], unique/ambiguous prefixes, and live unpruned callIDs", () => {
    const sid = "ses_direct"
    const state = createSessionState()
    state.sessionId = sid

    const patchBody = [
        "*** Begin Patch",
        "*** Update File: lib/auth.ts",
        "@@",
        "-const strict = false",
        "+const strict = true",
        "*** End Patch",
    ].join("\n")

    const messages: WithParts[] = [
        makeUserMsg(sid, "u1", "Never break backward compatibility with v1 JSON files.", 10),
        makeAssistantToolMsg(sid, "a1", 20, [
            {
                callID: "call_patch_unique_111",
                tool: "apply_patch",
                input: { patchText: patchBody },
                output: "Success. Updated 1 file.",
            },
            {
                callID: "call_shared_prefix_aaa",
                tool: "write",
                input: { filePath: "a.ts", content: "export const A = 1\n" },
                output: "Wrote a.ts",
            },
            {
                callID: "call_shared_prefix_bbb",
                tool: "edit",
                input: { filePath: "b.ts", oldString: "oldVal", newString: "newVal" },
                output: "Edited b.ts",
            },
            {
                callID: "call_peer_send_001",
                tool: "peer_send",
                input: { peer: "agy:1", message: "Full task brief for peer worker" },
                output: "Queued",
            },
            {
                callID: "call_live_visible_001",
                tool: "read",
                input: { filePath: "README.md" },
                output: "Already in context",
            },
        ]),
        makeUserMsg(
            sid,
            "u_peer",
            "[Peer message · pair agy:1 -> build]\nExact peer findings: line 123 fails",
            30,
            { partId: "prt_peer_envelope_42" },
        ),
    ]

    assignMessageRefs(state, messages)
    state.prune.toolArguments.set("call_patch_unique_111", 120)
    state.prune.toolArguments.set("call_shared_prefix_aaa", 50)
    state.prune.tools.set("call_shared_prefix_aaa", 20)
    state.prune.toolArguments.set("call_shared_prefix_bbb", 50)
    state.prune.toolArguments.set("call_peer_send_001", 80)
    state.prune.tools.set("prt_peer_envelope_42", 40)

    // Patch pruned args: unified ### INPUT + ### OUTPUT with line range note
    const patchRes = executeRecallQuery(state, messages, { ref: "call_patch_uni" })
    assert.match(patchRes, /\[Recall: call_patch_unique_111 \| apply_patch\(lib\/auth\.ts\)\]/)
    assert.match(patchRes, /\[input: L1-L7, output: L8-L9\]/)
    assert.match(patchRes, /L1: ### INPUT/)
    assert.match(patchRes, /\+const strict = true/)
    assert.match(patchRes, /L8: ### OUTPUT/)
    assert.match(patchRes, /L9: Success\. Updated 1 file\./)

    // Ambiguous >= 8-char prefix lists candidates instead of throwing
    const ambig = executeRecallQuery(state, messages, { ref: "call_shared_prefix" })
    assert.match(ambig, /Ambiguous ref prefix/)
    assert.match(ambig, /call_shared_prefix_aaa/)
    assert.match(ambig, /call_shared_prefix_bbb/)

    // Edit & peer_send pruned args
    const editRes = executeRecallQuery(state, messages, { ref: "call_shared_prefix_bbb" })
    assert.match(editRes, /--- oldString ---/)
    assert.match(editRes, /newVal/)

    const peerSendRes = executeRecallQuery(state, messages, { ref: "call_peer_send_001" })
    assert.match(peerSendRes, /Full task brief for peer worker/)

    // Pruned peer_message text part
    const peerMsgRes = executeRecallQuery(state, messages, { ref: "prt_peer_envelope_42" })
    assert.match(peerMsgRes, /Exact peer findings: line 123 fails/)

    // [mNNNN] message recall (forgiving "[m1]" -> "m0001")
    const msgRes = executeRecallQuery(state, messages, { ref: "[m1]" })
    assert.match(msgRes, /\[Recall message: m0001 \(user\)\]/)
    assert.match(msgRes, /Never break backward compatibility with v1 JSON files\./)

    // Live unpruned callID explains it is already visible verbatim
    const liveRes = executeRecallQuery(state, messages, { ref: "call_live_visible_001" })
    assert.match(liveRes, /not pruned or compressed — its full output is already visible verbatim/)

    // Combined lines + query preserves original L<n> numbers
    const sliceQuery = executeRecallQuery(state, messages, {
        ref: "call_patch_unique_111",
        lines: "4-9",
        query: "strict = true",
    })
    assert.match(sliceQuery, /L6: \+const strict = true/)
    assert.doesNotMatch(sliceQuery, /L1: ### INPUT/)
})

test("caps responses at 12,000 chars with exact continuation hints and centers >1,000-char minified lines around query matches", () => {
    const sid = "ses_caps"
    const state = createSessionState()
    state.sessionId = sid

    // Review Focus #1: ultra-long minified line (> 30,000 chars) with match at char 25,000
    const minifiedLine =
        `${"a".repeat(25_000)}TARGET_MARKER_AT_25K${"b".repeat(5_000)}`
    const multiLineBig = Array.from(
        { length: 400 },
        (_, i) => `row ${String(i + 1).padStart(4, "0")} ${"x".repeat(80)}`,
    ).join("\n")

    const messages: WithParts[] = [
        makeUserMsg(sid, "u1", "Inspect bundle", 10),
        makeAssistantToolMsg(sid, "a1", 20, [
            {
                callID: "call_minified_01",
                tool: "read",
                input: { filePath: "dist/bundle.min.js" },
                output: `header line\n${minifiedLine}\nfooter line`,
            },
            {
                callID: "call_big_log_01",
                tool: "shell",
                input: { command: "pytest -vv" },
                output: multiLineBig,
            },
        ]),
    ]

    assignMessageRefs(state, messages)
    state.prune.tools.set("call_minified_01", 9000)
    state.prune.tools.set("call_big_log_01", 9000)

    // Query mode centers around char 25,000 inside a <= 1,000-char line window
    const queryMinified = executeRecallQuery(state, messages, {
        ref: "call_minified_01",
        query: "TARGET_MARKER_AT_25K",
    })
    assert.ok(queryMinified.length <= MAX_RECALL_OUTPUT_CHARS)
    assert.match(queryMinified, /L2: \.\.\..*TARGET_MARKER_AT_25K.*\.\.\. \[line truncated: 30020 chars\]/)
    const l2QueryLine = queryMinified.split("\n").find((line) => line.startsWith("L2: "))!
    assert.ok(
        l2QueryLine.length <= MAX_RECALL_LINE_CHARS + 10,
        `expected capped L2 line, got ${l2QueryLine.length}`,
    )

    // Lines mode head-truncates the minified line cleanly to <= 1,000 chars
    const linesMinified = executeRecallQuery(state, messages, {
        ref: "call_minified_01",
        lines: "2",
    })
    assert.match(linesMinified, /L2: a+\.\.\. \[line truncated: 30020 chars\]/)
    assert.doesNotMatch(linesMinified, /TARGET_MARKER_AT_25K/)

    // 12,000-char hard cap + exact continuation hint on multi-line dump
    const bigRes = executeRecallQuery(state, messages, { ref: "call_big_log_01" })
    assert.ok(
        bigRes.length <= MAX_RECALL_OUTPUT_CHARS,
        `expected <= ${MAX_RECALL_OUTPUT_CHARS}, got ${bigRes.length}`,
    )
    const nextMatch = bigRes.match(
        /\[truncated at L(\d+)\/L400 \(\d+\/\d+ chars\) — next: dcp_recall\(\{ ref: "call_big_log_01", lines: "(\d+)-(\d+)" \}\) or pass query="\.\.\."\]/,
    )
    assert.ok(nextMatch, `expected continuation footer in:\n${bigRes.slice(-240)}`)
    const lastLine = Number(nextMatch[1])
    const nextStart = Number(nextMatch[2])
    assert.equal(nextStart, lastLine + 1)

    // tail:5 reads the exact last 5 lines
    const tailRes = executeRecallQuery(state, messages, {
        ref: "call_big_log_01",
        lines: "tail:5",
    })
    assert.match(tailRes, /L396: row 0396/)
    assert.match(tailRes, /L400: row 0400/)
    assert.doesNotMatch(tailRes, /L395:/)
})

test("strips stale <dcp-runtime-reminder> blocks, excludes prior pruned dcp_recall calls from search/index, and excludes pre-compaction messages", () => {
    const sid = "ses_hygiene"
    const state = createSessionState()
    state.sessionId = sid

    const toolMsg = makeAssistantToolMsg(sid, "a_post", 200, [
        {
            callID: "call_with_reminder_01",
            tool: "shell",
            input: { command: "npm test" },
            output: "REAL_OUTPUT_LINE",
        },
        {
            callID: "call_prior_recall_01",
            tool: "dcp_recall",
            input: { ref: "call_with_reminder_01" },
            output: "REAL_OUTPUT_LINE (recalled earlier)",
        },
    ])
    // Append a real DCP runtime reminder to the raw tool part
    appendReminderToToolPart(
        toolMsg.parts[1] as any,
        `<dcp-runtime-reminder session="${sid}">\nDCP context opportunity (prompt: 220000 tokens; session: ${sid}):\nPrunable tool outputs: ~50000 net tokens.\nAutonomous execution is allowed; run cleanup either before your reply or at the start of your next turn (even on a conversational follow-up).\n</dcp-runtime-reminder>`,
    )

    const preCompactionMsg = makeAssistantToolMsg(sid, "a_pre", 50, [
        {
            callID: "call_pre_compaction_01",
            tool: "shell",
            input: { command: "old" },
            output: "PRE_COMPACTION_SECRET",
        },
    ])
    const compactionSummary: WithParts = {
        info: {
            id: "a_compaction",
            sessionID: sid,
            role: "assistant",
            summary: true,
            time: { created: 100, completed: 101 },
        } as any,
        parts: [{ id: "p_comp", sessionID: sid, messageID: "a_compaction", type: "text", text: "Compacted" } as any],
    } as WithParts

    const messages = [preCompactionMsg, compactionSummary, makeUserMsg(sid, "u_post", "continue", 150), toolMsg]
    state.lastCompaction = 100
    resetOnCompaction(state)
    assignMessageRefs(state, messages)
    // Mark both post-compaction calls as pruned (and hypothetically a stale pre-compaction call)
    state.prune.tools.set("call_pre_compaction_01", 30)
    state.prune.tools.set("call_with_reminder_01", 40)
    state.prune.tools.set("call_prior_recall_01", 40)

    // Reminder is stripped on recall
    const recalled = executeRecallQuery(state, messages, { ref: "call_with_reminder_01" })
    assert.match(recalled, /REAL_OUTPUT_LINE/)
    assert.doesNotMatch(recalled, /dcp-runtime-reminder/)
    assert.doesNotMatch(recalled, /DCP context opportunity/)

    // Prior pruned dcp_recall is excluded from overview, pruned, and global search...
    const overview = executeRecallQuery(state, messages, {})
    assert.match(overview, /call_with_reminder_01/)
    assert.doesNotMatch(overview, /call_prior_recall_01/)
    assert.doesNotMatch(overview, /call_pre_compaction_01/)

    const search = executeRecallQuery(state, messages, { query: "REAL_OUTPUT_LINE" })
    assert.match(search, /call_with_reminder_01/)
    assert.doesNotMatch(search, /call_prior_recall_01/)

    // ...yet still resolvable by explicit callID
    const explicitRecall = executeRecallQuery(state, messages, { ref: "call_prior_recall_01" })
    assert.match(explicitRecall, /recalled earlier/)

    // Pre-compaction message is strictly unreachable
    const preLookup = executeRecallQuery(state, messages, { ref: "call_pre_compaction_01" })
    assert.match(preLookup, /Unknown ref/)
    assert.doesNotMatch(preLookup, /PRE_COMPACTION_SECRET/)
})

test("createDcpRecallTool works for subagents without calling toolCtx.ask, enforces permissions, preserves state/messages byte-for-byte, and resolves forked sessions", async () => {
    const subSid = "ses_subagent_recall"
    const store = new SessionStateStore()
    const logger = testLogger()
    const config = buildPruneConfig()
    config.prune.enabled = true
    config.prune.permission = "allow"
    config.delegatedCompress.enabled = false

    const messages: WithParts[] = [
        makeUserMsg(subSid, "u1", "Analyze test failure", 10, { agent: "runner" }),
        makeAssistantToolMsg(
            subSid,
            "a1",
            20,
            [
                {
                    callID: "call_sub_shell_01",
                    tool: "shell",
                    input: { command: "pytest tests/core.py" },
                    output: "line 1\nAssertionError: subagent detail\nline 3",
                },
            ],
            "Found failure",
            "runner",
        ),
    ]

    const preState = store.get(subSid)
    preState.sessionId = subSid
    preState.isSubAgent = true
    preState.prune.tools.set("call_sub_shell_01", 120)

    const client = makeStubClient(
        new Map([[subSid, messages]]),
        new Map([
            [
                subSid,
                {
                    id: subSid,
                    parentID: "ses_parent_main",
                    permission: [],
                },
            ],
        ]),
    )

    const hostPermissions = {
        global: {},
        agents: {
            runner: {
                dcp_compress: "deny" as const,
                dcp_opportunity: "deny" as const,
                dcp_prune: "allow" as const,
            },
        },
    }

    const recallTool = createDcpRecallTool({
        client,
        stateStore: store,
        logger,
        config,
        hostPermissions,
    })

    const beforePruneSnapshot = structuredClone({
        tools: [...preState.prune.tools.entries()],
        toolArguments: [...preState.prune.toolArguments.entries()],
        batches: preState.prune.batches,
        messages: {
            byMessageId: [...preState.prune.messages.byMessageId.entries()],
            blocksById: [...preState.prune.messages.blocksById.entries()],
            activeBlockIds: [...preState.prune.messages.activeBlockIds],
            activeByAnchorMessageId: [...preState.prune.messages.activeByAnchorMessageId.entries()],
            nextBlockId: preState.prune.messages.nextBlockId,
            nextRunId: preState.prune.messages.nextRunId,
        },
        stats: preState.stats,
        pruneEpisode: preState.pruneEpisode,
        delegatedCompressEpisode: preState.delegatedCompressEpisode,
    })
    const persistedPath = join(
        process.env.XDG_DATA_HOME!,
        "opencode",
        "storage",
        "plugin",
        "dcp",
        `${subSid}.json`,
    )
    assert.equal(existsSync(persistedPath), false)
    const outboundBefore = structuredClone(messages)
    prune(preState, logger, config, outboundBefore)

    let askCalled = false
    const result = await recallTool.execute(
        { query: "subagent detail" },
        makeToolCtx(subSid, {
            agent: "runner",
            onAsk: () => {
                askCalled = true
            },
        }),
    )

    assert.equal(askCalled, false)
    assert.match(result, /call_sub_shell_01/)
    assert.match(result, /AssertionError: subagent detail/)

    // Verify zero state mutation, zero disk persistence, & byte-identical outbound messages
    const afterPruneSnapshot = structuredClone({
        tools: [...preState.prune.tools.entries()],
        toolArguments: [...preState.prune.toolArguments.entries()],
        batches: preState.prune.batches,
        messages: {
            byMessageId: [...preState.prune.messages.byMessageId.entries()],
            blocksById: [...preState.prune.messages.blocksById.entries()],
            activeBlockIds: [...preState.prune.messages.activeBlockIds],
            activeByAnchorMessageId: [...preState.prune.messages.activeByAnchorMessageId.entries()],
            nextBlockId: preState.prune.messages.nextBlockId,
            nextRunId: preState.prune.messages.nextRunId,
        },
        stats: preState.stats,
        pruneEpisode: preState.pruneEpisode,
        delegatedCompressEpisode: preState.delegatedCompressEpisode,
    })
    assert.deepEqual(afterPruneSnapshot, beforePruneSnapshot)
    assert.equal(existsSync(persistedPath), false)
    const outboundAfter = structuredClone(messages)
    prune(preState, logger, config, outboundAfter)
    assert.deepEqual(outboundAfter, outboundBefore)

    // Explicit dcp_recall: "deny" throws
    const deniedTool = createDcpRecallTool({
        client,
        stateStore: store,
        logger,
        config,
        hostPermissions: {
            global: { dcp_recall: "deny" },
            agents: { runner: { dcp_prune: "allow" } },
        },
    })
    await assert.rejects(
        () => deniedTool.execute({}, makeToolCtx(subSid, { agent: "runner" })),
        /dcp_recall is disabled by permissions/,
    )

    // Dual-deny (both dcp_prune and dcp_compress denied) throws
    const dualDeniedTool = createDcpRecallTool({
        client,
        stateStore: store,
        logger,
        config,
        hostPermissions: {
            global: { dcp_prune: "deny", dcp_compress: "deny" },
            agents: {},
        },
    })
    await assert.rejects(
        () => dualDeniedTool.execute({}, makeToolCtx(subSid, { agent: "runner" })),
        /dcp_recall is disabled by configuration or permissions/,
    )
})

test("createDcpRecallTool resolves fork-inherited bN blocks on cold session init", async () => {
    const parentSid = `ses_fork_parent_${Date.now()}`
    const forkSid = `ses_fork_child_${Date.now()}`
    const logger = testLogger()

    const parentMsgs: WithParts[] = [
        makeUserMsg(parentSid, "u_p1", "Original requirement", 1000),
        makeAssistantToolMsg(parentSid, "a_p1", 1010, [
            {
                callID: "call_fork_01",
                tool: "bash",
                input: { command: "git status" },
                output: "forked-block-secret-output",
            },
        ]),
        makeUserMsg(parentSid, "u_p2", "Next turn", 1020),
    ]
    const parentState = createSessionState()
    parentState.sessionId = parentSid
    assignMessageRefs(parentState, parentMsgs)
    addBlock(parentState, {
        blockId: 1,
        topic: "Parent work",
        messageIds: ["u_p1", "a_p1"],
        toolIds: ["call_fork_01"],
        compressMessageId: "u_p2",
    })
    await saveSessionState(parentState, logger)

    const forkMsgs: WithParts[] = [
        makeUserMsg(forkSid, "u_f1", "Original requirement", 1000),
        makeAssistantToolMsg(forkSid, "a_f1", 1010, [
            {
                callID: "call_fork_01",
                tool: "bash",
                input: { command: "git status" },
                output: "forked-block-secret-output",
            },
        ]),
        makeUserMsg(forkSid, "u_f2", "Next turn", 1020),
    ]

    const config = buildPruneConfig()
    config.delegatedCompress.enabled = true
    config.delegatedCompress.permission = "allow"

    const client = makeStubClient(
        new Map([
            [parentSid, parentMsgs],
            [forkSid, forkMsgs],
        ]),
        new Map([
            [parentSid, { id: parentSid, parentID: null, permission: [] }],
            [
                forkSid,
                {
                    id: forkSid,
                    parentID: null,
                    permission: [],
                    fork: {
                        sessionID: parentSid,
                        boundary: { type: "through", messageID: "u_p2" },
                    },
                },
            ],
        ]),
    )

    const store = new SessionStateStore()
    const recallTool = createDcpRecallTool({
        client,
        stateStore: store,
        logger,
        config,
        hostPermissions: { global: {}, agents: {} },
    })

    const res = await recallTool.execute({ ref: "b1", query: "forked-block-secret" }, makeToolCtx(forkSid))
    assert.match(res, /forked-block-secret-output/)
    assert.match(res, /call_fork_01/)
})

test("dcp_recall tool output is prunable by dcp_prune while its { ref, query, lines } input breadcrumbs remain intact", async () => {
    const sid = "ses_prunable_recall"
    const store = new SessionStateStore()
    const logger = testLogger()
    const config = buildPruneConfig()
    config.prune.enabled = true
    config.prune.permission = "allow"

    const bigRecalledOutput = Array.from({ length: 120 }, (_, i) => `L${i + 1}: recalled payload line ${i}`).join("\n")
    const messages: WithParts[] = [
        makeUserMsg(sid, "u1", "Recall older error", 10),
        makeAssistantToolMsg(sid, "a1", 20, [
            {
                callID: "call_recall_to_prune",
                tool: "dcp_recall",
                input: { ref: "b1", query: "AssertionError", lines: "1-80" },
                output: bigRecalledOutput,
            },
        ]),
        makeUserMsg(sid, "u2", "Move on to next step", 30),
        makeAssistantToolMsg(sid, "a2", 40, [], "Proceeding"),
    ]

    const client = makeStubClient(
        new Map([[sid, messages]]),
        new Map([[sid, { id: sid, parentID: null, permission: [] }]]),
    )
    const hostPermissions = { global: { dcp_prune: "allow" as const }, agents: {} }

    const pruneTool = createAgentPruneTool({
        client,
        stateStore: store,
        logger,
        config,
        hostPermissions,
    })

    const pruneResult = await pruneTool.execute(
        { args: "--older-than 1 --tools dcp_recall --tool-arguments" },
        {
            sessionID: sid,
            messageID: "a2",
            agent: "build",
            directory: "/repo",
            worktree: "/repo",
            abort: new AbortController().signal,
            metadata() {},
            async ask() {},
        } as any,
    )

    assert.match(pruneResult, /Pruned 1 tool outputs/)
    const state = store.get(sid)
    assert.equal(state.prune.tools.has("call_recall_to_prune"), true)
    // Because dcp_recall is in BREADCRUMB_INPUT_TOOLS, its query inputs must NOT be stripped
    assert.equal(state.prune.toolArguments.has("call_recall_to_prune"), false)

    const outbound = structuredClone(messages)
    prune(state, logger, config, outbound)
    const recallPart = outbound[1]!.parts.find(
        (p: any) => p.type === "tool" && p.callID === "call_recall_to_prune",
    ) as any
    assert.match(recallPart.state.output, /Output removed to save context/)
    assert.deepEqual(recallPart.state.input, {
        ref: "b1",
        query: "AssertionError",
        lines: "1-80",
    })
})

test("global search enforces 12,000-char cap with omitted-item footer, bN lines+query filters inside slice, and pathological inputs return non-throwing guidance", () => {
    const sid = "ses_global_cap"
    const state = createSessionState()
    state.sessionId = sid

    const messages: WithParts[] = [makeUserMsg(sid, "u_block", "Block opening line\nNeedle in msg", 5)]
    const bigTools = Array.from({ length: 25 }, (_, i) => ({
        callID: `call_global_hit_${String(i + 1).padStart(2, "0")}`,
        tool: "shell",
        input: { command: `run-${i + 1}` },
        output: [
            `before1 ${"z".repeat(120)}`,
            `before2 ${"z".repeat(120)}`,
            `GLOBAL_HIT item=${i + 1} ${"q".repeat(160)}`,
            `after1 ${"z".repeat(120)}`,
            `after2 ${"z".repeat(120)}`,
        ].join("\n"),
    }))
    messages.push(makeAssistantToolMsg(sid, "a_block", 10, [bigTools[0]!]))
    messages.push(makeAssistantToolMsg(sid, "a_many", 20, bigTools.slice(1)))

    assignMessageRefs(state, messages)
    addBlock(state, {
        blockId: 1,
        topic: "First run",
        messageIds: ["u_block", "a_block"],
        toolIds: ["call_global_hit_01"],
    })
    for (const t of bigTools.slice(1)) {
        state.prune.tools.set(t.callID, 300)
    }

    const globalRes = executeRecallQuery(state, messages, { query: "GLOBAL_HIT" })
    assert.ok(
        globalRes.length <= MAX_RECALL_OUTPUT_CHARS,
        `expected <= ${MAX_RECALL_OUTPUT_CHARS}, got ${globalRes.length}`,
    )
    assert.match(
        globalRes,
        /\[truncated at 12,000 chars — (?:.+ cut short and )?\d+ more matching item\(s\) omitted; narrow query or pass a specific ref\]/,
    )

    // bN transcript lines + query filters inside the requested slice while keeping original L<n>
    const blockSliceQuery = executeRecallQuery(state, messages, {
        ref: "b1",
        lines: "4-10",
        query: "GLOBAL_HIT",
    })
    assert.match(blockSliceQuery, /L\d+: GLOBAL_HIT item=1/)
    assert.doesNotMatch(blockSliceQuery, /Needle in msg/)

    // Pathological inputs never throw
    assert.match(executeRecallQuery(state, messages, { lines: "tail:0" }), /Invalid lines format/)
    assert.match(executeRecallQuery(state, messages, { lines: "50-20" }), /Invalid lines format/)
    assert.match(executeRecallQuery(state, messages, { query: "/(a+)+$/" }), /Unsafe regex pattern/)
    assert.match(executeRecallQuery(state, messages, { query: "/[bad/" }), /Invalid regex/)
})

test("dense >12,000-char merged match window returns concrete match lines and ref headers in both single-item and global search", () => {
    const sid = "ses_dense_window"
    const state = createSessionState()
    state.sessionId = sid

    // 200 consecutive matching lines (~22,000 chars) merge into ONE giant MatchWindow
    const denseErrorLog = Array.from(
        { length: 200 },
        (_, i) => `ERROR line=${String(i + 1).padStart(3, "0")} detail=${"x".repeat(90)}`,
    ).join("\n")

    const messages: WithParts[] = [
        makeUserMsg(sid, "u1", "Run build", 10),
        makeAssistantToolMsg(sid, "a1", 20, [
            {
                callID: "call_dense_errors_01",
                tool: "shell",
                input: { command: "npm run build" },
                output: denseErrorLog,
            },
        ]),
    ]
    assignMessageRefs(state, messages)
    state.prune.tools.set("call_dense_errors_01", 6000)

    const singleRes = executeRecallQuery(state, messages, {
        ref: "call_dense_errors_01",
        query: "ERROR",
    })
    assert.ok(singleRes.length <= MAX_RECALL_OUTPUT_CHARS)
    assert.match(singleRes, /L1: ERROR line=001/)
    assert.match(singleRes, /L50: ERROR line=050/)
    assert.match(singleRes, /\[truncated at 12,000 chars — remaining matches in call_dense_errors_01 omitted/)

    const globalRes = executeRecallQuery(state, messages, { query: "ERROR" })
    assert.ok(globalRes.length <= MAX_RECALL_OUTPUT_CHARS)
    assert.match(globalRes, /## pruned \| call_dense_errors_01 \| shell\(npm run build\)/)
    assert.match(globalRes, /L1: ERROR line=001/)
    assert.match(globalRes, /L50: ERROR line=050/)
    assert.match(
        globalRes,
        /\[truncated at 12,000 chars — remaining matches in call_dense_errors_01 omitted; narrow query or pass ref="call_dense_errors_01"\]/,
    )
})

test("Unix and URL path queries match literally as substrings while escaped-slash regexes and invalid flags still parse as regex", () => {
    const sid = "ses_paths"
    const state = createSessionState()
    state.sessionId = sid

    const logOutput = [
        "GET /api/v1/users -> 500",
        "Reading /Users/dev/repo/lib/recall.ts",
        "Scanning /src/components/Button.tsx",
        "Literal foo/bar endpoint",
    ].join("\n")

    const messages: WithParts[] = [
        makeUserMsg(sid, "u1", "Check routes", 10),
        makeAssistantToolMsg(sid, "a1", 20, [
            {
                callID: "call_paths_01",
                tool: "shell",
                input: { command: "curl /api/v1/users" },
                output: logOutput,
            },
        ]),
    ]
    assignMessageRefs(state, messages)
    state.prune.tools.set("call_paths_01", 100)

    for (const pathQuery of ["/api/v1/users", "/Users/dev/repo/lib", "/src/components/"]) {
        const compiled = compileRecallQuery(pathQuery)
        assert.equal(compiled.ok, true, `expected literal path query ok for ${pathQuery}`)
        if (compiled.ok && compiled.matcher) {
            assert.equal(compiled.matcher.isRegex, false)
        }
        const res = executeRecallQuery(state, messages, { ref: "call_paths_01", query: pathQuery })
        assert.match(res, /call_paths_01/)
        assert.doesNotMatch(res, /Unsupported regex flags/)
        assert.doesNotMatch(res, /No matches/)
    }

    // Escaped slash regex parses as regex and matches foo/bar
    const escapedRx = compileRecallQuery("/foo\\/bar/i")
    assert.equal(escapedRx.ok, true)
    if (escapedRx.ok && escapedRx.matcher) {
        assert.equal(escapedRx.matcher.isRegex, true)
        assert.equal(escapedRx.matcher.match("Literal FOO/BAR endpoint").matched, true)
    }

    // Invalid regex flags still fail with guidance
    const invalidFlag = compileRecallQuery("/foo/g")
    assert.equal(invalidFlag.ok, false)
    if (!invalidFlag.ok) {
        assert.match(invalidFlag.error, /Unsupported regex flags/)
    }
})

test("truncated bN Block TOC emits TOC-specific narrowing footer instead of transcript line slice", () => {
    const sid = "ses_huge_toc"
    const state = createSessionState()
    state.sessionId = sid

    const tools = Array.from({ length: 200 }, (_, i) => ({
        callID: `call_toc_tool_${String(i + 1).padStart(3, "0")}`,
        tool: "read",
        input: { filePath: `src/modules/feature_${String(i + 1).padStart(3, "0")}/implementation_details.ts` },
        output: `file content ${i + 1}`,
    }))
    const messages: WithParts[] = [
        makeUserMsg(sid, "u1", "Inspect entire codebase", 10),
        makeAssistantToolMsg(sid, "a1", 20, tools),
    ]
    assignMessageRefs(state, messages)
    addBlock(state, {
        blockId: 1,
        topic: "Massive inspection",
        messageIds: ["u1", "a1"],
        toolIds: tools.map((t) => t.callID),
    })

    const toc = executeRecallQuery(state, messages, { ref: "b1" })
    assert.ok(toc.length <= MAX_RECALL_OUTPUT_CHARS)
    assert.match(
        toc,
        /\[truncated at 12,000 chars \(showing \d+\/\d+ TOC entries\) — narrow with dcp_recall\(\{ ref: "b1", query: "\.\.\." \}\) or pass lines="1-80" for transcript\]/,
    )
    assert.doesNotMatch(toc, /next: dcp_recall\(\{ ref: "b1", lines: "\d+-\d+" \}\)/)
})

test("nested-group alternation ReDoS patterns are rejected while non-quantified nested alternations succeed", () => {
    for (const redos of ["/((a|aa))+$/", "/(?:(a|aa))+$/", "/((?:x|xx)*)+/"]) {
        const res = compileRecallQuery(redos)
        assert.equal(res.ok, false, `expected ReDoS rejection for ${redos}`)
    }
    const safe = compileRecallQuery("/(?:(error|warn))/i")
    assert.equal(safe.ok, true)
})

test("UUID-like callID matching block-ref regex falls back to pruned item lookup, error tool recalls error text, and cyclic blocksById terminates safely", () => {
    const sid = "ses_edge_cases"
    const state = createSessionState()
    state.sessionId = sid

    const uuidCallId = "b1234567-abcd-4123-8901-abcdef012345"
    const messages: WithParts[] = [
        makeUserMsg(sid, "u1", "Run failing command", 10),
        makeAssistantToolMsg(sid, "a1", 20, [
            {
                callID: uuidCallId,
                tool: "shell",
                input: { command: "echo uuid-test" },
                output: "UUID_TOOL_EXACT_OUTPUT",
            },
            {
                callID: "call_failed_cmd_01",
                tool: "bash",
                input: { command: "pytest tests/broken.py" },
                status: "error",
                error: "Exit code 1: ModuleNotFoundError: missing_dep",
            },
        ]),
    ]
    assignMessageRefs(state, messages)
    state.prune.tools.set(uuidCallId, 80)
    state.prune.tools.set("call_failed_cmd_01", 80)

    // UUID-like callID resolves to its pruned item instead of reporting Block b1234567 not found
    const uuidRes = executeRecallQuery(state, messages, { ref: uuidCallId })
    assert.match(uuidRes, /\[Recall: b1234567-abcd-4123-8901-abcdef012345 \| shell\(echo uuid-test\)\]/)
    assert.match(uuidRes, /UUID_TOOL_EXACT_OUTPUT/)

    // Failed tool (status: "error") recalls its error text cleanly
    const errRes = executeRecallQuery(state, messages, { ref: "call_failed_cmd_01" })
    assert.match(errRes, /ModuleNotFoundError: missing_dep/)

    // Cyclic blocksById DAG (b1 <-> b2 both inactive) terminates safely without infinite loop
    addBlock(state, { blockId: 1, topic: "Cycle A", messageIds: ["u1"] })
    addBlock(state, { blockId: 2, topic: "Cycle B", messageIds: ["a1"] })
    const b1 = state.prune.messages.blocksById.get(1)!
    const b2 = state.prune.messages.blocksById.get(2)!
    b1.active = false
    b2.active = false
    b1.parentBlockIds = [2]
    b2.parentBlockIds = [1]
    state.prune.messages.activeBlockIds.clear()

    const cyclicRes = executeRecallQuery(state, messages, { ref: "b1" })
    assert.match(cyclicRes, /b1 was decompressed — its original messages are already active/)
})

test("createDcpRecallTool permits subagent with config prune.permission='ask' + host dcp_prune='allow', and honors explicit runtime dcp_recall='allow' over dual-deny", async () => {
    const sid = "ses_runtime_perm_edges"
    const store = new SessionStateStore()
    const logger = testLogger()
    const messages: WithParts[] = [
        makeUserMsg(sid, "u1", "Check detail", 10, { agent: "runner" }),
        makeAssistantToolMsg(
            sid,
            "a1",
            20,
            [
                {
                    callID: "call_perm_edge_01",
                    tool: "shell",
                    input: { command: "echo hi" },
                    output: "PERM_EDGE_VISIBLE",
                },
            ],
            "Done",
            "runner",
        ),
    ]
    const st = store.get(sid)
    st.sessionId = sid
    st.isSubAgent = true
    st.prune.tools.set("call_perm_edge_01", 40)

    const client = makeStubClient(
        new Map([[sid, messages]]),
        new Map([[sid, { id: sid, parentID: "ses_root", permission: [] }]]),
    )

    // Ruling #2: config.prune.permission === "ask" + host dcp_prune === "allow" on subagent
    const askConfig = buildPruneConfig()
    askConfig.prune.enabled = true
    askConfig.prune.permission = "ask"
    askConfig.delegatedCompress.enabled = false

    const subagentAskRecall = createDcpRecallTool({
        client,
        stateStore: store,
        logger,
        config: askConfig,
        hostPermissions: {
            global: {},
            agents: { runner: { dcp_prune: "allow", dcp_compress: "deny", dcp_opportunity: "deny" } },
        },
    })
    const askRes = await subagentAskRecall.execute(
        { ref: "call_perm_edge_01" },
        makeToolCtx(sid, { agent: "runner" }),
    )
    assert.match(askRes, /PERM_EDGE_VISIBLE/)

    // Explicit runtime dcp_recall: "allow" overrides dual-deny of dcp_prune + dcp_compress
    const explicitAllowRecall = createDcpRecallTool({
        client,
        stateStore: store,
        logger,
        config: askConfig,
        hostPermissions: {
            global: { dcp_prune: "deny", dcp_compress: "deny" },
            agents: { runner: { dcp_recall: "allow" } },
        },
    })
    const explicitRes = await explicitAllowRecall.execute(
        { ref: "call_perm_edge_01" },
        makeToolCtx(sid, { agent: "runner" }),
    )
    assert.match(explicitRes, /PERM_EDGE_VISIBLE/)
})

test("multi-item search ranks conversation/peer provenance above skill/doc boilerplate, emits Matches manifest, caps rolled-up topic, and counts omissions accurately", () => {
    const sid = "ses_tier_ranking"
    const state = createSessionState()
    state.sessionId = sid

    const noisySkillBody = Array.from(
        { length: 20 },
        (_, i) => `Skill rule ${i + 1}: subagent routing details ${"s".repeat(260)}`,
    ).join("\n\n\n\n")
    const noisySkillDoc = Array.from(
        { length: 20 },
        (_, i) => `Reference doc ${i + 1}: subagent lifecycle ${"r".repeat(260)}`,
    ).join("\n\n\n\n")

    const messages: WithParts[] = [
        makeUserMsg(sid, "u1", "Review PR attachments", 10),
        makeAssistantToolMsg(sid, "a1", 20, [
            {
                callID: "call_skill_peer_coord",
                tool: "skill",
                input: { name: "peer-coordinator" },
                output: noisySkillBody,
            },
            {
                callID: "call_read_skill_doc",
                tool: "read",
                input: { filePath: "/Users/dev/.config/opencode/profiles/work/skills/peer-coordinator/reference.md" },
                output: noisySkillDoc,
            },
            {
                callID: "call_bash_test",
                tool: "bash",
                input: { command: "pytest tests/test_attachments.py" },
                output: "test_subagent_attachments PASSED",
            },
            {
                callID: "call_peer_send_brief",
                tool: "peer_send",
                input: {
                    peer: "ses_opus",
                    message: "Can a Launchpad subagent read current-turn attachment ids?",
                },
                output: "Queued to ses_opus.",
            },
        ]),
        {
            info: { id: "u_peer_1", sessionID: sid, role: "user", time: { created: 30 } },
            parts: [
                {
                    id: "part_peer_reply",
                    sessionID: sid,
                    messageID: "u_peer_1",
                    type: "text",
                    text: "[Peer message · pair pair_1 · from ses_opus]\n\nSubagents get read_attachment via subagent_safe_tools at loop.py:572.",
                },
            ],
        } as WithParts,
        {
            info: { id: "a2", sessionID: sid, role: "assistant", time: { created: 40 } },
            parts: [
                {
                    id: "part_a2_text",
                    sessionID: sid,
                    messageID: "a2",
                    type: "text",
                    text: "Noted: we should verify whether Launchpad enables subagent tasks.",
                },
            ],
        } as WithParts,
    ]
    assignMessageRefs(state, messages)
    addBlock(state, {
        blockId: 5,
        topic: "Plan hones...; Outcome: #...; Verdicts o...; ## Outcome...; **Verdict:...; ##...",
        messageIds: ["u1", "a1", "u_peer_1", "a2"],
        toolIds: ["call_skill_peer_coord", "call_read_skill_doc", "call_bash_test", "call_peer_send_brief"],
    })

    const res = executeRecallQuery(state, messages, { ref: "b5", query: "subagent" })
    assert.ok(res.length <= MAX_RECALL_OUTPUT_CHARS, `expected <= 12000, got ${res.length}`)

    // Rolled-up topic in header stays concise (<= 60 chars) with no double-ellipsis
    const firstLine = res.split("\n")[0]!
    assert.match(firstLine, /^DCP recall search in b5 \(.+\.\.\.\) for "subagent" \(6 matching item\(s\)\):$/)
    assert.doesNotMatch(firstLine, /\.{4}/)
    const topicMatch = firstLine.match(/^DCP recall search in b5 \((.+)\) for/)
    assert.ok(topicMatch && topicMatch[1]!.length <= 60, `topic too long: ${topicMatch?.[1]}`)

    // Compact Matches manifest lists all 6 items in Tier 1 -> Tier 2 -> Tier 3 order with [ref] tags
    assert.match(res, /Matches:\n/)
    const peerSendManifestIdx = res.indexOf("b5 | call_peer_send_brief | peer_send")
    const peerMsgManifestIdx = res.indexOf("b5 | part_peer_reply | peer_message")
    const assistantManifestIdx = res.indexOf("b5 | [m0004] ASSISTANT")
    const bashManifestIdx = res.indexOf("b5 | call_bash_test | bash(pytest tests/test_attachments.py)")
    const skillManifestIdx = res.indexOf("b5 | call_skill_peer_coord | skill(peer-coordinator)")
    const docManifestIdx = res.indexOf("b5 | call_read_skill_doc | read(")
    assert.ok(peerSendManifestIdx > 0 && peerMsgManifestIdx > peerSendManifestIdx)
    assert.ok(assistantManifestIdx > peerMsgManifestIdx)
    assert.ok(bashManifestIdx > assistantManifestIdx)
    assert.ok(skillManifestIdx > bashManifestIdx)
    assert.ok(docManifestIdx > skillManifestIdx)
    assert.match(res, /call_skill_peer_coord \| skill\(peer-coordinator\) \(\d+ hits\) \[ref\]/)
    assert.match(res, /call_read_skill_doc \| read\(.+\) \(\d+ hits\) \[ref\]/)

    // Rendered excerpts prioritize conversation/provenance and workspace evidence BEFORE skill/doc boilerplate
    const peerSendSecIdx = res.indexOf("## b5 | call_peer_send_brief")
    const peerMsgSecIdx = res.indexOf("## b5 | part_peer_reply")
    const assistantSecIdx = res.indexOf("## b5 | [m0004] ASSISTANT")
    const bashSecIdx = res.indexOf("## b5 | call_bash_test")
    const skillSecIdx = res.indexOf("## b5 | call_skill_peer_coord")
    assert.ok(peerSendSecIdx > 0 && peerMsgSecIdx > peerSendSecIdx)
    assert.ok(assistantSecIdx > peerMsgSecIdx)
    assert.ok(bashSecIdx > assistantSecIdx)
    assert.ok(skillSecIdx === -1 || skillSecIdx > bashSecIdx)
    assert.match(res, /Can a Launchpad subagent read current-turn attachment ids\?/)
    assert.match(res, /Subagents get read_attachment via subagent_safe_tools at loop\.py:572/)
    assert.match(res, /test_subagent_attachments PASSED/)
})
