import "./prune-env"
import assert from "node:assert/strict"
import test from "node:test"
import { register } from "node:module"
import {
    createDelegatedCompressTool,
    parseDelegatedCompressArgs,
    appendDelegatedCompressNudge,
    resolveStaleTopicCandidates,
} from "../lib/delegated-compress"
import { appendPruneNudge, createAgentPruneTool } from "../lib/agent-prune"
import { applyCompressionState } from "../lib/compress/state"
import { prune } from "../lib/messages/prune"
import {
    SessionStateStore,
    checkSession,
    type WithParts,
} from "../lib/state"
import { resetOnCompaction } from "../lib/state/utils"
import { buildPruneConfig, testLogger } from "./prune-helpers"
import { createChatMessageTransformHandler } from "../lib/hooks"
import { handleDecompressCommand } from "../lib/commands/decompress"
import { buildLocalTopics, handleCompressTopicsCommand } from "../lib/commands/topics"
import { analyzeContextTokens, formatContextMessage } from "../lib/commands/context"
import { buildStatsReport } from "../lib/commands/stats"
import { getTokenCalibrationScale, scaleTokenCount } from "../lib/token-utils"
import { formatTokenCount } from "../lib/ui/utils"
import {
    COMPRESS_TOAST_DURATION_MS,
    sendCompressNotification,
    sendUnifiedNotification,
} from "../lib/ui/notification"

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
const { validateConfigTypes, getInvalidConfigKeys } = await import("../lib/config")

let sequence = 0

function makeTurnMessages(
    sessionID: string,
    turnIndex: number,
    options: {
        userText: string
        assistantText: string
        toolName?: string
        filePath?: string
        toolOutput?: string
        inputTokens?: number
    },
): WithParts[] {
    const baseTime = turnIndex * 10
    const userId = `u_${turnIndex}`
    const assistantId = `a_${turnIndex}`
    const parts: any[] = [{ type: "step-start" }]
    if (options.toolName) {
        parts.push({
            type: "tool",
            id: `part_tool_${turnIndex}`,
            callID: `call_${turnIndex}`,
            tool: options.toolName,
            state: {
                status: "completed",
                input: options.filePath ? { filePath: options.filePath } : { query: `q_${turnIndex}` },
                output: options.toolOutput ?? `tool result payload for turn ${turnIndex} `.repeat(350),
                time: { start: baseTime + 1, end: baseTime + 2 },
            },
        })
    }
    parts.push({
        type: "text",
        id: `part_text_${turnIndex}`,
        text: options.assistantText,
    })

    return [
        {
            info: {
                id: userId,
                sessionID,
                role: "user",
                agent: "build",
                model: { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
                time: { created: baseTime },
            },
            parts: [{ type: "text", id: `u_text_${turnIndex}`, text: options.userText }],
        } as any,
        {
            info: {
                id: assistantId,
                sessionID,
                role: "assistant",
                providerID: "anthropic",
                modelID: "claude-sonnet-4-5",
                time: { created: baseTime + 5 },
                ...(options.inputTokens !== undefined
                    ? {
                          tokens: {
                              input: options.inputTokens,
                              output: 120,
                              reasoning: 0,
                              cache: { read: 0, write: 0 },
                          },
                      }
                    : {}),
            },
            parts,
        } as any,
    ]
}

function buildDelegatedFixture() {
    const id = `ses_delegated_compress_${process.pid}_${++sequence}`
    const config = buildPruneConfig({ protectedTools: [] })
    config.delegatedCompress.enabled = true
    config.delegatedCompress.permission = "ask"
    config.delegatedCompress.protectRecentTurns = 2
    config.delegatedCompress.concurrency = 3
    config.delegatedCompress.maxRangeTokens = 60000
    config.delegatedCompress.model = "openai/gpt-4.1-mini"

    const logger = testLogger()
    const stateStore = new SessionStateStore()
    const hostPermissions: { global: Record<string, any>; agents: Record<string, any> } = {
        global: { dcp_compress: "ask" },
        agents: {},
    }

    // 5 turns total:
    // Turn 1 (turnsAgo=4): auth login investigation (files: src/auth.ts, tool: read)
    // Turn 2 (turnsAgo=3): billing webhook fix (files: src/billing.ts, tool: bash)
    // Turn 3 (turnsAgo=2): database migration (files: src/db.ts, tool: grep)
    // Turn 4 (turnsAgo=1, protected): UI button styling (files: src/ui.tsx, tool: edit)
    // Turn 5 (turnsAgo=0, active/protected): current turn prompt
    let messages: WithParts[] = [
        ...makeTurnMessages(id, 1, {
            userText: "Investigate auth login failure in m0001 token flow",
            assistantText: "Checked src/auth.ts and found expired JWT clock skew.",
            toolName: "read",
            filePath: "src/auth.ts",
        }),
        ...makeTurnMessages(id, 2, {
            userText: "Fix Stripe billing webhook retry loop",
            assistantText: "Updated webhook handler in src/billing.ts to return 200 on duplicate events.",
            toolName: "bash",
            filePath: "src/billing.ts",
        }),
        ...makeTurnMessages(id, 3, {
            userText: "Add index to database migration table",
            assistantText: "Added composite index on migrations(name, applied_at) in src/db.ts.",
            toolName: "grep",
            filePath: "src/db.ts",
        }),
        ...makeTurnMessages(id, 4, {
            userText: "Update button padding in UI",
            assistantText: "Adjusted button padding in src/ui.tsx.",
            toolName: "edit",
            filePath: "src/ui.tsx",
        }),
        ...makeTurnMessages(id, 5, {
            userText: "Run final checks on UI",
            assistantText: "Running checks now.",
            inputTokens: 120000,
        }),
    ]

    const createdSessions: Array<{ id: string; parentID?: string; title?: string }> = []
    const deletedSessions: string[] = []
    const sidePrompts: Array<{
        sessionId: string
        model: { providerID: string; modelID: string }
        text: string
    }> = []
    const toasts: Array<{
        title?: string
        message: string
        variant?: string
        duration?: number
    }> = []
    let sessionPermissions: any[] = []
    let parentSessionID: string | undefined = undefined
    let sideHandler: (req: {
        sessionId: string
        model: { providerID: string; modelID: string }
        text: string
        callIndex: number
    }) => Promise<string> = async ({ callIndex }) =>
        `Summary output #${callIndex + 1}: preserved key decisions and file paths.`

    let tempSeq = 0
    const client = {
        tui: {
            showToast: async (req: any) => {
                toasts.push(req?.body ?? req)
            },
        },
        session: {
            messages: async () => ({ data: structuredClone(messages) }),
            get: async () => ({
                data: {
                    id,
                    ...(parentSessionID ? { parentID: parentSessionID } : {}),
                    permission: sessionPermissions,
                },
            }),
            create: async (req: any) => {
                const tempId = `ses_ephemeral_${++tempSeq}`
                createdSessions.push({
                    id: tempId,
                    parentID: req?.body?.parentID,
                    title: req?.body?.title,
                })
                return { data: { id: tempId } }
            },
            prompt: async (req: any) => {
                const tempId = req?.path?.id
                const text = req?.body?.parts?.[0]?.text ?? ""
                const model = req?.body?.model
                const callIndex = sidePrompts.length
                sidePrompts.push({ sessionId: tempId, model, text })
                const reply = await sideHandler({
                    sessionId: tempId,
                    model,
                    text,
                    callIndex,
                })
                return {
                    data: {
                        parts: [{ type: "text", text: reply }],
                    },
                }
            },
            delete: async (req: any) => {
                deletedSessions.push(req?.path?.id)
                return { data: {} }
            },
        },
    }

    const ctx = { client, config, logger, stateStore, hostPermissions }
    const tool = createDelegatedCompressTool(ctx)
    const toolCtx = {
        sessionID: id,
        messageID: "a_5",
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
        createdSessions,
        deletedSessions,
        sidePrompts,
        toasts,
        get messages() {
            return messages
        },
        set messages(v: WithParts[]) {
            messages = v
        },
        setSessionPermissions(rules: any[]) {
            sessionPermissions = rules
        },
        setParentSessionID(pid: string | undefined) {
            parentSessionID = pid
        },
        setSideHandler(fn: typeof sideHandler) {
            sideHandler = fn
        },
    }
}

test("config validation accepts delegatedCompress keys and rejects invalid types", () => {
    const valid = {
        delegatedCompress: {
            enabled: true,
            permission: "ask",
            model: "openai/gpt-4.1-mini",
            showCompression: true,
            summaryBudget: 6000,
            concurrency: 3,
            protectRecentTurns: 2,
            maxRangeTokens: 60000,
            nudge: {
                enabled: true,
                contextThreshold: 100000,
                staleTurns: 6,
                minStaleTokens: 10000,
                growthTokens: 30000,
            },
        },
    }
    assert.deepEqual(getInvalidConfigKeys(valid), [])
    assert.deepEqual(validateConfigTypes(valid), [])

    const invalidKeys = getInvalidConfigKeys({
        delegatedCompress: {
            unknownKey: true,
            nudge: { badNudgeKey: 1 },
        },
        compress: {
            mode: "range",
        },
        manualMode: {
            enabled: true,
        },
        strategies: {
            deduplication: { enabled: true },
        },
    })
    assert.deepEqual(invalidKeys, [
        "delegatedCompress.unknownKey",
        "delegatedCompress.nudge.badNudgeKey",
        "compress",
        "compress.mode",
        "manualMode",
        "manualMode.enabled",
        "strategies",
        "strategies.deduplication",
        "strategies.deduplication.enabled",
    ])

    const typeErrors = validateConfigTypes({
        delegatedCompress: {
            enabled: "yes",
            permission: "invalid",
            model: "",
            showCompression: "yes",
            summaryBudget: -1,
            concurrency: 0,
            protectRecentTurns: -1,
            maxRangeTokens: -5,
            nudge: {
                enabled: "no",
                contextThreshold: -1,
                staleTurns: 0,
                minStaleTokens: -1,
                growthTokens: -1,
            },
        },
    } as any)
    assert.equal(typeErrors.length, 13)
})

test("parseDelegatedCompressArgs validates topics, --rows, --older-than, and mandatory --keep", () => {
    assert.deepEqual(parseDelegatedCompressArgs("topics", 2), { mode: "topics", llm: false })
    assert.deepEqual(parseDelegatedCompressArgs("topics --llm", 2), { mode: "topics", llm: true })

    assert.deepEqual(
        parseDelegatedCompressArgs('--rows 1,3,5-6 --keep "preserve auth & db paths" --dry-run', 2),
        {
            mode: "rows",
            rows: [1, 3, 5, 6],
            keep: "preserve auth & db paths",
            dryRun: true,
        },
    )

    assert.deepEqual(
        parseDelegatedCompressArgs('--older-than 2 --keep "keep webhook decisions"', 2),
        {
            mode: "older-than",
            olderThan: 2,
            keep: "keep webhook decisions",
            dryRun: false,
        },
    )

    assert.throws(() => parseDelegatedCompressArgs("", 2), /Missing arguments/)
    assert.throws(() => parseDelegatedCompressArgs("topics --rows 1", 2), /Unexpected argument/)
    assert.throws(() => parseDelegatedCompressArgs("--rows 1,2", 2), /--keep "<hint>" is required/)
    assert.throws(
        () => parseDelegatedCompressArgs('--rows 1,2 --keep "   "', 2),
        /--keep "<hint>" is required/,
    )
    assert.throws(
        () => parseDelegatedCompressArgs('--older-than 1 --keep "keep x"', 2),
        /below protectRecentTurns \(2\)/,
    )
    assert.throws(
        () => parseDelegatedCompressArgs('--rows 1 --older-than 3 --keep "keep x"', 2),
        /Cannot combine --rows and --older-than/,
    )
})

test("topics lists unprotected rows without mNNNN refs and persists row fingerprints", async () => {
    const f = buildDelegatedFixture()
    const output = await f.tool.execute({ args: "topics" }, f.toolCtx)

    assert.match(output, /DCP compressible topics \(3 row\(s\), recent 2 turn\(s\) protected\):/)
    assert.match(
        output,
        /#1 Investigate auth login failure in token flow — 2 msgs, ~\d+ tokens, last active 4 turns ago, top tools: read, top files: auth\.ts/,
    )
    assert.match(
        output,
        /#2 Fix Stripe billing webhook retry loop — 2 msgs, ~\d+ tokens, last active 3 turns ago, top tools: bash, top files: billing\.ts/,
    )
    assert.match(
        output,
        /#3 Add index to database migration table — 2 msgs, ~\d+ tokens, last active 2 turns ago, top tools: grep, top files: db\.ts/,
    )
    // Protected recent turns (turns 4 and 5) must not appear
    assert.doesNotMatch(output, /ui\.tsx/)
    assert.doesNotMatch(output, /Run final checks on UI/)
    // No mNNNN message refs may appear anywhere in output
    assert.doesNotMatch(output, /\bm\d{4,}\b/i)

    const state = f.stateStore.get(f.id)!
    assert.ok(state.delegatedCompressListing)
    assert.equal(state.delegatedCompressListing.rows.length, 3)
    assert.deepEqual(state.delegatedCompressListing.rows[0]!.messageIds, ["u_1", "a_1"])
    assert.ok(state.delegatedCompressListing.rows[0]!.fingerprints["u_1"])
    assert.ok(state.delegatedCompressListing.rows[0]!.fingerprints["a_1"])
})

test("topics --llm clusters via ephemeral side session and falls back cleanly on error", async () => {
    const f = buildDelegatedFixture()
    f.setSideHandler(async () =>
        JSON.stringify([
            {
                startRef: "m0001",
                endRef: "m0004",
                title: "Auth & Billing (m0001)",
                summary: "Auth JWT skew and Stripe webhook idempotency",
            },
            {
                startRef: "m0005",
                endRef: "m0006",
                title: "DB Migration",
                summary: "Composite index on migrations",
            },
        ]),
    )

    const llmOutput = await f.tool.execute({ args: "topics --llm" }, f.toolCtx)
    assert.equal(f.createdSessions.length, 1)
    assert.equal(f.createdSessions[0]!.parentID, f.id)
    assert.equal(f.deletedSessions.length, 1)
    assert.equal(f.deletedSessions[0], f.createdSessions[0]!.id)
    assert.match(llmOutput, /#1 Auth & Billing — 4 msgs/)
    assert.match(llmOutput, /#2 DB Migration — 2 msgs/)
    assert.doesNotMatch(llmOutput, /\bm\d{4,}\b/i)

    // Now test fallback when side call throws
    f.setSideHandler(async () => {
        throw new Error("provider rate limit")
    })
    const fallbackOutput = await f.tool.execute({ args: "topics --llm" }, f.toolCtx)
    assert.match(fallbackOutput, /Note: LLM topic analysis unavailable \(provider rate limit\)/)
    assert.match(fallbackOutput, /#1 Investigate auth login failure in token flow/)
})

test("--rows fails closed when no listing exists or when a row fingerprint changes", async () => {
    const f = buildDelegatedFixture()

    await assert.rejects(
        () => f.tool.execute({ args: '--rows 1 --keep "keep auth"' }, f.toolCtx),
        /No active topics listing found; re-run dcp_compress\(\{ args: "topics" \}\) first/,
    )

    await f.tool.execute({ args: "topics" }, f.toolCtx)

    // Mutate a message in row 1 after listing was generated
    ;(f.messages[1]!.parts[2] as any).text = "Mutated assistant text after topics listing"

    await assert.rejects(
        () => f.tool.execute({ args: '--rows 1 --keep "keep auth"' }, f.toolCtx),
        /Topics listing is stale \(row #1 content changed\); re-run dcp_compress\(\{ args: "topics" \}\)/,
    )
})

test("adjacent rows merge into one range and --dry-run previews without side calls or ask", async () => {
    const f = buildDelegatedFixture()
    await f.tool.execute({ args: "topics" }, f.toolCtx)

    const dryRunResult = await f.tool.execute(
        { args: '--rows 1,2 --keep "preserve auth and billing" --dry-run' },
        {
            ...f.toolCtx,
            ask: async () => {
                throw new Error("dry-run must not ask permission")
            },
        },
    )

    assert.equal(f.sidePrompts.length, 0)
    assert.equal(f.createdSessions.length, 0)
    assert.match(dryRunResult, /DCP delegated compress preview \(dry-run\)/)
    assert.match(
        dryRunResult,
        /1\. rows #1-2 \(2 topics: Investigate auth login failure in\.\.\.; Fix Stripe billing webhook retry\.\.\.\) — 4 msgs/,
    )
    assert.match(dryRunResult, /Total selected: 1 range\(s\), 4 msgs/)
})

test("parallel side calls respect concurrency cap, clean up ephemeral sessions, and support /dcp decompress", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.concurrency = 1
    await f.tool.execute({ args: "topics" }, f.toolCtx)

    let activeSideCalls = 0
    let maxObservedConcurrency = 0
    f.setSideHandler(async ({ text, callIndex }) => {
        activeSideCalls++
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeSideCalls)
        await new Promise((r) => setTimeout(r, 15))
        activeSideCalls--
        assert.match(text, /preserve exact file paths/)
        return `Summary for range #${callIndex + 1}: preserved src/auth.ts and src/db.ts.`
    })

    let askedRequest: any
    // Select non-adjacent rows 1 and 3 so 2 separate ranges are summarized
    const result = await f.tool.execute(
        { args: '--rows 1,3 --keep "preserve exact file paths"' },
        {
            ...f.toolCtx,
            ask: async (req: any) => {
                askedRequest = req
            },
        },
    )

    assert.ok(askedRequest)
    assert.equal(askedRequest.permission, "dcp_compress")
    assert.equal(askedRequest.metadata.keep, "preserve exact file paths")
    assert.equal(askedRequest.metadata.ranges.length, 2)
    assert.equal(maxObservedConcurrency, 1)
    assert.equal(f.createdSessions.length, 2)
    assert.deepEqual(f.deletedSessions.sort(), f.createdSessions.map((s) => s.id).sort())

    assert.match(result, /row #1 → b1, ~\d+ → ~\d+ tokens/)
    assert.match(result, /row #3 → b2, ~\d+ → ~\d+ tokens/)
    assert.match(result, /Total saved: ~\d+ tokens \(2 compressed\)\./)

    const state = f.stateStore.get(f.id)!
    const b1 = state.prune.messages.blocksById.get(1)
    const b2 = state.prune.messages.blocksById.get(2)
    assert.ok(b1?.active)
    assert.ok(b2?.active)
    assert.match(b1!.summary, /\[Compressed conversation section\]/)
    assert.match(b1!.summary, /<dcp-message-id>b1<\/dcp-message-id>/)

    // Verify outbound chat transform replaces compressed messages with synthetic summary and does not inject mNNNN
    const outbound = structuredClone(f.messages)
    const transform = createChatMessageTransformHandler(
        f.client,
        f.stateStore,
        f.logger,
        f.config,
        f.hostPermissions,
        "/tmp",
    )
    await transform({}, { messages: outbound })
    assert.equal(
        outbound.some((m) => m.info.id === "u_1" || m.info.id === "a_1"),
        false,
    )
    assert.equal(
        outbound.some((m) => m.info.id === "u_2" && m.parts.some((p: any) => p.text?.includes("Stripe"))),
        true,
    )
    assert.equal(
        outbound.some((m) => m.parts.some((p: any) => p.text?.includes("<dcp-message-id>b1</dcp-message-id>"))),
        true,
    )
    assert.equal(
        outbound.some((m) => m.parts.some((p: any) => /<dcp-message-id>m\d+<\/dcp-message-id>/.test(p.text ?? ""))),
        false,
    )

    // Verify /dcp decompress b1 restores row 1 messages
    const ignoredSent: string[] = []
    await handleDecompressCommand({
        client: {
            session: {
                prompt: async (req: any) => {
                    ignoredSent.push(req?.body?.parts?.[0]?.text ?? "")
                    return {}
                },
            },
        },
        state,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["b1"],
    })
    assert.equal(state.prune.messages.blocksById.get(1)?.active, false)
    assert.equal(state.prune.messages.byMessageId.get("u_1")?.activeBlockIds.length ?? 0, 0)
    assert.equal(state.prune.messages.blocksById.get(2)?.active, true)
})

test("chunks oversized ranges exceeding maxRangeTokens and runs a final merge call", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.maxRangeTokens = 40

    const promptsSeen: string[] = []
    f.setSideHandler(async ({ text, callIndex }) => {
        promptsSeen.push(text)
        return `Chunk/Merge summary #${callIndex + 1}`
    })

    const keepHint = "keep auth and billing details plus future_only_concept_xyz"
    const result = await f.tool.execute(
        { args: `--older-than 3 --keep "${keepHint}"` },
        f.toolCtx,
    )

    // Turns 1 and 2 merge into 1 contiguous range with 4 messages (4 segments > 40 tokens),
    // so each segment becomes a chunk + 1 final merge call.
    assert.ok(promptsSeen.length >= 3)
    const chunkPrompt = promptsSeen[0]!
    const mergePrompt = promptsSeen[promptsSeen.length - 1]!

    assert.match(chunkPrompt, /Segment: turn -4\.\.turn -3 \(2 turns\) \(chunk 1 of \d+\)/)
    assert.match(
        chunkPrompt,
        /The transcript below is the ONLY source of facts\. State only what the transcript shows; never add, infer, or reconcile facts from the --keep hint\./,
    )
    assert.match(
        chunkPrompt,
        /The --keep hint only selects what to preserve and how much detail to retain when present in the transcript; it may mention things outside this range — ignore those rather than connecting them to the transcript\./,
    )
    assert.match(
        chunkPrompt,
        /If something the --keep hint asks to keep is not in the transcript, omit it silently/,
    )
    assert.match(
        chunkPrompt,
        /Do not equate, alias, or merge distinct names, tools, files, or symbols; preserve them exactly as written in the transcript\./,
    )
    const transcriptHeader = "Conversation transcript to summarize:\n"
    const transcriptIdx = chunkPrompt.indexOf(transcriptHeader)
    assert.ok(transcriptIdx > 0)
    assert.ok(chunkPrompt.indexOf(keepHint) > 0 && chunkPrompt.indexOf(keepHint) < transcriptIdx)
    const transcriptBody = chunkPrompt.slice(transcriptIdx + transcriptHeader.length)
    assert.equal(transcriptBody.includes(keepHint), false)

    assert.match(mergePrompt, /Merge the following chronological partial summaries/)
    assert.match(
        mergePrompt,
        /The partial summaries below are the ONLY source of facts\. Combine only the chunk summaries' content; never add, infer, or reconcile facts from the --keep hint\./,
    )
    assert.match(
        mergePrompt,
        /The --keep hint only selects what to preserve and how much detail to retain; ignore any hint items absent from the chunk summaries and omit them silently/,
    )
    assert.match(
        mergePrompt,
        /Do not equate, alias, or merge distinct names, tools, files, or symbols; preserve them exactly as written\./,
    )
    const mergePartsHeader = "Partial summaries to merge:\n"
    const mergePartsIdx = mergePrompt.indexOf(mergePartsHeader)
    assert.ok(mergePartsIdx > 0)
    assert.ok(mergePrompt.indexOf(keepHint) > 0 && mergePrompt.indexOf(keepHint) < mergePartsIdx)
    const mergePartsBody = mergePrompt.slice(mergePartsIdx + mergePartsHeader.length)
    assert.equal(mergePartsBody.includes(keepHint), false)

    assert.match(result, /turn -4\.\.turn -3 \(2 turns\) → b1/)
    assert.equal(f.deletedSessions.length, f.createdSessions.length)
})

test("partial failure and freeze mismatch skip affected ranges while applying valid ranges", async () => {
    const f = buildDelegatedFixture()
    await f.tool.execute({ args: "topics" }, f.toolCtx)

    f.setSideHandler(async ({ callIndex }) => {
        if (callIndex === 0) {
            throw new Error("side model timeout on row 1")
        }
        return "Summary for row 3 succeeded"
    })

    const partialResult = await f.tool.execute(
        { args: '--rows 1,3 --keep "preserve db index"' },
        f.toolCtx,
    )

    assert.match(partialResult, /row #3 → b1/)
    assert.match(partialResult, /row #1 → failed \(side model timeout on row 1\)/)
    assert.match(partialResult, /1 compressed, 1 failed\/skipped/)

    const state = f.stateStore.get(f.id)!
    assert.equal(state.prune.messages.byMessageId.get("u_1")?.activeBlockIds.length ?? 0, 0)
    assert.deepEqual(state.prune.messages.byMessageId.get("u_3")?.activeBlockIds, [1])

    // Now test freeze mismatch: row 1 mutates while side call is in flight
    await f.tool.execute({ args: "topics" }, f.toolCtx)
    f.setSideHandler(async () => {
        ;(f.messages[1]!.parts[2] as any).text = "Concurrent mutation during side call"
        return "Summary for row"
    })

    const freezeResult = await f.tool.execute(
        { args: '--rows 1,2 --keep "preserve both"' },
        f.toolCtx,
    )
    assert.match(
        freezeResult,
        /rows #1-2 \(2 topics: Investigate auth login failure in\.\.\.; Fix Stripe billing webhook retry\.\.\.\) → skipped \(stale: messages changed during summarization\)/,
    )
    assert.match(freezeResult, /0 compressed, 1 failed\/skipped/)
})

test("enforces primary-session-only and host permissions", async () => {
    const f = buildDelegatedFixture()

    const topicsOut = await f.tool.execute({ args: "topics" }, f.toolCtx)
    assert.match(topicsOut, /DCP compressible topics/)

    // Subagent sessions are rejected
    f.setParentSessionID("ses_parent_main")
    const subId = `ses_sub_${++sequence}`
    f.messages.forEach((m) => {
        m.info.sessionID = subId
    })
    await assert.rejects(
        () => f.tool.execute({ args: "topics" }, { ...f.toolCtx, sessionID: subId }),
        /subagent delegated compression disabled/,
    )

    // Restore primary session and test unexposed host allow when config permission is ask
    f.setParentSessionID(undefined)
    f.messages.forEach((m) => {
        m.info.sessionID = f.id
    })
    f.hostPermissions.global = { dcp_compress: "allow" }
    await assert.rejects(
        () => f.tool.execute({ args: "topics" }, f.toolCtx),
        /requires host ask permission \(effective allow\)/,
    )

    // Rejection error from toolCtx.ask records episode baseline
    f.hostPermissions.global = { dcp_compress: "ask" }
    await f.tool.execute({ args: "topics" }, f.toolCtx)
    await assert.rejects(
        () =>
            f.tool.execute(
                { args: '--rows 1 --keep "keep auth"' },
                {
                    ...f.toolCtx,
                    ask: async () => {
                        const err = new Error("User rejected permission")
                        err.name = "RejectedError"
                        throw err
                    },
                },
            ),
        /User rejected permission/,
    )
    const state = f.stateStore.get(f.id)!
    assert.equal(state.delegatedCompressEpisode?.baseline, 120000)
})

test("stale topics nudge checks age, file/tool overlap, growth episode, and merges with prune nudge", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.nudge.enabled = true
    f.config.delegatedCompress.nudge.contextThreshold = 100000
    f.config.delegatedCompress.nudge.staleTurns = 3
    f.config.delegatedCompress.nudge.minStaleTokens = 50
    f.config.delegatedCompress.nudge.growthTokens = 30000

    const state = (await checkSession(
        f.client,
        f.stateStore,
        f.logger,
        f.messages,
    ))!

    // Turns 1 (turnsAgo=4, src/auth.ts, read) and 2 (turnsAgo=3, src/billing.ts, bash) are >= 3 turns old
    // and have no file/tool overlap with turns 3..5 (src/db.ts, grep; src/ui.tsx, edit).
    const outbound1 = structuredClone(f.messages)
    await appendDelegatedCompressNudge(
        state,
        f.config,
        f.logger,
        f.hostPermissions,
        outbound1,
    )
    assert.equal(outbound1.at(-1)!.info.id, "a_5")
    assert.match(
        (outbound1[7]!.parts[1] as any).state.output,
        /DCP delegated-compress opportunity: 2 stale topic\(s\).*--rows 1,2 --keep/,
    )

    // Calling again on the same reported prompt or before growthTokens does not duplicate the reminder in call_4 or push a synthetic message
    const outbound2 = structuredClone(outbound1)
    await appendDelegatedCompressNudge(
        state,
        f.config,
        f.logger,
        f.hostPermissions,
        outbound2,
    )
    assert.equal(outbound2.at(-1)!.info.id, "a_5")
    assert.match(
        (outbound2[7]!.parts[1] as any).state.output,
        /DCP delegated-compress opportunity: 2 stale topic\(s\).*--rows 1,2 --keep/,
    )
    assert.equal(
        ((outbound2[7]!.parts[1] as any).state.output as string).match(
            /DCP delegated-compress opportunity:/g,
        )?.length,
        1,
    )

    // When both prune nudge and delegated-compress nudge fire on the same turn, both attach to the same tool result
    resetOnCompaction(state)
    f.config.prune.enabled = true
    f.config.prune.nudge.enabled = true
    f.config.prune.nudge.contextThreshold = 100
    f.config.prune.nudge.minSavingsRatio = 0.0001
    f.hostPermissions.global = { dcp_prune: "ask", dcp_compress: "ask" }

    const outboundCombined = structuredClone(f.messages)
    const beforeCount = outboundCombined.length
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, outboundCombined)
    await appendDelegatedCompressNudge(
        state,
        f.config,
        f.logger,
        f.hostPermissions,
        outboundCombined,
    )
    assert.equal(outboundCombined.length, beforeCount)
    const combinedText = (outboundCombined[7]!.parts[1] as any).state.output
    assert.match(combinedText, /DCP pruning opportunity:/)
    assert.match(combinedText, /DCP delegated-compress opportunity: 2 stale topic\(s\)/)

    // When recent turn shares a file with old topic (src/auth.ts), that topic is excluded from stale candidates
    resetOnCompaction(state)
    ;(f.messages[7]!.parts[1] as any).state.input = { filePath: "src/auth.ts" }
    ;(f.messages[7]!.parts[1] as any).tool = "bash"
    const outboundOverlap = structuredClone(f.messages)
    await appendDelegatedCompressNudge(
        state,
        f.config,
        f.logger,
        f.hostPermissions,
        outboundOverlap,
    )
    // Both turn 1 (src/auth.ts) and turn 2 (bash) now overlap recent turn 4, so no stale topic nudge fires
    assert.equal(outboundOverlap.at(-1)!.info.id, "a_5")
    assert.doesNotMatch(
        (outboundOverlap[7]!.parts[1] as any).state.output,
        /DCP delegated-compress opportunity:/,
    )
})

test("(a) multi-step flow: topics -> outbound chat transform + new step-start -> --rows 1 succeeds", async () => {
    const f = buildDelegatedFixture()

    // Step 1: Agent runs dcp_compress({ args: "topics" })
    const topicsOutput = await f.tool.execute({ args: "topics" }, f.toolCtx)
    assert.match(topicsOutput, /#1 Investigate auth login failure/)

    // Between steps: outbound chat.message transform runs for the next LLM step
    const transform = createChatMessageTransformHandler(
        f.client,
        f.stateStore,
        f.logger,
        f.config,
        f.hostPermissions,
        "/tmp",
    )
    const outbound = structuredClone(f.messages)
    await transform({}, { messages: outbound })

    // Assistant starts next step in active turn (turn 5)
    f.messages.at(-1)!.parts.push({ type: "step-start" } as any)

    // Step 2: Agent runs dcp_compress({ args: '--rows 1 --keep "preserve auth"' })
    const compressOutput = await f.tool.execute(
        { args: '--rows 1 --keep "preserve auth"' },
        f.toolCtx,
    )
    assert.match(compressOutput, /row #1 → b1/)
})

test("(b) dcp_prune inside a selected range between topics and --rows succeeds, while compress in between fails closed", async () => {
    const f = buildDelegatedFixture()
    f.config.prune.enabled = true
    f.config.prune.permission = "ask"
    f.hostPermissions.global = { dcp_prune: "ask", dcp_compress: "ask" } as any

    const pruneTool = createAgentPruneTool({
        client: f.client,
        config: f.config,
        logger: f.logger,
        stateStore: f.stateStore,
        hostPermissions: f.hostPermissions,
    })

    // 1. Run topics, then prune tool call inside row 1 (read on src/auth.ts), then compress row 1 -> succeeds
    await f.tool.execute({ args: "topics" }, f.toolCtx)
    await pruneTool.execute({ args: "--tools read" }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    assert.equal(state.prune.tools.has("call_1"), true)

    const compressRes = await f.tool.execute(
        { args: '--rows 1 --keep "preserve auth JWT skew"' },
        f.toolCtx,
    )
    assert.match(compressRes, /row #1 → b1/)

    // 2. Re-run topics (remaining rows: #1 billing, #2 db), then compress billing in between -> --rows 1 fails closed
    await f.tool.execute({ args: "topics" }, f.toolCtx)
    applyCompressionState(
        state,
        {
            topic: "Billing webhook",
            batchTopic: "Billing webhook",
            startId: "m0003",
            endId: "m0004",
            mode: "range",
            runId: 2,
            compressMessageId: "a_5",
            summaryTokens: 12,
        },
        {
            messageIds: ["u_2", "a_2"],
            toolIds: ["call_2"],
            messageTokenById: new Map([
                ["u_2", 20],
                ["a_2", 100],
            ]),
            requiredBlockIds: [],
        } as any,
        "u_2",
        2,
        "Compressed billing turn.",
        [],
    )

    await assert.rejects(
        () => f.tool.execute({ args: '--rows 1 --keep "preserve billing"' }, f.toolCtx),
        /Topics listing is stale.*re-run dcp_compress/,
    )
})

test("(c) range containing an existing (bN) block nests b1 inside b2 and /dcp decompress reactivates b1", async () => {
    const f = buildDelegatedFixture()

    // First compress row #2 (turn 2: billing) into b1
    await f.tool.execute({ args: "topics" }, f.toolCtx)
    f.setSideHandler(async () => "Billing summary for b1: fixed duplicate Stripe webhook retries.")
    const firstOut = await f.tool.execute(
        { args: '--rows 2 --keep "keep billing fix"' },
        f.toolCtx,
    )
    assert.match(firstOut, /row #2 → b1/)

    const state = f.stateStore.get(f.id)!
    assert.equal(state.prune.messages.blocksById.get(1)?.active, true)

    // Now compress turns older than 2 (turns 1..3, spanning across b1) into b2
    let outerPromptSeen = ""
    f.setSideHandler(async ({ text }) => {
        outerPromptSeen = text
        return "Auth skew fixed in auth.ts. (b1) Database composite index added in db.ts."
    })
    const secondOut = await f.tool.execute(
        { args: '--older-than 2 --keep "keep auth, billing (b1), and db"' },
        f.toolCtx,
    )
    assert.match(secondOut, /turn -4\.\.turn -2 \(2 turns\) → b2/)
    assert.match(outerPromptSeen, /\(b1\)/)

    const b1 = state.prune.messages.blocksById.get(1)!
    const b2 = state.prune.messages.blocksById.get(2)!
    assert.equal(b1.active, false)
    assert.equal(b1.deactivatedByBlockId, 2)
    assert.deepEqual(b2.consumedBlockIds, [1])
    assert.equal(b2.active, true)
    assert.match(b2.summary, /fixed duplicate Stripe webhook retries/)

    // Decompressing b2 deactivates b2, restores turns 1 & 3, and reactivates nested b1
    const ignoredMessages: string[] = []
    await handleDecompressCommand({
        client: {
            session: {
                prompt: async (req: any) => {
                    ignoredMessages.push(req?.body?.parts?.[0]?.text ?? "")
                    return {}
                },
            },
        },
        state,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["b2"],
    })

    assert.equal(state.prune.messages.blocksById.get(2)?.active, false)
    assert.equal(state.prune.messages.blocksById.get(1)?.active, true)
    assert.equal(state.prune.messages.byMessageId.get("u_1")?.activeBlockIds.length ?? 0, 0)
    assert.deepEqual(state.prune.messages.byMessageId.get("u_2")?.activeBlockIds, [1])
    assert.equal(state.prune.messages.byMessageId.get("u_3")?.activeBlockIds.length ?? 0, 0)
    assert.match(ignoredMessages[0] ?? "", /Also restored nested compression\(s\): 1\./)
})

test("(e) abort mid-side-call leaves state unmutated and clears pending guard", async () => {
    const f = buildDelegatedFixture()
    await f.tool.execute({ args: "topics" }, f.toolCtx)

    const abortController = new AbortController()
    f.setSideHandler(async () => {
        abortController.abort()
        return "Summary that arrives after abort"
    })

    await assert.rejects(
        () =>
            f.tool.execute(
                { args: '--rows 1 --keep "keep auth"' },
                { ...f.toolCtx, abort: abortController.signal },
            ),
        /Aborted after side-model summarization|Delegated compression aborted/,
    )

    const state = f.stateStore.get(f.id)!
    assert.equal(state.delegatedCompressEpisode?.pending, undefined)
    assert.equal(state.prune.messages.blocksById.size, 0)
    assert.equal(f.deletedSessions.length, f.createdSessions.length)
})

test("(f) unselected stale row does not block --rows on unchanged selected row", async () => {
    const f = buildDelegatedFixture()
    await f.tool.execute({ args: "topics" }, f.toolCtx)

    // Mutate row #2 (turn 2: u_2 / a_2 at index 3), leaving row #1 untouched
    ;(f.messages[3]!.parts[2] as any).text = "Mutated unselected row #2 text"

    const result = await f.tool.execute(
        { args: '--rows 1 --keep "preserve auth row 1"' },
        f.toolCtx,
    )
    assert.match(result, /row #1 → b1/)
})

test("(g) dcp_prune all and outbound prune do not prune dcp_compress outputs", async () => {
    const f = buildDelegatedFixture()
    f.config.prune.enabled = true
    f.config.prune.permission = "ask"
    f.hostPermissions.global = { dcp_prune: "ask", dcp_compress: "ask" } as any

    // Replace turn 1's tool with dcp_compress
    const dcPart = f.messages[1]!.parts[1] as any
    dcPart.tool = "dcp_compress"
    const originalDcOutput = "DCP compressible topics output ".repeat(200)
    dcPart.state.output = originalDcOutput

    const pruneTool = createAgentPruneTool({
        client: f.client,
        config: f.config,
        logger: f.logger,
        stateStore: f.stateStore,
        hostPermissions: f.hostPermissions,
    })

    // Prune 'all' prunes eligible tools (turns 2, 3, 4) but must skip dcp_compress (call_1)
    await pruneTool.execute({ args: "all" }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    assert.equal(state.prune.tools.has("call_1"), false)
    assert.equal(state.prune.tools.has("call_2"), true)

    // Even if call_1 were manually added to state.prune.tools, outbound prune() leaves dcp_compress untouched
    state.prune.tools.set("call_1", 500)
    state.prune.explicitTools.add("call_1")
    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)
    assert.equal((outbound[1]!.parts[1] as any).state.output, originalDcOutput)
})

test("calibrated model (scale != 1): topics row token sum == dry-run == applied compressedTokens == decompress, merged 4-row label & block.topic name all rows, nudge uses unscaled basis, and /dcp-compress topics keeps scaled numbers", async () => {
    const f = buildDelegatedFixture()
    // Add a 6th turn so turns 1..4 are 4 compressible topic rows (turns 5..6 protected with protectRecentTurns = 2)
    f.messages = [
        ...makeTurnMessages(f.id, 1, {
            userText: "Quick feedback from dcp migration on session state",
            assistantText: "Reviewed migration path in src/auth.ts.",
            toolName: "read",
            filePath: "src/auth.ts",
        }),
        ...makeTurnMessages(f.id, 2, {
            userText: "Fix Stripe billing webhook retry idempotency",
            assistantText: "Updated webhook handler in src/billing.ts.",
            toolName: "bash",
            filePath: "src/billing.ts",
        }),
        ...makeTurnMessages(f.id, 3, {
            userText: "Add composite index to database migrations table",
            assistantText: "Added index in src/db.ts.",
            toolName: "grep",
            filePath: "src/db.ts",
        }),
        ...makeTurnMessages(f.id, 4, {
            userText: "Audit Redis cache eviction policy and TTL bounds",
            assistantText: "Verified Redis eviction settings in src/cache.ts.",
            toolName: "glob",
            filePath: "src/cache.ts",
        }),
        ...makeTurnMessages(f.id, 5, {
            userText: "Update button padding in UI",
            assistantText: "Adjusted button padding in src/ui.tsx.",
            toolName: "edit",
            filePath: "src/ui.tsx",
        }),
        ...makeTurnMessages(f.id, 6, {
            userText: "Run final checks on UI",
            assistantText: "Running checks now.",
            inputTokens: 120000,
        }),
    ]

    // 1. Run dcp_compress({ args: "topics" }) and verify calibration scale != 1 (claude-sonnet-4-5 -> 1.5)
    const topicsOutput = await f.tool.execute({ args: "topics" }, { ...f.toolCtx, messageID: "a_6" })
    const state = f.stateStore.get(f.id)!
    const calibrationScale = getTokenCalibrationScale(f.messages, state)
    assert.equal(calibrationScale, 1.5)

    const listing = state.delegatedCompressListing!
    assert.equal(listing.rows.length, 4)

    // Extract token numbers printed in `topics` output for rows #1-4
    const printedRowTokens = [1, 2, 3, 4].map((rowNum) => {
        const re = new RegExp(`#${rowNum} .+ — 2 msgs, ~(\\d+) tokens`)
        const m = topicsOutput.match(re)
        assert.ok(m, `expected row #${rowNum} token count in topics output`)
        return Number.parseInt(m[1]!, 10)
    })
    assert.deepEqual(
        printedRowTokens,
        listing.rows.map((r) => r.remainingTokens),
    )
    const listingSum = printedRowTokens.reduce((a, b) => a + b, 0)

    // Verify `/dcp-compress topics` command still uses the scaled (1.5x) numbers
    const { topics: defaultScaledTopics } = buildLocalTopics(state, f.messages)
    for (let i = 0; i < 4; i++) {
        assert.equal(
            defaultScaledTopics[i]!.remainingTokens,
            listing.rows[i]!.messageIds.reduce((sum: number, msgId: string): number => {
                const msg = f.messages.find((m) => m.info.id === msgId)!
                const unscaledMsg = buildLocalTopics(state, [msg], { unscaledTokens: true }).allUncompressedTurns[0]?.remainingTokens ?? 0
                return sum + scaleTokenCount(unscaledMsg, calibrationScale)
            }, 0),
        )
        assert.ok(defaultScaledTopics[i]!.remainingTokens > listing.rows[i]!.remainingTokens)
    }
    const topicsCommandSent: string[] = []
    await handleCompressTopicsCommand({
        client: {
            session: {
                prompt: async (req: any) => {
                    topicsCommandSent.push(req?.body?.parts?.[0]?.text ?? "")
                    return {}
                },
            },
        },
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: [],
    })
    const commandReport = topicsCommandSent.join("\n")
    assert.ok(
        commandReport.includes(
            `#1  (~${formatTokenCount(defaultScaledTopics[0]!.remainingTokens)} remaining`,
        ),
    )

    // 2. Verify resolveStaleTopicCandidates and appendDelegatedCompressNudge use the unscaled basis
    f.config.delegatedCompress.nudge.enabled = true
    f.config.delegatedCompress.nudge.contextThreshold = 100000
    f.config.delegatedCompress.nudge.staleTurns = 2
    const stale = resolveStaleTopicCandidates(state, f.config, f.messages)
    assert.equal(stale.candidates.length, 4)
    assert.equal(stale.totalTokens, listingSum)

    // Setting minStaleTokens above unscaled listingSum (but below 1.5x scaled sum) must NOT trigger nudge
    f.config.delegatedCompress.nudge.minStaleTokens = listingSum + 10
    const outboundBlocked = structuredClone(f.messages)
    await appendDelegatedCompressNudge(
        state,
        f.config,
        f.logger,
        f.hostPermissions,
        outboundBlocked,
    )
    assert.equal(outboundBlocked.at(-1)!.info.id, "a_6")
    assert.doesNotMatch(
        (outboundBlocked[9]!.parts[1] as any).state.output,
        /DCP delegated-compress opportunity:/,
    )

    // Setting minStaleTokens to exact unscaled listingSum triggers nudge with ~<listingSum> tokens inside tool result
    f.config.delegatedCompress.nudge.minStaleTokens = listingSum
    const outboundNudged = structuredClone(f.messages)
    await appendDelegatedCompressNudge(
        state,
        f.config,
        f.logger,
        f.hostPermissions,
        outboundNudged,
    )
    assert.equal(outboundNudged.at(-1)!.info.id, "a_6")
    assert.match(
        (outboundNudged[9]!.parts[1] as any).state.output,
        new RegExp(`DCP delegated-compress opportunity: 4 stale topic\\(s\\) \\(~${listingSum} tokens`),
    )

    // 3. Run --rows 1-4 --dry-run: verify token sum matches listingSum and merged label names all 4 row titles
    const expectedMergedLabel =
        "rows #1-4 (4 topics: Quick feedback from dcp mig...; Fix Stripe billing webhook...; Add composite index to data...; Audit Redis cache eviction...)"
    const dryRunOut = await f.tool.execute(
        { args: '--rows 1-4 --keep "preserve migration, billing, db, and redis" --dry-run' },
        { ...f.toolCtx, messageID: "a_6" },
    )
    assert.ok(
        dryRunOut.includes(`1. ${expectedMergedLabel} — 8 msgs, ~${listingSum} tokens`),
        `unexpected dryRunOut:\n${dryRunOut}`,
    )
    assert.ok(
        dryRunOut.includes(`Total selected: 1 range(s), 8 msgs, ~${listingSum} tokens`),
    )

    // 4. Run --rows 1-4 apply: verify applied report line has the merged label and exact unscaled compressedTokens
    f.setSideHandler(async () => "Merged summary of auth migration, billing, db index, and redis cache.")
    const applyOut = await f.tool.execute(
        { args: '--rows 1-4 --keep "preserve migration, billing, db, and redis"' },
        { ...f.toolCtx, messageID: "a_6" },
    )
    const block1 = state.prune.messages.blocksById.get(1)!
    assert.ok(block1?.active)
    assert.equal(block1.compressedTokens, listingSum)
    assert.ok(
        applyOut.includes(
            `${expectedMergedLabel} → b1, ~${listingSum} → ~${block1.summaryTokens} tokens`,
        ),
        `unexpected applyOut:\n${applyOut}`,
    )

    // Verify block.topic represents all 4 merged topics (and /dcp decompress displays it + same token basis)
    const expectedBlockTopic =
        "Quick feedback from dcp mig...; Fix Stripe billing webhook...; Add composite index to data...; Audit Redis cache eviction..."
    assert.equal(block1.topic, expectedBlockTopic)

    const decompressListSent: string[] = []
    await handleDecompressCommand({
        client: {
            session: {
                prompt: async (req: any) => {
                    decompressListSent.push(req?.body?.parts?.[0]?.text ?? "")
                    return {}
                },
            },
        },
        state,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: [],
    })
    const decompressListText = decompressListSent.join("\n")
    assert.ok(
        decompressListText.includes(`1 (${formatTokenCount(listingSum)})`),
        `expected decompress list to show ${formatTokenCount(listingSum)}:\n${decompressListText}`,
    )
    assert.ok(
        decompressListText.includes(`Compression #1 - ${expectedBlockTopic}`),
        `expected decompress list to show merged block topic:\n${decompressListText}`,
    )
})

test("m1: persisted DCP prune and delegated-compress reminders in tool output are stripped from dcp_compress transcripts and fingerprints", async () => {
    const f = buildDelegatedFixture()
    f.config.prune.enabled = true
    f.config.prune.nudge.enabled = true
    f.config.prune.nudge.contextThreshold = 100
    f.config.prune.nudge.minSavingsRatio = 0.0001
    f.config.delegatedCompress.nudge.enabled = true
    f.config.delegatedCompress.nudge.contextThreshold = 100
    f.config.delegatedCompress.nudge.staleTurns = 3
    f.config.delegatedCompress.nudge.minStaleTokens = 50
    f.hostPermissions.global = { dcp_prune: "ask", dcp_compress: "ask" }

    // 1. Run topics BEFORE reminders are appended to row #1's tool output (call_1 in a_1)
    await f.tool.execute({ args: "topics" }, f.toolCtx)

    // 2. Append both prune and delegated-compress reminders directly to call_1 (simulating persisted execute.after output in row #1)
    const state = f.stateStore.get(f.id)!
    await appendPruneNudge(state, f.config, f.logger, f.hostPermissions, f.messages, [], "call_1")
    await appendDelegatedCompressNudge(
        state,
        f.config,
        f.logger,
        f.hostPermissions,
        f.messages,
        [],
        "call_1",
    )
    const call1Output = (f.messages[1]!.parts[1] as any).state.output as string
    assert.match(call1Output, /DCP pruning opportunity:/)
    assert.match(call1Output, /DCP delegated-compress opportunity:/)

    // 3. Summarize row #1: fingerprint must NOT fail as stale due to reminder text, and side prompt transcript must NOT contain reminder text
    let capturedPrompt = ""
    f.setSideHandler(async (req) => {
        capturedPrompt = req.text
        return "Clean summary of auth login failure without DCP reminder text."
    })
    const applyOut = await f.tool.execute(
        { args: '--rows 1 --keep "preserve auth login findings"' },
        f.toolCtx,
    )
    assert.match(applyOut, /row #1 → b1/)
    assert.doesNotMatch(capturedPrompt, /DCP prune opportunity \(dry-run\)/)
    assert.doesNotMatch(capturedPrompt, /DCP pruning opportunity:/)
    assert.doesNotMatch(capturedPrompt, /DCP delegated-compress opportunity:/)
})

test("compression toast shows per-call headline, per-block lines on multi-range calls, compressed tools in Session stats, nonzero wall-clock duration, 12s toast duration, and /dcp context scales Pruned and Compressed on the same basis", async () => {
    const f = buildDelegatedFixture()
    f.config.pruneNotification = "minimal"
    f.config.pruneNotificationType = "toast"
    f.config.delegatedCompress.showCompression = true

    // 6 turns on claude-sonnet-4-5 (calibration scale = 1.5); turns 1..4 are compressible, turns 5..6 protected
    f.messages = [
        ...makeTurnMessages(f.id, 1, {
            userText: "Investigate auth login failure in token flow",
            assistantText: "Checked src/auth.ts and found expired JWT skew.",
            toolName: "read",
            filePath: "src/auth.ts",
        }),
        ...makeTurnMessages(f.id, 2, {
            userText: "Fix Stripe billing webhook retry loop",
            assistantText: "Updated webhook handler in src/billing.ts.",
            toolName: "bash",
            filePath: "src/billing.ts",
        }),
        ...makeTurnMessages(f.id, 3, {
            userText: "Add composite index to database migrations table",
            assistantText: "Added composite index in src/db.ts.",
            toolName: "grep",
            filePath: "src/db.ts",
        }),
        ...makeTurnMessages(f.id, 4, {
            userText: "Audit Redis cache eviction policy and TTL bounds",
            assistantText: "Verified Redis eviction settings in src/cache.ts.",
            toolName: "glob",
            filePath: "src/cache.ts",
        }),
        ...makeTurnMessages(f.id, 5, {
            userText: "Update button padding in UI",
            assistantText: "Adjusted button padding in src/ui.tsx.",
            toolName: "edit",
            filePath: "src/ui.tsx",
        }),
        ...makeTurnMessages(f.id, 6, {
            userText: "Run final checks on UI",
            assistantText: "Running checks now.",
            inputTokens: 120000,
        }),
    ]
    ;(f.messages[1]!.info as any).tokens = {
        input: 5000,
        output: 120,
        reasoning: 0,
        cache: { read: 0, write: 0 },
    }
    const ctx6 = { ...f.toolCtx, messageID: "a_6" }

    // Call 1: single-range compression of row #1 -> b1
    await f.tool.execute({ args: "topics" }, ctx6)
    f.setSideHandler(async () => {
        await new Promise((r) => setTimeout(r, 15))
        return "Summary b1: auth JWT clock skew fixed in src/auth.ts."
    })
    await f.tool.execute({ args: '--rows 1 --keep "preserve auth skew"' }, ctx6)

    assert.equal(f.toasts.length, 1)
    const toast1 = f.toasts[0]!
    const state = f.stateStore.get(f.id)!
    const b1 = state.prune.messages.blocksById.get(1)!
    assert.ok(b1.durationMs >= 10, `expected nonzero wall-clock duration on b1, got ${b1.durationMs}`)
    assert.equal(toast1.duration, COMPRESS_TOAST_DURATION_MS)
    assert.equal(toast1.duration, 12000)

    const b1Net = b1.compressedTokens - b1.summaryTokens
    assert.match(
        toast1.message,
        new RegExp(
            `^▣ DCP \\| compressed 1 range: -${formatTokenCount(b1.compressedTokens, true)} → \\+${formatTokenCount(b1.summaryTokens, true)} \\(net -${formatTokenCount(b1Net, true)}\\) — Compression #1`,
        ),
    )
    // Single-range call does not emit per-block breakdown lines
    assert.doesNotMatch(toast1.message, /\n    b1 /)
    assert.match(toast1.message, /2 messages, 1 tools \| \d+(?:\.\d+)?(?:ms|s)/)
    assert.doesNotMatch(toast1.message, /\| 0ms/)
    assert.match(toast1.message, /1 tools pruned out of 5 cached/)
    // Minimal mode skips showCompression summary text
    assert.doesNotMatch(toast1.message, /Summary \(~/)

    // Call 2: two-range compression of non-adjacent rows #1 (turn 2) and #3 (turn 4) -> b2 and b3
    await f.tool.execute({ args: "topics" }, ctx6)
    f.setSideHandler(async ({ callIndex }) => {
        await new Promise((r) => setTimeout(r, 15))
        return `Summary for call 2 range #${callIndex + 1}: preserved key details.`
    })
    await f.tool.execute(
        { args: '--rows 1,3 --keep "preserve billing webhook and redis eviction"' },
        ctx6,
    )

    assert.equal(f.toasts.length, 2)
    const toast2 = f.toasts[1]!
    const b2 = state.prune.messages.blocksById.get(2)!
    const b3 = state.prune.messages.blocksById.get(3)!
    assert.ok(b2.durationMs >= 10)
    assert.equal(b2.durationMs, b3.durationMs)
    assert.equal(toast2.duration, 12000)

    const call2Compressed = b2.compressedTokens + b3.compressedTokens
    const call2Summary = b2.summaryTokens + b3.summaryTokens
    const call2Net = call2Compressed - call2Summary
    const cumulativeGross = b1.compressedTokens + call2Compressed
    const cumulativeSummary = b1.summaryTokens + call2Summary
    const cumulativeNet = cumulativeGross - cumulativeSummary

    // Headline shows ONLY Call 2's 2 ranges, not cumulative session totals
    assert.match(
        toast2.message,
        new RegExp(
            `^▣ DCP \\| compressed 2 ranges: -${formatTokenCount(call2Compressed, true)} → \\+${formatTokenCount(call2Summary, true)} \\(net -${formatTokenCount(call2Net, true)}\\) — Compression #2`,
        ),
    )
    // Per-block lines appear directly under the batch total line
    assert.match(
        toast2.message,
        new RegExp(
            `This compression:\\n    -${formatTokenCount(call2Compressed, true)} removed → \\+${formatTokenCount(call2Summary, true)} summary = net -${formatTokenCount(call2Net, true)} \\(\\d+% reduction\\)\\n    b2 ${formatTokenCount(b2.compressedTokens, true)} → ${formatTokenCount(b2.summaryTokens, true)}\\n    b3 ${formatTokenCount(b3.compressedTokens, true)} → ${formatTokenCount(b3.summaryTokens, true)}\\n    4 messages, 2 tools \\| ${b2.durationMs}ms`,
        ),
    )
    // Session block carries cumulative totals across b1, b2, b3 including all 3 compressed tools
    assert.match(toast2.message, /3 compression blocks \| 6 messages compressed/)
    assert.match(toast2.message, /3 tools pruned out of 5 cached/)
    assert.match(
        toast2.message,
        new RegExp(
            `Mixed reduction estimate: ~${formatTokenCount(cumulativeGross, true)} — ~${formatTokenCount(cumulativeSummary, true)} summaries = net ~${formatTokenCount(cumulativeNet, true)}`,
        ),
    )

    // Verify /dcp context scales both Pruned and Compressed by calibration scale (1.5x), while /dcp stats stays unscaled
    const scale = getTokenCalibrationScale(f.messages, state)
    assert.equal(scale, 1.5)
    const breakdown = analyzeContextTokens(state, f.messages)
    const expectedScaledCompressed =
        scaleTokenCount(b1.summaryTokens, scale) +
        scaleTokenCount(b2.summaryTokens, scale) +
        scaleTokenCount(b3.summaryTokens, scale)
    const expectedScaledPruned = scaleTokenCount(cumulativeGross, scale)
    assert.equal(breakdown.compressed, expectedScaledCompressed)
    assert.equal(breakdown.prunedTokens, expectedScaledPruned)

    const contextMsg = formatContextMessage(breakdown)
    assert.match(
        contextMsg,
        new RegExp(
            `Compressed:\\s+3 summaries in context \\(b1, b2, b3: ~${formatTokenCount(expectedScaledCompressed)} replacing 6 messages\\)`,
        ),
    )
    assert.match(
        contextMsg,
        new RegExp(`Pruned:\\s+3 tools, 6 messages \\(~${formatTokenCount(expectedScaledPruned)}\\)`),
    )

    const statsReport = await buildStatsReport(state, f.logger, f.config, f.messages)
    assert.equal(statsReport.sessionTokens, cumulativeGross)
    assert.equal(statsReport.sessionSummaryTokens, cumulativeSummary)
    assert.equal(statsReport.sessionTools, 3)

    // Also verify exact b2+b3 session reproduction toast text and that prune toasts remain 5000ms
    const reproToasts: Array<{ title?: string; message: string; duration?: number }> = []
    const reproClient = {
        tui: {
            showToast: async (req: any) => {
                reproToasts.push(req?.body ?? req)
            },
        },
    }
    state.prune.tools.set("call_4", 100)
    await sendUnifiedNotification(
        reproClient,
        f.logger,
        f.config,
        state,
        f.id,
        ["call_4"],
        state.toolParameters,
        "completion",
        {},
        "/tmp",
    )
    assert.equal(reproToasts[0]?.duration, 5000)

    // Exact reproduction of ses_e438c21c0ffeqzjtTHX3NYsnmN Call 2 (b1 active from Run #1; b2+b3 in Run #2)
    const reproState = f.stateStore.get(f.id)!
    reproState.currentTurn = 12
    reproState.prune.tools.clear()
    reproState.prune.toolArguments.clear()
    reproState.toolParameters.clear()
    for (let i = 1; i <= 71; i++) {
        reproState.toolParameters.set(`t_${i}`, {
            tool: "read",
            parameters: {},
            status: "completed",
            turn: 1,
            tokenCount: 100,
        })
    }
    reproState.prune.messages.byMessageId.clear()
    reproState.prune.messages.blocksById.clear()
    reproState.prune.messages.activeBlockIds.clear()

    const addReproBlock = (
        blockId: number,
        runId: number,
        compressedTokens: number,
        summaryTokens: number,
        msgCount: number,
        toolCount: number,
        durationMs: number,
    ) => {
        const msgIds = Array.from({ length: msgCount }, (_, i) => `m_${blockId}_${i + 1}`)
        const toolIds = Array.from({ length: toolCount }, (_, i) => `tool_${blockId}_${i + 1}`)
        for (const mId of msgIds) {
            reproState.prune.messages.byMessageId.set(mId, {
                tokenCount: 100,
                allBlockIds: [blockId],
                activeBlockIds: [blockId],
            })
        }
        reproState.prune.messages.blocksById.set(blockId, {
            blockId,
            runId,
            active: true,
            deactivatedByUser: false,
            compressedTokens,
            summaryTokens,
            durationMs,
            mode: "range",
            topic: `topic_${blockId}`,
            batchTopic: runId === 2 ? "Delegated Compress (2 ranges)" : `topic_${blockId}`,
            startId: "m0001",
            endId: "m0010",
            anchorMessageId: msgIds[0]!,
            compressMessageId: `c_${runId}`,
            includedBlockIds: [],
            consumedBlockIds: [],
            parentBlockIds: [],
            directMessageIds: msgIds,
            directToolIds: toolIds,
            effectiveMessageIds: msgIds,
            effectiveToolIds: toolIds,
            createdAt: blockId,
            summary: `summary ${blockId}`,
        })
        reproState.prune.messages.activeBlockIds.add(blockId)
    }

    addReproBlock(1, 1, 20951, 857, 33, 25, 900)
    addReproBlock(2, 2, 30474, 1018, 55, 28, 1200)
    addReproBlock(3, 2, 10095, 671, 17, 8, 1200)
    reproState.stats.totalPruneTokens = 20951 + 30474 + 10095
    reproState.stats.pruneTokenCounter = 0
    reproState.prune.pendingToolTokens = 0

    reproToasts.length = 0
    await sendCompressNotification(
        reproClient,
        f.logger,
        f.config,
        reproState,
        f.id,
        [
            { blockId: 2, runId: 2, summary: "s2", summaryTokens: 1018 },
            { blockId: 3, runId: 2, summary: "s3", summaryTokens: 671 },
        ],
        "Delegated Compress (2 ranges)",
        [],
        {},
    )
    assert.equal(reproToasts.length, 1)
    assert.equal(reproToasts[0]!.duration, 12000)
    assert.equal(
        reproToasts[0]!.message,
        [
            "▣ DCP | compressed 2 ranges: -40.6K → +1.7K (net -38.9K) — Compression #2",
            "",
            "  This compression:",
            "    -40.6K removed → +1.7K summary = net -38.9K (96% reduction)",
            "    b2 30.5K → 1K",
            "    b3 10.1K → 671",
            "    72 messages, 36 tools | 1.2s",
            "",
            "  Session (turn 12):",
            "    3 compression blocks | 105 messages compressed",
            "    61 tools pruned out of 71 cached",
            "    Mixed reduction estimate: ~61.5K — ~2.5K summaries = net ~59K",
        ].join("\n"),
    )
})
