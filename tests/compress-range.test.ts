import assert from "node:assert/strict"
import test from "node:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdirSync } from "node:fs"
import { createCompressRangeTool } from "../lib/compress/range"
import { prepareSession } from "../lib/compress/pipeline"
import { createSessionState, SessionStateStore, type WithParts } from "../lib/state"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"
import { PromptStore } from "../lib/prompts/store"
import { countAllMessageTokens } from "../lib/token-utils"

const testDataHome = join(tmpdir(), `opencode-dcp-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-config-tests-${process.pid}`)

process.env.XDG_DATA_HOME = testDataHome
process.env.XDG_CONFIG_HOME = testConfigHome

mkdirSync(testDataHome, { recursive: true })
mkdirSync(testConfigHome, { recursive: true })

function buildConfig(): PluginConfig {
    return {
        enabled: true,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: {
            enabled: true,
            protectedTools: [],
        },
        manualMode: {
            enabled: false,
            automaticStrategies: true,
        },
        turnProtection: {
            enabled: false,
            turns: 4,
        },
        experimental: {
            allowSubAgents: true,
            customPrompts: false,
        },
        protectedFilePatterns: [],
        compress: {
            mode: "range",
            permission: "allow",
            showCompression: false,
            maxContextLimit: 150000,
            minContextLimit: 50000,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
            protectedTools: [],
            protectTags: false,
            protectUserMessages: false,
        },
        strategies: {
            deduplication: {
                enabled: true,
                protectedTools: [],
            },
            purgeErrors: {
                enabled: true,
                turns: 4,
                protectedTools: [],
            },
        },
    }
}

function textPart(messageID: string, sessionID: string, id: string, text: string) {
    return {
        id,
        messageID,
        sessionID,
        type: "text" as const,
        text,
    }
}

function buildMessages(sessionID: string): WithParts[] {
    return [
        {
            info: {
                id: "msg-subagent-prompt",
                role: "user",
                sessionID,
                agent: "codebase-analyzer",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 1 },
            } as WithParts["info"],
            parts: [textPart("msg-subagent-prompt", sessionID, "part-1", "Investigate the issue")],
        },
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "codebase-analyzer",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [
                textPart("msg-assistant-1", sessionID, "part-2", "I found the relevant code path"),
            ],
        },
        {
            info: {
                id: "msg-user-2",
                role: "user",
                sessionID,
                agent: "codebase-analyzer",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 3 },
            } as WithParts["info"],
            parts: [
                textPart("msg-user-2", sessionID, "part-3", "Please compress the initial findings"),
            ],
        },
    ]
}

test("compress range rebuilds subagent message refs after session state was reset", async () => {
    const sessionID = `ses_subagent_compress_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const store = new SessionStateStore()

    const logger = new Logger(false)
    const tool = createCompressRangeTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: "ses_parent" } }),
            },
        },
        state: createSessionState(),
        stateStore: store,
        logger,
        config: buildConfig(),
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressRange: "", compressMessage: "" }
            },
        },
    } as any)

    const result = await tool.execute(
        {
            topic: "Subagent race fix",
            content: [
                {
                    startId: "m0001",
                    endId: "m0002",
                    summary: "Captured the initial investigation and follow-up request.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress",
        },
    )

    const state = store.peek(sessionID)!
    assert.equal(result, "Compressed 2 messages into [Compressed conversation section].")
    assert.equal(state.sessionId, sessionID)
    assert.equal(state.isSubAgent, true)
    assert.equal(state.messageIds.byRef.get("m0001"), "msg-assistant-1")
    assert.equal(state.messageIds.byRef.get("m0002"), "msg-user-2")
    assert.equal(state.prune.messages.blocksById.size, 1)
})

test("compress range mode appends protected prompt info", async () => {
    const sessionID = `ses_range_protect_tag_${Date.now()}`
    const rawMessages: WithParts[] = [
        {
            info: {
                id: "msg-user-1",
                role: "user",
                sessionID,
                agent: "assistant",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 1 },
            } as WithParts["info"],
            parts: [
                textPart(
                    "msg-user-1",
                    sessionID,
                    "part-user-1",
                    "Investigate the release. <protect>Keep the npm publish token note.</protect>",
                ),
            ],
        },
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [textPart("msg-assistant-1", sessionID, "part-assistant-1", "I checked it")],
        },
    ]

    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()
    config.compress.protectTags = true
    const tool = createCompressRangeTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: null } }),
            },
        },
        state,
        logger,
        config,
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressRange: "", compressMessage: "" }
            },
        },
    } as any)

    await tool.execute(
        {
            topic: "Protected range",
            content: [
                {
                    startId: "m0001",
                    endId: "m0002",
                    summary: "Captured release investigation.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-range-protect-tag",
        },
    )

    const block = Array.from(state.prune.messages.blocksById.values())[0]
    assert.match(
        block?.summary || "",
        /The following protected prompt information was included in this conversation verbatim:/,
    )
    assert.match(block?.summary || "", /Keep the npm publish token note\./)
})

test("compress range mode batches multiple ranges into one notification", async () => {
    const sessionID = `ses_range_compress_batch_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)
    const config = buildConfig()
    config.pruneNotification = "detailed"
    config.pruneNotificationType = "toast"

    const toastCalls: string[] = []
    const tool = createCompressRangeTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: "ses_parent" } }),
            },
            tui: {
                showToast: async ({ body }: { body: { message: string } }) => {
                    toastCalls.push(body.message)
                },
            },
        },
        state,
        logger,
        config,
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressRange: "", compressMessage: "" }
            },
        },
    } as any)

    const result = await tool.execute(
        {
            topic: "Batch stale notes",
            content: [
                {
                    startId: "m0001",
                    endId: "m0001",
                    summary: "Captured the initial assistant investigation.",
                },
                {
                    startId: "m0002",
                    endId: "m0002",
                    summary: "Captured the follow-up user request.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-range-batch",
        },
    )

    assert.equal(result, "Compressed 2 messages into [Compressed conversation section].")
    assert.equal(state.prune.messages.blocksById.size, 2)
    assert.equal(toastCalls.length, 1)
    assert.match(toastCalls[0] || "", /▣ DCP \| -[^,\n]+ removed, \+[^\s\n]+ summary/)
    assert.match(toastCalls[0] || "", /Compression #1/)
    assert.match(toastCalls[0] || "", /▣ Compression #1 — "Batch stale notes"/)
    assert.match(toastCalls[0] || "", /-[^,\n]+ removed, \+[^\s\n]+ summary/)
    assert.match(toastCalls[0] || "", /2 messages/)
})

test("compress range mode rejects overlapping batched ranges", async () => {
    const sessionID = `ses_range_compress_overlap_${Date.now()}`
    const rawMessages = buildMessages(sessionID)
    const state = createSessionState()
    const logger = new Logger(false)
    const tool = createCompressRangeTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: "ses_parent" } }),
            },
        },
        state,
        logger,
        config: buildConfig(),
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressRange: "", compressMessage: "" }
            },
        },
    } as any)

    await assert.rejects(
        tool.execute(
            {
                topic: "Overlapping ranges",
                content: [
                    {
                        startId: "m0001",
                        endId: "m0002",
                        summary: "Captured the initial investigation and follow-up request.",
                    },
                    {
                        startId: "m0002",
                        endId: "m0002",
                        summary: "Captured the follow-up request again.",
                    },
                ],
            },
            {
                ask: async () => {},
                metadata: () => {},
                sessionID,
                messageID: "msg-compress-range-overlap",
            },
        ),
        /Overlapping ranges cannot be compressed in the same batch/,
    )

    assert.equal(state.prune.messages.blocksById.size, 0)
})

test("manual trigger state is allowed through compression preparation", async () => {
    const sessionID = `ses_manual_pending_${process.pid}_${Date.now()}`
    const logger = new Logger(false)
    const store = new SessionStateStore()
    const config = buildConfig()
    const state = await store.ensureInitialized(sessionID, async (sessionState) => {
        sessionState.sessionId = sessionID
        sessionState.manualMode = "compress-pending"
    })
    const prompts = new PromptStore(logger, tmpdir())
    const permissionRequests: any[] = []

    const prepared = await prepareSession(
        {
            client: { session: { messages: async () => ({ data: [] }) } },
            stateStore: store,
            logger,
            config,
            prompts,
        },
        {
            sessionID,
            ask: async (request) => {
                permissionRequests.push(request)
            },
            metadata: () => {},
        },
        "Explicit manual compression",
    )

    assert.deepEqual(prepared.rawMessages, [])
    assert.equal(prepared.state, state)
    assert.deepEqual(permissionRequests, [
        { permission: "compress", patterns: ["*"], always: ["*"], metadata: {} },
    ])
})

test("manual mode without a pending trigger blocks compression before requesting permission", async () => {
    const sessionID = `ses_manual_blocked_${process.pid}_${Date.now()}`
    const logger = new Logger(false)
    const store = new SessionStateStore()
    const config = buildConfig()
    config.manualMode.enabled = true
    await store.ensureInitialized(sessionID, async (sessionState) => {
        sessionState.sessionId = sessionID
        sessionState.manualMode = "active"
    })
    const prompts = new PromptStore(logger, tmpdir())
    const permissionRequests: any[] = []

    await assert.rejects(
        prepareSession(
            {
                client: { session: { messages: async () => ({ data: [] }) } },
                stateStore: store,
                logger,
                config,
                prompts,
            },
            {
                sessionID,
                ask: async (request) => {
                    permissionRequests.push(request)
                },
                metadata: () => {},
            },
            "Unapproved compression",
        ),
        /Manual mode: compress blocked/,
    )

    assert.deepEqual(permissionRequests, [])
})

test("compress range mode skips already-pruned tools in protected-tools summary and does not double-count their tokens", async () => {
    const sessionID = `ses_range_prune_compress_interplay_${Date.now()}`
    const largePrunedOutput = "P".repeat(4000)
    const unprunedReadOutput = "U".repeat(2000)
    const rawMessages: WithParts[] = [
        {
            info: {
                id: "msg-user-1",
                role: "user",
                sessionID,
                agent: "assistant",
                model: {
                    providerID: "anthropic",
                    modelID: "claude-test",
                },
                time: { created: 1 },
            } as WithParts["info"],
            parts: [textPart("msg-user-1", sessionID, "part-u1", "Inspect the files")],
        },
        {
            info: {
                id: "msg-assistant-1",
                role: "assistant",
                sessionID,
                agent: "assistant",
                time: { created: 2 },
            } as WithParts["info"],
            parts: [
                textPart("msg-assistant-1", sessionID, "part-a1", "Read two files"),
                {
                    id: "part-tool-pruned",
                    messageID: "msg-assistant-1",
                    sessionID,
                    type: "tool" as const,
                    tool: "read",
                    callID: "call-already-pruned",
                    state: {
                        status: "completed" as const,
                        input: { filePath: "a.ts" },
                        output: largePrunedOutput,
                    },
                },
                {
                    id: "part-tool-unpruned",
                    messageID: "msg-assistant-1",
                    sessionID,
                    type: "tool" as const,
                    tool: "read",
                    callID: "call-still-unpruned",
                    state: {
                        status: "completed" as const,
                        input: { filePath: "b.ts" },
                        output: unprunedReadOutput,
                    },
                },
            ],
        },
    ]

    const state = createSessionState()
    // Simulate `/dcp prune` having already pruned `call-already-pruned` for 1000 tokens
    state.prune.tools.set("call-already-pruned", 1000)
    state.prune.explicitTools.add("call-already-pruned")
    state.prune.netToolIds.add("call-already-pruned")
    state.stats.toolDefaultPruneTokens = 1000
    state.stats.totalPruneTokens = 1000

    const logger = new Logger(false)
    const config = buildConfig()
    config.compress.protectedTools = ["read"]

    const tool = createCompressRangeTool({
        client: {
            session: {
                messages: async () => ({ data: rawMessages }),
                get: async () => ({ data: { parentID: null } }),
            },
        },
        state,
        logger,
        config,
        prompts: {
            reload() {},
            getRuntimePrompts() {
                return { compressRange: "", compressMessage: "" }
            },
        },
    } as any)

    await tool.execute(
        {
            topic: "Interplay check",
            content: [
                {
                    startId: "m0001",
                    endId: "m0002",
                    summary: "Summarized file inspection.",
                },
            ],
        },
        {
            ask: async () => {},
            metadata: () => {},
            sessionID,
            messageID: "msg-compress-interplay",
        },
    )

    const block = Array.from(state.prune.messages.blocksById.values())[0]!
    // 1. Neither raw output should be dumped verbatim into the compression summary
    assert.doesNotMatch(block.summary, /PPPPPPPPPP/)
    assert.doesNotMatch(block.summary, /UUUUUUUUUU/)
    // 2. Only the unpruned tool call is noted (once), and only with a brief note
    const toolHeadings = block.summary.match(/### Tool: read/g) ?? []
    assert.equal(toolHeadings.length, 1)
    assert.match(
        block.summary,
        /Completed read tool call; preserve key findings in the summary rather than copying raw output\./,
    )
    // 3. `effectiveToolIds` on the compression block excludes the tool that `/dcp prune` already pruned
    assert.deepEqual(block.effectiveToolIds, ["call-still-unpruned"])
    const unprunedFullTokens =
        countAllMessageTokens(rawMessages[0]!) + countAllMessageTokens(rawMessages[1]!)
    // 4. `compressedTokens` and `totalPruneTokens` do not double-count the already-pruned output
    assert.ok(
        block.compressedTokens < unprunedFullTokens - 1500,
        `Expected block.compressedTokens (${block.compressedTokens}) to exclude already-pruned tool payload from full ${unprunedFullTokens}`,
    )
    assert.equal(state.stats.totalPruneTokens, 1000 + block.compressedTokens)
})
