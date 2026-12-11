import test from "node:test"
import assert from "node:assert/strict"
import { createSessionState } from "../lib/state/state"
import type { WithParts } from "../lib/state"
import {
    countAllMessageTokens,
    countTokens,
    countToolTokens,
    getModelDefaultTokenScale,
    getTokenCalibrationScale,
    scaleTokenCount,
} from "../lib/token-utils"
import {
    estimateToolPruneDelta,
    PRUNED_TOOL_OUTPUT_REPLACEMENT,
} from "../lib/messages/tool-pruning"
import { analyzeContextTokens } from "../lib/commands/context"
import { handlePruneCommand, handleUnpruneCommand } from "../lib/commands/prune"
import { syncToolCache } from "../lib/state/tool-cache"
import { addTool, buildPruneConfig, buildState, fakeClient, testLogger } from "./prune-helpers"

function makeUserMessage(id: string, text: string, modelID = "claude-3-5-sonnet", created = 100): WithParts {
    return {
        info: {
            id,
            sessionID: "ses_cal",
            role: "user",
            agent: "build",
            model: { providerID: "anthropic", modelID },
            time: { created },
        } as any,
        parts: [
            {
                id: `${id}_part`,
                sessionID: "ses_cal",
                messageID: id,
                type: "text",
                text,
            } as any,
        ],
    }
}

function makeAssistantMessage(
    id: string,
    parts: any[],
    tokens?: {
        input: number
        output: number
        reasoning?: number
        cache?: { read: number; write: number }
    },
    modelID = "claude-3-5-sonnet",
    created = 200,
): WithParts {
    return {
        info: {
            id,
            sessionID: "ses_cal",
            role: "assistant",
            modelID,
            time: { created },
            ...(tokens
                ? {
                      tokens: {
                          input: tokens.input,
                          output: tokens.output,
                          reasoning: tokens.reasoning ?? 0,
                          cache: tokens.cache ?? { read: 0, write: 0 },
                      },
                  }
                : {}),
        } as any,
        parts,
    }
}

function makeCompletedToolPart(callID: string, tool: string, input: Record<string, unknown>, output: string) {
    return {
        id: `part_${callID}`,
        sessionID: "ses_cal",
        messageID: `msg_${callID}`,
        type: "tool" as const,
        callID,
        tool,
        state: {
            status: "completed" as const,
            input,
            output,
            title: tool,
            metadata: {},
            time: { start: 1, end: 2 },
        },
    }
}

test("getTokenCalibrationScale returns 1 for synthetic/1:1 fixtures, 1.5 for cold-start claude-opus-5.5, and empirical ~1.5x when provider prompt deltas grow at 1.5x", () => {
    const state = createSessionState()

    // 1. Synthetic fixture with no provider token telemetry returns 1
    const syntheticMessages: WithParts[] = [
        makeUserMessage("u1", "Inspect the repository layout"),
        makeAssistantMessage("a1", [
            makeCompletedToolPart("call_1", "read", { filePath: "README.md" }, "word ".repeat(300)),
        ]),
    ]
    assert.equal(getTokenCalibrationScale(syntheticMessages, state), 1)
    assert.equal(getModelDefaultTokenScale("claude-opus-5.5"), 1.5)
    assert.equal(getModelDefaultTokenScale("claude-haiku-5.5"), 1.5)
    assert.equal(getModelDefaultTokenScale("gpt-5"), 0.93)
    assert.equal(getModelDefaultTokenScale("claude-3-5-sonnet"), 1)

    // 2. Cold-start claude-opus-5.5 (single turn, < 200 raw delta tokens) falls back to 1.5
    const coldStartOpus55: WithParts[] = [
        makeUserMessage("u1", "Hello Claude", "claude-opus-5.5", 100),
        makeAssistantMessage(
            "a1",
            [{ id: "p1", type: "text", text: "Hello!" }],
            { input: 50, output: 20, cache: { read: 1000, write: 500 } },
            "claude-opus-5.5",
            200,
        ),
    ]
    assert.equal(getTokenCalibrationScale(coldStartOpus55, createSessionState()), 1.5)

    // 3. Empirical 1:1 session with >= 200 raw added tokens returns 1
    const toolPart1 = makeCompletedToolPart(
        "call_1to1",
        "read",
        { filePath: "src/index.ts" },
        "export const value = 42;\n".repeat(60),
    )
    const msgA1 = makeAssistantMessage(
        "a1",
        [toolPart1],
        { input: 100, output: 50, cache: { read: 1000, write: 0 } },
        "claude-3-5-sonnet",
        200,
    )
    const msgU2 = makeUserMessage("u2", "Now check the next file please.", "claude-3-5-sonnet", 300)
    const rawIntervalTokens = countAllMessageTokens(msgA1) + countAllMessageTokens(msgU2)
    assert.ok(rawIntervalTokens >= 200, `expected >= 200 raw tokens, got ${rawIntervalTokens}`)

    const msgA2OneToOne = makeAssistantMessage(
        "a2",
        [{ id: "p2", type: "text", text: "Done." }],
        { input: 100, output: 30, cache: { read: 1000 + rawIntervalTokens, write: 0 } },
        "claude-3-5-sonnet",
        400,
    )
    const oneToOneScale = getTokenCalibrationScale(
        [makeUserMessage("u1", "Start"), msgA1, msgU2, msgA2OneToOne],
        createSessionState(),
    )
    assert.equal(oneToOneScale, 1)

    // 4. Empirical 1.5x session returns 1.5
    const expectedPromptDelta = Math.round(rawIntervalTokens * 1.5)
    const msgA2Scaled = makeAssistantMessage(
        "a2_scaled",
        [{ id: "p2", type: "text", text: "Done." }],
        { input: 100, output: 30, cache: { read: 1000 + expectedPromptDelta, write: 0 } },
        "claude-opus-5.5",
        400,
    )
    const empiricalScale = getTokenCalibrationScale(
        [makeUserMessage("u1", "Start", "claude-opus-5.5"), msgA1, msgU2, msgA2Scaled],
        createSessionState(),
    )
    assert.ok(
        Math.abs(empiricalScale - 1.5) < 0.02,
        `expected empirical scale ~1.5, got ${empiricalScale}`,
    )
})

test("calibration scale remains stable when tools are marked pruned in state.prune.tools and estimateToolPruneDelta returns the same magnitude before and after pruning", () => {
    const state = createSessionState()
    const tool1 = makeCompletedToolPart(
        "call_prune_1",
        "read",
        { filePath: "lib/a.ts" },
        "const alpha = 'segment_alpha_payload_content';\n".repeat(50),
    )
    const tool2 = makeCompletedToolPart(
        "call_prune_2",
        "read",
        { filePath: "lib/b.ts" },
        "const beta = 'segment_beta_payload_content';\n".repeat(50),
    )

    const u1 = makeUserMessage("u1", "Read first file", "claude-opus-5.5", 100)
    const a1 = makeAssistantMessage(
        "a1",
        [tool1],
        { input: 100, output: 40, cache: { read: 2000, write: 0 } },
        "claude-opus-5.5",
        200,
    )
    const u2 = makeUserMessage("u2", "Read second file", "claude-opus-5.5", 300)
    const interval1Raw = countAllMessageTokens(a1) + countAllMessageTokens(u2)
    const interval1Actual = Math.round(interval1Raw * 1.48)

    const a2 = makeAssistantMessage(
        "a2",
        [tool2],
        { input: 100, output: 40, cache: { read: 2000 + interval1Actual, write: 0 } },
        "claude-opus-5.5",
        400,
    )
    const u3 = makeUserMessage("u3", "Summarize both", "claude-opus-5.5", 500)
    const interval2Raw = countAllMessageTokens(a2) + countAllMessageTokens(u3)
    const interval2Actual = Math.round(interval2Raw * 1.48)

    const a3 = makeAssistantMessage(
        "a3",
        [{ id: "p3", type: "text", text: "Summary complete." }],
        {
            input: 100,
            output: 25,
            cache: { read: 2000 + interval1Actual + interval2Actual, write: 0 },
        },
        "claude-opus-5.5",
        600,
    )

    const messages: WithParts[] = [u1, a1, u2, a2, u3, a3]

    const scaleBefore = getTokenCalibrationScale(messages, state)
    const emptyEffects = {
        defaultPruned: false,
        argumentsPruned: false,
        explicitDefault: false,
        explicitArguments: false,
    }
    const targetDefault = {
        ...emptyEffects,
        defaultPruned: true,
    }
    const deltaBefore = estimateToolPruneDelta(tool1 as any, emptyEffects, targetDefault, scaleBefore)
    const unscaledDelta = estimateToolPruneDelta(tool1 as any, emptyEffects, targetDefault, 1)
    assert.ok(deltaBefore.defaultTokens > unscaledDelta.defaultTokens)

    // Mark tool1 as pruned in state.prune.tools AND mutate tool1's output in messages
    // (simulating an applied prune whose historical assistant token headers still reflect pre-prune context).
    state.prune.tools.set("call_prune_1", deltaBefore.defaultTokens)
    ;(a1.parts[0] as any).state.output = PRUNED_TOOL_OUTPUT_REPLACEMENT

    const scaleAfterFirstPrune = getTokenCalibrationScale(messages, state)
    assert.ok(
        Math.abs(scaleAfterFirstPrune - scaleBefore) < 0.01,
        `expected scale after first prune (${scaleAfterFirstPrune}) to match scaleBefore (${scaleBefore})`,
    )

    // Even if tool2 is also marked pruned in state.prune.tools, scale remains stable.
    state.prune.tools.set("call_prune_2", deltaBefore.defaultTokens)
    const scaleAfterBothMarked = getTokenCalibrationScale(messages, state)
    assert.equal(scaleAfterBothMarked, scaleAfterFirstPrune)

    const freshTool1Copy = makeCompletedToolPart(
        "call_prune_1",
        "read",
        { filePath: "lib/a.ts" },
        "const alpha = 'segment_alpha_payload_content';\n".repeat(50),
    )
    const deltaAfter = estimateToolPruneDelta(
        freshTool1Copy as any,
        emptyEffects,
        targetDefault,
        scaleAfterBothMarked,
    )
    assert.equal(deltaAfter.defaultTokens, deltaBefore.defaultTokens)
    assert.equal(deltaAfter.totalTokens, deltaBefore.totalTokens)
})

test("analyzeContextTokens on a calibrated 1.5x session scales tools and user token estimates so assistant residual is not artificially inflated", () => {
    const state = createSessionState()
    const u1Text = "Please read the configuration module and explain every setting in detail. ".repeat(8)
    const u1 = makeUserMessage("u1", u1Text, "claude-opus-5.5", 100)

    const rawFirstUserTokens = countTokens(u1Text)
    const scaledFirstUserTokens = scaleTokenCount(rawFirstUserTokens, 1.5)
    const actualSystemTokens = 3000
    const firstTurnInputTotal = actualSystemTokens + scaledFirstUserTokens

    const toolPart = makeCompletedToolPart(
        "call_ctx_1",
        "read",
        { filePath: "lib/config.ts" },
        "export const DEFAULT_CONFIG_LINE = 'calibrated_context_verification_line';\n".repeat(80),
    )
    const a1 = makeAssistantMessage(
        "a1",
        [toolPart],
        { input: 100, output: 60, cache: { read: firstTurnInputTotal - 100, write: 0 } },
        "claude-opus-5.5",
        200,
    )

    const u2Text = "Thanks, now summarize the defaults. ".repeat(6)
    const u2 = makeUserMessage("u2", u2Text, "claude-opus-5.5", 300)

    const intervalRaw = countAllMessageTokens(a1) + countAllMessageTokens(u2)
    const intervalActual = Math.round(intervalRaw * 1.5)
    const secondTurnInputTotal = firstTurnInputTotal + intervalActual
    const assistantOutputTokens = 120

    const a2 = makeAssistantMessage(
        "a2",
        [{ id: "p_final", type: "text", text: "Here is the summary." }],
        {
            input: 200,
            output: assistantOutputTokens,
            cache: { read: secondTurnInputTotal - 200, write: 0 },
        },
        "claude-opus-5.5",
        400,
    )

    const messages: WithParts[] = [u1, a1, u2, a2]
    const scale = getTokenCalibrationScale(messages, state)
    assert.ok(Math.abs(scale - 1.5) < 0.02, `expected scale ~1.5, got ${scale}`)

    const breakdown = analyzeContextTokens(state, messages)
    const unscaledToolTokens = countToolTokens(toolPart, 1)

    // Tools and User are scaled by ~1.5x rather than unscaled 1.0x
    assert.ok(
        breakdown.tools > unscaledToolTokens * 1.35,
        `expected calibrated breakdown.tools (${breakdown.tools}) > 1.35 * unscaled (${unscaledToolTokens})`,
    )
    assert.ok(
        Math.abs(breakdown.system - actualSystemTokens) <= 5,
        `expected system tokens (~${actualSystemTokens}), got ${breakdown.system}`,
    )
    // Assistant residual absorbs only actual assistant output + tiny rounding, not ~0.5x of unscaled tool output
    assert.ok(
        breakdown.assistant < assistantOutputTokens + 50,
        `expected assistant residual (${breakdown.assistant}) not to be inflated by unscaled tool underestimation`,
    )
})

test("ignored: true text parts, ignored user messages, and extreme interval outliers do not dilute or skew getTokenCalibrationScale", () => {
    const state = createSessionState()
    const u1 = makeUserMessage("u1", "Start peer session", "claude-opus-5.5", 100)

    const realToolPart = makeCompletedToolPart(
        "call_real_1",
        "read",
        { filePath: "lib/index.ts" },
        "export const realPayload = 'calibrated_turn_content';\n".repeat(60),
    )
    const ignoredPeerDisplayPart = {
        id: "prt_000000000000_peer",
        sessionID: "ses_cal",
        messageID: "a1",
        type: "text" as const,
        text: "Synthetic peer display transcript banner ".repeat(500),
        ignored: true,
        metadata: { peerDisplay: true },
    }

    const a1 = makeAssistantMessage(
        "a1",
        [ignoredPeerDisplayPart, realToolPart],
        { input: 100, output: 50, cache: { read: 2000, write: 0 } },
        "claude-opus-5.5",
        200,
    )

    // Ignored /dcp notification user message (all parts have ignored: true)
    const ignoredUserNotification: WithParts = {
        info: {
            id: "u_ignored",
            sessionID: "ses_cal",
            role: "user",
            agent: "build",
            model: { providerID: "anthropic", modelID: "claude-opus-5.5" },
            time: { created: 250 },
        } as any,
        parts: [
            {
                id: "u_ignored_part",
                sessionID: "ses_cal",
                messageID: "u_ignored",
                type: "text",
                text: "▣ DCP | Pruned 12 tools (~18,400 tokens) ".repeat(200),
                ignored: true,
            } as any,
        ],
    }

    const u2 = makeUserMessage("u2", "Continue working on the module.", "claude-opus-5.5", 300)

    // countAllMessageTokens skips ignoredPeerDisplayPart
    const cleanIntervalRaw = countAllMessageTokens(a1) + countAllMessageTokens(u2)
    const cleanIntervalActual = Math.round(cleanIntervalRaw * 1.52)

    const a2 = makeAssistantMessage(
        "a2",
        [{ id: "p_short", type: "text", text: "Enabling MCP server." }],
        { input: 100, output: 20, cache: { read: 2000 + cleanIntervalActual, write: 0 } },
        "claude-opus-5.5",
        400,
    )

    // Next interval has a tiny 50-token turn but a +30,000 prompt token spike (e.g. MCP schema enabled mid-session)
    const u3 = makeUserMessage("u3", "Run a quick check after enabling MCP.", "claude-opus-5.5", 500)
    const a3Outlier = makeAssistantMessage(
        "a3",
        [{ id: "p_after_mcp", type: "text", text: "Checked." }],
        { input: 100, output: 20, cache: { read: 2000 + cleanIntervalActual + 30000, write: 0 } },
        "claude-opus-5.5",
        600,
    )

    const messages: WithParts[] = [u1, a1, ignoredUserNotification, u2, a2, u3, a3Outlier]
    const scale = getTokenCalibrationScale(messages, state)

    assert.ok(
        Math.abs(scale - 1.52) < 0.02,
        `expected scale ~1.52 (unaffected by ignored parts or +30k outlier), got ${scale}`,
    )
})

test("two-step telescopic additivity of estimateToolPruneDelta with non-integer scale = 1.5459 and end-to-end handlePruneCommand + handleUnpruneCommand round-trip", async () => {
    const scale = 1.5459
    const part = makeCompletedToolPart(
        "call_tele",
        "webfetch",
        {
            command: "git log --stat -n 25",
            description: "Inspect recent commits and file churn across the repository",
        },
        "commit 0123456789abcdef\nAuthor: Dev <dev@example.com>\n\n    Update token calibration\n".repeat(45),
    )

    const unpruned = {
        defaultPruned: false,
        argumentsPruned: false,
        explicitDefault: false,
        explicitArguments: false,
    }
    const defaultOnly = {
        ...unpruned,
        defaultPruned: true,
    }
    const bothPruned = {
        ...unpruned,
        defaultPruned: true,
        argumentsPruned: true,
    }

    const step1 = estimateToolPruneDelta(part as any, unpruned, defaultOnly, scale)
    const step2 = estimateToolPruneDelta(part as any, defaultOnly, bothPruned, scale)
    const combined = estimateToolPruneDelta(part as any, unpruned, bothPruned, scale)

    assert.equal(step1.defaultTokens, combined.defaultTokens)
    assert.equal(step1.argumentTokens, 0)
    assert.equal(step2.defaultTokens, 0)
    assert.equal(step2.argumentTokens, combined.argumentTokens)
    assert.equal(step1.totalTokens + step2.totalTokens, combined.totalTokens)

    // End-to-end handlePruneCommand + handleUnpruneCommand round-trip on a calibrated claude-opus-5.5 session
    const state = buildState(200)
    addTool(state, "call_tele", "webfetch", { turn: 1 })

    const u1 = makeUserMessage("u1", "Run git log", "claude-opus-5.5", 100)
    const a1 = makeAssistantMessage(
        "a1",
        [part],
        { input: 100, output: 50, cache: { read: 2000, write: 0 } },
        "claude-opus-5.5",
        200,
    )
    const u2 = makeUserMessage("u2", "Now continue", "claude-opus-5.5", 300)
    const rawInterval = countAllMessageTokens(a1) + countAllMessageTokens(u2)
    const actualInterval = Math.round(rawInterval * scale)
    const a2 = makeAssistantMessage(
        "a2",
        [{ id: "p_done", type: "text", text: "Done." }],
        { input: 100, output: 25, cache: { read: 2000 + actualInterval, write: 0 } },
        "claude-opus-5.5",
        400,
    )
    const messages: WithParts[] = [u1, a1, u2, a2]
    const sessionScale = getTokenCalibrationScale(messages, state)
    const expectedCombined = estimateToolPruneDelta(part as any, unpruned, bothPruned, sessionScale)

    const sent: string[] = []
    const baseCtx = {
        client: fakeClient(sent),
        state,
        config: buildPruneConfig(),
        logger: testLogger(),
        sessionId: state.sessionId!,
        workingDirectory: "/tmp",
        messages,
    }

    await handlePruneCommand({
        ...baseCtx,
        args: ["--older-than", "1"],
    })
    assert.equal(state.stats.totalPruneTokens, expectedCombined.defaultTokens)
    assert.equal(state.stats.toolDefaultPruneTokens, expectedCombined.defaultTokens)
    assert.equal(state.stats.toolArgumentPruneTokens, 0)

    await handlePruneCommand({
        ...baseCtx,
        args: ["--older-than", "1", "--tool-arguments"],
    })
    assert.equal(state.stats.totalPruneTokens, expectedCombined.totalTokens)
    assert.equal(state.stats.toolDefaultPruneTokens, expectedCombined.defaultTokens)
    assert.equal(state.stats.toolArgumentPruneTokens, expectedCombined.argumentTokens)

    await handleUnpruneCommand({
        ...baseCtx,
        args: ["--all"],
    })
    assert.equal(state.prune.tools.size, 0)
    assert.equal(state.prune.toolArguments.size, 0)
    assert.equal(state.stats.totalPruneTokens, 0)
    assert.equal(state.stats.toolDefaultPruneTokens, 0)
    assert.equal(state.stats.toolArgumentPruneTokens, 0)
})

test("earlier-turn prunes before prev.index do not corrupt later calibration intervals and empty-text tokens.reasoning on multi-step assistant turns is subtracted", () => {
    const state = createSessionState()
    const u1 = makeUserMessage("u1", "Read the large file", "claude-opus-5.5", 100)
    const tool1 = makeCompletedToolPart(
        "call_early_1",
        "read",
        { filePath: "lib/large.ts" },
        "export const linePayload = 'calibrated_interval_one_data';\n".repeat(45),
    )
    const a1 = makeAssistantMessage(
        "a1",
        [tool1],
        { input: 100, output: 50, cache: { read: 2000, write: 0 } },
        "claude-opus-5.5",
        200,
    )

    const u2 = makeUserMessage("u2", "Now read the second file", "claude-opus-5.5", 300)
    const interval1Raw = countAllMessageTokens(a1) + countAllMessageTokens(u2)
    // True session scale is 1.3x
    const interval1Actual = Math.round(interval1Raw * 1.3)

    const tool2 = makeCompletedToolPart(
        "call_turn2",
        "read",
        { filePath: "lib/second.ts" },
        "export const secondPayload = 'calibrated_interval_two_data';\n".repeat(45),
    )
    const a2 = makeAssistantMessage(
        "a2",
        [tool2],
        { input: 100, output: 50, cache: { read: 2000 + interval1Actual, write: 0 } },
        "claude-opus-5.5",
        400,
    )

    // Between Turn 2 (a2) and Turn 3 (a3), tool1 from Turn 1 (a1, index < a2.index) is pruned!
    // Turn 2 -> Turn 3 adds interval2Raw at 1.3x, but loses ~300 pruned tokens from tool1,
    // making (a3.promptTokens - a2.promptTokens) / interval2Raw appear as ~0.65x (dragging combined average down to ~0.93x if not excluded).
    state.prune.tools.set("call_early_1", 300)
    state.prune.batches.push({
        id: 1,
        at: new Date(450).toISOString(),
        selector: "older-than 1",
        toolIds: ["call_early_1"],
        estTokens: 300,
    })

    const u3 = makeUserMessage("u3", "Summarize everything", "claude-opus-5.5", 500)
    const interval2Raw = countAllMessageTokens(a2) + countAllMessageTokens(u3)
    const interval2NetActual = Math.max(180, Math.round(interval2Raw * 1.3) - 300)

    const a3 = makeAssistantMessage(
        "a3",
        [{ id: "p_a3", type: "text", text: "Done." }],
        {
            input: 100,
            output: 30,
            cache: { read: 2000 + interval1Actual + interval2NetActual, write: 0 },
        },
        "claude-opus-5.5",
        600,
    )

    const scale = getTokenCalibrationScale([u1, a1, u2, a2, u3, a3], state)
    assert.ok(
        Math.abs(scale - 1.3) < 0.02,
        `expected clean 1.3x scale from [Turn 1, Turn 2) to be preserved, got ${scale}`,
    )

    // Also verify empty-text tokens.reasoning on a multi-step assistant turn (no user message between step 1 and step 2)
    const multiStepState = createSessionState()
    const step1Tool = makeCompletedToolPart(
        "call_step1",
        "read",
        { filePath: "lib/step1.ts" },
        "export const stepOneData = 'multi_step_reasoning_calibration';\n".repeat(45),
    )
    const step1Raw = countToolTokens(step1Tool, 1)
    const hiddenReasoningTokens = 350
    const step1Assistant = makeAssistantMessage(
        "a_step1",
        [
            { id: "r_empty", type: "reasoning", text: "" },
            step1Tool,
        ],
        {
            input: 100,
            output: 40,
            reasoning: hiddenReasoningTokens,
            cache: { read: 2000, write: 0 },
        },
        "claude-opus-5.5",
        200,
    )
    const step2Assistant = makeAssistantMessage(
        "a_step2",
        [{ id: "p_step2", type: "text", text: "Completed tool loop." }],
        {
            input: 100,
            output: 30,
            cache: {
                read: 2000 + Math.round(step1Raw * 1.35) + hiddenReasoningTokens,
                write: 0,
            },
        },
        "claude-opus-5.5",
        250,
    )
    const multiStepScale = getTokenCalibrationScale(
        [u1, step1Assistant, step2Assistant],
        multiStepState,
    )
    assert.ok(
        Math.abs(multiStepScale - 1.35) < 0.02,
        `expected multi-step scale ~1.35 after subtracting empty-text reasoning tokens, got ${multiStepScale}`,
    )
})

test("syncToolCache across Turn 1 (cold-start) -> Turn 2 (calibrated) updates Turn 1 cached tokenCount in state.toolParameters", () => {
    const state = buildState(5)
    const config = buildPruneConfig()
    const logger = testLogger()

    const u1 = makeUserMessage("u1", "Inspect file", "claude-opus-5.5", 100)
    const tool1 = makeCompletedToolPart(
        "call_sync_1",
        "read",
        { filePath: "lib/sync.ts" },
        "export const syncLine = 'cold_start_to_calibrated_sync';\n".repeat(50),
    )
    const a1 = makeAssistantMessage(
        "a1",
        [{ id: "step_1", type: "step-start" }, tool1],
        { input: 100, output: 40, cache: { read: 2000, write: 0 } },
        "claude-opus-5.5",
        200,
    )

    // Turn 1: cold start on claude-opus-5.5 uses defaultScale = 1.5
    const coldStartMessages: WithParts[] = [u1, a1]
    syncToolCache(state, config, logger, coldStartMessages)
    const coldEntry = state.toolParameters.get("call_sync_1")
    assert.ok(coldEntry, "expected call_sync_1 to be cached on Turn 1")
    assert.equal(coldEntry.tokenCount, countToolTokens(tool1, 1.5))

    // Turn 2: empirical prompt delta calibrates session scale to 1.25x
    const u2 = makeUserMessage("u2", "Continue analysis", "claude-opus-5.5", 300)
    const rawInterval = countAllMessageTokens(a1) + countAllMessageTokens(u2)
    const actualInterval = Math.round(rawInterval * 1.25)
    const a2 = makeAssistantMessage(
        "a2",
        [
            { id: "step_2", type: "step-start" },
            { id: "p_a2", type: "text", text: "Analysis complete." },
        ],
        { input: 100, output: 30, cache: { read: 2000 + actualInterval, write: 0 } },
        "claude-opus-5.5",
        400,
    )

    const calibratedMessages: WithParts[] = [u1, a1, u2, a2]
    const calibratedScale = getTokenCalibrationScale(calibratedMessages, state)
    assert.ok(Math.abs(calibratedScale - 1.25) < 0.02)

    syncToolCache(state, config, logger, calibratedMessages)
    const updatedEntry = state.toolParameters.get("call_sync_1")
    assert.ok(updatedEntry)
    assert.equal(updatedEntry.tokenCount, countToolTokens(tool1, calibratedScale))
    assert.notEqual(updatedEntry.tokenCount, countToolTokens(tool1, 1.5))
})

test("getTokenCalibrationScale invalidates cached scale when a new assistant turn arrives", () => {
    const state = createSessionState()
    const u1 = makeUserMessage("u1", "Start work", "claude-opus-5.5", 100)
    const tool1 = makeCompletedToolPart(
        "call_inv_1",
        "read",
        { filePath: "lib/one.ts" },
        "export const firstTurnPayload = 'calibration_turn_one';\n".repeat(45),
    )
    const a1 = makeAssistantMessage(
        "a1",
        [tool1],
        { input: 100, output: 40, cache: { read: 2000, write: 0 } },
        "claude-opus-5.5",
        200,
    )
    const u2 = makeUserMessage("u2", "Second step", "claude-opus-5.5", 300)
    const raw1 = countAllMessageTokens(a1) + countAllMessageTokens(u2)
    const actual1 = Math.round(raw1 * 1.2)
    const tool2 = makeCompletedToolPart(
        "call_inv_2",
        "read",
        { filePath: "lib/two.ts" },
        "export const secondTurnPayload = 'calibration_turn_two';\n".repeat(90),
    )
    const a2 = makeAssistantMessage(
        "a2",
        [tool2],
        { input: 100, output: 40, cache: { read: 2000 + actual1, write: 0 } },
        "claude-opus-5.5",
        400,
    )

    const messages: WithParts[] = [u1, a1, u2, a2]
    const initialScale = getTokenCalibrationScale(messages, state)
    assert.ok(Math.abs(initialScale - 1.2) < 0.02, `expected ~1.2, got ${initialScale}`)
    assert.equal(getTokenCalibrationScale(messages, state), initialScale)

    // Append a new turn with a 1.8x empirical delta; cache must invalidate and update scale
    const u3 = makeUserMessage("u3", "Third step", "claude-opus-5.5", 500)
    const raw2 = countAllMessageTokens(a2) + countAllMessageTokens(u3)
    const actual2 = Math.round(raw2 * 1.8)
    const a3 = makeAssistantMessage(
        "a3",
        [{ id: "p_a3", type: "text", text: "Completed third step." }],
        { input: 100, output: 30, cache: { read: 2000 + actual1 + actual2, write: 0 } },
        "claude-opus-5.5",
        600,
    )
    messages.push(u3, a3)

    const updatedScale = getTokenCalibrationScale(messages, state)
    const expectedCombined = (actual1 + actual2) / (raw1 + raw2)
    assert.ok(
        Math.abs(updatedScale - expectedCombined) < 0.01,
        `expected updated scale ~${expectedCombined}, got ${updatedScale}`,
    )
    assert.notEqual(updatedScale, initialScale)
})

test("getTokenCalibrationScale invalidates cached scale after session compaction", () => {
    const state = createSessionState()
    const u1 = makeUserMessage("u1", "Pre-compaction turn 1", "claude-opus-5.5", 100)
    const tool1 = makeCompletedToolPart(
        "call_comp_1",
        "read",
        { filePath: "lib/pre.ts" },
        "export const preCompactionPayload = 'before_compaction_data';\n".repeat(50),
    )
    const a1 = makeAssistantMessage(
        "a1",
        [tool1],
        { input: 100, output: 40, cache: { read: 2000, write: 0 } },
        "claude-opus-5.5",
        200,
    )
    const u2 = makeUserMessage("u2", "Pre-compaction turn 2", "claude-opus-5.5", 300)
    const rawPre = countAllMessageTokens(a1) + countAllMessageTokens(u2)
    const actualPre = Math.round(rawPre * 1.65)
    const a2 = makeAssistantMessage(
        "a2",
        [{ id: "p_a2", type: "text", text: "Pre-compaction done." }],
        { input: 100, output: 30, cache: { read: 2000 + actualPre, write: 0 } },
        "claude-opus-5.5",
        400,
    )

    const messages: WithParts[] = [u1, a1, u2, a2]
    const preCompactionScale = getTokenCalibrationScale(messages, state)
    assert.ok(Math.abs(preCompactionScale - 1.65) < 0.02)

    // Compaction occurs at t=500; post-compaction turns grow at 1.15x
    state.lastCompaction = 500
    const summaryMsg: WithParts = {
        info: {
            id: "a_summary",
            sessionID: "ses_cal",
            role: "assistant",
            modelID: "claude-opus-5.5",
            summary: true,
            time: { created: 500 },
        } as any,
        parts: [{ id: "p_sum", type: "text", text: "Session summary." } as any],
    }
    const u3 = makeUserMessage("u3", "Post-compaction turn 1", "claude-opus-5.5", 600)
    const toolPost = makeCompletedToolPart(
        "call_comp_2",
        "read",
        { filePath: "lib/post.ts" },
        "export const postCompactionPayload = 'after_compaction_data';\n".repeat(50),
    )
    const a3 = makeAssistantMessage(
        "a3",
        [toolPost],
        { input: 100, output: 40, cache: { read: 1000, write: 0 } },
        "claude-opus-5.5",
        700,
    )
    messages.push(summaryMsg, u3, a3)

    // Immediately after 1 post-compaction turn (< 200 delta tokens), pre-compaction empirical scale is invalidated
    const coldPostCompactionScale = getTokenCalibrationScale(messages, state)
    assert.equal(coldPostCompactionScale, 1.5)

    // Second post-compaction turn calibrates to 1.15x
    const u4 = makeUserMessage("u4", "Post-compaction turn 2", "claude-opus-5.5", 800)
    const rawPost = countAllMessageTokens(a3) + countAllMessageTokens(u4)
    const actualPost = Math.round(rawPost * 1.15)
    const a4 = makeAssistantMessage(
        "a4",
        [{ id: "p_a4", type: "text", text: "Post-compaction calibrated." }],
        { input: 100, output: 30, cache: { read: 1000 + actualPost, write: 0 } },
        "claude-opus-5.5",
        900,
    )
    messages.push(u4, a4)

    const postCompactionScale = getTokenCalibrationScale(messages, state)
    assert.ok(
        Math.abs(postCompactionScale - 1.15) < 0.02,
        `expected post-compaction scale ~1.15, got ${postCompactionScale}`,
    )
})

test("getTokenCalibrationScale invalidates cached scale after a model switch", () => {
    const state = createSessionState()
    const u1 = makeUserMessage("u1", "Start on Claude Opus", "claude-opus-5.5", 100)
    const tool1 = makeCompletedToolPart(
        "call_ms_1",
        "read",
        { filePath: "lib/opus.ts" },
        "export const opusPayload = 'claude_model_calibration_data';\n".repeat(50),
    )
    const a1 = makeAssistantMessage(
        "a1",
        [tool1],
        { input: 100, output: 40, cache: { read: 2000, write: 0 } },
        "claude-opus-5.5",
        200,
    )
    const u2 = makeUserMessage("u2", "Continue on Claude Opus", "claude-opus-5.5", 300)
    const rawOpus = countAllMessageTokens(a1) + countAllMessageTokens(u2)
    const actualOpus = Math.round(rawOpus * 1.55)
    const a2 = makeAssistantMessage(
        "a2",
        [{ id: "p_a2", type: "text", text: "Opus response." }],
        { input: 100, output: 30, cache: { read: 2000 + actualOpus, write: 0 } },
        "claude-opus-5.5",
        400,
    )

    const messages: WithParts[] = [u1, a1, u2, a2]
    const opusScale = getTokenCalibrationScale(messages, state)
    assert.ok(Math.abs(opusScale - 1.55) < 0.02, `expected ~1.55, got ${opusScale}`)

    // User switches model to gpt-5 on the next turn
    const u3 = makeUserMessage("u3", "Switch to GPT-5", "gpt-5", 500)
    const toolGpt = makeCompletedToolPart(
        "call_ms_2",
        "read",
        { filePath: "lib/gpt.ts" },
        "export const gptPayload = 'gpt_model_calibration_data';\n".repeat(50),
    )
    const a3 = makeAssistantMessage(
        "a3",
        [toolGpt],
        { input: 100, output: 40, cache: { read: 1800, write: 0 } },
        "gpt-5",
        600,
    )
    messages.push(u3, a3)

    // With 1 turn on gpt-5, Claude's empirical 1.55x scale is invalidated in favor of gpt-5 default (0.93)
    const switchedDefaultScale = getTokenCalibrationScale(messages, state)
    assert.equal(switchedDefaultScale, 0.93)

    // Second turn on gpt-5 calibrates empirically to 0.96x
    const u4 = makeUserMessage("u4", "Second turn on GPT-5", "gpt-5", 700)
    const rawGpt = countAllMessageTokens(a3) + countAllMessageTokens(u4)
    const actualGpt = Math.round(rawGpt * 0.96)
    const a4 = makeAssistantMessage(
        "a4",
        [{ id: "p_a4", type: "text", text: "GPT-5 calibrated." }],
        { input: 100, output: 30, cache: { read: 1800 + actualGpt, write: 0 } },
        "gpt-5",
        800,
    )
    messages.push(u4, a4)

    const gptEmpiricalScale = getTokenCalibrationScale(messages, state)
    assert.ok(
        Math.abs(gptEmpiricalScale - 0.96) < 0.02,
        `expected gpt-5 empirical scale ~0.96, got ${gptEmpiricalScale}`,
    )
})

test("getTokenCalibrationScale resets startIndex on A -> B -> A model switch when model A had no initial assistant turn", () => {
    const state = createSessionState()
    // User starts on Model A (claude-opus-5.5) without an assistant reply before switching to Model B (gpt-5)
    const u1 = makeUserMessage("u1", "Initial prompt on Opus before switching", "claude-opus-5.5", 100)
    const u2 = makeUserMessage("u2", "Run on GPT-5 turn 1", "gpt-5", 200)
    const toolB1 = makeCompletedToolPart(
        "call_aba_b1",
        "read",
        { filePath: "lib/b1.ts" },
        "export const gptTurnOnePayload = 'model_b_calibration_data';\n".repeat(55),
    )
    const a2 = makeAssistantMessage(
        "a2",
        [toolB1],
        { input: 100, output: 40, cache: { read: 1800, write: 0 } },
        "gpt-5",
        300,
    )
    const u3 = makeUserMessage("u3", "Run on GPT-5 turn 2", "gpt-5", 400)
    const rawB = countAllMessageTokens(a2) + countAllMessageTokens(u3)
    const actualB = Math.round(rawB * 0.95)
    const a3 = makeAssistantMessage(
        "a3",
        [{ id: "p_a3", type: "text", text: "GPT-5 turn 2 complete." }],
        { input: 100, output: 30, cache: { read: 1800 + actualB, write: 0 } },
        "gpt-5",
        500,
    )

    const messages: WithParts[] = [u1, u2, a2, u3, a3]
    const scaleOnB = getTokenCalibrationScale(messages, state)
    assert.ok(Math.abs(scaleOnB - 0.95) < 0.02, `expected ~0.95 on gpt-5, got ${scaleOnB}`)

    // Switch back to Model A (claude-opus-5.5): first Opus turn must not mix GPT-5 telemetry
    const u4 = makeUserMessage("u4", "Back to Claude Opus turn 1", "claude-opus-5.5", 600)
    const toolA1 = makeCompletedToolPart(
        "call_aba_a1",
        "read",
        { filePath: "lib/a1.ts" },
        "export const opusTurnOnePayload = 'model_a_calibration_data';\n".repeat(55),
    )
    const a4 = makeAssistantMessage(
        "a4",
        [toolA1],
        { input: 100, output: 40, cache: { read: 2200, write: 0 } },
        "claude-opus-5.5",
        700,
    )
    messages.push(u4, a4)

    const coldBackOnA = getTokenCalibrationScale(messages, state)
    assert.equal(coldBackOnA, 1.5)

    // Second consecutive turn on Model A calibrates cleanly to ~1.45x
    const u5 = makeUserMessage("u5", "Claude Opus turn 2", "claude-opus-5.5", 800)
    const rawA = countAllMessageTokens(a4) + countAllMessageTokens(u5)
    const actualA = Math.round(rawA * 1.45)
    const a5 = makeAssistantMessage(
        "a5",
        [{ id: "p_a5", type: "text", text: "Opus calibrated." }],
        { input: 100, output: 30, cache: { read: 2200 + actualA, write: 0 } },
        "claude-opus-5.5",
        900,
    )
    messages.push(u5, a5)

    const calibratedBackOnA = getTokenCalibrationScale(messages, state)
    assert.ok(
        Math.abs(calibratedBackOnA - 1.45) < 0.02,
        `expected ~1.45 on claude-opus-5.5, got ${calibratedBackOnA}`,
    )
})

test("getTokenCalibrationScale invalidates cached scale on in-place non-placeholder content edits with or without state", () => {
    const state = createSessionState()
    const u1 = makeUserMessage("u1", "Start calibration", "claude-opus-5.5", 100)
    const tool1 = makeCompletedToolPart(
        "call_inplace_1",
        "read",
        { filePath: "lib/inplace.ts" },
        "export const inplaceLine = 'initial_unmutated_tool_output_line';\n".repeat(60),
    )
    const a1 = makeAssistantMessage(
        "a1",
        [tool1],
        { input: 100, output: 40, cache: { read: 2000, write: 0 } },
        "claude-opus-5.5",
        200,
    )
    const u2 = makeUserMessage("u2", "Next turn", "claude-opus-5.5", 300)
    const initialRaw = countAllMessageTokens(a1) + countAllMessageTokens(u2)
    const fixedActualDelta = Math.round(initialRaw * 1.15)
    const a2 = makeAssistantMessage(
        "a2",
        [{ id: "p_a2", type: "text", text: "Done." }],
        { input: 100, output: 30, cache: { read: 2000 + fixedActualDelta, write: 0 } },
        "claude-opus-5.5",
        400,
    )

    const messages: WithParts[] = [u1, a1, u2, a2]
    const initialStateful = getTokenCalibrationScale(messages, state)
    const initialStateless = getTokenCalibrationScale(messages)
    assert.ok(Math.abs(initialStateful - 1.15) < 0.02, `expected ~1.15, got ${initialStateful}`)
    assert.equal(initialStateless, initialStateful)

    // Mutate tool1 output in-place (without any prune placeholder) so raw tokens shrink while actualDelta stays fixed
    tool1.state.output = "export const inplaceLine = 'shorter_tool_output_line';\n".repeat(45)
    const mutatedRaw = countAllMessageTokens(a1) + countAllMessageTokens(u2)
    const expectedMutatedScale = Math.min(2.0, Math.max(0.5, fixedActualDelta / mutatedRaw))

    const updatedStateful = getTokenCalibrationScale(messages, state)
    const updatedStateless = getTokenCalibrationScale(messages)
    assert.ok(
        Math.abs(updatedStateful - expectedMutatedScale) < 0.01,
        `expected stateful scale ~${expectedMutatedScale}, got ${updatedStateful}`,
    )
    assert.equal(updatedStateless, updatedStateful)
    assert.notEqual(updatedStateful, initialStateful)
})




