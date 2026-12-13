import assert from "node:assert/strict"
import test from "node:test"
import { createSessionState } from "../lib/state"
import type { BlockArtifacts, CompressionBlock, SessionState, WithParts } from "../lib/state/types"
import { appendReminderToToolPart } from "../lib/messages/utils"
import { stubPatchContent } from "../lib/messages/tool-pruning"
import {
    ARTIFACTS_SECTION_HEADING,
    CONSTRAINTS_SECTION_HEADING,
    MAX_COMMANDS,
    MAX_CONSTRAINTS,
    MAX_CONSTRAINT_CHARS,
    MAX_INSPECTED_FILES,
    MAX_MODIFIED_FILES,
    MAX_SINGLE_CONSTRAINT_CHARS,
    MAX_SYMBOLS,
    canonicalizeArtifactPath,
    collectHumanUserMessagesInRange,
    extractAndVerifyConstraints,
    extractPatchFileOperations,
    extractRangeArtifacts,
    formatPromptArtifactManifest,
    isEmptyBlockArtifacts,
    mergeBlockArtifacts,
    renderArtifactsFooter,
    stripRenderedArtifactsFooter,
} from "../lib/compress/artifacts"

function makeUserMessage(
    id: string,
    text: string,
    options?: { created?: number; ignored?: boolean; synthetic?: boolean; partId?: string },
): WithParts {
    return {
        info: {
            id,
            sessionID: "ses_test",
            role: "user",
            time: { created: options?.created ?? 1000 },
            agent: "build",
            model: { providerID: "github-copilot", modelID: "claude-opus-5.5" },
        } as any,
        parts: [
            {
                id: options?.partId ?? `${id}_p0`,
                sessionID: "ses_test",
                messageID: id,
                type: "text",
                text,
                ...(options?.ignored ? { ignored: true } : {}),
                ...(options?.synthetic ? { synthetic: true } : {}),
            } as any,
        ],
    }
}

interface ToolPartSpec {
    callID: string
    tool: string
    status?: "completed" | "error" | "running" | "pending"
    input?: Record<string, unknown>
    output?: string
    error?: string
}

function makeAssistantMessage(
    id: string,
    options: { text?: string; tools?: ToolPartSpec[]; created?: number },
): WithParts {
    const parts: any[] = []
    if (options.text) {
        parts.push({
            id: `${id}_text`,
            sessionID: "ses_test",
            messageID: id,
            type: "text",
            text: options.text,
        })
    }
    for (const spec of options.tools ?? []) {
        const status = spec.status ?? "completed"
        parts.push({
            id: `${id}_tool_${spec.callID}`,
            sessionID: "ses_test",
            messageID: id,
            type: "tool",
            callID: spec.callID,
            tool: spec.tool,
            state: {
                status,
                input: spec.input ?? {},
                ...(spec.output !== undefined ? { output: spec.output } : {}),
                ...(spec.error !== undefined ? { error: spec.error } : {}),
            },
        })
    }
    return {
        info: {
            id,
            sessionID: "ses_test",
            role: "assistant",
            time: { created: options.created ?? 2000, completed: (options.created ?? 2000) + 100 },
            agent: "build",
            providerID: "github-copilot",
            modelID: "claude-opus-5.5",
        } as any,
        parts,
    }
}

function registerMessageRefs(state: SessionState, pairs: Array<[string, string]>): void {
    for (const [rawId, ref] of pairs) {
        state.messageIds.byRawId.set(rawId, ref)
        state.messageIds.byRef.set(ref, rawId)
    }
}

test("canonicalizeArtifactPath relativizes workspace paths cleanly and preserves out-of-workspace absolute paths", () => {
    assert.equal(canonicalizeArtifactPath("/repo/lib/foo.ts", "/repo"), "lib/foo.ts")
    assert.equal(canonicalizeArtifactPath("/repo/lib/foo.ts", "/repo/"), "lib/foo.ts")
    assert.equal(canonicalizeArtifactPath("./lib/foo.ts", "/repo/"), "lib/foo.ts")
    assert.equal(canonicalizeArtifactPath("lib\\state\\fork.ts", "/repo"), "lib/state/fork.ts")
    assert.equal(canonicalizeArtifactPath("/repo/lib/a/../foo.ts", "/repo"), "lib/foo.ts")
    assert.equal(canonicalizeArtifactPath("/etc/hosts", "/repo"), "/etc/hosts")
    assert.equal(canonicalizeArtifactPath("/repo-other/lib/foo.ts", "/repo"), "/repo-other/lib/foo.ts")
})

test("extractPatchFileOperations parses Add, Update, Delete, and Move headers from raw and stubbed patches", () => {
    const rawPatch = [
        "*** Begin Patch",
        "*** Add File: lib/new.ts",
        "+export const x = 1",
        "*** Update File: ./lib/old.ts",
        "*** Move to: lib/renamed.ts",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "*** Delete File: lib/dead.ts",
        "*** End Patch",
    ].join("\n")

    const expected = [
        { path: "lib/new.ts", op: "write" },
        { path: "./lib/old.ts", op: "edit" },
        { path: "lib/renamed.ts", op: "move" },
        { path: "lib/dead.ts", op: "delete" },
    ]
    assert.deepEqual(extractPatchFileOperations(rawPatch), expected)

    // Pre-stubbed patch (as produced by --tool-arguments) retains all headers
    const paddedPatch = `${rawPatch}\n${"x".repeat(300)}`
    const stubbed = stubPatchContent(paddedPatch) as string
    assert.match(stubbed, /\[pruned patch content: \d+ chars\]$/)
    assert.deepEqual(extractPatchFileOperations(stubbed), expected)
})

test("extractRangeArtifacts extracts v1+v2 file ops, inspections, symbols, and commands while skipping errored file ops and dcp_* tools", () => {
    const state = createSessionState()
    // Mark a command call as previously pruned in state to verify raw unpruned extraction ignores pruneSnapshot
    state.prune.tools.set("c_shell_1", 900)

    const bashMsg = makeAssistantMessage("a1", {
        text: "Updated lib/foo.ts and inspected lib/bar.ts via serena.",
        tools: [
            {
                callID: "c_dcp",
                tool: "dcp_prune",
                input: { path: "lib/ignored.ts" },
                output: "pruned",
            },
            {
                callID: "c_read_mod",
                tool: "read",
                input: { filePath: "/repo/lib/foo.ts" },
                output: "content",
            },
            {
                callID: "c_patch",
                tool: "apply_patch",
                input: {
                    patchText: [
                        "*** Begin Patch",
                        "*** Update File: ./lib/foo.ts",
                        "*** Add File: lib/created.ts",
                        "*** End Patch",
                    ].join("\n"),
                },
                output: "patched",
            },
            {
                callID: "c_edit_err",
                tool: "edit",
                status: "error",
                input: { filePath: "/repo/lib/failed-edit.ts" },
                error: "oldString not found",
            },
            {
                callID: "c_write",
                tool: "write",
                input: { path: "/etc/hosts", content: "127.0.0.1 localhost" },
                output: "ok",
            },
            {
                callID: "c_serena",
                tool: "mcp_serena_find_symbol",
                input: { relative_path: "./lib/bar.ts", name_path_pattern: "parseConfig" },
                output: "symbol",
            },
            {
                callID: "c_cbm",
                tool: "mcp_codebase-memory-mcp_get_code_snippet",
                input: { qualified_name: "lib.state.loadPruneMessagesState" },
                output: "snippet",
            },
            {
                callID: "c_shell_1",
                tool: "shell",
                status: "error",
                input: { command: "npm test\n# trailing comment" },
                error: "AssertionError: expected 1 to equal 2",
            },
            {
                callID: "c_bash_2",
                tool: "bash",
                status: "completed",
                input: { command: "npm   test" },
                output: "compiling...\n619 passed, 0 failed\n",
            },
        ],
    })

    // Append a DCP reminder onto the completed bash output to verify reminder stripping
    appendReminderToToolPart(
        bashMsg.parts[bashMsg.parts.length - 1] as any,
        `<dcp-runtime-reminder session="ses_test">\nDCP context opportunity (prompt: 120000 tokens; session: ses_test):\n- prune\nAutonomous execution is allowed.\n</dcp-runtime-reminder>`,
    )

    const artifacts = extractRangeArtifacts([bashMsg], state, [], {
        workingDirectory: "/repo/",
    })

    assert.deepEqual(artifacts.modifiedFiles, [
        { path: "lib/foo.ts", ops: ["edit"], count: 1 },
        { path: "lib/created.ts", ops: ["write"], count: 1 },
        { path: "/etc/hosts", ops: ["write"], count: 1 },
    ])
    // /repo/lib/foo.ts and ./lib/foo.ts canonicalized identically and excluded from inspectedFiles
    assert.deepEqual(artifacts.inspectedFiles, ["lib/bar.ts"])
    assert.deepEqual(artifacts.symbols, ["parseConfig", "lib.state.loadPruneMessagesState"])
    assert.deepEqual(artifacts.commands, [
        {
            command: "npm test",
            lastStatus: "ok",
            summaryLine: "619 passed, 0 failed",
            failCount: 1,
            runCount: 2,
        },
    ])
    assert.deepEqual(artifacts.constraints, [])
})

test("extractRangeArtifacts enforces noise caps and ranks prose/symbol-mentioned inspected files ahead of unmentioned reads", () => {
    const state = createSessionState()

    // 35 modified files, then re-touch file 01 at the end so its recency advances and it survives cap 30
    const modTools: ToolPartSpec[] = []
    for (let i = 1; i <= 35; i++) {
        const idx = String(i).padStart(2, "0")
        modTools.push({
            callID: `mod_${idx}`,
            tool: "edit",
            input: { filePath: `/repo/src/mod_${idx}.ts` },
            output: "ok",
        })
    }
    modTools.push({
        callID: "mod_01_again",
        tool: "write",
        input: { filePath: "/repo/src/mod_01.ts" },
        output: "ok",
    })

    // 15 inspected files: 12 plain reads (some read 3x), plus 1 prose-mentioned file (1x) and 2 symbol-tool files (1x)
    const inspectTools: ToolPartSpec[] = []
    for (let i = 1; i <= 12; i++) {
        const idx = String(i).padStart(2, "0")
        const repeats = i <= 3 ? 3 : 1
        for (let r = 0; r < repeats; r++) {
            inspectTools.push({
                callID: `read_${idx}_${r}`,
                tool: "read",
                input: { filePath: `/repo/src/plain_${idx}.ts` },
                output: "ok",
            })
        }
    }
    inspectTools.push({
        callID: "read_prose",
        tool: "read",
        input: { filePath: "/repo/src/mentioned_in_prose.ts" },
        output: "ok",
    })
    inspectTools.push({
        callID: "sym_1",
        tool: "serena_find_symbol",
        input: { relative_path: "src/symbol_target_1.ts", name_path: "Symbol01" },
        output: "ok",
    })
    inspectTools.push({
        callID: "sym_2",
        tool: "serena_find_referencing_symbols",
        input: { relative_path: "src/symbol_target_2.ts", name_path: "Symbol02" },
        output: "ok",
    })

    // Add 18 more unique symbols (total 20)
    for (let i = 3; i <= 20; i++) {
        inspectTools.push({
            callID: `sym_${i}`,
            tool: "serena_find_symbol",
            input: { name_path: `Symbol${String(i).padStart(2, "0")}` },
            output: "ok",
        })
    }

    // 7 distinct commands, including a completed tool whose output tail reports non-zero exit code
    const cmdTools: ToolPartSpec[] = []
    for (let i = 1; i <= 7; i++) {
        cmdTools.push({
            callID: `cmd_${i}`,
            tool: "bash",
            status: "completed",
            input: { command: `run-step-${i}` },
            output:
                i === 7
                    ? "step 7 output\nCommand exited with code 2"
                    : `step ${i} ok\n${i} passed, 0 failed`,
        })
    }

    const msg = makeAssistantMessage("a_caps", {
        text: "Key root cause was found in mentioned_in_prose.ts.",
        tools: [...modTools, ...inspectTools, ...cmdTools],
    })

    const artifacts = extractRangeArtifacts([msg], state, [], { workingDirectory: "/repo" })

    assert.equal(artifacts.modifiedFiles.length, MAX_MODIFIED_FILES)
    // mod_01 was re-touched last so it stays at the tail with merged ops + count 2; mod_02..mod_06 evicted
    assert.deepEqual(artifacts.modifiedFiles[artifacts.modifiedFiles.length - 1], {
        path: "src/mod_01.ts",
        ops: ["edit", "write"],
        count: 2,
    })
    assert.equal(
        artifacts.modifiedFiles.some((f) => f.path === "src/mod_02.ts"),
        false,
    )
    assert.equal(artifacts.modifiedFiles[0]?.path, "src/mod_07.ts")

    assert.equal(artifacts.inspectedFiles.length, MAX_INSPECTED_FILES)
    // Top 3 must be the prose-mentioned and symbol-tool files, ahead of the 3x plain reads
    const topThree = new Set(artifacts.inspectedFiles.slice(0, 3))
    assert.deepEqual(
        topThree,
        new Set(["src/mentioned_in_prose.ts", "src/symbol_target_1.ts", "src/symbol_target_2.ts"]),
    )
    // Next 3 must be the 3x plain reads (plain_01..plain_03)
    const nextThree = new Set(artifacts.inspectedFiles.slice(3, 6))
    assert.deepEqual(nextThree, new Set(["src/plain_01.ts", "src/plain_02.ts", "src/plain_03.ts"]))

    assert.equal(artifacts.symbols.length, MAX_SYMBOLS)
    assert.equal(artifacts.symbols[0], "Symbol01")
    assert.equal(artifacts.symbols[14], "Symbol15")

    assert.equal(artifacts.commands.length, MAX_COMMANDS)
    assert.deepEqual(
        artifacts.commands.map((c) => c.command),
        ["run-step-3", "run-step-4", "run-step-5", "run-step-6", "run-step-7"],
    )
    assert.deepEqual(artifacts.commands[4], {
        command: "run-step-7",
        lastStatus: "error",
        summaryLine: "Command exited with code 2",
        failCount: 1,
        runCount: 1,
    })
})

test("collectHumanUserMessagesInRange excludes peer envelopes, synthetic summaries, ignored and compacted user messages", () => {
    const state = createSessionState()
    state.lastCompaction = 500

    const compactedHuman = makeUserMessage("u_old", "Old pre-compaction constraint text", {
        created: 400,
    })
    const realHuman = makeUserMessage(
        "u_real",
        "Keep backward compatibility with v1 JSON and never touch lib/protected-patterns.ts.",
        { created: 1000 },
    )
    const peerFromEnvelope = makeUserMessage(
        "u_peer_from",
        "[Peer message from agy:1]\nDo not pin this peer directive as human",
        { created: 1100 },
    )
    const peerPairEnvelope = makeUserMessage(
        "u_peer_pair",
        "[Peer message · pair p1 · agy:1]\nDo not pin this dedicated pair directive",
        { created: 1200 },
    )
    const ignoredMsg = makeUserMessage("u_ignored", "Ignored DCP notification text here", {
        created: 1300,
        ignored: true,
    })
    const syntheticSummary = makeUserMessage(
        "msg_dcp_summary_abc123",
        "Compressed summary should never be treated as human input",
        { created: 1400 },
    )
    const syntheticInjected = makeUserMessage(
        "u_synth",
        "Injected synthetic checkpoint instruction for agent",
        { created: 1500, synthetic: true },
    )

    registerMessageRefs(state, [
        ["u_old", "m0001"],
        ["u_real", "m0002"],
        ["u_peer_from", "m0003"],
        ["u_peer_pair", "m0004"],
        ["u_ignored", "m0005"],
        ["msg_dcp_summary_abc123", "m0006"],
        ["u_synth", "m0007"],
    ])

    const collected = collectHumanUserMessagesInRange(
        [
            compactedHuman,
            realHuman,
            peerFromEnvelope,
            peerPairEnvelope,
            ignoredMsg,
            syntheticSummary,
            syntheticInjected,
        ],
        state,
    )

    assert.deepEqual([...collected.keys()], ["m0002"])
    assert.equal(collected.get("m0002")?.messageId, "u_real")

    // Verify that LLM citations to excluded refs are rejected while the real human ref succeeds
    const verified = extractAndVerifyConstraints(
        [
            [
                "### Pinned Human Constraints",
                '- [m0002] "Keep backward compatibility with v1 JSON"',
                '- [m0003] "Do not pin this peer directive as human"',
                '- [m0004] "Do not pin this dedicated pair directive"',
                '- [m0005] "Ignored DCP notification text here"',
                '- [m0006] "Compressed summary should never be treated as human input"',
                '- [m0007] "Injected synthetic checkpoint instruction for agent"',
                '- [m9999] "Keep backward compatibility with v1 JSON"',
                '- [m0002] "Do not break old JSON formats"', // hallucinated paraphrase
                '- [m0002] "keep v1"', // too short (<12 chars)
                '- [m0002] "Keep --keep hint that was never said by human"',
            ].join("\n"),
        ],
        collected,
    )

    assert.deepEqual(verified, [
        {
            messageRef: "m0002",
            messageId: "u_real",
            text: "Keep backward compatibility with v1 JSON",
        },
    ])
})

test("extractAndVerifyConstraints truncates >180-char quotes and evicts oldest-first on 8-item and 800-char caps", () => {
    const state = createSessionState()

    // 1. Single quote > 180 chars is word-boundary truncated with "..."
    const longDirective =
        "Ensure every persisted session state record retains strict backward compatibility with legacy v1 schema fields without dropping active compression blocks or mutating outbound prompt prefixes across restarts and forks"
    const longMsg = makeUserMessage("u_long", longDirective, { created: 1000 })
    registerMessageRefs(state, [["u_long", "m0001"]])
    const longMap = collectHumanUserMessagesInRange([longMsg], state)
    const longVerified = extractAndVerifyConstraints(
        [`### Pinned Human Constraints\n- [m0001] "${longDirective}"`],
        longMap,
    )
    assert.equal(longVerified.length, 1)
    assert.ok(longVerified[0]!.text.length <= MAX_SINGLE_CONSTRAINT_CHARS)
    assert.ok(longVerified[0]!.text.endsWith("..."))

    // 2. 10 short constraints -> oldest 2 evicted, newest 8 kept in chronological order
    const tenMsgs: WithParts[] = []
    const tenRefs: Array<[string, string]> = []
    const tenBullets: string[] = ["### Pinned Human Constraints"]
    for (let i = 1; i <= 10; i++) {
        const ref = `m${String(i).padStart(4, "0")}`
        const text = `Standing directive number ${String(i).padStart(2, "0")} must stay`
        tenMsgs.push(makeUserMessage(`u_${i}`, text, { created: 1000 + i }))
        tenRefs.push([`u_${i}`, ref])
        tenBullets.push(`- [${ref}] "${text}"`)
    }
    const stateTen = createSessionState()
    registerMessageRefs(stateTen, tenRefs)
    const verifiedTen = extractAndVerifyConstraints(
        [tenBullets.join("\n")],
        collectHumanUserMessagesInRange(tenMsgs, stateTen),
    )
    assert.equal(verifiedTen.length, MAX_CONSTRAINTS)
    assert.deepEqual(
        verifiedTen.map((c) => c.messageRef),
        ["m0003", "m0004", "m0005", "m0006", "m0007", "m0008", "m0009", "m0010"],
    )

    // 3. 6 constraints of 160 chars each (960 > 800) -> oldest evicted, newest 5 kept (800 chars exact) in chronological order
    const sixMsgs: WithParts[] = []
    const sixRefs: Array<[string, string]> = []
    const sixBullets: string[] = ["### Pinned Human Constraints"]
    for (let i = 1; i <= 6; i++) {
        const ref = `m${String(i).padStart(4, "0")}`
        const prefix = `Directive ${i} `
        const text = `${prefix}${"a".repeat(160 - prefix.length)}`
        sixMsgs.push(makeUserMessage(`u_big_${i}`, text, { created: 2000 + i }))
        sixRefs.push([`u_big_${i}`, ref])
        sixBullets.push(`- [${ref}] ${text}`) // also exercises unquoted bullet parsing
    }
    const stateSix = createSessionState()
    registerMessageRefs(stateSix, sixRefs)
    const verifiedSix = extractAndVerifyConstraints(
        [sixBullets.join("\n")],
        collectHumanUserMessagesInRange(sixMsgs, stateSix),
    )
    assert.equal(verifiedSix.length, 5)
    assert.deepEqual(
        verifiedSix.map((c) => c.messageRef),
        ["m0002", "m0003", "m0004", "m0005", "m0006"],
    )
    const totalChars = verifiedSix.reduce((sum, c) => sum + c.text.length, 0)
    assert.equal(totalChars, MAX_CONSTRAINT_CHARS)
})

test("mergeBlockArtifacts upgrades inspected->modified, supersedes commands, and applies conservative --drop filtering", () => {
    const b1: BlockArtifacts = {
        modifiedFiles: [{ path: "lib/a.ts", ops: ["edit"], count: 1 }],
        inspectedFiles: ["lib/b.ts", "lib/c.ts"],
        symbols: ["fnA"],
        commands: [
            {
                command: "npm test",
                lastStatus: "error",
                summaryLine: "2 failed",
                failCount: 2,
                runCount: 2,
            },
        ],
        constraints: [
            {
                messageRef: "m0001",
                messageId: "u1",
                text: "Keep backward compatibility with v1 JSON",
            },
            {
                messageRef: "m0005",
                messageId: "u5",
                text: "Never add new runtime dependencies",
            },
            {
                messageRef: "m0009",
                messageId: "u9",
                text: "Preserve prompt cache prefix stability",
            },
        ],
    }
    const b2: BlockArtifacts = {
        modifiedFiles: [
            { path: "lib/b.ts", ops: ["write"], count: 1 },
            { path: "lib/a.ts", ops: ["patch"], count: 2 },
        ],
        inspectedFiles: ["lib/c.ts", "lib/d.ts"],
        symbols: ["fnA", "fnB"],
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
            // Duplicate of m0001 should dedupe cleanly
            {
                messageRef: "m0001",
                text: "Keep backward compatibility with v1 JSON",
            },
        ],
    }

    // Short generic --drop must NOT drop any pinned constraint
    const keptAll = mergeBlockArtifacts([b1, b2], { drop: "verbose logs" })
    assert.deepEqual(keptAll.modifiedFiles, [
        { path: "lib/b.ts", ops: ["write"], count: 1 },
        { path: "lib/a.ts", ops: ["edit", "patch"], count: 3 },
    ])
    assert.deepEqual(keptAll.inspectedFiles, ["lib/c.ts", "lib/d.ts"])
    assert.deepEqual(keptAll.symbols, ["fnA", "fnB"])
    assert.deepEqual(keptAll.commands, [
        {
            command: "npm test",
            lastStatus: "ok",
            summaryLine: "619 passed, 0 failed",
            failCount: 2,
            runCount: 3,
        },
    ])
    assert.equal(keptAll.constraints.length, 3)

    // Explicit ref m0001 + >=16-char split clause drops m0001 and m0005 while keeping m0009
    const dropped = mergeBlockArtifacts([b1, b2], {
        drop: 'm0001; "Never add new runtime dependencies" | short',
    })
    assert.deepEqual(dropped.constraints, [
        {
            messageRef: "m0009",
            messageId: "u9",
            text: "Preserve prompt cache prefix stability",
        },
    ])
})

test("extractRangeArtifacts merges absorbed typed blocks in chronological order without re-extracting absorbed raw messages", () => {
    const state = createSessionState()
    const absorbedMsg = makeAssistantMessage("a_in_b1", {
        tools: [
            {
                callID: "c_old_read",
                tool: "read",
                input: { filePath: "/repo/lib/should_not_reextract.ts" },
                output: "x",
            },
        ],
    })
    const laterMsg = makeAssistantMessage("a_after_b1", {
        tools: [
            {
                callID: "c_upgrade",
                tool: "edit",
                input: { filePath: "/repo/lib/from_b1.ts" },
                output: "ok",
            },
        ],
    })

    const b1: CompressionBlock = {
        blockId: 1,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 1000,
        summaryTokens: 100,
        durationMs: 100,
        topic: "Block 1",
        startId: "m0001",
        endId: "m0001",
        anchorMessageId: "a_in_b1",
        compressMessageId: "c1",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: ["a_in_b1"],
        directToolIds: ["c_old_read"],
        effectiveMessageIds: ["a_in_b1"],
        effectiveToolIds: ["c_old_read"],
        createdAt: 1000,
        summary: "Summary 1",
        artifacts: {
            modifiedFiles: [],
            inspectedFiles: ["lib/from_b1.ts"],
            symbols: ["initB1"],
            commands: [],
            constraints: [
                { messageRef: "m0001", text: "Keep backward compatibility with v1 JSON" },
            ],
        },
    }

    const merged = extractRangeArtifacts([absorbedMsg, laterMsg], state, [b1], {
        workingDirectory: "/repo",
    })
    assert.deepEqual(merged.modifiedFiles, [{ path: "lib/from_b1.ts", ops: ["edit"], count: 1 }])
    assert.deepEqual(merged.inspectedFiles, [])
    assert.deepEqual(merged.symbols, ["initB1"])
    assert.deepEqual(merged.constraints, [
        { messageRef: "m0001", text: "Keep backward compatibility with v1 JSON" },
    ])
})

test("stripRenderedArtifactsFooter removes canonical and LLM-echoed sections without disturbing narrative headings or fenced examples", () => {
    const midSummary = [
        "## Decisions",
        "- Adopted deterministic artifact extraction.",
        "",
        CONSTRAINTS_SECTION_HEADING,
        '- [m0001] "Keep backward compatibility with v1 JSON"',
        "",
        ARTIFACTS_SECTION_HEADING,
        "- Modified: `lib/a.ts` (edit x1)",
        "```bash",
        "# comment inside code block should stay skipped",
        "```",
        "",
        "### Open Items",
        "- Wire Task 3.",
        "",
        "```md",
        "### Artifact Trail",
        "- Example inside narrative code fence must remain intact",
        "```",
    ].join("\n")

    assert.equal(
        stripRenderedArtifactsFooter(midSummary),
        [
            "## Decisions",
            "- Adopted deterministic artifact extraction.",
            "",
            "### Open Items",
            "- Wire Task 3.",
            "",
            "```md",
            "### Artifact Trail",
            "- Example inside narrative code fence must remain intact",
            "```",
        ].join("\n"),
    )

    const trailingOnly = [
        "Pure narrative prose.",
        "",
        ARTIFACTS_SECTION_HEADING,
        "- Inspected: `lib/b.ts`",
    ].join("\n")
    assert.equal(stripRenderedArtifactsFooter(trailingOnly), "Pure narrative prose.")

    const noFooter = "## Summary\nNothing to strip."
    assert.equal(stripRenderedArtifactsFooter(noFooter), noFooter)
})

test("renderArtifactsFooter and formatPromptArtifactManifest omit empty categories and return empty string for empty artifacts", () => {
    const empty: BlockArtifacts = {
        modifiedFiles: [],
        inspectedFiles: [],
        symbols: [],
        commands: [],
        constraints: [],
    }
    assert.equal(isEmptyBlockArtifacts(undefined), true)
    assert.equal(isEmptyBlockArtifacts(empty), true)
    assert.equal(renderArtifactsFooter(empty), "")
    assert.equal(formatPromptArtifactManifest(empty), "")

    const constraintsOnly: BlockArtifacts = {
        ...empty,
        constraints: [{ messageRef: "m0001", text: "Do not touch lib/protected-patterns.ts" }],
    }
    assert.equal(
        renderArtifactsFooter(constraintsOnly),
        `${CONSTRAINTS_SECTION_HEADING}\n- [m0001] "Do not touch lib/protected-patterns.ts"`,
    )

    const full: BlockArtifacts = {
        modifiedFiles: [{ path: "lib/a.ts", ops: ["write", "edit"], count: 2 }],
        inspectedFiles: ["lib/b.ts"],
        symbols: ["parseInput"],
        commands: [
            {
                command: "npm run typecheck",
                lastStatus: "ok",
                summaryLine: "0 errors",
                failCount: 0,
                runCount: 2,
            },
        ],
        constraints: [{ messageRef: "m0001", text: "Keep backward compatibility with v1 JSON" }],
    }
    const footer = renderArtifactsFooter(full)
    assert.equal(
        footer,
        [
            CONSTRAINTS_SECTION_HEADING,
            '- [m0001] "Keep backward compatibility with v1 JSON"',
            "",
            ARTIFACTS_SECTION_HEADING,
            "- Modified: `lib/a.ts` (write+edit x2)",
            "- Inspected: `lib/b.ts`",
            "- Symbols: `parseInput`",
            "- Commands:",
            "  - `npm run typecheck` — ok (2 runs; 0 errors)",
        ].join("\n"),
    )

    const manifest = formatPromptArtifactManifest(full)
    assert.equal(
        manifest,
        [
            "Modified (1): lib/a.ts (write+edit x2)",
            "Inspected (1): lib/b.ts",
            "Symbols (1): parseInput",
            "Commands (1): npm run typecheck [ok, 2 runs: 0 errors]",
            'Pinned constraints (1): [m0001] "Keep backward compatibility with v1 JSON"',
        ].join("\n"),
    )
})

test("collectHumanUserMessagesInRange rejects <subagent> and non-synthetic <skill_content> user envelopes", () => {
    const state = createSessionState()
    const humanMsg = makeUserMessage("u_human", "Never break existing v1 JSON persistence files", {
        created: 1000,
    })
    const subagentMsg = makeUserMessage(
        "u_subagent",
        '<subagent id="child_1">Always use strict validation mode inside child runner</subagent>',
        { created: 1100 },
    )
    const skillMsg = makeUserMessage(
        "u_skill",
        '<skill_content name="dcp-pruning">Do not prune protected skill outputs</skill_content>',
        { created: 1200 },
    )
    registerMessageRefs(state, [
        ["u_human", "m0001"],
        ["u_subagent", "m0002"],
        ["u_skill", "m0003"],
    ])

    const collected = collectHumanUserMessagesInRange([humanMsg, subagentMsg, skillMsg], state)
    assert.deepEqual([...collected.keys()], ["m0001"])

    const verified = extractAndVerifyConstraints(
        [
            [
                "### Pinned Human Constraints",
                '- [m0001] "Never break existing v1 JSON persistence files"',
                '- [m0002] "Always use strict validation mode inside child runner"',
                '- [m0003] "Do not prune protected skill outputs"',
            ].join("\n"),
        ],
        collected,
    )
    assert.deepEqual(verified, [
        {
            messageRef: "m0001",
            messageId: "u_human",
            text: "Never break existing v1 JSON persistence files",
        },
    ])
})

test("extractRangeArtifacts supports unprefixed codebase-memory-mcp_*, skips pending/running file & inspection ops, and anchors non-zero exit detection", () => {
    const state = createSessionState()
    const msg = makeAssistantMessage("a_edge", {
        tools: [
            {
                callID: "c_unprefixed_cbm",
                tool: "codebase-memory-mcp_get_code_snippet",
                input: { path: "/repo/lib/graph.ts", qualified_name: "lib.graph.resolveNode" },
                output: "fn",
            },
            {
                callID: "c_prefixed_cbm",
                tool: "mcp_codebase-memory-mcp_trace_path",
                input: { function_name: "traceCallers" },
                output: "path",
            },
            {
                callID: "c_pending_write",
                tool: "write",
                status: "pending",
                input: { filePath: "/repo/lib/pending.ts" },
            },
            {
                callID: "c_running_edit",
                tool: "edit",
                status: "running",
                input: { filePath: "/repo/lib/running.ts" },
            },
            {
                callID: "c_running_patch",
                tool: "apply_patch",
                status: "running",
                input: { patchText: "*** Update File: lib/running_patch.ts" },
            },
            {
                callID: "c_pending_read",
                tool: "read",
                status: "pending",
                input: { filePath: "/repo/lib/pending_read.ts" },
            },
            {
                callID: "c_running_serena",
                tool: "serena_find_symbol",
                status: "running",
                input: { relative_path: "lib/running_serena.ts", name_path: "UnfinishedSym" },
            },
            {
                callID: "c_pass_with_exit_text",
                tool: "bash",
                status: "completed",
                input: { command: "npm test -- test/cli.test.ts" },
                output: "✔ returns exit code 1 on invalid args\n1 passed, 0 failed\n",
            },
            {
                callID: "c_real_nonzero_exit",
                tool: "bash",
                status: "completed",
                input: { command: "npm run lint" },
                output: "linting src...\nProcess exited with code 1\n",
            },
        ],
    })

    const artifacts = extractRangeArtifacts([msg], state, [], { workingDirectory: "/repo" })
    assert.deepEqual(artifacts.modifiedFiles, [])
    assert.deepEqual(artifacts.inspectedFiles, ["lib/graph.ts"])
    assert.deepEqual(artifacts.symbols, ["lib.graph.resolveNode", "traceCallers"])
    assert.deepEqual(artifacts.commands, [
        {
            command: "npm test -- test/cli.test.ts",
            lastStatus: "ok",
            summaryLine: "1 passed, 0 failed",
            failCount: 0,
            runCount: 1,
        },
        {
            command: "npm run lint",
            lastStatus: "error",
            summaryLine: "Process exited with code 1",
            failCount: 1,
            runCount: 1,
        },
    ])
})
