import "./prune-env"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import test from "node:test"
import { register } from "node:module"

register(
    `data:text/javascript,${encodeURIComponent(`
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
export async function load(url, context, next) {
    if (url.includes("/node_modules/jsonc-parser/lib/esm/") && url.endsWith(".js")) {
        const source = await readFile(fileURLToPath(url), "utf-8")
        return { format: "module", source, shortCircuit: true }
    }
    return next(url, context)
}`)}`,
)

const { getConfig, getInvalidConfigKeys, validateConfigTypes } = await import("../lib/config")
const { isInstructionPathIgnored } = await import("../lib/protected-patterns")
const {
    applyWithPartsToV2Messages,
    convertV2MessagesToWithParts,
    createV2AdapterRuntime,
    filterContextToolsAndSkillsInPlugin,
    stripIgnoredInstructionsFromContextSystem,
} = await import("../src/v2-adapter")
const { setupDcpServer } = await import("../src/server")
const { createAgentPruneTool } = await import("../lib/agent-prune")
const { createDelegatedCompressTool, parseDelegatedCompressArgs } = await import(
    "../lib/delegated-compress"
)
const { appendUnifiedDcpNudge, createDcpOpportunityTool } = await import("../lib/unified-nudge")
const { applyCompressionState, allocateBlockId } = await import("../lib/compress/state")
const { handleDecompressCommand } = await import("../lib/commands/decompress")
const { syncCompressionBlocks } = await import("../lib/messages")
const { prune } = await import("../lib/messages/prune")
const { SessionStateStore, checkSession } = await import("../lib/state")
const { buildPruneConfig, testLogger } = await import("./prune-helpers")

let seq = 0

function makeTurn(
    sessionID: string,
    turnIndex: number,
    options: {
        userText: string
        assistantText: string
        toolName?: string
        toolInput?: Record<string, unknown>
        toolOutput?: string
        callID?: string
        inputTokens?: number
    },
) {
    const baseTime = turnIndex * 10
    const assistantParts: any[] = [{ type: "step-start" }]
    if (options.toolName) {
        assistantParts.push({
            type: "tool",
            id: `part_tool_${turnIndex}`,
            callID: options.callID ?? `call_${turnIndex}`,
            tool: options.toolName,
            state: {
                status: "completed",
                input: options.toolInput ?? { filePath: `src/file_${turnIndex}.ts` },
                output: options.toolOutput ?? `output ${turnIndex}`,
                time: { start: baseTime + 1, end: baseTime + 2 },
            },
        })
    }
    assistantParts.push({
        type: "text",
        id: `part_text_${turnIndex}`,
        text: options.assistantText,
    })

    return [
        {
            info: {
                id: `u_${turnIndex}`,
                sessionID,
                role: "user" as const,
                agent: "build",
                model: { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
                time: { created: baseTime },
            },
            parts: [{ type: "text" as const, id: `u_text_${turnIndex}`, text: options.userText }],
        },
        {
            info: {
                id: `a_${turnIndex}`,
                sessionID,
                role: "assistant" as const,
                providerID: "anthropic",
                modelID: "claude-sonnet-4-5",
                time: { created: baseTime + 5 },
                ...(options.inputTokens !== undefined
                    ? {
                          tokens: {
                              input: options.inputTokens,
                              output: 100,
                              reasoning: 0,
                              cache: { read: 0, write: 0 },
                          },
                      }
                    : {}),
            },
            parts: assistantParts,
        },
    ] as any[]
}

test("Contract 1: ignoreInstructionPatterns validates config, evaluates ! negations in order, and strips outbound synthetic messages & context.system", async () => {
    assert.deepEqual(
        getInvalidConfigKeys({
            ignoreInstructionPatterns: [
                "/workspace/monorepo/**/AGENTS.md",
                "!/workspace/monorepo/core-service/AGENTS.md",
            ],
        }),
        [],
    )
    assert.deepEqual(
        validateConfigTypes({
            ignoreInstructionPatterns: ["/repo/**/AGENTS.md", "!/repo/keep/AGENTS.md"],
        }),
        [],
    )
    assert.deepEqual(
        validateConfigTypes({ ignoreInstructionPatterns: [42] }).map((e) => e.key),
        ["ignoreInstructionPatterns"],
    )

    const patterns = [
        "/workspace/monorepo/**/AGENTS.md",
        "/workspace/monorepo/**/CLAUDE.md",
        "!/workspace/monorepo/core-service/AGENTS.md",
    ]
    assert.equal(
        isInstructionPathIgnored(
            "/workspace/monorepo/eval-harness/AGENTS.md",
            patterns,
        ),
        true,
    )
    assert.equal(
        isInstructionPathIgnored(
            "/workspace/monorepo/nested/dir/CLAUDE.md",
            patterns,
        ),
        true,
    )
    assert.equal(
        isInstructionPathIgnored(
            "/workspace/monorepo/core-service/AGENTS.md",
            patterns,
        ),
        false,
    )
    // Later matching rule wins over earlier negation
    assert.equal(
        isInstructionPathIgnored("/repo/a/AGENTS.md", [
            "/repo/**/AGENTS.md",
            "!/repo/a/AGENTS.md",
            "/repo/a/AGENTS.md",
        ]),
        true,
    )

    // 1. All-ignored synthetic message is dropped from outbound context
    const runtime = createV2AdapterRuntime()
    const rawSyntheticAllIgnored = [
        {
            id: "u1",
            type: "user",
            time: { created: 10 },
            text: "Read eval-harness",
        },
        {
            id: "syn_all_ignored",
            type: "synthetic",
            time: { created: 11 },
            text: "Instructions from: /workspace/monorepo/eval-harness/AGENTS.md\nEval harness rules.",
            metadata: {
                instruction: {
                    paths: ["/workspace/monorepo/eval-harness/AGENTS.md"],
                },
            },
        },
        {
            id: "a1",
            type: "assistant",
            time: { created: 12 },
            content: [{ type: "text", text: "Done." }],
        },
    ]
    const convertedAllIgnored = convertV2MessagesToWithParts(
        "ses_instr_all",
        rawSyntheticAllIgnored,
        runtime,
        { ignoreInstructionPatterns: patterns },
    )
    const synWp = convertedAllIgnored.find((m) => m.info.id === "syn_all_ignored")!
    assert.equal((synWp.parts[0] as any).ignored, true)
    const outboundAllIgnored: any[] = [
        { id: "u1", role: "user", content: [{ type: "text", text: "Read eval-harness" }] },
        {
            id: "syn_all_ignored",
            role: "user",
            content: [
                {
                    type: "text",
                    text: "Instructions from: /workspace/monorepo/eval-harness/AGENTS.md\nEval harness rules.",
                },
            ],
        },
        { id: "a1", role: "assistant", content: [{ type: "text", text: "Done." }] },
    ]
    applyWithPartsToV2Messages(outboundAllIgnored, convertedAllIgnored, runtime)
    assert.deepEqual(
        outboundAllIgnored.map((m) => m.id),
        ["u1", "a1"],
    )

    // 2. Mixed ignored + kept paths in one synthetic message (with blank lines inside ignored file)
    const mixedText = [
        "Instructions from: /workspace/monorepo/eval-harness/AGENTS.md\nEval para 1.\n\nEval para 2.",
        "Instructions from: /workspace/monorepo/core-service/AGENTS.md\nKeep mcp para 1.\n\nKeep mcp para 2.",
    ].join("\n\n")
    const rawMixed = [
        { id: "u1", type: "user", time: { created: 10 }, text: "Check both" },
        {
            id: "syn_mixed",
            type: "synthetic",
            time: { created: 11 },
            text: mixedText,
            metadata: {
                instruction: {
                    paths: [
                        "/workspace/monorepo/eval-harness/AGENTS.md",
                        "/workspace/monorepo/core-service/AGENTS.md",
                    ],
                },
            },
        },
    ]
    const convertedMixed = convertV2MessagesToWithParts("ses_instr_mixed", rawMixed, runtime, {
        ignoreInstructionPatterns: patterns,
    })
    const mixedWp = convertedMixed.find((m) => m.info.id === "syn_mixed")!
    assert.equal((mixedWp.parts[0] as any).ignored, undefined)
    assert.equal(
        (mixedWp.parts[0] as any).text,
        "Instructions from: /workspace/monorepo/core-service/AGENTS.md\nKeep mcp para 1.\n\nKeep mcp para 2.",
    )
    // Original raw object must not be mutated
    assert.equal(rawMixed[1]!.text, mixedText)

    // 3. System prompt stripping (string, string[], SystemPart[])
    const sysString = [
        "You are Build.",
        "Instructions from: /workspace/monorepo/eval-harness/AGENTS.md\nIgnored body.",
        "Instructions from: /workspace/monorepo/core-service/AGENTS.md\nKept body.",
        "<mcp_instructions>\nKeep mcp.\n</mcp_instructions>",
    ].join("\n\n")
    const strippedStr = stripIgnoredInstructionsFromContextSystem(sysString, patterns)
    assert.doesNotMatch(strippedStr, /eval-harness\/AGENTS\.md|Ignored body/)
    assert.match(strippedStr, /core-service\/AGENTS\.md\nKept body\./)
    assert.match(strippedStr, /<mcp_instructions>\nKeep mcp\.\n<\/mcp_instructions>/)

    const sysArr = [
        "Instructions from: /workspace/monorepo/eval-harness/CLAUDE.md\nOnly ignored.",
        "Instructions from: /workspace/monorepo/core-service/AGENTS.md\nOnly kept.",
    ]
    stripIgnoredInstructionsFromContextSystem(sysArr, patterns)
    assert.deepEqual(sysArr, [
        "Instructions from: /workspace/monorepo/core-service/AGENTS.md\nOnly kept.",
    ])

    const sysParts = [
        {
            type: "text",
            text: "Instructions from: /workspace/monorepo/eval-harness/AGENTS.md\nDrop whole part.",
        },
        {
            type: "text",
            text: "Base prompt\n\nInstructions from: /workspace/monorepo/core-service/AGENTS.md\nKeep this.",
        },
    ]
    stripIgnoredInstructionsFromContextSystem(sysParts, patterns)
    assert.equal(sysParts.length, 1)
    assert.equal(
        sysParts[0]!.text,
        "Base prompt\n\nInstructions from: /workspace/monorepo/core-service/AGENTS.md\nKeep this.",
    )

    // 4. End-to-end setupDcpServer context hook strips system & lowered synthetic instruction messages via ctx.session.context
    let contextHook: ((input: any) => Promise<void>) | undefined
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dcp-track1b-instr-"))
    try {
        const res = await setupDcpServer(
            {
                directory: tmpDir,
                worktree: tmpDir,
                session: {
                    async hook(name: string, fn: any) {
                        if (name === "context") contextHook = fn
                        return { dispose() {} }
                    },
                    async context() {
                        return [
                            { id: "u1", type: "user", time: { created: 1 }, text: "Hi" },
                            {
                                id: "syn_e2e",
                                type: "synthetic",
                                time: { created: 2 },
                                text: "Instructions from: /workspace/monorepo/eval-harness/AGENTS.md\nIgnore me.",
                                metadata: {
                                    instruction: {
                                        paths: [
                                            "/workspace/monorepo/eval-harness/AGENTS.md",
                                        ],
                                    },
                                },
                            },
                            {
                                id: "a1",
                                type: "assistant",
                                time: { created: 3 },
                                content: [{ type: "text", text: "Hello" }],
                            },
                        ]
                    },
                    async get() {
                        return { id: "ses_e2e", permission: [] }
                    },
                },
                tool: { async hook() { return { dispose() {} } }, async transform() { return { dispose() {} } } },
                command: { async transform() { return { dispose() {} } } },
                event: { subscribe() { return { dispose() {} } } },
            } as any,
            {
                configOverride: {
                    ignoreInstructionPatterns: patterns,
                },
            },
        )
        assert.ok(contextHook)
        const hookInput = {
            sessionID: "ses_e2e",
            agent: "build",
            model: { providerID: "anthropic", id: "claude-sonnet-4-5", limit: { context: 200000 } },
            system: [
                {
                    type: "text",
                    text: "Instructions from: /workspace/monorepo/eval-harness/CLAUDE.md\nDrop me",
                },
                {
                    type: "text",
                    text: "Instructions from: /workspace/monorepo/core-service/AGENTS.md\nKeep me",
                },
            ],
            messages: [
                { id: "u1", role: "user", content: [{ type: "text", text: "Hi" }] },
                // Lowered without metadata/synthetic flag — still matched via ctx.session.context
                {
                    id: "syn_e2e",
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: "Instructions from: /workspace/monorepo/eval-harness/AGENTS.md\nIgnore me.",
                        },
                    ],
                },
                { id: "a1", role: "assistant", content: [{ type: "text", text: "Hello" }] },
            ],
            tools: {},
        }
        await contextHook!(hookInput)
        assert.equal(hookInput.system.length, 1)
        assert.match(hookInput.system[0]!.text, /core-service\/AGENTS\.md\nKeep me/)
        assert.deepEqual(
            hookInput.messages.map((m) => m.id),
            ["u1", "a1"],
        )
        await res.cleanup()
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true })
    }
})

test("Contract 1b: getConfig preserves ignoreInstructionPatterns order across layers", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dcp-cfg-instr-"))
    const prevDir = process.env.OPENCODE_CONFIG_DIR
    try {
        const configDir = path.join(tmpRoot, "cfgdir")
        const projDir = path.join(tmpRoot, "proj", ".opencode")
        fs.mkdirSync(configDir, { recursive: true })
        fs.mkdirSync(projDir, { recursive: true })
        fs.writeFileSync(
            path.join(configDir, "dcp.jsonc"),
            JSON.stringify({
                ignoreInstructionPatterns: ["/repo/**/AGENTS.md", "!/repo/keep/AGENTS.md"],
            }),
        )
        fs.writeFileSync(
            path.join(projDir, "dcp.jsonc"),
            JSON.stringify({
                ignoreInstructionPatterns: ["/repo/keep/AGENTS.md"],
            }),
        )
        process.env.OPENCODE_CONFIG_DIR = configDir
        const cfg = getConfig({ directory: path.join(tmpRoot, "proj") } as any)
        assert.deepEqual(cfg.ignoreInstructionPatterns, [
            "/repo/**/AGENTS.md",
            "!/repo/keep/AGENTS.md",
            "/repo/keep/AGENTS.md",
        ])
    } finally {
        if (prevDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
        else process.env.OPENCODE_CONFIG_DIR = prevDir
        fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
})

test("Contract 2: protectedSkills stay preserved across dcp_compress with deterministic IDs and deduplicate when reloaded or decompressed", async () => {
    const sessionId = `ses_protected_skill_${++seq}`
    const config = buildPruneConfig({
        protectedSkills: ["peer-coordinator", "peer-worker"],
    })
    const logger = testLogger()
    const state = new SessionStateStore().get(sessionId)
    state.sessionId = sessionId

    const peerCoordContent = '<skill_content name="peer-coordinator">\nCoordinator rules.\n</skill_content>'
    const peerWorkerContent = '<skill_content name="peer-worker">\nWorker rules.\n</skill_content>'
    const unlistedContent = '<skill_content name="unlisted-skill">\nTemporary skill.\n</skill_content>'

    const messages: any[] = [
        ...makeTurn(sessionId, 1, {
            userText: "Load skills",
            assistantText: "Loaded coordinator and unlisted skills.",
            toolName: "skill",
            callID: "call_coord_1",
            toolInput: { name: "peer-coordinator" },
            toolOutput: peerCoordContent,
        }),
        {
            info: {
                id: "u_synth_skill",
                sessionID: sessionId,
                role: "user",
                agent: "build",
                model: { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
                time: { created: 18 },
            },
            parts: [
                {
                    type: "text",
                    id: "prt_synth_worker",
                    synthetic: true,
                    text: peerWorkerContent,
                },
            ],
        },
        ...makeTurn(sessionId, 2, {
            userText: "Use unlisted skill",
            assistantText: "Loaded unlisted skill.",
            toolName: "skill",
            callID: "call_unlisted_1",
            toolInput: { name: "unlisted-skill" },
            toolOutput: unlistedContent,
        }),
        ...makeTurn(sessionId, 3, {
            userText: "Continue task",
            assistantText: "Working on task.",
        }),
    ]

    // Mark messages u_1..a_2 as compressed into block b1 anchored at u_1
    const blockIds = ["u_1", "a_1", "u_synth_skill", "u_2", "a_2"]
    for (const id of blockIds) {
        state.prune.messages.byMessageId.set(id, {
            tokenCount: 100,
            allBlockIds: [1],
            activeBlockIds: [1],
        })
    }
    state.prune.messages.blocksById.set(1, {
        blockId: 1,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 500,
        summaryTokens: 80,
        durationMs: 10,
        mode: "range",
        topic: "Initial skill setup",
        startId: "m0001",
        endId: "m0005",
        anchorMessageId: "u_1",
        compressMessageId: "a_3",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: blockIds,
        directToolIds: [],
        effectiveMessageIds: blockIds,
        effectiveToolIds: [],
        createdAt: 100,
        summary: "[Compressed conversation section] (b1 — Initial skill setup)\nSummary body.\n\n<dcp-message-id>b1</dcp-message-id>",
    })
    state.prune.messages.activeBlockIds.add(1)
    state.prune.messages.activeByAnchorMessageId.set("u_1", 1)

    // Pass 1: protected skills inside b1 are re-emitted right after b1's summary with deterministic IDs
    const out1 = structuredClone(messages)
    prune(state, logger, config, out1)
    assert.equal(out1.length, 5) // b1 summary + peer-coordinator + peer-worker + u_3 + a_3
    assert.match(out1[0]!.parts[0]!.text, /\(b1 — Initial skill setup\)/)
    assert.equal(out1[1]!.parts[0]!.text, peerCoordContent)
    assert.equal(out1[2]!.parts[0]!.text, peerWorkerContent)
    assert.equal(out1[3]!.info.id, "u_3")

    // Pass 2 on a later turn: IDs stay 100% cache-stable
    const out2 = structuredClone([
        ...messages,
        ...makeTurn(sessionId, 4, { userText: "Another turn", assistantText: "Done." }),
    ])
    prune(state, logger, config, out2)
    assert.equal(out2[1]!.info.id, out1[1]!.info.id)
    assert.equal(out2[2]!.info.id, out1[2]!.info.id)

    // Pass 3: reload peer-coordinator in a later uncompressed tail turn (after b1.compressMessageId = a_3)
    // -> keep b1's synthetic copy pinned in place so the warm cache prefix is NOT invalidated mid-stream
    const newerCoordContent = '<skill_content name="peer-coordinator">\nNewer coordinator rules.\n</skill_content>'
    const messagesWithReload = [
        ...messages,
        ...makeTurn(sessionId, 4, {
            userText: "Reload coordinator",
            assistantText: "Reloaded.",
            toolName: "skill",
            callID: "call_coord_2",
            toolInput: { name: "peer-coordinator" },
            toolOutput: newerCoordContent,
        }),
    ]
    const out3 = structuredClone(messagesWithReload)
    prune(state, logger, config, out3)
    assert.equal(out3[1]!.info.id, out1[1]!.info.id)
    assert.equal(out3[1]!.parts[0]!.text, peerCoordContent)
    assert.equal(out3[2]!.info.id, out1[2]!.info.id)
    assert.equal(out3[2]!.parts[0]!.text, peerWorkerContent)
    assert.ok(out3.some((m) => m.info.id === "a_4"))

    // Pass 3b: when a later dcp_compress absorbs u_4..a_4 into b2, deduplicate during the b2 rebuild:
    // b1 drops the older peer-coordinator and b2 emits only the newer peer-coordinator
    const b2Ids = ["u_4", "a_4"]
    for (const id of b2Ids) {
        state.prune.messages.byMessageId.set(id, {
            tokenCount: 100,
            allBlockIds: [2],
            activeBlockIds: [2],
        })
    }
    state.prune.messages.blocksById.set(2, {
        blockId: 2,
        runId: 2,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 200,
        summaryTokens: 40,
        durationMs: 10,
        mode: "range",
        topic: "Later coordinator reload",
        startId: "m0007",
        endId: "m0008",
        anchorMessageId: "u_4",
        compressMessageId: "a_5",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: b2Ids,
        directToolIds: [],
        effectiveMessageIds: b2Ids,
        effectiveToolIds: [],
        createdAt: 200,
        summary: "[Compressed conversation section] (b2 — Later coordinator reload)\nSummary body.\n\n<dcp-message-id>b2</dcp-message-id>",
    })
    state.prune.messages.activeBlockIds.add(2)
    state.prune.messages.activeByAnchorMessageId.set("u_4", 2)

    const out3b = structuredClone([
        ...messagesWithReload,
        ...makeTurn(sessionId, 5, { userText: "Post b2", assistantText: "Ok." }),
    ])
    prune(state, logger, config, out3b)
    const coordAfterB2 = out3b.filter((m) =>
        m.parts.some((p: any) =>
            String(p.text ?? p.state?.output ?? "").includes('name="peer-coordinator"'),
        ),
    )
    assert.equal(coordAfterB2.length, 1)
    assert.equal(coordAfterB2[0]!.parts[0]!.text, newerCoordContent)
    assert.ok(out3b.some((m) => m.parts[0]?.text === peerWorkerContent))

    // Clean up b2 before Pass 4 decompress check on b1
    for (const id of b2Ids) state.prune.messages.byMessageId.delete(id)
    state.prune.messages.blocksById.delete(2)
    state.prune.messages.activeBlockIds.delete(2)
    state.prune.messages.activeByAnchorMessageId.delete("u_4")

    // Pass 4: /dcp decompress b1 restores original turn and removes synthetic duplicates
    await handleDecompressCommand({
        client: { session: { promptAsync: async () => ({}) } },
        state,
        logger,
        sessionId,
        messages,
        args: ["b1"],
    })
    const out4 = structuredClone(messages)
    prune(state, logger, config, out4)
    assert.equal(out4.length, messages.length)
    assert.ok(!out4.some((m) => String(m.info.id).startsWith("msg_dcp_summary_")))
})

test("Contract 3: dcp_compress --blocks validates active blocks, consolidates contiguous runs, supports --dry-run and /dcp decompress, and surfaces [BLOCKS] hint", async () => {
    assert.deepEqual(
        parseDelegatedCompressArgs('--blocks b1-b3,b5 --keep "preserve decisions" --drop "noise" --dry-run', 2),
        {
            mode: "blocks",
            blockIds: [1, 2, 3, 5],
            keep: "preserve decisions",
            drop: "noise",
            dryRun: true,
        },
    )
    assert.deepEqual(parseDelegatedCompressArgs('--blocks 2-4 --keep "keep"', 2), {
        mode: "blocks",
        blockIds: [2, 3, 4],
        keep: "keep",
        dryRun: false,
    })
    assert.deepEqual(
        parseDelegatedCompressArgs('--blocks b1 --rows 1 --keep "k"', 2),
        {
            mode: "rows",
            rows: [1],
            blockIds: [1],
            keep: "k",
            dryRun: false,
        },
    )
    assert.throws(
        () => parseDelegatedCompressArgs('--rows 1 --older-than 2 --blocks b1 --keep "k"', 2),
        /Cannot combine --rows and --older-than/,
    )
    assert.throws(() => parseDelegatedCompressArgs('--blocks b0 --keep "k"', 2), /Invalid --blocks/)

    const sessionId = `ses_blocks_${Date.now()}_${++seq}`
    const config = buildPruneConfig()
    config.delegatedCompress.enabled = true
    config.delegatedCompress.permission = "allow"
    config.delegatedCompress.llmTopics = false
    config.delegatedCompress.model = "openai/gpt-4.1-mini"
    config.prune.enabled = true
    config.prune.permission = "allow"

    const logger = testLogger()
    const stateStore = new SessionStateStore()
    const hostPermissions = { global: { dcp_compress: "allow" as const, dcp_prune: "allow" as const }, agents: {} }

    // 10 turns: turns 1..8 compressed into 8 active blocks (b1..b8), turns 9..10 uncompressed
    const messages: any[] = []
    for (let t = 1; t <= 10; t++) {
        messages.push(
            ...makeTurn(sessionId, t, {
                userText: `Turn ${t} prompt`,
                assistantText: `Turn ${t} reply`,
                toolName: "read",
                toolOutput: "x".repeat(400),
                ...(t === 10 ? { inputTokens: 150000 } : {}),
            }),
        )
    }

    const sidePrompts: string[] = []
    let createdSeq = 0
    const client = {
        session: {
            async messages() {
                return { data: messages }
            },
            async get() {
                return { data: { id: sessionId, permission: [] } }
            },
            async create() {
                return { data: { id: `ephemeral_${++createdSeq}` } }
            },
            async prompt(req: any) {
                const text = req?.body?.parts?.[0]?.text ?? ""
                sidePrompts.push(text)
                return {
                    data: {
                        parts: [{ type: "text", text: `Consolidated summary (${sidePrompts.length}).` }],
                    },
                }
            },
            async delete() {
                return {}
            },
            async promptAsync() {
                return {}
            },
        },
    }

    const state = await checkSession(client, stateStore, logger, messages)
    assert.ok(state)
    for (let t = 1; t <= 8; t++) {
        const b = allocateBlockId(state)
        const uId = `u_${b}`
        const aId = `a_${b}`
        applyCompressionState(
            state,
            {
                topic: `Topic ${b}`,
                startId: `m${b * 2 - 1}`,
                endId: `m${b * 2}`,
                mode: "range",
                runId: b,
                compressMessageId: "a_10",
                summaryTokens: 2000,
            },
            {
                startReference: { kind: "message", rawIndex: (b - 1) * 2, messageId: uId },
                endReference: { kind: "message", rawIndex: (b - 1) * 2 + 1, messageId: aId },
                messageIds: [uId, aId],
                messageTokenById: new Map([
                    [uId, 300],
                    [aId, 2500],
                ]),
                toolIds: [`call_${b}`],
                requiredBlockIds: [],
            },
            uId,
            b,
            `[Compressed conversation section] (b${b} — Topic ${b})\nDetails for block ${b}.\n\n<dcp-message-id>b${b}</dcp-message-id>`,
            [],
        )
    }

    const toolCtx = {
        sessionID: sessionId,
        messageID: "a_10",
        agent: "build",
        directory: "/tmp",
        worktree: "/tmp",
        abort: new AbortController().signal,
        metadata() {},
        async ask() {},
    }

    const compressTool = createDelegatedCompressTool({
        client,
        stateStore,
        logger,
        config,
        hostPermissions,
    })

    // 1. Fails closed on missing/inactive block
    await assert.rejects(
        () => compressTool.execute({ args: '--blocks b1,b99 --keep "k"' }, toolCtx),
        /b99.*missing or not currently active/,
    )

    // 2. [BLOCKS] hint appears in dcp_opportunity snapshot & automatic nudge when >= 8 blocks or >= 15000 tokens
    const oppTool = createDcpOpportunityTool({
        client,
        stateStore,
        logger,
        config,
        hostPermissions,
    })
    const snapshot = await oppTool.execute({ args: "--local" }, toolCtx)
    assert.match(snapshot, /\[BLOCKS\] 8 active compressed blocks \(~16000 tokens\) — consolidate older blocks with dcp_compress\(\{ args: "--blocks b1-b6 --keep/)

    const nudgeMessages = structuredClone(messages)
    const nudged = await appendUnifiedDcpNudge({
        client,
        state,
        config,
        logger,
        host: hostPermissions,
        messages: nudgeMessages,
    })
    assert.equal(nudged, true)
    assert.match((nudgeMessages.at(-1)!.parts[1] as any).state.output, /\[BLOCKS\] 8 active compressed blocks/)

    // 3. --dry-run previews contiguous runs (b1-b3 and b5-b6 split around unselected b4) without mutating state
    const dryRunOut = await compressTool.execute(
        { args: '--blocks b1-b3,b5-b6 --keep "preserve architecture" --dry-run' },
        toolCtx,
    )
    assert.match(dryRunOut, /blocks b1-b3/)
    assert.match(dryRunOut, /blocks b5-b6/)
    assert.equal(sidePrompts.length, 0)
    assert.equal(state.prune.messages.activeBlockIds.size, 8)

    // 4. Execute consolidation on b1-b3,b5-b6 -> creates b9 (consuming 1,2,3) and b10 (consuming 5,6), leaving b4,b7,b8 intact
    const execOut = await compressTool.execute(
        { args: '--blocks b1-b3,b5-b6 --keep "preserve architecture"' },
        toolCtx,
    )
    assert.match(execOut, /blocks b1-b3 → b9, ~6000 → ~\d+ tokens/)
    assert.match(execOut, /blocks b5-b6 → b10, ~4000 → ~\d+ tokens/)
    assert.deepEqual([...state.prune.messages.activeBlockIds].sort((a, b) => a - b), [4, 7, 8, 9, 10])
    const b9 = state.prune.messages.blocksById.get(9)!
    const b10 = state.prune.messages.blocksById.get(10)!
    assert.deepEqual(b9.consumedBlockIds, [1, 2, 3])
    assert.equal(b9.anchorMessageId, "u_1")
    assert.deepEqual(b10.consumedBlockIds, [5, 6])
    assert.equal(b10.anchorMessageId, "u_5")

    // syncCompressionBlocks preserves consolidated state
    syncCompressionBlocks(state, logger, messages)
    assert.deepEqual([...state.prune.messages.activeBlockIds].sort((a, b) => a - b), [4, 7, 8, 9, 10])

    // /dcp decompress b9 restores b1, b2, b3 cleanly
    await handleDecompressCommand({
        client,
        state,
        logger,
        sessionId,
        messages,
        args: ["b9"],
    })
    assert.deepEqual([...state.prune.messages.activeBlockIds].sort((a, b) => a - b), [1, 2, 3, 4, 7, 8, 10])

    // 5. Low-ROI suppression & non-contiguous exampleSpec:
    // After decompression, active blocks are [1, 2, 3, 4, 7, 8, 10] (7 blocks); add b11 (~800 tok) and reduce summaryTokens to ~900 each (<10k total)
    for (const id of [1, 2, 3, 4, 7, 8, 10]) {
        state.prune.messages.blocksById.get(id)!.summaryTokens = 900
    }
    const lowRoiSnap = await oppTool.execute({ args: "--local" }, toolCtx)
    assert.doesNotMatch(lowRoiSnap, /\[BLOCKS\]/)

    // Raise summaryTokens so total >= 15000 with non-contiguous anchor-ordered active IDs [1, 2, 3, 4, 10, 7, 8] -> exampleSpec must skip missing b5,b6 and format as b1-b4,b10
    for (const id of [1, 2, 3, 4, 7, 8, 10]) {
        state.prune.messages.blocksById.get(id)!.summaryTokens = 2500
    }
    const nonContigSnap = await oppTool.execute({ args: "--local" }, toolCtx)
    assert.match(nonContigSnap, /\[BLOCKS\] 7 active compressed blocks \(~17500 tokens\) — consolidate older blocks with dcp_compress\(\{ args: "--blocks b1-b4,b10 --keep/)
})

test("Contract 3b: dcp_compress combines --blocks with --rows or --older-than atomically and unified nudge embeds --blocks inline", async () => {
    // 1. Parser contract for combined flags
    assert.deepEqual(
        parseDelegatedCompressArgs('--rows 1-2 --blocks b1-b4 --keep "preserve contracts" --drop "noise" --dry-run', 2),
        {
            mode: "rows",
            rows: [1, 2],
            blockIds: [1, 2, 3, 4],
            keep: "preserve contracts",
            drop: "noise",
            dryRun: true,
        },
    )
    assert.deepEqual(
        parseDelegatedCompressArgs('--older-than 1 --blocks b1-b4 --keep "preserve contracts"', 2),
        {
            mode: "older-than",
            olderThan: 1,
            blockIds: [1, 2, 3, 4],
            keep: "preserve contracts",
            dryRun: false,
        },
    )
    assert.throws(
        () => parseDelegatedCompressArgs('--rows 1 --older-than 2 --keep "k"', 2),
        /Cannot combine --rows and --older-than/,
    )
    assert.throws(
        () => parseDelegatedCompressArgs('--rows 1 --blocks b0 --keep "k"', 2),
        /Invalid --blocks/,
    )

    // 2. Fixture: turns 1..8 compressed into active blocks b1..b8 (~2000 tokens each),
    // turns 9..14 uncompressed (turns 9..12 compressible rows; turns 13..14 recent protected).
    const sessionId = `ses_combined_blocks_rows_${Date.now()}_${++seq}`
    const config = buildPruneConfig()
    config.delegatedCompress.enabled = true
    config.delegatedCompress.permission = "allow"
    config.delegatedCompress.llmTopics = false
    config.delegatedCompress.protectRecentTurns = 2
    config.delegatedCompress.model = "openai/gpt-4.1-mini"
    config.prune.enabled = true
    config.prune.permission = "allow"

    const logger = testLogger()
    const stateStore = new SessionStateStore()
    const hostPermissions = { global: { dcp_compress: "allow" as const, dcp_prune: "allow" as const }, agents: {} }

    const messages: any[] = []
    for (let t = 1; t <= 14; t++) {
        messages.push(
            ...makeTurn(sessionId, t, {
                userText: `Turn ${t} prompt about module_${t}`,
                assistantText: `Turn ${t} reply with details ${"d".repeat(600)}`,
                toolName: "read",
                toolInput: { filePath: `src/module_${t}.ts` },
                toolOutput: `content_${t} ` + "x".repeat(1200),
                ...(t === 14 ? { inputTokens: 150000 } : {}),
            }),
        )
    }

    const sidePrompts: string[] = []
    let createdSeq = 0
    const client = {
        session: {
            async messages() {
                return { data: messages }
            },
            async get() {
                return { data: { id: sessionId, permission: [] } }
            },
            async create() {
                return { data: { id: `ephemeral_comb_${++createdSeq}` } }
            },
            async prompt(req: any) {
                const text = req?.body?.parts?.[0]?.text ?? ""
                sidePrompts.push(text)
                return {
                    data: {
                        parts: [{ type: "text", text: `Combined summary (${sidePrompts.length}).` }],
                    },
                }
            },
            async delete() {
                return {}
            },
            async promptAsync() {
                return {}
            },
        },
    }

    const state = await checkSession(client, stateStore, logger, messages)
    assert.ok(state)
    for (let t = 1; t <= 8; t++) {
        const b = allocateBlockId(state)
        const uId = `u_${b}`
        const aId = `a_${b}`
        applyCompressionState(
            state,
            {
                topic: `Topic ${b}`,
                startId: `m${b * 2 - 1}`,
                endId: `m${b * 2}`,
                mode: "range",
                runId: b,
                compressMessageId: "a_14",
                summaryTokens: 2000,
            },
            {
                startReference: { kind: "message", rawIndex: (b - 1) * 2, messageId: uId },
                endReference: { kind: "message", rawIndex: (b - 1) * 2 + 1, messageId: aId },
                messageIds: [uId, aId],
                messageTokenById: new Map([
                    [uId, 300],
                    [aId, 2500],
                ]),
                toolIds: [`call_${b}`],
                requiredBlockIds: [],
            },
            uId,
            b,
            `[Compressed conversation section] (b${b} — Topic ${b})\nDetails for block ${b}.\n\n<dcp-message-id>b${b}</dcp-message-id>`,
            [],
        )
    }

    const toolCtx = {
        sessionID: sessionId,
        messageID: "a_14",
        agent: "build",
        directory: "/tmp",
        worktree: "/tmp",
        abort: new AbortController().signal,
        metadata() {},
        async ask() {},
    }

    const compressTool = createDelegatedCompressTool({
        client,
        stateStore,
        logger,
        config,
        hostPermissions,
    })
    const oppTool = createDcpOpportunityTool({
        client,
        stateStore,
        logger,
        config,
        hostPermissions,
    })

    // 3. Unified nudge & dcp_opportunity: when both compressible rows and [BLOCKS] apply,
    // --blocks <spec> is baked directly into the main dcp_compress guidance and no longer says "separate parallel".
    const snapshot = await oppTool.execute({ args: "--local" }, toolCtx)
    assert.match(snapshot, /dcp_compress --rows [^\n]+ --blocks b1-b6 --keep/)
    assert.match(
        snapshot,
        /\[BLOCKS\] 8 active compressed blocks \(~16000 tokens\) — consolidate older blocks with dcp_compress\(\{ args: "--blocks b1-b6 --keep \\"<decisions, contracts, files>\\"" \}\) \(include --blocks b1-b6 in the same dcp_compress call alongside --rows\)\./,
    )
    assert.doesNotMatch(snapshot, /separate parallel dcp_compress call/)
    assert.ok(state.delegatedCompressListing && state.delegatedCompressListing.rows.length >= 1)
    const firstRowNum = state.delegatedCompressListing!.rows[0]!.row

    // 4. Combined --rows + --blocks --dry-run previews both without side calls or state mutations
    const dryRunOut = await compressTool.execute(
        { args: `--rows ${firstRowNum} --blocks b1-b4 --keep "preserve architecture" --dry-run` },
        toolCtx,
    )
    assert.match(dryRunOut, /blocks b1-b4/)
    assert.match(dryRunOut, new RegExp(`row #${firstRowNum}`))
    assert.match(dryRunOut, /Total selected: 2 range\(s\)/)
    assert.equal(sidePrompts.length, 0)
    assert.equal(state.prune.messages.activeBlockIds.size, 8)

    // 5. Fail-closed atomicity: valid --rows + inactive/missing --blocks throws before side calls or committing rows
    await assert.rejects(
        () =>
            compressTool.execute(
                { args: `--rows ${firstRowNum} --blocks b1,b99 --keep "preserve"` },
                toolCtx,
            ),
        /b99.*missing or not currently active/,
    )
    assert.equal(sidePrompts.length, 0)
    assert.equal(state.prune.messages.activeBlockIds.size, 8)
    assert.ok(state.delegatedCompressListing)

    // 6. Fail-closed atomicity: stale --rows + valid --blocks throws before side calls or consolidating blocks
    const savedFp = { ...state.delegatedCompressListing!.rows[0]!.fingerprints }
    const firstMsgId = state.delegatedCompressListing!.rows[0]!.messageIds[0]!
    state.delegatedCompressListing!.rows[0]!.fingerprints[firstMsgId] = "stale_fingerprint"
    await assert.rejects(
        () =>
            compressTool.execute(
                { args: `--rows ${firstRowNum} --blocks b1-b4 --keep "preserve"` },
                toolCtx,
            ),
        /Topics listing is stale/,
    )
    assert.equal(sidePrompts.length, 0)
    assert.deepEqual(
        [...state.prune.messages.activeBlockIds].sort((a, b) => a - b),
        [1, 2, 3, 4, 5, 6, 7, 8],
    )
    state.delegatedCompressListing!.rows[0]!.fingerprints = savedFp

    // 7. Real combined commit: consolidates b1-b4 into b9 AND compresses row #1 into b10 in one call
    const execOut = await compressTool.execute(
        { args: `--rows ${firstRowNum} --blocks b1-b4 --keep "preserve architecture"` },
        toolCtx,
    )
    assert.match(execOut, /blocks b1-b4 → b9, ~8000 → ~\d+ tokens/)
    assert.match(execOut, new RegExp(`row #${firstRowNum} → b10, ~\\d+ → ~\\d+ tokens`))
    assert.match(execOut, /2 compressed/)
    assert.match(execOut, /Replacement block\(s\) \(b9, b10\)/)
    assert.deepEqual(
        [...state.prune.messages.activeBlockIds].sort((a, b) => a - b),
        [5, 6, 7, 8, 9, 10],
    )
    assert.deepEqual(state.prune.messages.blocksById.get(9)!.consumedBlockIds, [1, 2, 3, 4])
    assert.equal(state.prune.messages.blocksById.get(9)!.anchorMessageId, "u_1")
    assert.equal(state.prune.messages.blocksById.get(10)!.anchorMessageId, firstMsgId)
    assert.equal(state.delegatedCompressListing, undefined)
})

test("Contract 4: tool descriptions respect strict char budgets and filterContextToolsAndSkillsInPlugin hides disabled DCP tools", () => {
    const config = buildPruneConfig()
    config.prune.enabled = true
    config.delegatedCompress.enabled = true
    const deps = {
        client: {},
        stateStore: new SessionStateStore(),
        logger: testLogger(),
        config,
        hostPermissions: { global: {}, agents: {} },
    }
    const pruneTool = createAgentPruneTool(deps)
    const compressTool = createDelegatedCompressTool(deps)
    const oppTool = createDcpOpportunityTool(deps)

    assert.ok(
        pruneTool.description.length <= 800,
        `dcp_prune description (${pruneTool.description.length}) exceeds 800`,
    )
    assert.ok(
        compressTool.description.length <= 850,
        `dcp_compress description (${compressTool.description.length}) exceeds 850`,
    )
    assert.ok(
        oppTool.description.length <= 400,
        `dcp_opportunity description (${oppTool.description.length}) exceeds 400`,
    )

    // Subagent record-shaped tools: dcp_compress & dcp_opportunity denied while dcp_prune allowed
    const recordCtx = {
        agent: "runner",
        tools: {
            dcp_prune: { description: pruneTool.description, input: {} },
            dcp_compress: { description: compressTool.description, input: {} },
            dcp_opportunity: { description: oppTool.description, input: {} },
            read: { description: "Read", input: {} },
        },
    }
    const hostPermissions = {
        global: {},
        agents: {
            runner: {
                dcp_prune: "allow" as const,
                dcp_compress: "deny" as const,
                dcp_opportunity: "deny" as const,
            },
        },
        seenToolDefinitions: new Map(),
    }
    filterContextToolsAndSkillsInPlugin(recordCtx, hostPermissions)
    assert.deepEqual(Object.keys(recordCtx.tools), ["dcp_prune", "read"])

    // Array-shaped tools with explicit dcp_opportunity deny
    const arrayTools = [
        { name: "dcp_prune", description: pruneTool.description, parameters: {} },
        { name: "dcp_compress", description: compressTool.description, parameters: {} },
        { name: "dcp_opportunity", description: oppTool.description, parameters: {} },
        { name: "shell", description: "Shell", parameters: {} },
    ]
    filterContextToolsAndSkillsInPlugin(
        {
            agent: {
                name: "custom-agent",
                permission: {
                    dcp_prune: "allow",
                    dcp_compress: "deny",
                    dcp_opportunity: "deny",
                },
            },
            tools: arrayTools,
        },
        { global: {}, agents: {}, seenToolDefinitions: new Map() },
    )
    assert.deepEqual(
        arrayTools.map((t) => t.name),
        ["dcp_prune", "shell"],
    )
})
