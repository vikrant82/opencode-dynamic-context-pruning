import "./prune-env"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import test from "node:test"
import { parse as parseJsonc } from "jsonc-parser/lib/esm/main.js"
import { register } from "node:module"
import { createAgentPruneTool } from "../lib/agent-prune"
import { handlePruneCommand, handleUnpruneCommand } from "../lib/commands/prune"
import { createChatMessageTransformHandler, createToolExecuteAfterHandler } from "../lib/hooks"
import {
    prune,
    PRUNED_QUESTION_INPUT_REPLACEMENT,
    PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
    PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "../lib/messages/prune"
import {
    estimateToolPruneDelta,
    formatPrunedFileContentArg,
    formatPrunedPeerMessageArg,
    stubPatchContent,
} from "../lib/messages/tool-pruning"
import {
    checkSession,
    createSessionState,
    ensureSessionInitialized,
    SessionStateStore,
    type WithParts,
} from "../lib/state"
import { saveSessionState } from "../lib/state/persistence"
import { countTokens, getTokenCalibrationScale } from "../lib/token-utils"
import { appendUnifiedDcpNudge } from "../lib/unified-nudge"
import { addTool, buildPruneConfig, buildState, fakeClient, testLogger } from "./prune-helpers"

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

const { DEFAULT_SUBAGENT_PRUNE_CONFIG, resolveSubagentPruneConfig } = await import("../lib/config")

const repoRoot = join(import.meta.dirname, "..")
let seq = 0

test("Contract 1: subagent nudge age defaults to 2 across config, schema, and jsonc while preserving primary default 1 and explicit overrides", async () => {
    assert.equal(DEFAULT_SUBAGENT_PRUNE_CONFIG.nudge.olderThan, 2)

    const baseCfg = buildPruneConfig()
    assert.equal(baseCfg.prune.nudge.olderThan, 1)
    assert.equal(resolveSubagentPruneConfig(baseCfg, "runner").nudge.olderThan, 2)
    assert.equal(resolveSubagentPruneConfig(baseCfg, "small-context-worker").nudge.olderThan, 2)

    // Explicit user-provided subagent ages (1 and 3) override the default 2
    const explicitOne = buildPruneConfig()
    explicitOne.prune.subagent = {
        contextBudget: 300000,
        agentContextBudgets: {},
        nudge: {
            enabled: true,
            thresholdRatio: 0.9,
            minSavingsRatio: 0.2,
            growthRatio: 0.15,
            olderThan: 1,
            tools: ["*"],
        },
    }
    assert.equal(resolveSubagentPruneConfig(explicitOne, "runner").nudge.olderThan, 1)

    const explicitThree = buildPruneConfig()
    explicitThree.prune.subagent = {
        contextBudget: 300000,
        agentContextBudgets: {},
        nudge: {
            enabled: true,
            thresholdRatio: 0.9,
            minSavingsRatio: 0.2,
            growthRatio: 0.15,
            olderThan: 3,
            tools: ["*"],
        },
    }
    assert.equal(resolveSubagentPruneConfig(explicitThree, "runner").nudge.olderThan, 3)

    const schema = JSON.parse(readFileSync(join(repoRoot, "dcp.schema.json"), "utf8"))
    assert.equal(
        schema.properties.prune.properties.subagent.properties.nudge.properties.olderThan.default,
        2,
    )
    assert.equal(schema.properties.prune.properties.nudge.properties.olderThan.default, 1)

    const dcpBase = parseJsonc(
        readFileSync(join(repoRoot, "config/dcp.base.jsonc"), "utf8"),
    )
    assert.equal(dcpBase.prune.subagent.nudge.olderThan, 2)
    assert.equal(dcpBase.prune.nudge.olderThan, 1)
    assert.equal(dcpBase.commands.protectedTools, undefined)

    const dcpWork = parseJsonc(
        readFileSync(join(repoRoot, "config/dcp.work.jsonc"), "utf8"),
    )
    assert.equal(dcpWork.prune.subagent.nudge.olderThan, 2)
    assert.equal(dcpWork.prune.nudge.olderThan, 1)
})

test("Contract 1: default subagent nudge age 2 protects triggering tool output on next-call dcp_prune and keeps nudge analysis and exampleArgs consistent", async () => {
    const sessionID = `ses_r5_sub_age2_${process.pid}_${++seq}`
    const config = buildPruneConfig()
    config.prune.enabled = true
    config.prune.permission = "allow"
    config.prune.subagent = {
        contextBudget: 100000,
        agentContextBudgets: { "small-context-worker": 100000 },
        nudge: {
            ...DEFAULT_SUBAGENT_PRUNE_CONFIG.nudge,
            tools: [...DEFAULT_SUBAGENT_PRUNE_CONFIG.nudge.tools],
        },
    }

    const step1ShellOut = "step1_noisy_log ".repeat(14000)
    const step1PatchText = "*** Update File: src/mod.ts\n@@\n+" + "added_line ".repeat(600)
    const step1PatchOut = "patch_applied ".repeat(2000)
    const step2ShellOut = "step2_intermediate_log ".repeat(4000)
    const step3TriggerOut = "CRITICAL_JUST_DELIVERED_TRIGGER_OUTPUT_DO_NOT_PRUNE"

    const currentMessages: WithParts[] = [
        {
            info: {
                id: "u1",
                sessionID,
                role: "user",
                agent: "small-context-worker",
                time: { created: 10 },
            },
            parts: [{ type: "text", id: "p_u1", text: "Run checks and inspect result" }],
        } as any,
        {
            info: {
                id: "a_step1",
                sessionID,
                role: "assistant",
                agent: "small-context-worker",
                providerID: "openai",
                modelID: "gpt-5",
                time: { created: 20, completed: 25 },
            },
            parts: [
                { type: "step-start" },
                { type: "reasoning", id: "r_step1", text: "step1 reasoning ".repeat(800) },
                {
                    type: "tool",
                    id: "p_t1_sh",
                    callID: "call_step1_sh",
                    tool: "shell",
                    state: {
                        status: "completed",
                        input: { command: "npm test" },
                        output: step1ShellOut,
                        time: { start: 21, end: 22 },
                    },
                },
                {
                    type: "tool",
                    id: "p_t1_patch",
                    callID: "call_step1_patch",
                    tool: "patch",
                    state: {
                        status: "completed",
                        input: { patchText: step1PatchText },
                        output: step1PatchOut,
                        time: { start: 23, end: 24 },
                    },
                },
                { type: "step-finish", tokens: { reasoning: 900 } },
            ],
        } as any,
        {
            info: {
                id: "a_step2",
                sessionID,
                role: "assistant",
                agent: "small-context-worker",
                providerID: "openai",
                modelID: "gpt-5",
                time: { created: 30, completed: 35 },
            },
            parts: [
                { type: "step-start" },
                { type: "reasoning", id: "r_step2", text: "step2 reasoning ".repeat(400) },
                {
                    type: "tool",
                    id: "p_t2_sh",
                    callID: "call_step2_sh",
                    tool: "shell",
                    state: {
                        status: "completed",
                        input: { command: "git status -sb" },
                        output: step2ShellOut,
                        time: { start: 31, end: 32 },
                    },
                },
                { type: "step-finish", tokens: { reasoning: 400 } },
            ],
        } as any,
        {
            info: {
                id: "a_step3_trigger",
                sessionID,
                role: "assistant",
                agent: "small-context-worker",
                providerID: "openai",
                modelID: "gpt-5",
                time: { created: 40, completed: 45 },
                tokens: {
                    input: 92000,
                    output: 200,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                },
            },
            parts: [
                { type: "step-start" },
                {
                    type: "tool",
                    id: "p_t3_trigger",
                    callID: "call_step3_trigger",
                    tool: "shell",
                    state: {
                        status: "completed",
                        input: { command: "python3 verify_probe.py" },
                        output: step3TriggerOut,
                        time: { start: 41, end: 42 },
                    },
                },
            ],
        } as any,
    ]

    const store = new SessionStateStore()
    const logger = testLogger()
    const hostPermissions = { global: { dcp_prune: "allow" as const }, agents: {} }
    const client = {
        session: {
            get: async () => ({
                data: { id: sessionID, parentID: "ses_parent", permission: [] },
            }),
            messages: async () => ({ data: structuredClone(currentMessages) }),
        },
    }

    const afterHook = createToolExecuteAfterHandler(
        client,
        store,
        logger,
        config,
        hostPermissions,
        "/workspace",
    )
    const hookOut = { output: step3TriggerOut }
    await afterHook(
        {
            tool: "shell",
            sessionID,
            callID: "call_step3_trigger",
            agent: "small-context-worker",
        },
        hookOut,
    )
    // Sync appended reminder back into stored transcript part (as OpenCode does after execute.after)
    ;(currentMessages[3]!.parts[1] as any).state.output = hookOut.output

    assert.match(hookOut.output, /DCP context opportunity/)
    assert.match(hookOut.output, /include --older-than 2/)
    // At nudge time (currentTurn = 3), only step 1 (turn = 1, age = 2) is in analysis (1 shell call + 1 patch call + 1 reasoning part)
    assert.match(hookOut.output, /^shell \| 1 \| ~\d+$/m)
    assert.match(hookOut.output, /^patch \| 1 \| ~\d+$/m)
    assert.match(hookOut.output, /Prunable reasoning: 1 part\(s\), ~900 tokens/)
    const argsMatch = hookOut.output.match(/dcp_prune args "([^"]+)"/)
    assert.ok(argsMatch, "expected dcp_prune exampleArgs in reminder")
    const recommendedArgs = argsMatch[1]!
    assert.equal(
        recommendedArgs,
        "--older-than 2 --tools shell,patch --reasoning ; --older-than 2 --tools patch --tool-arguments --skip-tool-outputs",
    )

    // Next-call prune: assistant starts Step 4 (currentTurn = 4) and calls dcp_prune with recommendedArgs!
    currentMessages.push({
        info: {
            id: "a_step4_prune",
            sessionID,
            role: "assistant",
            agent: "small-context-worker",
            providerID: "openai",
            modelID: "gpt-5",
            time: { created: 50 },
        },
        parts: [{ type: "step-start" }],
    } as any)

    const pruneTool = createAgentPruneTool({
        client,
        stateStore: store,
        logger,
        config,
        hostPermissions,
    })
    await pruneTool.execute(
        { args: recommendedArgs },
        {
            sessionID,
            messageID: "a_step4_prune",
            agent: "small-context-worker",
            directory: "/workspace",
            worktree: "/workspace",
            abort: new AbortController().signal,
            metadata: () => {},
            ask: async () => {},
        },
    )

    const transform = createChatMessageTransformHandler(
        client,
        store,
        logger,
        config,
        hostPermissions,
        "/workspace",
    )
    const outbound = structuredClone(currentMessages)
    await transform({}, { messages: outbound })

    const outStep1Sh = (outbound[1]!.parts as any[]).find((p) => p.callID === "call_step1_sh")
    const outStep1Patch = (outbound[1]!.parts as any[]).find((p) => p.callID === "call_step1_patch")
    const outStep2Sh = (outbound[2]!.parts as any[]).find((p) => p.callID === "call_step2_sh")
    const outStep3Trigger = (outbound[3]!.parts as any[]).find(
        (p) => p.callID === "call_step3_trigger",
    )

    // Step 1 (age 3 >= 2) and Step 2 (age 2 >= 2) are pruned; Step 1 patch content is stubbed; shell inputs survive
    assert.equal(outStep1Sh.state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual(outStep1Sh.state.input, { command: "npm test" })
    assert.equal(outStep1Patch.state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.equal(outStep1Patch.state.input.patchText, stubPatchContent(step1PatchText))
    assert.equal(outStep2Sh.state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual(outStep2Sh.state.input, { command: "git status -sb" })

    // Step 3 triggering tool (age 1 < 2) keeps its exact just-delivered output (with reminder stripped!)
    assert.equal(outStep3Trigger.state.output, step3TriggerOut)
    assert.deepEqual(outStep3Trigger.state.input, { command: "python3 verify_probe.py" })
})

test("Contract 1: default subagent age 2 handles empty candidates at step 2, working-set fallback, reasoning-only fallback, and explicit user age overrides", async () => {
    const host = { global: { dcp_prune: "allow" as const }, agents: {} }
    const logger = testLogger()

    const makeSubMessages = (
        sessionID: string,
        steps: Array<{
            id: string
            tool: string
            output: string
            reasoningText?: string
            promptTokens?: number
        }>,
    ): WithParts[] => [
        {
            info: {
                id: "u1",
                sessionID,
                role: "user",
                agent: "runner",
                time: { created: 1 },
            },
            parts: [{ type: "text", id: "p_u1", text: "Work" }],
        } as any,
        ...steps.map((s, idx) => ({
            info: {
                id: s.id,
                sessionID,
                role: "assistant" as const,
                agent: "runner",
                providerID: "openai",
                modelID: "gpt-5",
                time: { created: (idx + 1) * 10, completed: (idx + 1) * 10 + 5 },
                ...(s.promptTokens
                    ? {
                          tokens: {
                              input: s.promptTokens,
                              output: 100,
                              reasoning: 0,
                              cache: { read: 0, write: 0 },
                          },
                      }
                    : {}),
            } as any,
            parts: [
                { type: "step-start" },
                ...(s.reasoningText
                    ? [{ type: "reasoning", id: `r_${s.id}`, text: s.reasoningText }]
                    : []),
                {
                    type: "tool",
                    id: `p_${s.id}`,
                    callID: `call_${s.id}`,
                    tool: s.tool,
                    state: {
                        status: "completed",
                        input: { path: "src/a.ts", command: "run" },
                        output: s.output,
                        time: { start: 1, end: 2 },
                    },
                },
                ...(idx < steps.length - 1 ? [{ type: "step-finish" }] : []),
            ] as any[],
        })),
    ]

    // 1. Empty candidates at step 2 (only step 1 at age 1 < 2 exists): default age 2 suppresses premature nudge,
    //    whereas explicit user-provided olderThan: 1 fires with --older-than 1.
    {
        const sessionID = `ses_r5_empty_${process.pid}_${++seq}`
        const messages = makeSubMessages(sessionID, [
            { id: "s1", tool: "shell", output: "log ".repeat(80000) },
            { id: "s2", tool: "grep", output: "match", promptTokens: 280000 },
        ])
        const client = {
            session: {
                get: async () => ({ data: { id: sessionID, parentID: "p", permission: [] } }),
                messages: async () => ({ data: messages }),
            },
        }
        const store = new SessionStateStore()
        const state = (await checkSession(client, store, logger, messages))!
        const cfgDefault = buildPruneConfig()
        cfgDefault.prune.enabled = true
        cfgDefault.prune.permission = "allow"

        assert.equal(
            await appendUnifiedDcpNudge({
                client,
                state,
                config: cfgDefault,
                logger,
                host,
                messages,
                workingDirectory: "/workspace",
            }),
            false,
        )

        const cfgExplicit1 = buildPruneConfig()
        cfgExplicit1.prune.enabled = true
        cfgExplicit1.prune.permission = "allow"
        cfgExplicit1.prune.subagent = {
            contextBudget: 300000,
            agentContextBudgets: {},
            nudge: {
                enabled: true,
                thresholdRatio: 0.9,
                minSavingsRatio: 0.2,
                growthRatio: 0.15,
                olderThan: 1,
                tools: ["*"],
            },
        }
        assert.equal(
            await appendUnifiedDcpNudge({
                client,
                state,
                config: cfgExplicit1,
                logger,
                host,
                messages,
                workingDirectory: "/workspace",
            }),
            true,
        )
        assert.match((messages[2]!.parts[1] as any).state.output, /dcp_prune args "--older-than 1 --tools shell"/)
    }

    // 2. Working-set fallback: Step 1 (age 2) has read; Step 2 (age 1 < 2) has transient shell; Step 3 triggers.
    //    Analysis only includes age >= 2 (read), so exampleArgs falls back to --older-than 2 --tools read.
    {
        const sessionID = `ses_r5_ws_fallback_${process.pid}_${++seq}`
        const messages = makeSubMessages(sessionID, [
            { id: "s1", tool: "read", output: "file_body ".repeat(70000) },
            { id: "s2", tool: "shell", output: "transient_young ".repeat(70000) },
            { id: "s3", tool: "grep", output: "hit", promptTokens: 280000 },
        ])
        const client = {
            session: {
                get: async () => ({ data: { id: sessionID, parentID: "p", permission: [] } }),
                messages: async () => ({ data: messages }),
            },
        }
        const store = new SessionStateStore()
        const state = (await checkSession(client, store, logger, messages))!
        const cfg = buildPruneConfig()
        cfg.prune.enabled = true
        cfg.prune.permission = "allow"

        assert.equal(
            await appendUnifiedDcpNudge({
                client,
                state,
                config: cfg,
                logger,
                host,
                messages,
                workingDirectory: "/workspace",
            }),
            true,
        )
        const reminderText = (messages[3]!.parts[1] as any).state.output as string
        assert.match(reminderText, /^read \| 1 \| ~\d+$/m)
        assert.doesNotMatch(reminderText, /^shell \|/m)
        assert.match(reminderText, /dcp_prune args "--older-than 2 --tools read"/)
    }

    // 3. Reasoning-only empty-tool-candidates fallback: Step 1 (age 2) has completed reasoning + already-pruned tool;
    //    Step 2 (age 1 < 2) has unpruned shell; Step 3 triggers -> exampleArgs is "--older-than 2 --reasoning".
    {
        const sessionID = `ses_r5_reas_fallback_${process.pid}_${++seq}`
        const messages = makeSubMessages(sessionID, [
            {
                id: "s1",
                tool: "shell",
                output: PRUNED_TOOL_OUTPUT_REPLACEMENT,
                reasoningText: "deep reasoning ".repeat(45000),
            },
            { id: "s2", tool: "shell", output: "young_shell ".repeat(40000) },
            { id: "s3", tool: "grep", output: "hit", promptTokens: 280000 },
        ])
        const client = {
            session: {
                get: async () => ({ data: { id: sessionID, parentID: "p", permission: [] } }),
                messages: async () => ({ data: messages }),
            },
        }
        const store = new SessionStateStore()
        const state = (await checkSession(client, store, logger, messages))!
        state.prune.tools.set("call_s1", 100)
        const cfg = buildPruneConfig()
        cfg.prune.enabled = true
        cfg.prune.permission = "allow"

        assert.equal(
            await appendUnifiedDcpNudge({
                client,
                state,
                config: cfg,
                logger,
                host,
                messages,
                workingDirectory: "/workspace",
            }),
            true,
        )
        const reminderText = (messages[3]!.parts[1] as any).state.output as string
        assert.match(reminderText, /Prunable reasoning: 1 part\(s\)/)
        assert.match(reminderText, /dcp_prune args "--older-than 2 --reasoning"/)
    }
})

function buildContract2Session(sessionID: string) {
    const shellInput = { command: "pytest tests/auth -vv", description: "Run auth suite" }
    const readInput = { filePath: "/workspace/src/auth.ts", offset: 1, limit: 120 }
    const serenaInput = { name_path_pattern: "AuthService/login", relative_path: "src/auth.ts" }
    const grepInput = { pattern: "verifyToken", path: "src" }
    const skillInput = { name: "writing-effective-tests" }
    const writeContent = "export const auth = true;\n".repeat(30)
    const writeInput = { path: "src/auth.ts", content: writeContent }
    const patchText = "*** Update File: src/routes.ts\n@@\n+" + "route_line\n".repeat(40)
    const patchInput = { patchText }
    const peerMsg = "Detailed coordinator handoff instructions ".repeat(20)
    const peerInput = { sessionID: "ses_peer_1", peer: "agy:7", message: peerMsg }

    const messages: WithParts[] = [
        {
            info: { id: "u1", sessionID, role: "user", agent: "build", time: { created: 1 } },
            parts: [{ type: "text", id: "pu1", text: "Implement auth changes" }],
        } as any,
        {
            info: {
                id: "a1",
                sessionID,
                role: "assistant",
                agent: "build",
                time: { created: 2 },
                tokens: { input: 2000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            parts: [
                { type: "step-start" },
                {
                    type: "tool",
                    id: "p_sh",
                    callID: "c_sh",
                    tool: "shell",
                    state: {
                        status: "completed",
                        input: structuredClone(shellInput),
                        output: "shell test output ".repeat(120),
                        time: { start: 1, end: 2 },
                    },
                },
                {
                    type: "tool",
                    id: "p_read",
                    callID: "c_read",
                    tool: "read",
                    state: {
                        status: "completed",
                        input: structuredClone(readInput),
                        output: "read file output ".repeat(120),
                        time: { start: 2, end: 3 },
                    },
                },
                {
                    type: "tool",
                    id: "p_serena",
                    callID: "c_serena",
                    tool: "serena_find_symbol",
                    state: {
                        status: "completed",
                        input: structuredClone(serenaInput),
                        output: "symbol body ".repeat(120),
                        time: { start: 3, end: 4 },
                    },
                },
                {
                    type: "tool",
                    id: "p_grep",
                    callID: "c_grep",
                    tool: "grep",
                    state: {
                        status: "completed",
                        input: structuredClone(grepInput),
                        output: "grep matches ".repeat(120),
                        time: { start: 4, end: 5 },
                    },
                },
                {
                    type: "tool",
                    id: "p_skill",
                    callID: "c_skill",
                    tool: "skill",
                    state: {
                        status: "completed",
                        input: structuredClone(skillInput),
                        output: "skill content ".repeat(120),
                        time: { start: 5, end: 6 },
                    },
                },
                {
                    type: "tool",
                    id: "p_write",
                    callID: "c_write",
                    tool: "write",
                    state: {
                        status: "completed",
                        input: structuredClone(writeInput),
                        output: "Wrote src/auth.ts ".repeat(40),
                        time: { start: 6, end: 7 },
                    },
                },
                {
                    type: "tool",
                    id: "p_patch",
                    callID: "c_patch",
                    tool: "patch",
                    state: {
                        status: "completed",
                        input: structuredClone(patchInput),
                        output: "Patched src/routes.ts ".repeat(40),
                        time: { start: 7, end: 8 },
                    },
                },
                {
                    type: "tool",
                    id: "p_peer",
                    callID: "c_peer",
                    tool: "peer_send",
                    state: {
                        status: "completed",
                        input: structuredClone(peerInput),
                        output: "Delivered ".repeat(40),
                        time: { start: 8, end: 9 },
                    },
                },
            ],
        } as any,
        {
            info: { id: "u2", sessionID, role: "user", agent: "build", time: { created: 10 } },
            parts: [{ type: "text", id: "pu2", text: "Continue" }],
        } as any,
        {
            info: { id: "a2", sessionID, role: "assistant", agent: "build", time: { created: 11 } },
            parts: [{ type: "step-start" }],
        } as any,
    ]

    const config = buildPruneConfig()
    config.prune.enabled = true
    config.prune.permission = "allow"
    const stateStore = new SessionStateStore()
    const logger = testLogger()
    const hostPermissions = { global: { dcp_prune: "allow" as const }, agents: {} }
    const client = {
        session: {
            get: async () => ({ data: { id: sessionID, permission: [] } }),
            messages: async () => ({ data: structuredClone(messages) }),
        },
    }
    const pruneTool = createAgentPruneTool({
        client,
        stateStore,
        logger,
        config,
        hostPermissions,
    })
    const toolCtx = {
        sessionID,
        messageID: "a2",
        agent: "build",
        directory: "/workspace",
        worktree: "/workspace",
        abort: new AbortController().signal,
        metadata: () => {},
        ask: async () => {},
    }

    return {
        sessionID,
        messages,
        config,
        stateStore,
        logger,
        client,
        pruneTool,
        toolCtx,
        inputs: {
            shellInput,
            readInput,
            serenaInput,
            grepInput,
            skillInput,
            writeInput,
            writeContent,
            patchInput,
            patchText,
            peerInput,
            peerMsg,
        },
    }
}

test("Contract 2: mixed --tools shell,write --tool-arguments prunes both outputs, stubs write content, preserves shell/read/serena breadcrumb inputs, and unprunes cleanly", async () => {
    const s = buildContract2Session(`ses_r5_c2_mixed_${process.pid}_${++seq}`)
    await s.pruneTool.execute(
        { args: "--older-than 1 --tools shell,read,serena_find_symbol,write --tool-arguments" },
        s.toolCtx,
    )

    const state = s.stateStore.get(s.sessionID)
    assert.deepEqual(
        [...state.prune.tools.keys()].sort(),
        ["c_read", "c_serena", "c_sh", "c_write"],
    )
    assert.deepEqual([...state.prune.toolArguments.keys()], ["c_write"])
    assert.deepEqual(state.prune.batches[0]!.argumentToolIds, ["c_write"])

    const outbound = structuredClone(s.messages)
    prune(state, s.logger, s.config, outbound)
    const byId = new Map(
        (outbound[1]!.parts as any[])
            .filter((p) => p.type === "tool")
            .map((p) => [p.callID, p]),
    )

    assert.equal(byId.get("c_sh").state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual(byId.get("c_sh").state.input, s.inputs.shellInput)
    assert.equal(byId.get("c_read").state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual(byId.get("c_read").state.input, s.inputs.readInput)
    assert.equal(byId.get("c_serena").state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual(byId.get("c_serena").state.input, s.inputs.serenaInput)
    assert.equal(byId.get("c_write").state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
    assert.deepEqual(byId.get("c_write").state.input, {
        path: "src/auth.ts",
        content: formatPrunedFileContentArg(s.inputs.writeContent.length),
    })

    // /dcp unprune restores both outputs and write's stubbed content
    const sent: string[] = []
    await handleUnpruneCommand({
        client: fakeClient(sent),
        state,
        config: s.config,
        logger: s.logger,
        sessionId: s.sessionID,
        messages: s.messages,
        args: [],
    })
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.prune.toolArguments.size, 0)
    assert.equal(state.stats.totalPruneTokens, 0)
    const restored = structuredClone(s.messages)
    prune(state, s.logger, s.config, restored)
    assert.deepEqual(restored, s.messages)
})

test("Contract 2: breadcrumb inputs survive wildcard (*), all, /dcp prune --indexes/--top-N, and multi-clause ';' selection while preserving structured stubs", async () => {
    // 1. Wildcard --tools * --tool-arguments
    {
        const s = buildContract2Session(`ses_r5_c2_wild_${process.pid}_${++seq}`)
        await s.pruneTool.execute({ args: "--older-than 1 --tools * --tool-arguments" }, s.toolCtx)
        const state = s.stateStore.get(s.sessionID)
        assert.deepEqual(
            [...state.prune.toolArguments.keys()].sort(),
            ["c_patch", "c_peer", "c_write"],
        )
        const outbound = structuredClone(s.messages)
        prune(state, s.logger, s.config, outbound)
        const byId = new Map(
            (outbound[1]!.parts as any[])
                .filter((p) => p.type === "tool")
                .map((p) => [p.callID, p]),
        )
        for (const [id, expectedInput] of [
            ["c_sh", s.inputs.shellInput],
            ["c_read", s.inputs.readInput],
            ["c_serena", s.inputs.serenaInput],
            ["c_grep", s.inputs.grepInput],
            ["c_skill", s.inputs.skillInput],
        ] as const) {
            assert.equal(byId.get(id).state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
            assert.deepEqual(byId.get(id).state.input, expectedInput)
        }
        assert.deepEqual(byId.get("c_write").state.input, {
            path: "src/auth.ts",
            content: formatPrunedFileContentArg(s.inputs.writeContent.length),
        })
        assert.deepEqual(byId.get("c_patch").state.input, {
            patchText: stubPatchContent(s.inputs.patchText),
        })
        assert.deepEqual(byId.get("c_peer").state.input, {
            sessionID: "ses_peer_1",
            peer: "agy:7",
            message: formatPrunedPeerMessageArg(s.inputs.peerMsg.length),
        })
    }

    // 2. `all --tool-arguments` (tool + slash command)
    {
        const s = buildContract2Session(`ses_r5_c2_all_${process.pid}_${++seq}`)
        await s.pruneTool.execute({ args: "all --tool-arguments" }, s.toolCtx)
        const state = s.stateStore.get(s.sessionID)
        for (const id of ["c_sh", "c_read", "c_serena", "c_grep", "c_skill"]) {
            assert.equal(state.prune.toolArguments.has(id), false)
        }
    }

    // 3. Slash `/dcp prune` with --dry-run + --indexes 1,2 --tool-arguments
    {
        const s = buildContract2Session(`ses_r5_c2_idx_${process.pid}_${++seq}`)
        const state = (await checkSession(s.client, s.stateStore, s.logger, s.messages))!
        const sent: string[] = []
        await handlePruneCommand({
            client: fakeClient(sent),
            state,
            config: s.config,
            logger: s.logger,
            sessionId: s.sessionID,
            messages: s.messages,
            args: ["--older-than", "1", "--tools", "shell,write", "--dry-run"],
            workingDirectory: "/workspace",
        })
        await handlePruneCommand({
            client: fakeClient(sent),
            state,
            config: s.config,
            logger: s.logger,
            sessionId: s.sessionID,
            messages: s.messages,
            args: ["--older-than", "1", "--indexes", "1,2", "--tool-arguments"],
            workingDirectory: "/workspace",
        })
        assert.deepEqual([...state.prune.tools.keys()].sort(), ["c_sh", "c_write"])
        assert.deepEqual([...state.prune.toolArguments.keys()], ["c_write"])
    }

    // 4. Multi-clause ';' selection: Clause 1 prunes shell output; Clause 2 passes --tools shell,write --tool-arguments --skip-tool-outputs
    {
        const s = buildContract2Session(`ses_r5_c2_clauses_${process.pid}_${++seq}`)
        const originalWriteOutput = (s.messages[1]!.parts as any[]).find(
            (p) => p.callID === "c_write",
        ).state.output
        await s.pruneTool.execute(
            {
                args: "--older-than 1 --tools shell ; --older-than 1 --tools shell,write --tool-arguments --skip-tool-outputs",
            },
            s.toolCtx,
        )
        const state = s.stateStore.get(s.sessionID)
        assert.deepEqual([...state.prune.tools.keys()], ["c_sh"])
        assert.deepEqual([...state.prune.toolArguments.keys()], ["c_write"])

        const outbound = structuredClone(s.messages)
        prune(state, s.logger, s.config, outbound)
        const shPart = (outbound[1]!.parts as any[]).find((p) => p.callID === "c_sh")
        const wrPart = (outbound[1]!.parts as any[]).find((p) => p.callID === "c_write")
        assert.equal(shPart.state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
        assert.deepEqual(shPart.state.input, s.inputs.shellInput)
        assert.equal(wrPart.state.output, originalWriteOutput)
        assert.deepEqual(wrPart.state.input, {
            path: "src/auth.ts",
            content: formatPrunedFileContentArg(s.inputs.writeContent.length),
        })
    }
})

test("Contract 2: output-only preservation, error/question semantics, and pre-existing already-pruned breadcrumb argument state remain intact", async () => {
    // 1. Mixed --tools shell,write --tool-arguments --skip-tool-outputs keeps shell output AND input untouched
    const s = buildContract2Session(`ses_r5_c2_preserve_${process.pid}_${++seq}`)
    const originalShell = structuredClone(
        (s.messages[1]!.parts as any[]).find((p) => p.callID === "c_sh"),
    )
    await s.pruneTool.execute(
        { args: "--older-than 1 --tools shell,write --tool-arguments --skip-tool-outputs" },
        s.toolCtx,
    )
    const state = s.stateStore.get(s.sessionID)
    assert.equal(state.prune.tools.has("c_sh"), false)
    assert.equal(state.prune.toolArguments.has("c_sh"), false)
    assert.deepEqual([...state.prune.toolArguments.keys()], ["c_write"])
    const outbound = structuredClone(s.messages)
    prune(state, s.logger, s.config, outbound)
    assert.deepEqual(
        (outbound[1]!.parts as any[]).find((p) => p.callID === "c_sh"),
        originalShell,
    )

    // Breadcrumb-only --tool-arguments --skip-tool-outputs rejects as no-op
    await assert.rejects(
        s.pruneTool.execute(
            { args: "--older-than 1 --tools shell --tool-arguments --skip-tool-outputs" },
            s.toolCtx,
        ),
        /No meaningful eligible selection/,
    )

    // Once shell output is pruned, a subsequent --tools shell --tool-arguments reports alreadyPruned without touching input
    await s.pruneTool.execute({ args: "--older-than 1 --tools shell" }, s.toolCtx)
    const sent: string[] = []
    await handlePruneCommand({
        client: fakeClient(sent),
        state,
        config: s.config,
        logger: s.logger,
        sessionId: s.sessionID,
        messages: s.messages,
        args: ["--older-than", "1", "--tools", "shell", "--tool-arguments"],
        workingDirectory: "/workspace",
    })
    assert.match(sent.at(-1)!, /Nothing to prune/)
    assert.match(sent.at(-1)!, /1 already pruned/)
    assert.equal(state.prune.toolArguments.has("c_sh"), false)

    // 2. Non-breadcrumb error & question semantics preserved, plus pre-existing already-pruned breadcrumb argument state & unprune
    const errQState = buildState(10)
    const errUrl = "https://api.internal.example/v1/query?" + "filter=active&".repeat(30)
    const questionItems = [
        "Please confirm whether we should run the full cross-profile regression suite and preserve legacy batch state across migrations? ".repeat(
            3,
        ),
    ]
    const questionContext = "detailed_question_metadata_".repeat(12)
    const errQMessages: WithParts[] = [
        {
            info: { id: "m_eq", sessionID: errQState.sessionId, role: "assistant", time: { created: 1 } },
            parts: [
                {
                    type: "tool",
                    callID: "c_err_webfetch",
                    tool: "webfetch",
                    state: {
                        status: "error",
                        input: { url: errUrl, retries: 2 },
                        error: "502 Bad Gateway",
                        time: { start: 1, end: 2 },
                    },
                },
                {
                    type: "tool",
                    callID: "c_question",
                    tool: "question",
                    state: {
                        status: "completed",
                        input: { questions: questionItems, contextNote: questionContext, extra: 1 },
                        output: "Yes",
                        time: { start: 2, end: 3 },
                    },
                },
                {
                    type: "tool",
                    callID: "c_legacy_sh",
                    tool: "shell",
                    state: {
                        status: "completed",
                        input: { command: "legacy_pruned_cmd" },
                        output: "ok",
                        time: { start: 3, end: 4 },
                    },
                },
            ],
        } as any,
    ]
    addTool(errQState, "c_err_webfetch", "webfetch", {
        turn: 1,
        status: "error",
        parameters: { url: errUrl, retries: 2 },
    })
    addTool(errQState, "c_question", "question", {
        turn: 1,
        parameters: { questions: questionItems, contextNote: questionContext, extra: 1 },
    })
    addTool(errQState, "c_legacy_sh", "shell", {
        turn: 1,
        parameters: { command: "legacy_pruned_cmd" },
    })
    // Pre-existing persisted argument mark on a breadcrumb tool before Round 5
    errQState.prune.toolArguments.set("c_legacy_sh", 5)
    errQState.stats.toolArgumentPruneTokens = 5
    errQState.stats.totalPruneTokens = 5
    errQState.prune.batches.push({
        id: 1,
        at: "2026-11-20T00:00:00.000Z",
        selector: "legacy",
        toolIds: [],
        argumentToolIds: ["c_legacy_sh"],
        defaultEstTokens: 0,
        argumentEstTokens: 5,
        estTokens: 5,
        accountingVersion: 2,
    })

    const preOutbound = structuredClone(errQMessages)
    prune(errQState, testLogger(), buildPruneConfig(), preOutbound)
    assert.deepEqual((preOutbound[0]!.parts[2] as any).state.input, {})

    // Unpruning legacy batch restores c_legacy_sh's input cleanly
    const eqSent: string[] = []
    await handleUnpruneCommand({
        client: fakeClient(eqSent),
        state: errQState,
        config: buildPruneConfig(),
        logger: testLogger(),
        sessionId: errQState.sessionId!,
        messages: errQMessages,
        args: [],
    })
    assert.equal(errQState.prune.toolArguments.has("c_legacy_sh"), false)
    assert.equal(errQState.stats.totalPruneTokens, 0)

    // Implicit /dcp prune --older-than 1:
    // - non-breadcrumb errored webfetch gets legacy default string scrub (url scrubbed, retries: 2 preserved)
    // - question is skipped by BUILTIN_SKIP_TOOLS (untouched)
    await handlePruneCommand({
        client: fakeClient(eqSent),
        state: errQState,
        config: buildPruneConfig(),
        logger: testLogger(),
        sessionId: errQState.sessionId!,
        messages: errQMessages,
        args: ["--older-than", "1"],
        workingDirectory: "/workspace",
    })
    assert.equal(errQState.prune.tools.has("c_err_webfetch"), true)
    assert.equal(errQState.prune.toolArguments.has("c_err_webfetch"), false)
    assert.equal(errQState.prune.tools.has("c_question"), false)
    assert.equal(errQState.prune.toolArguments.has("c_question"), false)

    // Non-explicit default question prune state scrubs questions while preserving contextNote, extra: 1, and output "Yes"
    errQState.prune.tools.set("c_question", 10)
    const defaultOutbound = structuredClone(errQMessages)
    prune(errQState, testLogger(), buildPruneConfig(), defaultOutbound)
    assert.deepEqual((defaultOutbound[0]!.parts[0] as any).state.input, {
        url: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
        retries: 2,
    })
    assert.equal((defaultOutbound[0]!.parts[0] as any).state.error, "502 Bad Gateway")
    assert.deepEqual((defaultOutbound[0]!.parts[1] as any).state.input, {
        questions: PRUNED_QUESTION_INPUT_REPLACEMENT,
        contextNote: questionContext,
        extra: 1,
    })
    assert.equal((defaultOutbound[0]!.parts[1] as any).state.output, "Yes")

    // Upgrade via explicit --tools webfetch,question --tool-arguments --skip-tool-outputs:
    // - non-breadcrumb errored webfetch upgrades input to {} while preserving error text
    // - question upgrades input to {} while preserving output "Yes"
    await handlePruneCommand({
        client: fakeClient(eqSent),
        state: errQState,
        config: buildPruneConfig(),
        logger: testLogger(),
        sessionId: errQState.sessionId!,
        messages: errQMessages,
        args: [
            "--older-than",
            "1",
            "--tools",
            "webfetch,question",
            "--tool-arguments",
            "--skip-tool-outputs",
        ],
        workingDirectory: "/workspace",
    })
    assert.equal(errQState.prune.toolArguments.has("c_err_webfetch"), true)
    assert.equal(errQState.prune.toolArguments.has("c_question"), true)
    const postOutbound = structuredClone(errQMessages)
    prune(errQState, testLogger(), buildPruneConfig(), postOutbound)
    assert.deepEqual((postOutbound[0]!.parts[0] as any).state.input, {})
    assert.equal((postOutbound[0]!.parts[0] as any).state.error, "502 Bad Gateway")
    assert.deepEqual((postOutbound[0]!.parts[1] as any).state.input, {})
    assert.equal((postOutbound[0]!.parts[1] as any).state.output, "Yes")
})

test("Contract 2: failed shell/read/search breadcrumb inputs and errors survive mixed selectors, --skip-tool-outputs, accounting, unprune, and persisted historical batches without silent re-exposure", async () => {
    const makeFailedBreadcrumbSession = (sessionID: string) => {
        const failedShInput = {
            command: "pytest tests/integration/test_auth.py -k token_refresh " + "--verbose ".repeat(25),
            retries: 2,
        }
        const failedReadInput = {
            filePath: "src/missing/very_important_breadcrumb_target_path.ts",
            offset: 1,
        }
        const failedGrepInput = {
            pattern: "resolveToolPruneTarget\\([a-zA-Z0-9_]+",
            include: "lib/**/*.ts",
        }
        const failedSerenaInput = {
            name_path_pattern: "PruneService/resolveToolPruneTarget",
            relative_path: "lib/commands/prune.ts",
        }
        const okShInput = { command: "npm test -- --grep round5" }
        const okShOutput = "passing test line ".repeat(220)
        const writeContent = "export const round5 = true;\n".repeat(140)
        const writeInput = { path: "src/round5.ts", content: writeContent }
        const writeOutput = "wrote src/round5.ts ".repeat(60)

        const okShPart = {
            type: "tool" as const,
            id: "p_ok_sh",
            callID: "c_ok_sh",
            tool: "shell",
            state: {
                status: "completed" as const,
                input: structuredClone(okShInput),
                output: okShOutput,
                time: { start: 5, end: 6 },
            },
        }
        const writePart = {
            type: "tool" as const,
            id: "p_write",
            callID: "c_write",
            tool: "write",
            state: {
                status: "completed" as const,
                input: structuredClone(writeInput),
                output: writeOutput,
                time: { start: 7, end: 8 },
            },
        }

        const messages: WithParts[] = [
            {
                info: {
                    id: "u1",
                    sessionID,
                    role: "user",
                    agent: "build",
                    model: { providerID: "openai", modelID: "gpt-5" },
                    time: { created: 1 },
                },
                parts: [{ type: "text", id: "pu1", text: "Run checks and write output" }],
            } as any,
            {
                info: {
                    id: "a1",
                    sessionID,
                    role: "assistant",
                    agent: "build",
                    providerID: "openai",
                    modelID: "gpt-5",
                    time: { created: 2, completed: 9 },
                },
                parts: [
                    { type: "step-start" },
                    {
                        type: "tool",
                        id: "p_err_sh",
                        callID: "c_err_sh",
                        tool: "shell",
                        state: {
                            status: "error",
                            input: structuredClone(failedShInput),
                            error: "Exit code 1: 1 failed in test_auth.py",
                            time: { start: 1, end: 2 },
                        },
                    },
                    {
                        type: "tool",
                        id: "p_err_read",
                        callID: "c_err_read",
                        tool: "read",
                        state: {
                            status: "error",
                            input: structuredClone(failedReadInput),
                            error: "ENOENT: no such file or directory",
                            time: { start: 2, end: 3 },
                        },
                    },
                    {
                        type: "tool",
                        id: "p_err_grep",
                        callID: "c_err_grep",
                        tool: "grep",
                        state: {
                            status: "error",
                            input: structuredClone(failedGrepInput),
                            error: "Regex parse error: unclosed group",
                            time: { start: 3, end: 4 },
                        },
                    },
                    {
                        type: "tool",
                        id: "p_err_serena",
                        callID: "c_err_serena",
                        tool: "serena_find_symbol",
                        state: {
                            status: "error",
                            input: structuredClone(failedSerenaInput),
                            error: "LSP symbol lookup timed out",
                            time: { start: 4, end: 5 },
                        },
                    },
                    okShPart,
                    writePart,
                ],
            } as any,
            {
                info: {
                    id: "u2",
                    sessionID,
                    role: "user",
                    agent: "build",
                    model: { providerID: "openai", modelID: "gpt-5" },
                    time: { created: 10 },
                },
                parts: [{ type: "text", id: "pu2", text: "Clean up context" }],
            } as any,
            {
                info: {
                    id: "a2",
                    sessionID,
                    role: "assistant",
                    agent: "build",
                    providerID: "openai",
                    modelID: "gpt-5",
                    time: { created: 11 },
                },
                parts: [{ type: "step-start" }],
            } as any,
        ]

        const scale = getTokenCalibrationScale(messages, buildState(2))
        const none = {
            defaultPruned: false,
            argumentsPruned: false,
            explicitDefault: false,
            explicitArguments: false,
        }
        const expectedOkShDelta = estimateToolPruneDelta(
            okShPart as any,
            none,
            { ...none, defaultPruned: true, explicitDefault: true },
            scale,
        )
        const expectedWriteBothDelta = estimateToolPruneDelta(
            writePart as any,
            none,
            {
                defaultPruned: true,
                argumentsPruned: true,
                explicitDefault: true,
                explicitArguments: true,
            },
            scale,
        )
        const expectedWriteArgsOnlyDelta = estimateToolPruneDelta(
            writePart as any,
            none,
            { ...none, argumentsPruned: true, explicitArguments: true },
            scale,
        )

        const config = buildPruneConfig()
        config.prune.enabled = true
        config.prune.permission = "allow"
        const stateStore = new SessionStateStore()
        const logger = testLogger()
        const hostPermissions = { global: { dcp_prune: "allow" as const }, agents: {} }
        const client = {
            session: {
                get: async () => ({ data: { id: sessionID, parentID: null, permission: [] } }),
                messages: async () => ({ data: structuredClone(messages) }),
            },
        }
        const pruneTool = createAgentPruneTool({
            client,
            stateStore,
            logger,
            config,
            hostPermissions,
        })
        const toolCtx = {
            sessionID,
            messageID: "a2",
            agent: "build",
            directory: "/workspace",
            worktree: "/workspace",
            abort: new AbortController().signal,
            metadata: () => {},
            ask: async () => {},
        }
        return {
            sessionID,
            messages,
            config,
            stateStore,
            logger,
            hostPermissions,
            client,
            pruneTool,
            toolCtx,
            inputs: {
                failedShInput,
                failedReadInput,
                failedGrepInput,
                failedSerenaInput,
                okShInput,
                writeContent,
                writeOutput,
            },
            expected: {
                okShDefault: expectedOkShDelta.defaultTokens,
                writeDefault: expectedWriteBothDelta.defaultTokens,
                writeArgument: expectedWriteBothDelta.argumentTokens,
                writeArgsOnly: expectedWriteArgsOnlyDelta.argumentTokens,
            },
        }
    }

    // 1. Mixed selector via dcp_prune (--tools shell,read,grep,serena_find_symbol,write --tool-arguments):
    //    - failed shell/read/grep/serena inputs AND errors remain untouched (neither tools nor toolArguments)
    //    - completed shell output prunes while keeping input
    //    - completed write output prunes and content stubs while keeping path
    //    - accounting charges ONLY completed shell + write, and /dcp unprune restores cleanly
    {
        const s = makeFailedBreadcrumbSession(`ses_r5_err_bc_mix_${process.pid}_${++seq}`)
        await s.pruneTool.execute(
            {
                args: "--older-than 1 --tools shell,read,grep,serena_find_symbol,write --tool-arguments",
            },
            s.toolCtx,
        )
        const state = s.stateStore.get(s.sessionID)
        for (const id of ["c_err_sh", "c_err_read", "c_err_grep", "c_err_serena"]) {
            assert.equal(state.prune.tools.has(id), false, `${id} must not get default error scrub`)
            assert.equal(state.prune.toolArguments.has(id), false, `${id} must not get argument wipe`)
        }
        assert.deepEqual([...state.prune.tools.keys()].sort(), ["c_ok_sh", "c_write"])
        assert.deepEqual([...state.prune.toolArguments.keys()], ["c_write"])
        assert.equal(
            state.stats.toolDefaultPruneTokens,
            s.expected.okShDefault + s.expected.writeDefault,
        )
        assert.equal(state.stats.toolArgumentPruneTokens, s.expected.writeArgument)
        assert.equal(
            state.stats.totalPruneTokens,
            s.expected.okShDefault + s.expected.writeDefault + s.expected.writeArgument,
        )

        const transform = createChatMessageTransformHandler(
            s.client,
            s.stateStore,
            s.logger,
            s.config,
            s.hostPermissions,
            "/workspace",
        )
        const outbound = structuredClone(s.messages)
        await transform({}, { messages: outbound })
        const byCallId = new Map(
            (outbound[1]!.parts as any[]).filter((p) => p.type === "tool").map((p) => [p.callID, p]),
        )
        assert.deepEqual(byCallId.get("c_err_sh").state.input, s.inputs.failedShInput)
        assert.equal(byCallId.get("c_err_sh").state.error, "Exit code 1: 1 failed in test_auth.py")
        assert.deepEqual(byCallId.get("c_err_read").state.input, s.inputs.failedReadInput)
        assert.equal(byCallId.get("c_err_read").state.error, "ENOENT: no such file or directory")
        assert.deepEqual(byCallId.get("c_err_grep").state.input, s.inputs.failedGrepInput)
        assert.equal(byCallId.get("c_err_grep").state.error, "Regex parse error: unclosed group")
        assert.deepEqual(byCallId.get("c_err_serena").state.input, s.inputs.failedSerenaInput)
        assert.equal(byCallId.get("c_err_serena").state.error, "LSP symbol lookup timed out")
        assert.deepEqual(byCallId.get("c_ok_sh").state.input, s.inputs.okShInput)
        assert.equal(byCallId.get("c_ok_sh").state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
        assert.deepEqual(byCallId.get("c_write").state.input, {
            path: "src/round5.ts",
            content: formatPrunedFileContentArg(s.inputs.writeContent.length),
        })
        assert.equal(byCallId.get("c_write").state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)

        // /dcp unprune reverts completed shell + write and zeroes accounting
        const sent: string[] = []
        await handleUnpruneCommand({
            client: fakeClient(sent),
            state,
            config: s.config,
            logger: s.logger,
            sessionId: s.sessionID,
            messages: s.messages,
            args: [],
        })
        assert.equal(state.prune.tools.size, 0)
        assert.equal(state.prune.toolArguments.size, 0)
        assert.equal(state.stats.totalPruneTokens, 0)
        assert.equal(state.stats.toolDefaultPruneTokens, 0)
        assert.equal(state.stats.toolArgumentPruneTokens, 0)
    }

    // 2. Also verify all --tool-arguments, --tools *, and --skip-tool-outputs via both dcp_prune and /dcp prune
    {
        const sSkip = makeFailedBreadcrumbSession(`ses_r5_err_bc_skip_${process.pid}_${++seq}`)
        await sSkip.pruneTool.execute(
            {
                args: "--older-than 1 --tools shell,read,grep,write --tool-arguments --skip-tool-outputs",
            },
            sSkip.toolCtx,
        )
        const stateSkip = sSkip.stateStore.get(sSkip.sessionID)
        assert.equal(stateSkip.prune.tools.size, 0)
        assert.deepEqual([...stateSkip.prune.toolArguments.keys()], ["c_write"])
        assert.equal(stateSkip.stats.toolDefaultPruneTokens, 0)
        assert.equal(stateSkip.stats.toolArgumentPruneTokens, sSkip.expected.writeArgsOnly)

        const outbound = structuredClone(sSkip.messages)
        prune(stateSkip, sSkip.logger, sSkip.config, outbound)
        const writePart = (outbound[1]!.parts as any[]).find((p) => p.callID === "c_write")
        assert.equal(writePart.state.output, sSkip.inputs.writeOutput)
        assert.deepEqual(writePart.state.input, {
            path: "src/round5.ts",
            content: formatPrunedFileContentArg(sSkip.inputs.writeContent.length),
        })

        // Targeting ONLY failed breadcrumbs rejects in dcp_prune and reports Nothing to prune (not No tools matched) in /dcp prune
        const sOnlyFailed = makeFailedBreadcrumbSession(
            `ses_r5_err_bc_only_${process.pid}_${++seq}`,
        )
        // Remove completed c_ok_sh and c_write so only failed breadcrumbs exist
        ;(sOnlyFailed.messages[1]!.parts as any[]).splice(5, 2)
        await assert.rejects(
            sOnlyFailed.pruneTool.execute({ args: "--older-than 1 --tools shell,read,grep" }, sOnlyFailed.toolCtx),
            /No meaningful eligible selection/,
        )
        await assert.rejects(
            sOnlyFailed.pruneTool.execute(
                { args: "--older-than 1 --tools shell,read,grep --tool-arguments --skip-tool-outputs" },
                sOnlyFailed.toolCtx,
            ),
            /No meaningful eligible selection/,
        )
        const slashState = (await checkSession(
            sOnlyFailed.client,
            sOnlyFailed.stateStore,
            sOnlyFailed.logger,
            sOnlyFailed.messages,
        ))!
        const slashSent: string[] = []
        await handlePruneCommand({
            client: fakeClient(slashSent),
            state: slashState,
            config: sOnlyFailed.config,
            logger: sOnlyFailed.logger,
            sessionId: sOnlyFailed.sessionID,
            messages: sOnlyFailed.messages,
            args: ["--older-than", "1", "--tools", "shell,read,grep", "--tool-arguments"],
            workingDirectory: "/workspace",
        })
        assert.match(slashSent.at(-1)!, /Nothing to prune/)
        assert.doesNotMatch(slashSent.at(-1)!, /No tools matched/)
        assert.equal(slashState.prune.tools.size, 0)
        assert.equal(slashState.prune.toolArguments.size, 0)
        assert.equal(slashState.prune.batches.length, 0)
    }

    // 3. Existing persisted prune batches: historical scrubbed failed-breadcrumb marks survive disk reload
    //    without silent re-exposure or schema migration, skip as alreadyPruned on re-prune, and unprune cleanly
    {
        const histId = `ses_r5_err_bc_persisted_${process.pid}_${++seq}`
        const histMessages: WithParts[] = [
            {
                info: { id: "m_hist", sessionID: histId, role: "assistant", time: { created: 1 } },
                parts: [
                    {
                        type: "tool",
                        callID: "c_hist_err_sh",
                        tool: "shell",
                        state: {
                            status: "error",
                            input: {
                                command: "historical_secret_or_noisy_cmd ".repeat(20),
                                retries: 2,
                            },
                            error: "exit 127",
                            time: { start: 1, end: 2 },
                        },
                    },
                    {
                        type: "tool",
                        callID: "c_hist_arg_sh",
                        tool: "shell",
                        state: {
                            status: "error",
                            input: { command: "historical_wiped_cmd ".repeat(15), retries: 1 },
                            error: "exit 2",
                            time: { start: 3, end: 4 },
                        },
                    },
                ],
            } as any,
        ]
        const preSave = buildState(10)
        preSave.sessionId = histId
        preSave.prune.tools.set("c_hist_err_sh", 90)
        preSave.prune.netToolIds.add("c_hist_err_sh")
        preSave.prune.tools.set("c_hist_arg_sh", 60)
        preSave.prune.netToolIds.add("c_hist_arg_sh")
        preSave.prune.toolArguments.set("c_hist_arg_sh", 15)
        preSave.prune.explicitToolArguments.add("c_hist_arg_sh")
        preSave.stats.toolDefaultPruneTokens = 150
        preSave.stats.toolArgumentPruneTokens = 15
        preSave.stats.totalPruneTokens = 165
        preSave.prune.batches.push({
            id: 1,
            at: "2026-11-22T00:00:00.000Z",
            selector: "older-than 1, tools: shell",
            toolIds: ["c_hist_err_sh", "c_hist_arg_sh"],
            argumentToolIds: ["c_hist_arg_sh"],
            defaultEstTokens: 150,
            argumentEstTokens: 15,
            estTokens: 165,
            accountingVersion: 2,
        })
        await saveSessionState(preSave, testLogger())

        const reloaded = createSessionState()
        await ensureSessionInitialized(
            { session: { get: async () => ({ data: { id: histId } }) } },
            reloaded,
            histId,
            testLogger(),
            histMessages,
        )
        reloaded.currentTurn = 10

        // Outbound transform MUST keep already-scrubbed historical inputs scrubbed (no silent re-exposure!)
        const reloadedOutbound = structuredClone(histMessages)
        prune(reloaded, testLogger(), buildPruneConfig(), reloadedOutbound)
        assert.deepEqual((reloadedOutbound[0]!.parts[0] as any).state.input, {
            command: PRUNED_TOOL_ERROR_INPUT_REPLACEMENT,
            retries: 2,
        })
        assert.equal((reloadedOutbound[0]!.parts[0] as any).state.error, "exit 127")
        assert.deepEqual((reloadedOutbound[0]!.parts[1] as any).state.input, {})
        assert.equal((reloadedOutbound[0]!.parts[1] as any).state.error, "exit 2")
        assert.equal(reloaded.stats.totalPruneTokens, 165)

        // Subsequent prune skips both historical marks as alreadyPruned without re-charging
        const histSent: string[] = []
        await handlePruneCommand({
            client: fakeClient(histSent),
            state: reloaded,
            config: buildPruneConfig(),
            logger: testLogger(),
            sessionId: histId,
            messages: histMessages,
            args: ["--older-than", "1", "--tools", "shell", "--tool-arguments"],
            workingDirectory: "/workspace",
        })
        assert.match(histSent.at(-1)!, /2 already pruned/)
        assert.equal(reloaded.stats.totalPruneTokens, 165)

        // Explicit /dcp unprune reverts the historical batch cleanly
        await handleUnpruneCommand({
            client: fakeClient(histSent),
            state: reloaded,
            config: buildPruneConfig(),
            logger: testLogger(),
            sessionId: histId,
            messages: histMessages,
            args: [],
        })
        assert.equal(reloaded.prune.tools.size, 0)
        assert.equal(reloaded.prune.toolArguments.size, 0)
        assert.equal(reloaded.stats.totalPruneTokens, 0)
        const restoredOutbound = structuredClone(histMessages)
        prune(reloaded, testLogger(), buildPruneConfig(), restoredOutbound)
        assert.deepEqual(restoredOutbound, histMessages)
    }
})

test("Contract 3: applied prune result separately reports reasoning part count and estimated tokens across reasoning-only, mixed, zero-reasoning, and provider boundaries without double-counting", async () => {
    const makeReasoningFixture = (opts: {
        withReasoning: boolean
        isSubAgent?: boolean
        providerID?: string
        modelID?: string
        openTurnOnly?: boolean
    }) => {
        const sessionID = `ses_r5_c3_${process.pid}_${++seq}`
        const shellOutput = "verbose shell output ".repeat(200)
        const shellPart = {
            type: "tool" as const,
            id: "p_sh_c3",
            callID: "c_sh_c3",
            tool: "shell",
            state: {
                status: "completed" as const,
                input: { command: "npm test" },
                output: shellOutput,
                time: { start: 1, end: 2 },
            },
        }

        const messages: WithParts[] = [
            {
                info: { id: "u1", sessionID, role: "user", agent: "build", time: { created: 1 } },
                parts: [{ type: "text", id: "pu1", text: "Start" }],
            } as any,
            {
                info: {
                    id: "a1",
                    sessionID,
                    role: "assistant",
                    agent: "build",
                    providerID: opts.providerID ?? "openai",
                    modelID: opts.modelID ?? "gpt-5",
                    time: { created: 2, completed: 3 },
                    tokens: { input: 5000, output: 100, reasoning: 180, cache: { read: 0, write: 0 } },
                },
                parts: [
                    { type: "step-start" },
                    ...(opts.withReasoning
                        ? [
                              { type: "reasoning", id: "r_c3_1", text: "first thought ".repeat(30) },
                              { type: "reasoning", id: "r_c3_2", text: "second thought ".repeat(30) },
                          ]
                        : []),
                    shellPart,
                    { type: "step-finish", tokens: { reasoning: opts.withReasoning ? 180 : 0 } },
                ],
            } as any,
            ...(opts.openTurnOnly
                ? []
                : [
                      {
                          info: {
                              id: "u2",
                              sessionID,
                              role: "user",
                              agent: "build",
                              time: { created: 10 },
                          },
                          parts: [{ type: "text", id: "pu2", text: "Next" }],
                      } as any,
                  ]),
            {
                info: {
                    id: "a2",
                    sessionID,
                    role: "assistant",
                    agent: "build",
                    providerID: opts.providerID ?? "openai",
                    modelID: opts.modelID ?? "gpt-5",
                    time: { created: 11 },
                },
                parts: [
                    { type: "step-start" },
                    ...(opts.withReasoning
                        ? [{ type: "reasoning", id: "r_c3_active", text: "active open step" }]
                        : []),
                ],
            } as any,
        ]

        const expectedScale = getTokenCalibrationScale(messages, buildState(2))
        const expectedToolDelta = estimateToolPruneDelta(
            shellPart as any,
            {
                defaultPruned: false,
                argumentsPruned: false,
                explicitDefault: false,
                explicitArguments: false,
            },
            {
                defaultPruned: true,
                argumentsPruned: false,
                explicitDefault: true,
                explicitArguments: false,
            },
            expectedScale,
        ).totalTokens

        const config = buildPruneConfig()
        config.prune.enabled = true
        config.prune.permission = "allow"
        const stateStore = new SessionStateStore()
        const logger = testLogger()
        const hostPermissions = { global: { dcp_prune: "allow" as const }, agents: {} }
        const client = {
            session: {
                get: async () => ({
                    data: {
                        id: sessionID,
                        parentID: opts.isSubAgent ? "ses_parent" : null,
                        permission: [],
                    },
                }),
                messages: async () => ({ data: structuredClone(messages) }),
            },
        }
        const pruneTool = createAgentPruneTool({
            client,
            stateStore,
            logger,
            config,
            hostPermissions,
        })
        const toolCtx = {
            sessionID,
            messageID: "a2",
            agent: "build",
            directory: "/workspace",
            worktree: "/workspace",
            abort: new AbortController().signal,
            metadata: () => {},
            ask: async () => {},
        }
        return {
            sessionID,
            messages,
            config,
            stateStore,
            logger,
            client,
            pruneTool,
            toolCtx,
            expectedToolDelta,
        }
    }

    // 1. Reasoning-only applied dcp_prune: reports 2 pruned parts + ~180 estimated tokens, 0 tool savings, no double-counting
    {
        const f = makeReasoningFixture({ withReasoning: true })
        const out = await f.pruneTool.execute(
            { args: "--older-than 1 --reasoning --skip-tool-outputs" },
            f.toolCtx,
        )
        assert.match(out, /^Pruned 0 tool outputs and 2 reasoning parts;/)
        assert.match(out, /Estimated net tool savings: 0 tokens/)
        assert.match(
            out,
            /Reasoning removed separately: 2 part\(s\), ~180 tokens \(.*estimated.*not included in tool savings.*not measured prompt/,
        )
        assert.equal(f.stateStore.get(f.sessionID).stats.toolDefaultPruneTokens, 0)
        assert.equal(f.stateStore.get(f.sessionID).stats.toolArgumentPruneTokens, 0)
        assert.equal(f.stateStore.get(f.sessionID).stats.totalPruneTokens, 180)
    }

    // 2. Mixed without --reasoning when eligible reasoning IS present: reports eligible reasoning part count + estimated tokens separately
    {
        const f = makeReasoningFixture({ withReasoning: true })
        const out = await f.pruneTool.execute({ args: "--older-than 1 --tools shell" }, f.toolCtx)
        assert.match(out, /^Pruned 1 tool outputs and 0 reasoning parts;/)
        assert.match(out, new RegExp(`Estimated net tool savings: ${f.expectedToolDelta} tokens`))
        assert.match(
            out,
            /Reasoning potential separately: 2 part\(s\), ~180 tokens \(.*estimated.*not pruned.*not included in tool savings.*not measured prompt/,
        )
        assert.equal(f.stateStore.get(f.sessionID).stats.totalPruneTokens, f.expectedToolDelta)

        // Slash /dcp prune also separately reports eligible unpruned reasoning count + estimated tokens
        const fSlash = makeReasoningFixture({ withReasoning: true })
        const stateSlash = (await checkSession(
            fSlash.client,
            fSlash.stateStore,
            fSlash.logger,
            fSlash.messages,
        ))!
        const sent: string[] = []
        await handlePruneCommand({
            client: fakeClient(sent),
            state: stateSlash,
            config: fSlash.config,
            logger: fSlash.logger,
            sessionId: fSlash.sessionID,
            messages: fSlash.messages,
            args: ["--older-than", "1", "--tools", "shell"],
            workingDirectory: "/workspace",
        })
        assert.match(sent.at(-1)!, /Eligible reasoning separately: 2 part\(s\), ~180 tokens/)
        assert.equal(stateSlash.stats.totalPruneTokens, fSlash.expectedToolDelta)
    }

    // 3. Mixed WITH --reasoning: reports pruned reasoning count + estimated tokens separately; tool savings not inflated
    {
        const f = makeReasoningFixture({ withReasoning: true })
        const out = await f.pruneTool.execute(
            { args: "--older-than 1 --tools shell --reasoning" },
            f.toolCtx,
        )
        assert.match(out, /^Pruned 1 tool outputs and 2 reasoning parts;/)
        assert.match(out, new RegExp(`Estimated net tool savings: ${f.expectedToolDelta} tokens`))
        assert.match(
            out,
            /Reasoning removed separately: 2 part\(s\), ~180 tokens \(.*estimated.*not included in tool savings.*not measured prompt/,
        )
        assert.doesNotMatch(out, /Reasoning potential separately:/)
        assert.equal(f.stateStore.get(f.sessionID).stats.toolDefaultPruneTokens, f.expectedToolDelta)
        assert.equal(f.stateStore.get(f.sessionID).stats.toolArgumentPruneTokens, 0)
        assert.equal(f.stateStore.get(f.sessionID).stats.totalPruneTokens, f.expectedToolDelta + 180)
    }

    // 4. Zero-reasoning case: omits reasoning removed/potential token claims even when --reasoning is passed
    {
        const f = makeReasoningFixture({ withReasoning: false })
        const out = await f.pruneTool.execute(
            { args: "--older-than 1 --tools shell --reasoning" },
            f.toolCtx,
        )
        assert.match(out, /^Pruned 1 tool outputs and 0 reasoning parts;/)
        assert.doesNotMatch(out, /Reasoning removed separately:|Reasoning potential separately:/)
        assert.equal(f.stateStore.get(f.sessionID).stats.totalPruneTokens, f.expectedToolDelta)
    }

    // 5. Provider eligibility boundary: Anthropic subagent open turn protects signed thinking (0 pruned/eligible),
    //    whereas non-Anthropic subagent open turn prunes completed step (2 parts, ~180 tokens) and keeps active open step.
    {
        const claudeSub = makeReasoningFixture({
            withReasoning: true,
            isSubAgent: true,
            providerID: "anthropic",
            modelID: "claude-sonnet-4.5",
            openTurnOnly: true,
        })
        const claudeOut = await claudeSub.pruneTool.execute(
            { args: "--older-than 1 --tools shell --reasoning" },
            claudeSub.toolCtx,
        )
        assert.match(claudeOut, /^Pruned 1 tool outputs and 0 reasoning parts;/)
        assert.doesNotMatch(
            claudeOut,
            /Reasoning removed separately:|Reasoning potential separately:/,
        )
        assert.equal(claudeSub.stateStore.get(claudeSub.sessionID).prune.reasoning.size, 0)

        const gptSub = makeReasoningFixture({
            withReasoning: true,
            isSubAgent: true,
            providerID: "openai",
            modelID: "gpt-5",
            openTurnOnly: true,
        })
        const gptOut = await gptSub.pruneTool.execute(
            { args: "--older-than 1 --tools shell --reasoning" },
            gptSub.toolCtx,
        )
        assert.match(gptOut, /^Pruned 1 tool outputs and 2 reasoning parts;/)
        assert.match(gptOut, /Reasoning removed separately: 2 part\(s\), ~180 tokens/)
        const gptState = gptSub.stateStore.get(gptSub.sessionID)
        assert.deepEqual([...gptState.prune.reasoning.keys()].sort(), ["r_c3_1", "r_c3_2"])
        assert.equal(gptState.prune.reasoning.has("r_c3_active"), false)
    }
})
