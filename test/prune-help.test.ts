import assert from "node:assert/strict"
import test from "node:test"
import { createAgentPruneTool } from "../lib/agent-prune"
import { handlePruneCommand } from "../lib/commands/prune"
import { formatHelpMessage } from "../lib/commands/help"
import { SessionStateStore } from "../lib/state"
import { buildPruneConfig, buildState, fakeClient, testLogger } from "./prune-helpers"

async function getPruneUsage(): Promise<string> {
    const state = buildState(10)
    const sent: string[] = []
    await handlePruneCommand({
        client: fakeClient(sent),
        state,
        config: buildPruneConfig(),
        logger: testLogger(),
        sessionId: state.sessionId!,
        messages: [],
        args: ["--unknown-option"],
        workingDirectory: "/tmp",
    })
    return sent.join("\n")
}

test("help lists prune and unprune commands and scopes ordinary protections", () => {
    const message = formatHelpMessage(buildState(10), buildPruneConfig())
    assert.ok(message.includes("/dcp prune --older-than"))
    const protectionGuidance = message
        .split("\n")
        .find((line) => /\ball\b/i.test(line) && /protect/i.test(line))
    assert.ok(protectionGuidance)
    assert.match(protectionGuidance, /ordinary|tool/i)
    assert.match(protectionGuidance, /ignore|bypass|override/i)
    assert.ok(message.includes("/dcp unprune [--all]"))
})

test("help explains that all preserves task components even with argument opt-in", () => {
    const message = formatHelpMessage(buildState(10), buildPruneConfig())
    const taskGuidance = message
        .split("\n")
        .find((line) => /\ball\b/i.test(line) && /\b(?:tasks?|subagents?)\b/i.test(line))
    assert.ok(taskGuidance)
    assert.match(taskGuidance, /preserv|retain|keep|leave/i)
    assert.match(taskGuidance, /inputs?/i)
    assert.match(taskGuidance, /outputs?/i)
    assert.match(taskGuidance, /--tool-arguments|whole arguments?/i)
})

test("help advertises each request-local component skip flag", () => {
    const message = formatHelpMessage(buildState(10), buildPruneConfig())
    assert.ok(message.includes("--skip-tool-outputs"))
    assert.ok(message.includes("--skip-subagents"))
    assert.ok(message.includes("--skip-subagents-inputs"))
    assert.ok(message.includes("--skip-subagents-outputs"))
    assert.match(
        message,
        /repeat.{0,100}(?:skip flags|skip).{0,80}apply|(?:not|never).{0,50}(?:persist|carry|inherit)/i,
    )
})

test("help keeps whole-argument pruning opt-in by default", () => {
    const message = formatHelpMessage(buildState(10), buildPruneConfig())
    assert.match(message, /\[--tool-arguments\]/)
    assert.match(message, /arguments?.{0,80}(?:default|unless explicitly|opt.in)/i)
})

test("public prune CLI usage documents component skip defaults and boundaries", async () => {
    const usage = await getPruneUsage()
    assert.ok(usage.includes("--skip-tool-outputs"))
    assert.ok(usage.includes("--skip-subagents"))
    assert.ok(usage.includes("--skip-subagents-inputs"))
    assert.ok(usage.includes("--skip-subagents-outputs"))
    assert.match(usage, /outputs?.{0,40}by default|by default.{0,40}outputs?/i)
    assert.match(usage, /whole arguments?.{0,50}(?:not|off)|arguments?.{0,50}not by default/i)
    assert.match(
        usage,
        /repeat.{0,100}(?:skip flags|skip).{0,80}apply|(?:not|never).{0,50}(?:persist|carry|inherit)/i,
    )

    const inputSkipLine =
        usage.split("\n").find((line) => line.includes("--skip-subagents-inputs")) ?? ""
    assert.match(inputSkipLine, /error/i)
    assert.match(inputSkipLine, /task|subagent|input/i)
})

test("agent prune tool description explains component modes and conservative all", () => {
    const tool = createAgentPruneTool({
        client: fakeClient([]),
        stateStore: new SessionStateStore(),
        logger: testLogger(),
        config: buildPruneConfig(),
        hostPermissions: { global: { dcp_prune: "ask" }, agents: {} },
    })
    const description = tool.description
    assert.ok(description)
    assert.ok(description.includes("--skip-tool-outputs"))
    assert.ok(description.includes("--skip-subagents"))
    assert.ok(description.includes("--skip-subagents-inputs"))
    assert.ok(description.includes("--skip-subagents-outputs"))
    assert.match(
        description,
        /--skip-tool-outputs.{0,120}arguments?|arguments?.{0,120}--skip-tool-outputs/i,
    )
    assert.match(
        description,
        /--skip-subagents-inputs.{0,120}error|error.{0,120}--skip-subagents-inputs/i,
    )
    assert.match(
        description,
        /all.{0,120}(?:preserv|retain|keep|leave).{0,100}task|task.{0,100}(?:preserv|retain|keep|leave).{0,100}all/i,
    )
    assert.match(description, /inputs?.{0,80}outputs?|outputs?.{0,80}inputs?/i)
    assert.match(description, /explicit.{0,80}(?:task|subagent)|(?:task|subagent).{0,80}explicit/i)
    assert.match(
        description,
        /whole arguments?.{0,80}(?:explicit|default)|--tool-arguments.{0,80}(?:each request|default|explicit)/i,
    )
})

test("help, prune usage, and agent prune description document peer_message group", async () => {
    const helpMsg = formatHelpMessage(buildState(10), buildPruneConfig())
    assert.ok(helpMsg.includes("peer_message"))

    const usage = await getPruneUsage()
    assert.ok(usage.includes("peer_message"))
    assert.match(usage, /--tools peer_message/)

    const tool = createAgentPruneTool({
        client: fakeClient([]),
        stateStore: new SessionStateStore(),
        logger: testLogger(),
        config: buildPruneConfig(),
        hostPermissions: { global: { dcp_prune: "ask" }, agents: {} },
    })
    assert.ok(tool.description?.includes("peer_message"))
    assert.match(tool.description ?? "", /Omitting all\/--tools respects ordinary protections/i)
})
