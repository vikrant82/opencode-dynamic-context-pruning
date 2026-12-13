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
import { appendReminderToToolPart } from "../lib/messages/utils"
import {
    SessionStateStore,
    checkSession,
    type WithParts,
} from "../lib/state"
import { resetOnCompaction } from "../lib/state/utils"
import { buildPruneConfig, testLogger } from "./prune-helpers"
import { createChatMessageTransformHandler } from "../lib/hooks"
import { handleDecompressCommand } from "../lib/commands/decompress"
import {
    buildLocalTopics,
    findLastRealHumanTurnRange,
    handleCompressTopicsCommand,
} from "../lib/commands/topics"
import { analyzeContextTokens, formatContextMessage } from "../lib/commands/context"
import { buildStatsReport } from "../lib/commands/stats"
import { countTokens, getTokenCalibrationScale, scaleTokenCount } from "../lib/token-utils"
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
    // These range tests use deterministic local rows; LLM default is exercised separately.
    config.delegatedCompress.llmTopics = false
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
            llmTopics: true,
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
            llmTopics: "yes",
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
    assert.equal(typeErrors.length, 14)
    assert.ok(typeErrors.some((error) => error.key === "delegatedCompress.llmTopics"))
})

test("parseDelegatedCompressArgs validates topics, --rows, --older-than, and mandatory --keep", () => {
    assert.deepEqual(parseDelegatedCompressArgs("topics", 2), { mode: "topics", llm: undefined })
    assert.deepEqual(parseDelegatedCompressArgs("topics --llm", 2), { mode: "topics", llm: true })
    assert.deepEqual(parseDelegatedCompressArgs("topics --local", 2), { mode: "topics", llm: false })
    assert.deepEqual(parseDelegatedCompressArgs("topics --no-llm", 2), { mode: "topics", llm: false })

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
    assert.deepEqual(parseDelegatedCompressArgs('--older-than 1 --keep "keep x"', 2), {
        mode: "older-than",
        olderThan: 1,
        keep: "keep x",
        dryRun: false,
    })
    assert.throws(
        () => parseDelegatedCompressArgs('--older-than 0 --keep "keep x"', 2),
        /must be an integer >= 1/,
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
        /#3 Add index to database migration table — 2 msgs, ~\d+ tokens, last active 2 turns ago, top tools: grep, top files: none/,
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

test("--older-than 1 compresses the previous turn while preserving the active turn", async () => {
    const f = buildDelegatedFixture()
    await assert.rejects(
        () => f.tool.execute({ args: '--older-than 0 --keep "decisions"' }, f.toolCtx),
        /must be an integer >= 1/,
    )
    const topics = await f.tool.execute({ args: "topics --local" }, f.toolCtx)
    assert.doesNotMatch(topics, /Update button padding in UI/)
    assert.match(
        await f.tool.execute({ args: '--older-than 1 --keep "decisions"' }, f.toolCtx),
        /turn -4\.\.turn -1 \(4 turns\) → b1/,
    )
    const block = f.stateStore.get(f.id)!.prune.messages.blocksById.get(1)!
    assert.deepEqual(block.effectiveMessageIds, [
        "u_1",
        "a_1",
        "u_2",
        "a_2",
        "u_3",
        "a_3",
        "u_4",
        "a_4",
    ])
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
    assert.equal(outbound.some((message) => message.info.id === "u_4"), false)
    assert.equal(outbound.some((message) => message.info.id === "a_4"), false)
    assert.match(
        JSON.stringify(outbound.find((message) => message.info.id === "u_5")),
        /Run final checks on UI/,
    )
    assert.match(
        JSON.stringify(outbound.find((message) => message.info.id === "a_5")),
        /Running checks now/,
    )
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
    assert.equal(f.stateStore.get(f.id)!.delegatedCompressListing!.clusteredByLlm, true)

    // Now test fallback when side call throws
    f.setSideHandler(async () => {
        throw new Error("provider rate limit")
    })
    const fallbackOutput = await f.tool.execute({ args: "topics --llm" }, f.toolCtx)
    assert.match(fallbackOutput, /Note: LLM topic analysis unavailable \(provider rate limit\)/)
    assert.match(fallbackOutput, /#1 Investigate auth login failure in token flow/)
    assert.equal(f.stateStore.get(f.id)!.delegatedCompressListing!.clusteredByLlm, false)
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

test("substantial LLM topics produce four concurrent, independently decompressible blocks", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.protectRecentTurns = 1
    f.config.delegatedCompress.concurrency = 4
    for (const index of [1, 3, 5, 7]) {
        ;(f.messages[index]!.parts[1] as any).state.output = "alpha ".repeat(12000)
    }
    f.setSideHandler(async () =>
        JSON.stringify([
            { startRef: "m0001", endRef: "m0002", title: "Phase 1" },
            { startRef: "m0003", endRef: "m0004", title: "Phase 2" },
            { startRef: "m0005", endRef: "m0006", title: "Phase 3" },
            { startRef: "m0007", endRef: "m0008", title: "Phase 4" },
        ]),
    )
    await f.tool.execute({ args: "topics --llm" }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    assert.equal(state.delegatedCompressListing!.clusteredByLlm, true)
    assert.equal(state.delegatedCompressListing!.rows.length, 4)
    assert.ok(state.delegatedCompressListing!.rows.every((row) => row.remainingTokens >= 8000))

    let active = 0
    let peak = 0
    f.setSideHandler(async ({ text }) => {
        active++
        peak = Math.max(peak, active)
        await new Promise<void>((resolve) => setImmediate(resolve))
        active--
        return `Summary of ${text.match(/Topic: (Phase \d)/)?.[1] ?? "phase"}`
    })
    const result = await f.tool.execute({ args: '--rows 1-4 --keep "phase details"' }, f.toolCtx)
    assert.equal(peak, 4)
    assert.match(result, /row #1 → b1/)
    assert.match(result, /row #2 → b2/)
    assert.match(result, /row #3 → b3/)
    assert.match(result, /row #4 → b4/)
    assert.deepEqual(
        [1, 2, 3, 4].map((id) => state.prune.messages.blocksById.get(id)!.effectiveMessageIds),
        [
            ["u_1", "a_1"],
            ["u_2", "a_2"],
            ["u_3", "a_3"],
            ["u_4", "a_4"],
        ],
    )
    await handleDecompressCommand({
        client: { session: { prompt: async () => ({}) } },
        state,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["b2"],
    })
    assert.deepEqual(
        [1, 2, 3, 4].map((id) => state.prune.messages.blocksById.get(id)!.active),
        [true, false, true, true],
    )
})

test("tiny adjacent LLM topics still merge into one block", async () => {
    const f = buildDelegatedFixture()
    f.setSideHandler(async () =>
        JSON.stringify([
            { startRef: "m0001", endRef: "m0002", title: "Auth" },
            { startRef: "m0003", endRef: "m0004", title: "Billing" },
        ]),
    )
    await f.tool.execute({ args: "topics --llm" }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    assert.equal(state.delegatedCompressListing!.clusteredByLlm, true)
    assert.ok(state.delegatedCompressListing!.rows.every((row) => row.remainingTokens < 8000))
    f.setSideHandler(async () => "Auth and billing summary")
    const result = await f.tool.execute({ args: '--rows 1-2 --keep "decisions"' }, f.toolCtx)
    assert.match(result, /rows #1-2 .* → b1/)
    assert.deepEqual(state.prune.messages.blocksById.get(1)!.effectiveMessageIds, ["u_1", "a_1", "u_2", "a_2"])
})

test("slash topics saves the same unscaled token counts as dcp_compress topics", async () => {
    const f = buildDelegatedFixture()
    await f.tool.execute({ args: "topics --local" }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    assert.equal(getTokenCalibrationScale(f.messages, state), 1.5)
    const toolCounts = state.delegatedCompressListing!.rows.map((row) => row.remainingTokens)
    const reports: string[] = []
    await handleCompressTopicsCommand({
        client: {
            session: {
                prompt: async (req: any) => {
                    reports.push(req.body.parts[0].text)
                    return {}
                },
            },
        },
        state,
        config: f.config,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["--local"],
    })
    const slashRows = state.delegatedCompressListing!.rows
    assert.deepEqual(slashRows.slice(0, 3).map((row) => row.remainingTokens), toolCounts)
    const displayed = buildLocalTopics(state, f.messages).topics[0]!.remainingTokens
    assert.ok(displayed > toolCounts[0]!)
    assert.ok(reports[0]!.includes(`~${formatTokenCount(displayed)} remaining`))
})

test("chunk calls are queued round-robin across ranges with a shared concurrency cap", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.protectRecentTurns = 1
    f.config.delegatedCompress.concurrency = 1
    f.config.delegatedCompress.maxRangeTokens = 1
    await f.tool.execute({ args: "topics --local" }, f.toolCtx)
    const result = await f.tool.execute({ args: '--rows 1-2,4 --keep "decisions"' }, f.toolCtx)
    assert.match(result, /2 compressed/)
    const chunks = f.sidePrompts
        .map((prompt) => prompt.text.match(/Segment: (rows #1-2|row #4).*?\(chunk (\d+) of/))
        .filter((match) => match !== null)
        .map((match) => `${match[1]} chunk ${match[2]}`)
    assert.deepEqual(chunks, [
        "rows #1-2 chunk 1",
        "row #4 chunk 1",
        "rows #1-2 chunk 2",
        "row #4 chunk 2",
        "rows #1-2 chunk 3",
        "rows #1-2 chunk 4",
    ])
})

for (const ranges of [
    [
        { startRef: "m0001", endRef: "m0004", title: "First" },
        { startRef: "m0003", endRef: "m0006", title: "Overlapping" },
    ],
    [
        { startRef: "m0005", endRef: "m0006", title: "Later" },
        { startRef: "m0001", endRef: "m0002", title: "Earlier" },
    ],
    [
        { startRef: "m0001", endRef: "m0002", title: "First" },
        { startRef: "m0005", endRef: "m0006", title: "Later" },
        { startRef: "m0003", endRef: "m0004", title: "Earlier" },
    ],
]) {
    test("overlapping or out-of-order LLM ranges fall back to local topics", async () => {
        const f = buildDelegatedFixture()
        f.setSideHandler(async () => JSON.stringify(ranges))
        const output = await f.tool.execute({ args: "topics --llm" }, f.toolCtx)
        assert.match(output, /LLM returned overlapping topic ranges; showing local topics\./)
        assert.match(output, /#1 Investigate auth login failure/)
        assert.equal(f.stateStore.get(f.id)!.delegatedCompressListing!.clusteredByLlm, false)
    })
}

test("overlapping saved rows produce one block that retains the outer range tail", async () => {
    const f = buildDelegatedFixture()
    await f.tool.execute({ args: "topics --local" }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    const listing = state.delegatedCompressListing!
    const [first, second, third] = listing.rows
    first!.messageIds = [...first!.messageIds, ...second!.messageIds, ...third!.messageIds]
    first!.endMessageId = third!.endMessageId
    first!.fingerprints = { ...first!.fingerprints, ...second!.fingerprints, ...third!.fingerprints }
    first!.remainingTokens = 30000
    second!.remainingTokens = 9000
    third!.remainingTokens = 9000
    listing.clusteredByLlm = true
    const result = await f.tool.execute({ args: '--rows 1-3 --keep "all work"' }, f.toolCtx)
    assert.match(result, /1 compressed/)
    assert.equal(state.prune.messages.blocksById.size, 1)
    assert.deepEqual(
        state.prune.messages.blocksById.get(1)!.effectiveMessageIds,
        ["u_1", "a_1", "u_2", "a_2", "u_3", "a_3"],
    )
})

test("three 4000-token LLM topics merge within the 14000-token group limit", async () => {
    const f = buildDelegatedFixture()
    for (const index of [1, 3, 5]) {
        ;(f.messages[index]!.parts[1] as any).state.output = "alpha ".repeat(3000)
    }
    f.setSideHandler(async () =>
        JSON.stringify([
            { startRef: "m0001", endRef: "m0002", title: "First" },
            { startRef: "m0003", endRef: "m0004", title: "Second" },
            { startRef: "m0005", endRef: "m0006", title: "Third" },
        ]),
    )
    await f.tool.execute({ args: "topics --llm" }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    const initial = state.delegatedCompressListing!.rows.map((row) => row.remainingTokens)
    for (const index of [0, 1, 2]) {
        ;(f.messages[index * 2 + 1]!.parts[1] as any).state.output =
            "alpha ".repeat(3000 + 4000 - initial[index]!)
    }
    await f.tool.execute({ args: "topics --llm" }, f.toolCtx)
    assert.deepEqual(state.delegatedCompressListing!.rows.map((row) => row.remainingTokens), [
        4000, 4000, 4000,
    ])
    const preview = await f.tool.execute(
        { args: '--rows 1-3 --keep "decisions" --dry-run' },
        f.toolCtx,
    )
    assert.match(preview, /rows #1-3/)
    assert.match(preview, /Total selected: 1 range\(s\)/)
})

test("older-than merges 534 and 26033 token turns under the combined limit", async () => {
    const f = buildDelegatedFixture()
    for (const index of [1, 3]) {
        ;(f.messages[index]!.parts[1] as any).state.output = "alpha ".repeat(300)
    }
    await f.tool.execute({ args: "topics --local" }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    const initial = buildLocalTopics(state, f.messages, { unscaledTokens: true }).allTurns
    ;(f.messages[1]!.parts[1] as any).state.output =
        "alpha ".repeat(300 + 534 - initial[0]!.remainingTokens)
    ;(f.messages[3]!.parts[1] as any).state.output =
        "alpha ".repeat(300 + 26033 - initial[1]!.remainingTokens)
    const turns = buildLocalTopics(state, f.messages, { unscaledTokens: true }).allTurns
    assert.deepEqual(turns.slice(0, 2).map((turn) => turn.remainingTokens), [534, 26033])
    const result = await f.tool.execute({ args: '--older-than 3 --keep "details"' }, f.toolCtx)
    assert.match(result, /1 compressed/)
    assert.deepEqual(state.prune.messages.blocksById.get(1)!.effectiveMessageIds, [
        "u_1", "a_1", "u_2", "a_2",
    ])
})

test("one invocation limits total side calls across three concurrent two-chunk plans", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.concurrency = 2
    f.config.delegatedCompress.maxRangeTokens = 1
    for (const index of [1, 3, 5]) {
        ;(f.messages[index]!.parts[1] as any).state.output = "alpha ".repeat(9000)
    }
    f.setSideHandler(async () =>
        JSON.stringify([
            { startRef: "m0001", endRef: "m0002", title: "First" },
            { startRef: "m0003", endRef: "m0004", title: "Second" },
            { startRef: "m0005", endRef: "m0006", title: "Third" },
        ]),
    )
    await f.tool.execute({ args: "topics --llm" }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    assert.ok(state.delegatedCompressListing!.rows.every((row) => row.remainingTokens >= 8000))
    let active = 0
    let peak = 0
    f.setSideHandler(async () => {
        active++
        peak = Math.max(peak, active)
        await new Promise<void>((resolve) => setImmediate(resolve))
        active--
        return "Preserved summary"
    })
    const start = f.sidePrompts.length
    const result = await f.tool.execute({ args: '--rows 1-3 --keep "details"' }, f.toolCtx)
    assert.match(result, /3 compressed/)
    assert.equal(peak, 2)
    assert.equal(f.sidePrompts.length - start, 9)
    assert.equal(state.prune.messages.blocksById.size, 3)
})

test("LLM topic merging respects the exact 8000 and 14000 token boundaries", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.protectRecentTurns = 1
    for (const index of [1, 3, 5, 7]) {
        ;(f.messages[index]!.parts[1] as any).state.output = "alpha ".repeat(6000)
    }
    f.setSideHandler(async () =>
        JSON.stringify([
            { startRef: "m0001", endRef: "m0002", title: "Phase 1" },
            { startRef: "m0003", endRef: "m0004", title: "Phase 2" },
            { startRef: "m0005", endRef: "m0006", title: "Phase 3" },
            { startRef: "m0007", endRef: "m0008", title: "Phase 4" },
        ]),
    )
    await f.tool.execute({ args: "topics --llm" }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    const targets = [7000, 7000, 7999, 8000]
    const initial = state.delegatedCompressListing!.rows.map((row) => row.remainingTokens)
    for (const [index, target] of targets.entries()) {
        ;(f.messages[index * 2 + 1]!.parts[1] as any).state.output =
            "alpha ".repeat(6000 + target - initial[index]!)
    }
    await f.tool.execute({ args: "topics --llm" }, f.toolCtx)
    assert.deepEqual(state.delegatedCompressListing!.rows.map((row) => row.remainingTokens), targets)
    const preview = await f.tool.execute(
        { args: '--rows 1-4 --keep "decisions" --dry-run' },
        f.toolCtx,
    )
    assert.match(preview, /rows #1-2/)
    assert.match(preview, /row #3/)
    assert.match(preview, /row #4/)
    assert.match(preview, /Total selected: 3 range\(s\)/)

    ;(f.messages[3]!.parts[1] as any).state.output += "alpha "
    await f.tool.execute({ args: "topics --llm" }, f.toolCtx)
    assert.deepEqual(
        state.delegatedCompressListing!.rows.map((row) => row.remainingTokens),
        [7000, 7001, 7999, 8000],
    )
    const overLimit = await f.tool.execute(
        { args: '--rows 1-4 --keep "decisions" --dry-run' },
        f.toolCtx,
    )
    assert.match(overLimit, /Total selected: 4 range\(s\)/)
})

for (const mode of ["rows", "older-than"] as const) {
    test(`${mode} splits contiguous local units at the 35000-token limit`, async () => {
        const f = buildDelegatedFixture()
        f.config.delegatedCompress.protectRecentTurns = 1
        for (const index of [1, 3, 5, 7]) {
            ;(f.messages[index]!.parts[1] as any).state.output = "alpha ".repeat(11000)
        }
        await f.tool.execute({ args: "topics --local" }, f.toolCtx)
        const state = f.stateStore.get(f.id)!
        const listing = state.delegatedCompressListing!
        assert.equal(listing.clusteredByLlm, false)
        assert.equal(listing.rows.length, 4)
        assert.ok(
            listing.rows.slice(0, 3).reduce((sum, row) => sum + row.remainingTokens, 0) <= 35000,
        )
        assert.ok(listing.rows.reduce((sum, row) => sum + row.remainingTokens, 0) > 35000)
        const args =
            mode === "rows" ? '--rows 1-4 --keep "details"' : '--older-than 1 --keep "details"'
        const result = await f.tool.execute({ args }, f.toolCtx)
        assert.match(result, /2 compressed/)
        assert.deepEqual(
            state.prune.messages.blocksById.get(1)!.effectiveMessageIds,
            ["u_1", "a_1", "u_2", "a_2", "u_3", "a_3"],
        )
        assert.deepEqual(state.prune.messages.blocksById.get(2)!.effectiveMessageIds, [
            "u_4",
            "a_4",
        ])
    })
}

test("older-than absorbs an existing block between flanking turns even when the latter exceeds 25000 tokens", async () => {
    const f = buildDelegatedFixture()
    ;(f.messages[5]!.parts[1] as any).state.output = "alpha ".repeat(26000)
    await f.tool.execute({ args: "topics --local" }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    const rows = state.delegatedCompressListing!.rows
    assert.ok(rows[2]!.remainingTokens >= 25000)
    assert.ok(rows[0]!.remainingTokens + rows[2]!.remainingTokens <= 35000)
    await f.tool.execute({ args: '--rows 2 --keep "billing"' }, f.toolCtx)
    const result = await f.tool.execute({ args: '--older-than 2 --keep "all work"' }, f.toolCtx)
    assert.match(result, /1 compressed/)
    assert.equal(state.prune.messages.blocksById.get(1)!.active, false)
    assert.deepEqual(
        state.prune.messages.blocksById.get(2)!.effectiveMessageIds,
        ["u_1", "a_1", "u_2", "a_2", "u_3", "a_3"],
    )
    await handleDecompressCommand({
        client: { session: { prompt: async () => ({}) } },
        state,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["b2"],
    })
    assert.equal(state.prune.messages.blocksById.get(1)!.active, true)
})

test("chunk summaries run concurrently and merge in chronological order", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.concurrency = 4
    f.config.delegatedCompress.maxRangeTokens = 40
    let active = 0
    let peak = 0
    const completed: number[] = []
    f.setSideHandler(async ({ text }) => {
        if (text.startsWith("Merge the following")) return "Final merged summary"
        const number = Number(text.match(/\(chunk (\d+) of \d+\)/)![1])
        active++
        peak = Math.max(peak, active)
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (number === 1) await new Promise<void>((resolve) => setImmediate(resolve))
        completed.push(number)
        active--
        return `Summary for chunk ${number}`
    })
    const result = await f.tool.execute({ args: '--older-than 3 --keep "decisions"' }, f.toolCtx)
    assert.match(result, /→ b1/)
    assert.equal(peak, 4)
    assert.ok(completed.indexOf(2) < completed.indexOf(1))
    const merge = f.sidePrompts.at(-1)!.text
    assert.match(merge, /--- Part 1 ---\nSummary for chunk 1\n--- Part 2 ---\nSummary for chunk 2/)
    assert.match(merge, /--- Part 3 ---\nSummary for chunk 3\n--- Part 4 ---\nSummary for chunk 4/)
})

test("a failed chunk does not merge or commit its range", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.maxRangeTokens = 40
    f.setSideHandler(async ({ text }) => {
        if (text.includes("(chunk 2 of")) throw new Error("chunk provider failed")
        return "Partial summary"
    })
    const result = await f.tool.execute({ args: '--older-than 3 --keep "decisions"' }, f.toolCtx)
    assert.match(result, /failed \(chunk provider failed\)/)
    assert.equal(
        f.sidePrompts.some((prompt) => prompt.text.startsWith("Merge the following")),
        false,
    )
    assert.equal(f.stateStore.get(f.id)!.prune.messages.blocksById.size, 0)
    assert.deepEqual(
        f.deletedSessions.sort(),
        f.createdSessions.map((session) => session.id).sort(),
    )
})

test("a failed chunk releases its slot so another queued range can complete", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.concurrency = 1
    f.config.delegatedCompress.maxRangeTokens = 1
    await f.tool.execute({ args: "topics --local" }, f.toolCtx)
    f.setSideHandler(async ({ text }) => {
        if (text.includes("Segment: row #1 (chunk 1 of")) throw new Error("first chunk failed")
        return "Preserved summary"
    })
    const result = await f.tool.execute({ args: '--rows 1,3 --keep "decisions"' }, f.toolCtx)
    assert.match(result, /row #1 → failed \(first chunk failed\)/)
    assert.match(result, /row #3 → b1/)
    const state = f.stateStore.get(f.id)!
    assert.deepEqual(state.prune.messages.blocksById.get(1)!.effectiveMessageIds, ["u_3", "a_3"])
    assert.deepEqual(
        f.deletedSessions.sort(),
        f.createdSessions.map((session) => session.id).sort(),
    )
})

test("abort drains queued chunk work without creating more side sessions", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.concurrency = 1
    f.config.delegatedCompress.maxRangeTokens = 1
    const controller = new AbortController()
    f.setSideHandler(async () => {
        controller.abort()
        return "Partial summary"
    })
    await assert.rejects(
        f.tool.execute(
            { args: '--older-than 3 --keep "decisions"' },
            { ...f.toolCtx, abort: controller.signal },
        ),
        /Delegated compression aborted/,
    )
    assert.equal(f.createdSessions.length, 1)
    assert.deepEqual(f.deletedSessions, [f.createdSessions[0]!.id])
    assert.equal(f.stateStore.get(f.id)!.prune.messages.blocksById.size, 0)
})

test("aborting parallel chunk calls leaves no block or merge and cleans up side sessions", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.concurrency = 4
    f.config.delegatedCompress.maxRangeTokens = 40
    const controller = new AbortController()
    f.setSideHandler(async () => {
        controller.abort()
        await new Promise<void>((resolve) => setImmediate(resolve))
        return "Partial summary"
    })
    await assert.rejects(
        f.tool.execute(
            { args: '--older-than 3 --keep "decisions"' },
            { ...f.toolCtx, abort: controller.signal },
        ),
        /Delegated compression aborted/,
    )
    assert.equal(
        f.sidePrompts.some((prompt) => prompt.text.startsWith("Merge the following")),
        false,
    )
    assert.equal(f.stateStore.get(f.id)!.prune.messages.blocksById.size, 0)
    assert.equal(f.stateStore.get(f.id)!.inFlightCompress, undefined)
    assert.deepEqual(
        f.deletedSessions.sort(),
        f.createdSessions.map((session) => session.id).sort(),
    )
})

test("summarization retains head (<1400) and tail (last 1800) of tool output within the 3200-character cap", async () => {
    const f = buildDelegatedFixture()
    ;(f.messages[1]!.parts[1] as any).state.output =
        `HEAD_MARKER_${"h".repeat(1300)}${"m".repeat(600)}MIDDLE_OMITTED${"m".repeat(600)}${"t".repeat(1700)}_TAIL_VERDICT`
    await f.tool.execute({ args: '--older-than 4 --keep "details"' }, f.toolCtx)
    const prompt = f.sidePrompts[0]!.text
    assert.match(prompt, /HEAD_MARKER_/)
    assert.doesNotMatch(prompt, /MIDDLE_OMITTED/)
    assert.match(prompt, /_TAIL_VERDICT/)
    assert.match(prompt, /\.\.\. \[truncated \d+ chars\] \.\.\./)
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
    // Only auth overlaps by path; reuse of bash must not suppress the billing topic.
    assert.equal(outboundOverlap.at(-1)!.info.id, "a_5")
    assert.match(
        (outboundOverlap[7]!.parts[1] as any).state.output,
        /DCP delegated-compress opportunity: 1 stale topic\(s\).*--rows 2 --keep/,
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
    assert.match(
        b2.summary,
        /Auth skew fixed in auth\.ts\. \(b1\) Database composite index added in db\.ts\./,
    )
    assert.doesNotMatch(b2.summary, /fixed duplicate Stripe webhook retries/)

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

test("calibrated model (scale != 1): topics row token sum == dry-run == applied compressedTokens == decompress, merged 4-row label & block.topic name all rows, nudge uses calibrated basis, and /dcp-compress topics keeps scaled numbers", async () => {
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

    // 2. Nudge thresholds use the calibrated token basis, independently of range accounting.
    f.config.delegatedCompress.nudge.enabled = true
    f.config.delegatedCompress.nudge.contextThreshold = 100000
    f.config.delegatedCompress.nudge.staleTurns = 2
    const stale = resolveStaleTopicCandidates(state, f.config, f.messages)
    assert.equal(stale.candidates.length, 4)
    const scaledStaleSum = defaultScaledTopics.slice(0, 4).reduce((sum, topic) => sum + topic.remainingTokens, 0)
    assert.equal(stale.totalTokens, scaledStaleSum)

    // A threshold above the calibrated sum must not trigger the nudge.
    f.config.delegatedCompress.nudge.minStaleTokens = scaledStaleSum + 1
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

    // The exact calibrated threshold triggers the nudge.
    f.config.delegatedCompress.nudge.minStaleTokens = scaledStaleSum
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
        new RegExp(`DCP delegated-compress opportunity: 4 stale topic\\(s\\) \\(~${scaledStaleSum} tokens`),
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

    // Verify /dcp context keeps Pruned and Compressed separate on the same scaled basis (1.5x), while /dcp stats stays unscaled
    const scale = getTokenCalibrationScale(f.messages, state)
    assert.equal(scale, 1.5)
    const breakdown = analyzeContextTokens(state, f.messages)
    const expectedScaledCompressed =
        scaleTokenCount(b1.summaryTokens, scale) +
        scaleTokenCount(b2.summaryTokens, scale) +
        scaleTokenCount(b3.summaryTokens, scale)
    const expectedScaledCompressedGross =
        scaleTokenCount(b1.compressedTokens, scale) +
        scaleTokenCount(b2.compressedTokens, scale) +
        scaleTokenCount(b3.compressedTokens, scale)
    const expectedScaledCompressedNet = expectedScaledCompressedGross - expectedScaledCompressed
    assert.equal(breakdown.compressed, expectedScaledCompressed)
    assert.equal(breakdown.compressedGrossTokens, expectedScaledCompressedGross)
    assert.equal(breakdown.compressedNetTokens, expectedScaledCompressedNet)
    assert.equal(breakdown.prunedToolCount, 0)
    assert.equal(breakdown.prunedTokens, 0)

    const contextMsg = formatContextMessage(breakdown)
    assert.match(
        contextMsg,
        new RegExp(
            `Compressed:\\s+3 summaries in context \\(b1, b2, b3: ~${formatTokenCount(expectedScaledCompressed)} replacing 6 messages\\), 3 tools — ~${formatTokenCount(expectedScaledCompressedGross)} gross → net ~${formatTokenCount(expectedScaledCompressedNet)}`,
        ),
    )
    assert.match(contextMsg, /Pruned:\s+0 tools \(~0 tokens\)/)
    assert.doesNotMatch(contextMsg, /Pruned:.*6 messages/)
    assert.match(
        contextMsg,
        new RegExp(
            `Known estimated net compression reduction: ~${formatTokenCount(expectedScaledCompressedNet)} \\(~${formatTokenCount(expectedScaledCompressedGross)} gross → ~${formatTokenCount(expectedScaledCompressed)} summaries\\)`,
        ),
    )
    assert.match(
        contextMsg,
        new RegExp(`Known estimated net reduction: ~${formatTokenCount(expectedScaledCompressedNet)}`),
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

test("side summarization and merge prompts enforce point-in-time phrasing and single coherent merged structure when absorbing an earlier compressed block", async () => {
    const f = buildDelegatedFixture()

    // 1. Compress row #2 (turn 2: billing) into b1 with a point-in-time status section
    await f.tool.execute({ args: "topics" }, f.toolCtx)
    f.setSideHandler(
        async () =>
            "## Completed Work\n- Updated webhook handler in src/billing.ts.\n\n## Current State / Next Steps\n- As of the end of this range, reviewer is re-checking billing retries.",
    )
    await f.tool.execute({ args: '--rows 2 --keep "keep billing fix"' }, f.toolCtx)

    const state = f.stateStore.get(f.id)!
    assert.equal(state.prune.messages.blocksById.get(1)?.active, true)

    // 2. Compress turns 1..3 (spanning across b1) into b2 where the side model returns a single coherent merged summary WITHOUT raw (b1) placeholder
    let outerPromptSeen = ""
    f.setSideHandler(async ({ text }) => {
        outerPromptSeen = text
        return [
            "## Completed Work",
            "- Fixed JWT clock skew in src/auth.ts.",
            "- Updated webhook handler in src/billing.ts to return 200 on duplicate events.",
            "- Added composite index in src/db.ts.",
            "",
            "## Current State / Next Steps (as of the end of this range)",
            "- Reviewer completed billing check; database index migration is ready.",
        ].join("\n")
    })
    await f.tool.execute(
        { args: '--older-than 2 --keep "keep auth, billing, and db"' },
        f.toolCtx,
    )

    // Verify prompt instructions for point-in-time phrasing and coherent absorption
    assert.match(outerPromptSeen, /as of the end of this range/)
    assert.match(
        outerPromptSeen,
        /Merge the absorbed content and surrounding turns into one coherent structure, with a single current-state \/ next-steps section \(as of the end of this range\) where later facts supersede earlier ones/,
    )
    assert.match(outerPromptSeen, /do not paste old block headings inline/)

    const b1 = state.prune.messages.blocksById.get(1)!
    const b2 = state.prune.messages.blocksById.get(2)!
    assert.equal(b1.active, false)
    assert.equal(b1.deactivatedByBlockId, 2)
    assert.deepEqual(b2.consumedBlockIds, [1])
    assert.equal(b2.active, true)

    // Verify b2 summary has only the single merged current-state section and did NOT append b1's stale section at the end
    assert.doesNotMatch(
        b2.summary,
        /The following previously compressed summaries were also part of this conversation section/,
    )
    assert.doesNotMatch(b2.summary, /reviewer is re-checking billing retries/)
    assert.equal((b2.summary.match(/Current State \/ Next Steps/g) ?? []).length, 1)

    // 3. Decompress b2 to restore b1, then compress turns 1..3 again into b3 with a side summary mentioning "(b1)" in prose:
    //    b1's old text must NOT be injected in place of "(b1)", and decompressing b3 must still restore b1
    await handleDecompressCommand({
        client: {
            session: {
                prompt: async () => ({}),
            },
        },
        state,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["b2"],
    })
    assert.equal(state.prune.messages.blocksById.get(1)?.active, true)

    f.setSideHandler(
        async () =>
            "Merged auth, earlier (b1) billing notes, and db index into one cohesive summary.",
    )
    await f.tool.execute(
        { args: '--older-than 2 --keep "keep auth, billing, and db"' },
        f.toolCtx,
    )
    const b3 = state.prune.messages.blocksById.get(3)!
    assert.equal(b3.active, true)
    assert.deepEqual(b3.consumedBlockIds, [1])
    assert.equal(state.prune.messages.blocksById.get(1)?.active, false)
    assert.match(
        b3.summary,
        /Merged auth, earlier \(b1\) billing notes, and db index into one cohesive summary\./,
    )
    assert.doesNotMatch(b3.summary, /Updated webhook handler in src\/billing\.ts/)
    assert.doesNotMatch(b3.summary, /reviewer is re-checking billing retries/)

    await handleDecompressCommand({
        client: {
            session: {
                prompt: async () => ({}),
            },
        },
        state,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["b3"],
    })
    assert.equal(state.prune.messages.blocksById.get(3)?.active, false)
    assert.equal(state.prune.messages.blocksById.get(1)?.active, true)
    assert.deepEqual(state.prune.messages.byMessageId.get("u_2")?.activeBlockIds, [1])
})

test("chunk and merge budgets use rendered source tokens including an absorbed block", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.summaryBudget = 20000
    await f.tool.execute({ args: "topics --local" }, f.toolCtx)
    f.setSideHandler(async () => "alpha ".repeat(16000))
    await f.tool.execute({ args: '--rows 2 --keep "billing"' }, f.toolCtx)
    for (const index of [1, 5]) {
        f.messages[index]!.parts = [
            { type: "text", id: `outcome-${index}`, text: "Investigation completed." },
        ] as any
    }
    f.config.delegatedCompress.maxRangeTokens = 1
    f.setSideHandler(async () => "Preserved findings.")
    const start = f.sidePrompts.length
    await f.tool.execute({ args: '--older-than 2 --keep "all findings"' }, f.toolCtx)
    const prompts = f.sidePrompts.slice(start).map((prompt) => prompt.text)
    const chunks = prompts.slice(0, -1)
    const merge = prompts.at(-1)!
    const transcriptHeader = "Conversation transcript to summarize:\n"
    const sourceCounts = chunks.map((prompt) => countTokens(prompt.split(transcriptHeader)[1]!))
    const renderedTotal = sourceCounts.reduce((sum, count) => sum + count, 0)
    assert.ok(renderedTotal >= 10000)
    assert.ok(chunks.some((chunk) => chunk.includes("[Compressed conversation section (b1)]")))
    for (const [index, chunk] of chunks.entries()) {
        const source = sourceCounts[index]!
        if (source < 750) {
            const ceiling = Math.max(600, Math.round(source * 3.2))
            assert.ok(chunk.includes(`Aim for up to approximately ${ceiling} characters`))
            assert.ok(chunk.includes(`scaled for ~${source} distilled transcript tokens`))
        } else {
            assert.ok(source >= 10000)
            assert.match(chunk, /Target approximately 12000–20000 characters/)
        }
    }
    assert.match(merge, /Merge the following chronological partial summaries/)
    assert.match(merge, /Target approximately 12000–20000 characters/)

    const state = f.stateStore.get(f.id)!
    await handleDecompressCommand({
        client: { session: { prompt: async () => ({}) } },
        state,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["b2"],
    })
    f.config.delegatedCompress.maxRangeTokens = 1000000
    await f.tool.execute({ args: '--older-than 2 --keep "all findings"' }, f.toolCtx)
    const single = f.sidePrompts.at(-1)!.text
    assert.match(single, /Conversation transcript to summarize/)
    assert.match(single, /Target approximately 12000–20000 characters/)
})

test("--older-than 1 protects the latest human prompt even when peer and subagent user messages follow it", async () => {
    const f = buildDelegatedFixture()
    const baseTime = Date.now()
    // Append a peer message + synthetic subagent message AFTER u_5 (the latest real human prompt)
    f.messages.push(
        {
            info: {
                id: "u_peer_after",
                sessionID: f.id,
                role: "user",
                time: { created: baseTime + 10 },
                agent: "build",
                model: { providerID: "openai", modelID: "gpt-4.1" },
            },
            parts: [
                {
                    id: "p_peer_after",
                    sessionID: f.id,
                    messageID: "u_peer_after",
                    type: "text",
                    text: "[Peer message · pair pair_1 · Worker-1]\nHandback findings",
                },
            ],
        } as any,
        {
            info: {
                id: "u_sub_after",
                sessionID: f.id,
                role: "user",
                time: { created: baseTime + 20 },
                agent: "build",
                model: { providerID: "openai", modelID: "gpt-4.1" },
            },
            parts: [
                {
                    id: "p_sub_after",
                    sessionID: f.id,
                    messageID: "u_sub_after",
                    type: "text",
                    synthetic: true,
                    text: '<subagent sessionID="ses_child" state="completed" description="Check tests">Passed</subagent>',
                },
            ],
        } as any,
    )

    await f.tool.execute({ args: '--older-than 1 --keep "keep earlier work"' }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    const b1 = state.prune.messages.blocksById.get(1)!
    assert.ok(b1.effectiveMessageIds.includes("u_4"))
    assert.equal(b1.effectiveMessageIds.includes("u_5"), false)
    assert.equal(b1.effectiveMessageIds.includes("u_peer_after"), false)
    assert.equal(b1.effectiveMessageIds.includes("u_sub_after"), false)
})

test("parseDelegatedCompressArgs, dry-run, ask metadata, and tool description support optional --drop alongside --keep", async () => {
    assert.deepEqual(
        parseDelegatedCompressArgs(
            '--rows 1,3 --keep "final contract and edits" --drop "failed retries and noisy grep"',
            2,
        ),
        {
            mode: "rows",
            rows: [1, 3],
            keep: "final contract and edits",
            drop: "failed retries and noisy grep",
            dryRun: false,
        },
    )
    assert.deepEqual(
        parseDelegatedCompressArgs(
            '--older-than=2 --keep="webhook fix" --drop="verbose curl traces" --dry-run',
            2,
        ),
        {
            mode: "older-than",
            olderThan: 2,
            keep: "webhook fix",
            drop: "verbose curl traces",
            dryRun: true,
        },
    )
    assert.deepEqual(
        parseDelegatedCompressArgs('--rows 2 --keep "keep auth" --drop "   "', 2),
        {
            mode: "rows",
            rows: [2],
            keep: "keep auth",
            dryRun: false,
        },
    )
    assert.throws(
        () => parseDelegatedCompressArgs('--rows 1 --keep "keep auth" --drop', 2),
        /--drop requires an omission hint/,
    )
    assert.throws(() => parseDelegatedCompressArgs("--help", 2), /--drop "<omission hint>"/)

    const f = buildDelegatedFixture()
    assert.match(f.tool.description, /--drop/)
    await f.tool.execute({ args: "topics --local" }, f.toolCtx)

    const dryWithoutDrop = await f.tool.execute(
        { args: '--rows 1 --keep "preserve auth skew" --dry-run' },
        f.toolCtx,
    )
    assert.match(dryWithoutDrop, /Keep hint: "preserve auth skew"/)
    assert.doesNotMatch(dryWithoutDrop, /Drop hint:/)

    const dryWithDrop = await f.tool.execute(
        {
            args: '--rows 1 --keep "preserve auth skew" --drop "omit exploratory log dumps" --dry-run',
        },
        f.toolCtx,
    )
    assert.match(dryWithDrop, /Keep hint: "preserve auth skew"\nDrop hint: "omit exploratory log dumps"/)

    let askWithoutDrop: any
    await f.tool.execute(
        { args: '--rows 1 --keep "preserve auth skew"' },
        {
            ...f.toolCtx,
            ask: async (req: any) => {
                askWithoutDrop = req
            },
        },
    )
    assert.equal(askWithoutDrop.metadata.keep, "preserve auth skew")
    assert.equal("drop" in askWithoutDrop.metadata, false)

    await f.tool.execute({ args: "topics --local" }, f.toolCtx)
    let askWithDrop: any
    await f.tool.execute(
        { args: '--rows 1 --keep "preserve billing fix" --drop "omit retry stacktraces"' },
        {
            ...f.toolCtx,
            ask: async (req: any) => {
                askWithDrop = req
            },
        },
    )
    assert.equal(askWithDrop.metadata.keep, "preserve billing fix")
    assert.equal(askWithDrop.metadata.drop, "omit retry stacktraces")
})

test("side prompts keep the 0.6 budget floor without --drop, relax it to a ceiling with --drop, and enforce temporal and causal ordering", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.summaryBudget = 20000
    f.messages[1]!.parts = [
        { type: "step-start" },
        ...Array.from({ length: 18 }, (_, idx) => ({
            type: "text",
            id: `alpha_part_${idx}`,
            text: "alpha ".repeat(620),
        })),
    ] as any

    // 1. Without --drop (chunk + merge): 12000–20000 floor preserved, no --drop section, temporal/causal rule in both
    f.config.delegatedCompress.maxRangeTokens = 1
    const startNoDrop = f.sidePrompts.length
    await f.tool.execute(
        { args: '--older-than 3 --keep "run X started before Edits 1-3"' },
        f.toolCtx,
    )
    const noDropPrompts = f.sidePrompts.slice(startNoDrop).map((p) => p.text)
    const noDropLargeChunk = noDropPrompts
        .slice(0, -1)
        .find((p) => p.includes("alpha alpha alpha"))!
    const noDropMerge = noDropPrompts.at(-1)!

    assert.match(noDropLargeChunk, /Target approximately 12000–20000 characters/)
    assert.doesNotMatch(noDropLargeChunk, /EXCLUSION \/ OMISSION HINT \(--drop\):/)
    assert.match(
        noDropLargeChunk,
        /Preserve temporal ordering, sequence, and causal relationships stated in the transcript/,
    )

    assert.match(noDropMerge, /Target approximately 12000–20000 characters/)
    assert.doesNotMatch(noDropMerge, /EXCLUSION \/ OMISSION HINT \(--drop\):/)
    assert.match(
        noDropMerge,
        /Preserve temporal ordering, sequence, and causal relationships across and within the chronological partial summaries/,
    )

    // Decompress b1 and test WITH --drop (chunk + merge AND single-range)
    const state = f.stateStore.get(f.id)!
    await handleDecompressCommand({
        client: { session: { prompt: async () => ({}) } },
        state,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["b1"],
    })

    const dropHint = "failed retry scaffolding and raw grep chatter"
    const startWithDrop = f.sidePrompts.length
    await f.tool.execute(
        {
            args: `--older-than 3 --keep "run X started before Edits 1-3" --drop "${dropHint}"`,
        },
        f.toolCtx,
    )
    const withDropPrompts = f.sidePrompts.slice(startWithDrop).map((p) => p.text)
    const withDropLargeChunk = withDropPrompts
        .slice(0, -1)
        .find((p) => p.includes("alpha alpha alpha"))!
    const withDropMerge = withDropPrompts.at(-1)!

    for (const promptText of [withDropLargeChunk, withDropMerge]) {
        assert.match(promptText, /EXCLUSION \/ OMISSION HINT \(--drop\):\nfailed retry scaffolding and raw grep chatter/)
        assert.match(promptText, /Aim for up to ~20000 characters ceiling/)
        assert.match(promptText, /never pad to fill the budget after omitting --drop items/)
        assert.doesNotMatch(promptText, /12000–20000/)
        assert.match(promptText, /matching the --drop hint completely/)
        assert.match(promptText, /Preserve temporal ordering, sequence, and causal relationships/)
    }

    // Also verify single-range prompt with --drop
    await handleDecompressCommand({
        client: { session: { prompt: async () => ({}) } },
        state,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["b2"],
    })
    f.config.delegatedCompress.maxRangeTokens = 1000000
    await f.tool.execute(
        {
            args: `--older-than 4 --keep "run X started before Edits 1-3" --drop "${dropHint}"`,
        },
        f.toolCtx,
    )
    const singleWithDrop = f.sidePrompts.at(-1)!.text
    assert.match(singleWithDrop, /Conversation transcript to summarize:/)
    assert.match(singleWithDrop, /EXCLUSION \/ OMISSION HINT \(--drop\):\nfailed retry scaffolding and raw grep chatter/)
    assert.match(singleWithDrop, /Aim for up to ~20000 characters ceiling/)
    assert.doesNotMatch(singleWithDrop, /12000–20000/)
})

test("Case A: ordinary session with no peer turns after last human message excludes last human turn from topics and rejects compressing it", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.protectRecentTurns = 1

    assert.deepEqual(findLastRealHumanTurnRange(f.messages), { startIndex: 8, endIndex: 9 })

    // Agent mid-turn callers (excludeRecentTurns > 0 or exemptLastHumanTurn: true) exclude humanTurn,
    // while TUI /dcp topics (minTurnsAgo === 0) lists humanTurn as its own standalone row
    const state = (await checkSession(f.client, f.stateStore, f.logger, f.messages))!
    const topicsOut = await f.tool.execute({ args: "topics --local" }, f.toolCtx)
    assert.match(topicsOut, /DCP compressible topics \(4 row\(s\), recent 1 turn\(s\) protected\):/)
    assert.doesNotMatch(topicsOut, /Run final checks on UI/)

    const tuiTopics = buildLocalTopics(state, f.messages)
    assert.equal(tuiTopics.totalTurns, 5)
    assert.equal(tuiTopics.allUncompressedTurns.length, 5)
    assert.deepEqual(tuiTopics.topics.at(-1)!.messageIds, ["u_5", "a_5"])

    const agentExempt = buildLocalTopics(state, f.messages, { exemptLastHumanTurn: true })
    assert.equal(agentExempt.totalTurns, 5)
    assert.equal(agentExempt.allUncompressedTurns.length, 5)
    assert.equal(agentExempt.allUncompressedTurns.at(-1)!.turnsAgo, 0)
    assert.equal(
        agentExempt.allTurns.some((t) => t.messageIds.includes("u_5") || t.messageIds.includes("a_5")),
        false,
    )

    // Pre-saved TUI listing row overlapping the active human turn is rejected with offending row # and suggested --rows
    const { buildListingFromTopics } = await import("../lib/delegated-compress")
    state.delegatedCompressListing = buildListingFromTopics(state, f.messages, tuiTopics.topics)

    await assert.rejects(
        () => f.tool.execute({ args: '--rows 1,5 --keep "keep work"' }, f.toolCtx),
        /Row #5 overlaps the active human turn and cannot be compressed; retry with --rows 1 \(excluding row #5\) or wait for a new human prompt\./,
    )
    await assert.rejects(
        () => f.tool.execute({ args: '--rows 5 --keep "keep work"' }, f.toolCtx),
        /Row #5 overlaps the active human turn and cannot be compressed; use --rows 1-4 \(excluding row #5\) or wait for a new human prompt\./,
    )

    // Earlier turns compress cleanly while u_5/a_5 stay uncompressed
    const res = await f.tool.execute({ args: '--older-than 1 --keep "keep turns 1-4"' }, f.toolCtx)
    assert.match(res, /turn -4\.\.turn -1 \(4 turns\) → b1/)
    assert.deepEqual(state.prune.messages.blocksById.get(1)!.effectiveMessageIds, [
        "u_1",
        "a_1",
        "u_2",
        "a_2",
        "u_3",
        "a_3",
        "u_4",
        "a_4",
    ])
    assert.equal(state.prune.messages.byMessageId.get("u_5"), undefined)

    // Single-turn session (only the latest human turn) rejects --older-than 1
    f.messages = f.messages.slice(8)
    await assert.rejects(
        () => f.tool.execute({ args: '--older-than 1 --keep "keep work"' }, f.toolCtx),
        /No uncompressed turns found with age >= 1 turns\./,
    )
})

test("Case B: peer coordinator wave after last human turn lists and compresses older peer rounds while preserving recent peer turns and human turn between separate blocks", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.protectRecentTurns = 2

    const makePeerRound = (round: number, created: number, body: string, filePath: string): WithParts[] => [
        {
            info: {
                id: `u_peer_${round}`,
                sessionID: f.id,
                role: "user",
                agent: "build",
                model: { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
                time: { created },
            },
            parts: [
                {
                    id: `p_peer_${round}`,
                    sessionID: f.id,
                    messageID: `u_peer_${round}`,
                    type: "text",
                    text: `[Peer message · pair spec_1 · Worker-${round}]\n${body}`,
                },
            ],
        } as any,
        {
            info: {
                id: `a_peer_${round}`,
                sessionID: f.id,
                role: "assistant",
                providerID: "anthropic",
                modelID: "claude-sonnet-4-5",
                time: { created: created + 5 },
                ...(round === 4
                    ? {
                          tokens: {
                              input: 120000,
                              output: 120,
                              reasoning: 0,
                              cache: { read: 0, write: 0 },
                          },
                      }
                    : {}),
            },
            parts: [
                { type: "step-start" },
                {
                    type: "tool",
                    id: `part_peer_tool_${round}`,
                    callID: `call_peer_${round}`,
                    tool: "read",
                    state: {
                        status: "completed",
                        input: { filePath },
                        output: `peer round ${round} tool output `.repeat(300),
                        time: { start: created + 1, end: created + 2 },
                    },
                },
                {
                    type: "text",
                    id: `part_peer_text_${round}`,
                    text: `Coordinator synthesized round ${round} (${filePath}).`,
                },
            ],
        } as any,
    ]

    // Island 1: Turn 1 (u_1,a_1) + Turn 2 (u_2,a_2)
    // Preserved Human Turn (Turn 3): u_human + a_human_1 + synthetic skill continuation u_skill_cont + a_human_2
    // Island 2: 4 Peer rounds after human turn -> Peer 1 (turnsAgo=3), Peer 2 (turnsAgo=2), Peer 3 (turnsAgo=1), Peer 4 (turnsAgo=0)
    f.messages = [
        ...makeTurnMessages(f.id, 1, {
            userText: "Draft initial Spec Kit requirements for auth",
            assistantText: "Wrote initial spec in specs/auth/spec.md.",
            toolName: "read",
            filePath: "specs/auth/spec.md",
        }),
        ...makeTurnMessages(f.id, 2, {
            userText: "Generate Spec Kit implementation plan",
            assistantText: "Created plan in specs/auth/plan.md.",
            toolName: "edit",
            filePath: "specs/auth/plan.md",
        }),
        {
            info: {
                id: "u_human",
                sessionID: f.id,
                role: "user",
                agent: "build",
                model: { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
                time: { created: 30 },
            },
            parts: [{ type: "text", id: "u_human_text", text: "Execute all Spec Kit tasks via peers" }],
        } as any,
        {
            info: {
                id: "a_human_1",
                sessionID: f.id,
                role: "assistant",
                providerID: "anthropic",
                modelID: "claude-sonnet-4-5",
                time: { created: 32 },
            },
            parts: [
                { type: "step-start" },
                {
                    type: "tool",
                    id: "part_human_skill",
                    callID: "call_human_skill",
                    tool: "skill",
                    state: {
                        status: "completed",
                        input: { name: "peer-coordinator" },
                        output: "Loaded peer-coordinator.",
                        time: { start: 31, end: 32 },
                    },
                },
            ],
        } as any,
        {
            info: {
                id: "u_skill_cont",
                sessionID: f.id,
                role: "user",
                agent: "build",
                time: { created: 33 },
            },
            parts: [
                {
                    type: "text",
                    id: "u_skill_cont_text",
                    synthetic: true,
                    text: "<skill_content name=\"peer-coordinator\">Coordinator instructions</skill_content>",
                },
            ],
        } as any,
        {
            info: {
                id: "a_human_2",
                sessionID: f.id,
                role: "assistant",
                providerID: "anthropic",
                modelID: "claude-sonnet-4-5",
                time: { created: 35 },
            },
            parts: [
                { type: "step-start" },
                {
                    type: "tool",
                    id: "part_human_read",
                    callID: "call_human_read",
                    tool: "read",
                    state: {
                        status: "completed",
                        input: { filePath: "specs/auth/spec.md" },
                        output: "Confirmed spec before peer dispatch.",
                        time: { start: 34, end: 35 },
                    },
                },
                {
                    type: "text",
                    id: "a_human_2_text",
                    text: "Dispatched peer wave 1.",
                },
            ],
        } as any,
        ...makePeerRound(1, 40, "Completed Phase 1 schema implementation", "src/schema.ts"),
        ...makePeerRound(2, 50, "Completed Phase 2 API endpoints", "src/routes.ts"),
        ...makePeerRound(3, 60, "Completed Phase 3 integration tests", "test/routes.test.ts"),
        ...makePeerRound(4, 70, "Completed Phase 4 final verification", "src/index.ts"),
    ]
    const ctxPeer4 = { ...f.toolCtx, messageID: "a_peer_4" }

    // 1. Human turn range covers u_human..a_human_2 (indices 4..7) and stops before u_peer_1 (index 8)
    assert.deepEqual(findLastRealHumanTurnRange(f.messages), { startIndex: 4, endIndex: 7 })

    // 2. Local topics lists Island 1 (rows #1, #2 before human turn) AND Island 2 (row #3 = peer rounds 1 & 2),
    //    while excluding humanTurn AND recent 2 peer turns (peer rounds 3 & 4)
    const localTopicsOut = await f.tool.execute({ args: "topics --local" }, ctxPeer4)
    const state = f.stateStore.get(f.id)!
    const listing = state.delegatedCompressListing!
    assert.equal(listing.rows.length, 3)
    assert.deepEqual(
        listing.rows.map((r) => r.messageIds),
        [
            ["u_1", "a_1"],
            ["u_2", "a_2"],
            ["u_peer_1", "a_peer_1", "u_peer_2", "a_peer_2"],
        ],
    )
    assert.doesNotMatch(localTopicsOut, /Execute all Spec Kit tasks via peers/)
    assert.doesNotMatch(localTopicsOut, /Phase 3 integration tests/)
    assert.doesNotMatch(localTopicsOut, /Phase 4 final verification/)

    // Human turn remains in allUncompressedTurns at turnsAgo === 4 so recent-file overlap on specs/auth/spec.md works
    f.config.delegatedCompress.nudge.staleTurns = 5
    const staleWithHumanOverlap = resolveStaleTopicCandidates(state, f.config, f.messages)
    assert.deepEqual(
        staleWithHumanOverlap.candidates.map((c) => c.topic.messageIds),
        [["u_2", "a_2"]],
    )

    // 3. Even if --llm returns a single cross-island range spanning m0001..m0012, generateLlmTopics splits at humanTurn
    f.setSideHandler(async () =>
        JSON.stringify([
            {
                startRef: "m0001",
                endRef: "m0012",
                title: "Cross-Island Attempt",
                summary: "Should be split across island boundary",
            },
        ]),
    )
    await f.tool.execute({ args: "topics --llm" }, ctxPeer4)
    assert.deepEqual(
        state.delegatedCompressListing!.rows.map((r) => r.messageIds),
        [
            ["u_1", "a_1", "u_2", "a_2"],
            ["u_peer_1", "a_peer_1", "u_peer_2", "a_peer_2"],
        ],
    )
    assert.deepEqual(
        state.delegatedCompressListing!.rows.map((r) => r.title),
        ["Cross-Island Attempt", "Cross-Island Attempt"],
    )

    // 4. Rejects a pre-saved row at activeUserIndex (peer_4, turnsAgo === 0) naming Row #3 and suggesting --rows 1-2
    const { buildListingFromTopics } = await import("../lib/delegated-compress")
    state.delegatedCompressListing = buildListingFromTopics(state, f.messages, [
        ...buildLocalTopics(state, f.messages, { excludeRecentTurns: 2, unscaledTokens: true }).topics,
        {
            startRef: "m0015",
            endRef: "m0016",
            startMessageId: "u_peer_4",
            endMessageId: "a_peer_4",
            messageIds: ["u_peer_4", "a_peer_4"],
            messageCount: 2,
            turnCount: 1,
            lastActiveTurnsAgo: 0,
            remainingTokens: 300,
            prunedTokens: 0,
            title: "Active peer turn 4",
            topTools: [],
            topFiles: [],
        },
    ])
    await assert.rejects(
        () => f.tool.execute({ args: '--rows 1-4 --keep "keep spec and phases"' }, ctxPeer4),
        /Row #4 includes the active turn \(turnsAgo === 0\) and cannot be compressed; retry with --rows 1-3 \(excluding row #4\)\./,
    )

    // 5. Compressing rows on BOTH sides of humanTurn (--rows 1-3) produces TWO separate blocks (b1 before humanTurn, b2 after humanTurn)
    await f.tool.execute({ args: "topics --local" }, ctxPeer4)
    f.setSideHandler(
        async ({ callIndex }) => `Compressed island block #${callIndex + 1} preserving artifacts.`,
    )
    const applyRowsOut = await f.tool.execute(
        { args: '--rows 1-3 --keep "preserve spec, plan, schema, and routes"' },
        ctxPeer4,
    )
    assert.match(applyRowsOut, /rows #1-2 .* → b1/)
    assert.match(applyRowsOut, /row #3 → b2/)
    assert.match(applyRowsOut, /2 compressed/)

    const b1 = state.prune.messages.blocksById.get(1)!
    const b2 = state.prune.messages.blocksById.get(2)!
    assert.deepEqual(b1.effectiveMessageIds, ["u_1", "a_1", "u_2", "a_2"])
    assert.deepEqual(b2.effectiveMessageIds, ["u_peer_1", "a_peer_1", "u_peer_2", "a_peer_2"])
    for (const preservedId of [
        "u_human",
        "a_human_1",
        "u_skill_cont",
        "a_human_2",
        "u_peer_3",
        "a_peer_3",
        "u_peer_4",
        "a_peer_4",
    ]) {
        assert.equal(state.prune.messages.byMessageId.get(preservedId), undefined)
    }

    // Verify outbound chat transform keeps [b1] -> humanTurn verbatim -> [b2] -> peer_3..peer_4 verbatim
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
    const outboundIds = outbound.map((m) => m.info.id)
    const b1Idx = outbound.findIndex((m) =>
        m.parts.some((p: any) => p.text?.includes("<dcp-message-id>b1</dcp-message-id>")),
    )
    const humanStartIdx = outboundIds.indexOf("u_human")
    const humanEndIdx = outboundIds.indexOf("a_human_2")
    const b2Idx = outbound.findIndex((m) =>
        m.parts.some((p: any) => p.text?.includes("<dcp-message-id>b2</dcp-message-id>")),
    )
    const peer3Idx = outboundIds.indexOf("u_peer_3")
    const peer4EndIdx = outboundIds.indexOf("a_peer_4")

    assert.ok(b1Idx >= 0)
    assert.ok(b1Idx < humanStartIdx)
    assert.ok(humanStartIdx < humanEndIdx)
    assert.ok(humanEndIdx < b2Idx)
    assert.ok(b2Idx < peer3Idx)
    assert.ok(peer3Idx < peer4EndIdx)

    // 6. Decompress both blocks and verify --older-than 2 ALSO keeps b3 (pre-human) and b4 (post-human) separate
    for (const blockRef of ["b1", "b2"]) {
        await handleDecompressCommand({
            client: { session: { prompt: async () => ({}) } },
            state,
            logger: f.logger,
            sessionId: f.id,
            messages: f.messages,
            args: [blockRef],
        })
    }
    const olderThanOut = await f.tool.execute(
        { args: '--older-than 2 --keep "preserve spec, plan, schema, and routes"' },
        ctxPeer4,
    )
    assert.match(olderThanOut, /turn -6\.\.turn -5 \(2 turns\) → b3/)
    assert.match(olderThanOut, /turn -3\.\.turn -2 \(2 turns\) → b4/)
    assert.equal(state.prune.messages.byMessageId.get("u_human"), undefined)
})

test("compressed blocks inject self-discoverable (bN — topic) headers in-place, strip inner headers when re-summarized, and emit replacement receipt note", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.protectRecentTurns = 1

    await f.tool.execute({ args: "topics --local" }, f.toolCtx)
    f.setSideHandler(
        async ({ callIndex }) =>
            `Preserved technical summary #${callIndex + 1} for /tmp/wt-9f3a1c/src/handler.ts.`,
    )

    // 1. Selective non-contiguous --rows 2,4 creates b1 and b2 leaving row #1 and row #3 intact
    const applyOut = await f.tool.execute(
        { args: '--rows 2,4 --keep "preserve billing and ui padding"' },
        f.toolCtx,
    )
    assert.ok(
        applyOut.includes(
            'Replacement block(s) (b1, b2) are now active in-place earlier in your context under "[Compressed conversation section] (bN — <topic>)".',
        ),
        `expected replacement receipt note in:\n${applyOut}`,
    )

    const state = f.stateStore.get(f.id)!
    const b1 = state.prune.messages.blocksById.get(1)!
    const b2 = state.prune.messages.blocksById.get(2)!
    assert.ok(b1.summary.startsWith(`[Compressed conversation section] (b1 — ${b1.topic})\n`))
    assert.ok(b2.summary.startsWith(`[Compressed conversation section] (b2 — ${b2.topic})\n`))

    // 2. Outbound chat transform injects both self-discoverable headers in-place with row #3 (u_3, a_3) verbatim between them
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

    const u1Idx = outbound.findIndex((m) => m.info.id === "u_1")
    const b1MsgIdx = outbound.findIndex((m) =>
        m.parts.some((p: any) =>
            p.text?.startsWith(`[Compressed conversation section] (b1 — ${b1.topic})\n`),
        ),
    )
    const u3Idx = outbound.findIndex((m) => m.info.id === "u_3")
    const b2MsgIdx = outbound.findIndex((m) =>
        m.parts.some((p: any) =>
            p.text?.startsWith(`[Compressed conversation section] (b2 — ${b2.topic})\n`),
        ),
    )
    assert.ok(u1Idx >= 0 && u1Idx < b1MsgIdx && b1MsgIdx < u3Idx && u3Idx < b2MsgIdx)

    // Verify buildLocalTopics still recognizes injected msg_dcp_summary_* island dividers
    const outboundTopics = buildLocalTopics(state, outbound, { excludeRecentTurns: 1 })
    assert.deepEqual(
        outboundTopics.topics.map((t) => t.messageIds),
        [["u_1", "a_1"], ["u_3", "a_3"]],
    )

    // 3. Re-summarizing turns 1..3 (spanning across b1) strips inner headers and <dcp-message-id> tags from transcript segments
    let reSummaryPrompt = ""
    f.setSideHandler(async ({ text }) => {
        reSummaryPrompt = text
        return "Unified summary across turn 1, b1, and turn 3."
    })
    const reSummaryOut = await f.tool.execute(
        { args: '--older-than 2 --keep "preserve auth, billing, and db"' },
        f.toolCtx,
    )
    assert.match(reSummaryOut, /turn -4\.\.turn -2 .* → b3/)
    assert.ok(
        reSummaryPrompt.includes(
            `[Compressed conversation section (b1)]\nTopic: ${b1.topic}\nPreserved technical summary #1 for /tmp/wt-9f3a1c/src/handler.ts.`,
        ),
    )
    assert.doesNotMatch(reSummaryPrompt, /\[Compressed conversation section\] \(b1/)
    assert.doesNotMatch(reSummaryPrompt, /<dcp-message-id>b1<\/dcp-message-id>/)

    // 4. Failed summarization (0 blocks applied) does not claim active replacement blocks
    await handleDecompressCommand({
        client: { session: { prompt: async () => ({}) } },
        state,
        logger: f.logger,
        sessionId: f.id,
        messages: f.messages,
        args: ["b3"],
    })
    f.setSideHandler(async () => {
        throw new Error("side model timeout")
    })
    const failedOut = await f.tool.execute(
        { args: '--older-than 2 --keep "preserve turn 1 and 3"' },
        f.toolCtx,
    )
    assert.match(failedOut, /0 compressed, 1 failed\/skipped/)
    assert.doesNotMatch(failedOut, /Replacement block\(s\)/)
})

test("side summarization and merge prompts enforce character-for-character verbatim copying and tool docstring documents parallel dcp_prune and selective --rows", async () => {
    const f = buildDelegatedFixture()

    assert.ok(
        f.tool.description.length <= 850,
        `dcp_compress description too long: ${f.tool.description.length}`,
    )
    assert.match(f.tool.description, /topics \[--llm\|--local\]/)
    assert.match(f.tool.description, /--rows 1,3,5-6 --keep/)
    assert.match(f.tool.description, /--blocks b1-b10,b12 --keep/)
    assert.match(f.tool.description, /--older-than N --keep/)
    assert.match(f.tool.description, /skip rows needed verbatim/)
    assert.match(
        f.tool.description,
        /Parallel safety: emit dcp_compress and dcp_prune in the same assistant response, never dcp_prune in an earlier turn before dcp_compress\./,
    )

    f.config.delegatedCompress.maxRangeTokens = 1
    const start = f.sidePrompts.length
    await f.tool.execute(
        { args: '--older-than 3 --keep "preserve exact paths and session IDs"' },
        f.toolCtx,
    )
    const prompts = f.sidePrompts.slice(start).map((p) => p.text)
    assert.ok(prompts.length >= 3)
    const chunkPrompt = prompts[0]!
    const mergePrompt = prompts.at(-1)!
    assert.match(chunkPrompt, /Conversation transcript to summarize:/)
    assert.match(mergePrompt, /Partial summaries to merge:/)

    const verbatimRule =
        "- Copy file paths, directory names, session/call/commit IDs, hashes, and random path segments character-for-character from the source; never retype from memory, abbreviate, or transpose characters."
    assert.ok(chunkPrompt.includes(verbatimRule))
    assert.ok(mergePrompt.includes(verbatimRule))
})

test("dcp_compress strips injected <dcp-runtime-reminder> from uncompressed tail tool outputs on commit but not on dry-run or failure", async () => {
    const f = buildDelegatedFixture()
    const tailToolPart = f.messages
        .flatMap((m) => m.parts as any[])
        .reverse()
        .find((p) => p?.type === "tool" && p.state?.status === "completed")
    assert.ok(tailToolPart, "fixture must contain a completed tail tool part")

    const originalStdout = String(tailToolPart.state.output)
    const reminderText = [
        `<dcp-runtime-reminder session="${f.id}">`,
        `DCP context opportunity (prompt: 270000 tokens; session: ${f.id}):`,
        "Rows 1-2 stale.",
        "Autonomous execution is allowed for this turn.",
        "</dcp-runtime-reminder>",
    ].join("\n")
    assert.equal(appendReminderToToolPart(tailToolPart, reminderText), true)
    assert.ok(tailToolPart.state.output.includes("<dcp-runtime-reminder"))

    // 1. --dry-run must NOT strip the reminder
    await f.tool.execute({ args: '--older-than 3 --keep "preserve auth" --dry-run' }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    assert.equal(state.prune.strippedReminderCallIds.has(tailToolPart.callID), false)

    // 2. Failed summarization (0 committed) must NOT strip the reminder
    f.setSideHandler(async () => {
        throw new Error("side model timeout")
    })
    await f.tool.execute({ args: '--older-than 3 --keep "preserve auth"' }, f.toolCtx)
    assert.equal(state.prune.strippedReminderCallIds.has(tailToolPart.callID), false)

    // 3. Successful commit marks the reminder callID and outbound prune strips only the reminder
    f.setSideHandler(async () => "Concise compressed summary for earlier auth work.")
    await f.tool.execute({ args: '--older-than 3 --keep "preserve auth"' }, f.toolCtx)
    assert.equal(state.prune.strippedReminderCallIds.has(tailToolPart.callID), true)

    const outbound = structuredClone(f.messages)
    prune(state, f.logger, f.config, outbound)
    const outboundTail = outbound
        .flatMap((m) => m.parts as any[])
        .find((p) => p?.type === "tool" && p.callID === tailToolPart.callID)
    assert.ok(outboundTail, "tail tool call must remain uncompressed in outbound history")
    assert.equal(outboundTail.state.output, originalStdout)
})

test("partial failure preserves delegatedCompressListing so timed-out rows can be retried directly without re-running topics", async () => {
    const f = buildDelegatedFixture()
    await f.tool.execute({ args: "topics" }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    assert.ok(state.delegatedCompressListing, "topics should populate delegatedCompressListing")

    // Row 1 times out while row 3 commits
    f.setSideHandler(async ({ callIndex }) => {
        if (callIndex === 0) {
            throw new Error("MAI Code 2 request timed out")
        }
        return "Summary for row 3"
    })
    const partialOut = await f.tool.execute(
        { args: '--rows 1,3 --keep "preserve auth and db"' },
        f.toolCtx,
    )
    assert.match(partialOut, /row #3 → b1/)
    assert.match(partialOut, /row #1 → failed \(MAI Code 2 request timed out\)/)
    assert.match(partialOut, /Saved topics listing was preserved/)
    assert.ok(state.delegatedCompressListing, "listing must remain active after partial failure")

    // Re-selecting already-committed row #3 must fail closed
    await assert.rejects(
        () => f.tool.execute({ args: '--rows 3 --keep "retry committed row"' }, f.toolCtx),
        /Topics listing is stale \(messages were compacted or compressed\)/,
    )

    // Retrying timed-out row #1 succeeds immediately without calling topics again
    f.setSideHandler(async () => "Summary for row 1 on retry")
    const retryOut = await f.tool.execute(
        { args: '--rows 1 --keep "preserve auth"' },
        f.toolCtx,
    )
    assert.match(retryOut, /row #1 → b2/)
    assert.match(retryOut, /1 compressed\)/)
    assert.equal(
        state.delegatedCompressListing,
        undefined,
        "listing clears once a compress call finishes with zero failures",
    )
})

test("dcp_compress preserves multi-file patch headers past 600 chars, tail test verdicts past 3200 chars, verified [mNNNN] constraints, and bakes canonical Artifact Trail once", async () => {
    const f = buildDelegatedFixture()
    ;(f.messages[0]!.parts[0] as any).text =
        "Keep backward compatibility with v1 JSON files and investigate auth token skew."
    const largePatchBody = [
        "*** Begin Patch",
        "*** Update File: /repo/src/auth.ts",
        "@@ -1,3 +1,3 @@",
        `-${"old_line_".repeat(90)}`,
        `+${"new_line_".repeat(90)}`,
        "*** Add File: ./src/jwt.ts",
        "+export const verifyClockSkew = true",
        "*** End Patch",
    ].join("\n")
    ;(f.messages[1]!.parts as any[]) = [
        { type: "step-start" },
        {
            type: "tool",
            id: "part_patch_1",
            callID: "call_patch_1",
            tool: "apply_patch",
            state: {
                status: "completed",
                input: { patchText: largePatchBody },
                output: "Applied patch cleanly",
                time: { start: 11, end: 12 },
            },
        },
        {
            type: "tool",
            id: "part_bash_1",
            callID: "call_bash_1",
            tool: "bash",
            state: {
                status: "completed",
                input: { command: "npm test" },
                output: `${"compile noise line\n".repeat(220)}619 passed, 0 failed\n`,
                time: { start: 13, end: 14 },
            },
        },
        {
            type: "text",
            id: "part_text_1",
            text: "Patched auth clock skew and added jwt helper.",
        },
    ]

    f.setSideHandler(async () =>
        [
            "## Auth Clock Skew Fix",
            "- Updated JWT verification tolerance and added helper.",
            "",
            "### Pinned Human Constraints",
            '- [m0001] "Keep backward compatibility with v1 JSON files"',
            '- [m0001] "Never use TypeScript anywhere"',
            "",
            "### Artifact Trail",
            "- Modified: `hallucinated/file.ts` (edit x9)",
        ].join("\n"),
    )

    await f.tool.execute(
        { args: '--older-than 4 --keep "auth clock skew fix"' },
        { ...f.toolCtx, worktree: "/repo", directory: "/repo" },
    )

    const sidePrompt = f.sidePrompts[0]!.text
    assert.match(sidePrompt, /\[patch files: \/repo\/src\/auth\.ts, \.\/src\/jwt\.ts\]/)
    assert.match(sidePrompt, /619 passed, 0 failed/)
    assert.match(sidePrompt, /VERIFIED ARTIFACTS IN THIS RANGE/)
    assert.match(sidePrompt, /src\/auth\.ts \(edit x1\), src\/jwt\.ts \(write x1\)/)
    assert.match(sidePrompt, /### Pinned Human Constraints/)

    const state = f.stateStore.get(f.id)!
    const b1 = state.prune.messages.blocksById.get(1)!
    assert.ok(b1)
    assert.equal(b1.summaryTokens, countTokens(b1.summary))
    assert.equal(b1.summary.match(/### Pinned Human Constraints/g)?.length, 1)
    assert.equal(b1.summary.match(/### Artifact Trail/g)?.length, 1)
    assert.match(b1.summary, /- \[m0001\] "Keep backward compatibility with v1 JSON files"/)
    assert.doesNotMatch(b1.summary, /Never use TypeScript/)
    assert.doesNotMatch(b1.summary, /hallucinated\/file\.ts/)
    assert.match(b1.summary, /`src\/auth\.ts` \(edit x1\), `src\/jwt\.ts` \(write x1\)/)
    assert.match(b1.summary, /`npm test` — ok \(619 passed, 0 failed\)/)

    assert.deepEqual(b1.artifacts, {
        modifiedFiles: [
            { path: "src/auth.ts", ops: ["edit"], count: 1 },
            { path: "src/jwt.ts", ops: ["write"], count: 1 },
        ],
        inspectedFiles: [],
        symbols: [],
        commands: [
            {
                command: "npm test",
                lastStatus: "ok",
                summaryLine: "619 passed, 0 failed",
                failCount: 0,
                runCount: 1,
            },
        ],
        constraints: [
            {
                messageRef: "m0001",
                messageId: "u_1",
                text: "Keep backward compatibility with v1 JSON files",
            },
        ],
    })
})

test("dcp_compress --blocks merges typed BlockArtifacts losslessly, handles mixed legacy + typed blocks, strips typed footers before side prompt, and honors conservative --drop", async () => {
    const f = buildDelegatedFixture()
    const state = (await checkSession(f.client, f.stateStore, f.logger, f.messages))!

    // b1: legacy block without artifacts (its body must NOT be stripped before side prompt)
    applyCompressionState(
        state,
        {
            topic: "Legacy Auth",
            startId: "m0001",
            endId: "m0002",
            mode: "range",
            runId: 1,
            compressMessageId: "a_5",
            summaryTokens: 60,
        },
        {
            startReference: { kind: "message", rawIndex: 0, messageId: "u_1" },
            endReference: { kind: "message", rawIndex: 1, messageId: "a_1" },
            messageIds: ["u_1", "a_1"],
            messageTokenById: new Map([
                ["u_1", 100],
                ["a_1", 400],
            ]),
            toolIds: ["call_1"],
            requiredBlockIds: [],
        },
        "u_1",
        1,
        [
            "[Compressed conversation section] (b1 — Legacy Auth)",
            "Legacy narrative prose.",
            "",
            "### Artifact Trail",
            "- Legacy hand-written note must stay untouched",
            "",
            "<dcp-message-id>b1</dcp-message-id>",
        ].join("\n"),
        [],
    )

    // b2: typed block inspecting src/billing.ts with failing npm test + 2 constraints
    applyCompressionState(
        state,
        {
            topic: "Billing Recon",
            startId: "m0003",
            endId: "m0004",
            mode: "range",
            runId: 2,
            compressMessageId: "a_5",
            summaryTokens: 90,
            artifacts: {
                modifiedFiles: [],
                inspectedFiles: ["src/billing.ts"],
                symbols: ["retryWebhook"],
                commands: [
                    {
                        command: "npm test",
                        lastStatus: "error",
                        summaryLine: "1 failed",
                        failCount: 1,
                        runCount: 1,
                    },
                ],
                constraints: [
                    {
                        messageRef: "m0001",
                        messageId: "u_1",
                        text: "Keep backward compatibility with v1 JSON",
                    },
                    {
                        messageRef: "m0003",
                        messageId: "u_2",
                        text: "Preserve prompt cache prefix stability",
                    },
                ],
            },
        },
        {
            startReference: { kind: "message", rawIndex: 2, messageId: "u_2" },
            endReference: { kind: "message", rawIndex: 3, messageId: "a_2" },
            messageIds: ["u_2", "a_2"],
            messageTokenById: new Map([
                ["u_2", 100],
                ["a_2", 400],
            ]),
            toolIds: ["call_2"],
            requiredBlockIds: [],
        },
        "u_2",
        2,
        [
            "[Compressed conversation section] (b2 — Billing Recon)",
            "Typed b2 narrative only.",
            "",
            "### Pinned Human Constraints",
            '- [m0001] "Keep backward compatibility with v1 JSON"',
            "",
            "### Artifact Trail",
            "- Inspected: `src/billing.ts` (B2_FOOTER_SHOULD_BE_STRIPPED)",
            "",
            "<dcp-message-id>b2</dcp-message-id>",
        ].join("\n"),
        [],
    )

    // b3: typed block modifying src/billing.ts with passing npm test
    applyCompressionState(
        state,
        {
            topic: "Billing Fix",
            startId: "m0005",
            endId: "m0006",
            mode: "range",
            runId: 3,
            compressMessageId: "a_5",
            summaryTokens: 90,
            artifacts: {
                modifiedFiles: [{ path: "src/billing.ts", ops: ["edit"], count: 2 }],
                inspectedFiles: ["src/db.ts"],
                symbols: ["handleStripeEvent"],
                commands: [
                    {
                        command: "npm test",
                        lastStatus: "ok",
                        summaryLine: "42 passed, 0 failed",
                        failCount: 0,
                        runCount: 1,
                    },
                ],
                constraints: [],
            },
        },
        {
            startReference: { kind: "message", rawIndex: 4, messageId: "u_3" },
            endReference: { kind: "message", rawIndex: 5, messageId: "a_3" },
            messageIds: ["u_3", "a_3"],
            messageTokenById: new Map([
                ["u_3", 100],
                ["a_3", 400],
            ]),
            toolIds: ["call_3"],
            requiredBlockIds: [],
        },
        "u_3",
        3,
        [
            "[Compressed conversation section] (b3 — Billing Fix)",
            "Typed b3 narrative only.",
            "",
            "### Artifact Trail",
            "- Modified: `src/billing.ts` (B3_FOOTER_SHOULD_BE_STRIPPED)",
            "",
            "<dcp-message-id>b3</dcp-message-id>",
        ].join("\n"),
        [],
    )
    state.prune.messages.nextBlockId = 4
    state.prune.messages.nextRunId = 4

    f.setSideHandler(async () => "Consolidated billing and auth narrative.")

    await f.tool.execute(
        { args: '--blocks b1-b3 --keep "billing fix and legacy auth" --drop "m0001"' },
        f.toolCtx,
    )

    const sidePrompt = f.sidePrompts[0]!.text
    // Legacy b1 prose stays untouched; typed b2/b3 footers are stripped from side prompt
    assert.match(sidePrompt, /Legacy hand-written note must stay untouched/)
    assert.doesNotMatch(sidePrompt, /B2_FOOTER_SHOULD_BE_STRIPPED/)
    assert.doesNotMatch(sidePrompt, /B3_FOOTER_SHOULD_BE_STRIPPED/)
    assert.match(sidePrompt, /VERIFIED ARTIFACTS IN THIS RANGE/)
    assert.match(sidePrompt, /Modified \(1\): src\/billing\.ts \(edit x2\)/)

    const b4 = state.prune.messages.blocksById.get(4)!
    assert.ok(b4?.active)
    assert.deepEqual(b4.artifacts, {
        modifiedFiles: [{ path: "src/billing.ts", ops: ["edit"], count: 2 }],
        inspectedFiles: ["src/db.ts"],
        symbols: ["retryWebhook", "handleStripeEvent"],
        commands: [
            {
                command: "npm test",
                lastStatus: "ok",
                summaryLine: "42 passed, 0 failed",
                failCount: 1,
                runCount: 2,
            },
        ],
        constraints: [
            {
                messageRef: "m0003",
                messageId: "u_2",
                text: "Preserve prompt cache prefix stability",
            },
        ],
    })
    assert.match(b4.summary, /### Pinned Human Constraints/)
    assert.match(b4.summary, /Preserve prompt cache prefix stability/)
    assert.doesNotMatch(b4.summary, /Keep backward compatibility with v1 JSON/)
    assert.match(b4.summary, /`npm test` — ok \(1\/2 failed; 42 passed, 0 failed\)/)
})

test("chunked dcp_compress (> maxRangeTokens) preserves verified human constraint emitted in chunk 1 through final merge", async () => {
    const f = buildDelegatedFixture()
    f.config.delegatedCompress.maxRangeTokens = 1
    ;(f.messages[0]!.parts[0] as any).text =
        "Never mutate persisted OpenCode session messages while investigating auth."

    let callNum = 0
    f.setSideHandler(async ({ text }) => {
        callNum += 1
        if (text.includes("Partial summaries to merge:")) {
            // Final merge omits the Pinned Human Constraints section completely
            return "## Merged Narrative\nCombined chunks 1..N without repeating constraints."
        }
        if (callNum === 1) {
            return [
                "Chunk 1 narrative.",
                "",
                "### Pinned Human Constraints",
                '- [m0001] "Never mutate persisted OpenCode session messages"',
            ].join("\n")
        }
        return `Chunk ${callNum} narrative.`
    })

    await f.tool.execute(
        { args: '--older-than 3 --keep "auth and billing"' },
        f.toolCtx,
    )

    assert.ok(f.sidePrompts.length >= 3, `expected chunked + merge calls, got ${f.sidePrompts.length}`)
    const state = f.stateStore.get(f.id)!
    const b1 = state.prune.messages.blocksById.get(1)!
    assert.ok(b1?.active)
    assert.deepEqual(b1.artifacts?.constraints, [
        {
            messageRef: "m0001",
            messageId: "u_1",
            text: "Never mutate persisted OpenCode session messages",
        },
    ])
    assert.match(b1.summary, /### Pinned Human Constraints/)
    assert.match(b1.summary, /- \[m0001\] "Never mutate persisted OpenCode session messages"/)
})

test("pure-text range where side model emits only ungrounded Pinned Human Constraints does not leak rejected section into block.summary", async () => {
    const f = buildDelegatedFixture()
    ;(f.messages[0]!.parts[0] as any).text = "Explain how JWT expiration works."
    ;(f.messages[1]!.parts as any[]) = [
        { type: "step-start" },
        { type: "text", id: "part_pure_text", text: "JWT exp claim is validated against UTC clock." },
    ]

    f.setSideHandler(async () =>
        [
            "### Pinned Human Constraints",
            '- [m0001] "Hallucinated constraint never stated by the user"',
        ].join("\n"),
    )

    await f.tool.execute({ args: '--older-than 4 --keep "jwt explanation"' }, f.toolCtx)
    const state = f.stateStore.get(f.id)!
    const b1 = state.prune.messages.blocksById.get(1)!
    assert.ok(b1?.active)
    assert.equal(b1.artifacts, undefined)
    assert.doesNotMatch(b1.summary, /### Pinned Human Constraints/)
    assert.doesNotMatch(b1.summary, /Hallucinated constraint/)
})

test("range compression absorbing a typed block with --drop filters dropped constraint before side-prompt manifest", async () => {
    const f = buildDelegatedFixture()
    const state = (await checkSession(f.client, f.stateStore, f.logger, f.messages))!

    applyCompressionState(
        state,
        {
            topic: "Billing Recon",
            startId: "m0003",
            endId: "m0004",
            mode: "range",
            runId: 1,
            compressMessageId: "a_5",
            summaryTokens: 80,
            artifacts: {
                modifiedFiles: [{ path: "src/billing.ts", ops: ["edit"], count: 1 }],
                inspectedFiles: [],
                symbols: [],
                commands: [],
                constraints: [
                    {
                        messageRef: "m0003",
                        messageId: "u_2",
                        text: "Keep backward compatibility with v1 JSON",
                    },
                    {
                        messageRef: "m0004",
                        messageId: "u_2",
                        text: "Preserve prompt cache prefix stability",
                    },
                ],
            },
        },
        {
            startReference: { kind: "message", rawIndex: 2, messageId: "u_2" },
            endReference: { kind: "message", rawIndex: 3, messageId: "a_2" },
            messageIds: ["u_2", "a_2"],
            messageTokenById: new Map([
                ["u_2", 100],
                ["a_2", 400],
            ]),
            toolIds: ["call_2"],
            requiredBlockIds: [],
        },
        "u_2",
        1,
        [
            "[Compressed conversation section] (b1 — Billing Recon)",
            "Billing recon narrative.",
            "",
            "### Pinned Human Constraints",
            '- [m0003] "Keep backward compatibility with v1 JSON"',
            '- [m0004] "Preserve prompt cache prefix stability"',
            "",
            "<dcp-message-id>b1</dcp-message-id>",
        ].join("\n"),
        [],
    )
    state.prune.messages.nextBlockId = 2
    state.prune.messages.nextRunId = 2

    f.setSideHandler(async () => "Merged auth, billing, and db narrative.")

    await f.tool.execute(
        { args: '--older-than 2 --keep "auth, billing, and db" --drop "m0003"' },
        f.toolCtx,
    )

    const sidePrompt = f.sidePrompts[0]!.text
    assert.match(sidePrompt, /VERIFIED ARTIFACTS IN THIS RANGE/)
    assert.match(sidePrompt, /Preserve prompt cache prefix stability/)
    assert.doesNotMatch(sidePrompt, /Keep backward compatibility with v1 JSON/)

    const b2 = state.prune.messages.blocksById.get(2)!
    assert.deepEqual(b2.artifacts?.constraints, [
        {
            messageRef: "m0004",
            messageId: "u_2",
            text: "Preserve prompt cache prefix stability",
        },
    ])
})
