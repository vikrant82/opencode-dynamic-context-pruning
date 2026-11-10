import "./prune-env"
import assert from "node:assert/strict"
import test from "node:test"
import { buildPruneConfig, testLogger } from "./prune-helpers"
import { createCommandExecuteHandler } from "../lib/hooks"
import { SessionStateStore } from "../lib/state"
import { loadSessionState } from "../lib/state/persistence"

function makeHandler(sent: string[], messages: any[] = []) {
    const store = new SessionStateStore()
    const state = store.get("session-dispatch")
    state.currentTurn = 200
    state.sessionId = "session-dispatch"
    const logger = testLogger()
    const config = buildPruneConfig()
    const client = {
        session: {
            messages: async () => ({ data: messages }),
            get: async () => ({ data: { parentID: null } }),
            prompt: async (req: any) => {
                for (const part of req?.body?.parts ?? []) {
                    if (part?.type === "text") sent.push(part.text)
                }
                return {}
            },
        },
    }
    const handler = createCommandExecuteHandler(client, store, logger, config, "/tmp", {
        global: undefined,
        agents: {},
    })
    return { store, handler, client, config, logger }
}

async function runSubcommand(handler: any, arguments_: string, sessionID = "session-dispatch") {
    const output = { parts: [{ type: "text", text: arguments_ }] as any[] }
    try {
        await handler({ command: "dcp", sessionID, arguments: arguments_ }, output)
        return { output, thrown: undefined as string | undefined }
    } catch (err) {
        return { output, thrown: (err as Error).message }
    }
}

const lifecycleSessionID = `session-prune-lifecycle-${process.pid}-${Date.now()}`

function lifecycleMessages(): any[] {
    const tools = [
        ["call_question", "question", "question output ".repeat(800)],
        ["call_edit", "edit", "edit output ".repeat(700)],
        ["call_bash", "bash", "bash output ".repeat(600)],
        ["call_grep", "grep", "grep output ".repeat(500)],
        ["call_glob", "glob", "glob output ".repeat(400)],
        ["call_read", "read", "read output ".repeat(300)],
        ["call_tail", "tail", "tail output ".repeat(200)],
    ]
    const messages = tools.map(([callID, tool, text], index) => ({
        info: {
            id: `msg_${callID}`,
            sessionID: lifecycleSessionID,
            role: "assistant",
            time: { created: index + 1 },
        },
        parts: [
            { type: "step-start" },
            {
                type: "tool",
                callID,
                tool,
                state: { status: "completed", input: {}, output: text },
            },
        ],
    }))
    messages.push({
        info: {
            id: "msg_final_step",
            sessionID: lifecycleSessionID,
            role: "assistant",
            time: { created: tools.length + 1 },
        },
        parts: [{ type: "step-start" }],
    })
    return messages
}

test("prune preview persists across real handler recreation and top-5 inherits --tools", async () => {
    const messages = lifecycleMessages()
    const firstSent: string[] = []
    const first = makeHandler(firstSent, messages)
    const previewRun = await runSubcommand(
        first.handler,
        "prune --older-than 1 --tools * --dry-run",
        lifecycleSessionID,
    )
    assert.equal(previewRun.thrown, "__DCP_PRUNE_HANDLED__")
    assert.ok(firstSent.join("\n").includes("Eligible: 7 tool(s) older than 1 steps"))
    assert.ok(firstSent.join("\n").includes("question"))

    const persistedPreview = await loadSessionState(lifecycleSessionID, testLogger())
    const preview = persistedPreview?.prune.preview
    if (!preview) throw new Error("Expected the prune preview to be persisted")
    assert.deepEqual(
        preview.groups.map((group) => group.ids[0]),
        [
            "call_question",
            "call_edit",
            "call_bash",
            "call_grep",
            "call_glob",
            "call_read",
            "call_tail",
        ],
    )
    assert.equal(first.store.peek(lifecycleSessionID)?.prune.tools.size, 0)
    assert.equal(
        persistedPreview?.prune.tools && Object.keys(persistedPreview.prune.tools).length,
        0,
    )

    const secondSent: string[] = []
    const second = makeHandler(secondSent, messages)
    const applyRun = await runSubcommand(
        second.handler,
        "prune --older-than 1 --top-5",
        lifecycleSessionID,
    )
    assert.equal(applyRun.thrown, "__DCP_PRUNE_HANDLED__")
    assert.ok(secondSent.join("\n").includes("Pruned 5 tool(s)"))
    assert.ok(!secondSent.join("\n").includes("No saved prune preview"))

    const expectedIds = ["call_question", "call_edit", "call_bash", "call_grep", "call_glob"]
    const appliedState = second.store.peek(lifecycleSessionID)!
    assert.deepEqual(appliedState.prune.batches[0]?.toolIds, expectedIds)
    assert.deepEqual([...appliedState.prune.tools.keys()].sort(), [...expectedIds].sort())
    assert.ok(appliedState.prune.explicitTools.has("call_question"))
    assert.ok(appliedState.prune.explicitTools.has("call_edit"))
    assert.ok(!appliedState.prune.tools.has("call_read"))
    assert.ok(!appliedState.prune.tools.has("call_tail"))
    assert.equal(appliedState.prune.batches[0]?.selector, "older-than 1, tools: *, top: 5")
    assert.equal(appliedState.prune.preview, null)
    const persistedApply = await loadSessionState(lifecycleSessionID, testLogger())
    assert.equal(persistedApply?.prune.preview, null)
    assert.deepEqual(persistedApply?.prune.batches?.[0]?.toolIds, expectedIds)
})

test("default prune preview excludes built-in question and edit tools", async () => {
    const sessionID = `${lifecycleSessionID}-default-skip`
    const messages = lifecycleMessages().map((message) => ({
        ...message,
        info: { ...message.info, sessionID },
    }))
    const { handler } = makeHandler([], messages)
    const result = await runSubcommand(handler, "prune --older-than 1 --dry-run", sessionID)
    assert.equal(result.thrown, "__DCP_PRUNE_HANDLED__")
    const persisted = await loadSessionState(sessionID, testLogger())
    assert.ok(persisted?.prune.preview)
    assert.ok(
        !persisted?.prune.preview?.groups.some((group) =>
            ["question", "edit"].includes(group.tool),
        ),
    )
})

test("top-N prune without a saved preview selects fresh ranked rows", async () => {
    const sessionID = `${lifecycleSessionID}-missing-preview`
    const messages = lifecycleMessages().map((message) => ({
        ...message,
        info: { ...message.info, sessionID },
    }))
    const sent: string[] = []
    const { store, handler } = makeHandler(sent, messages)
    const result = await runSubcommand(handler, "prune --older-than 1 --top-5", sessionID)
    assert.equal(result.thrown, "__DCP_PRUNE_HANDLED__")
    assert.equal(store.peek(sessionID)?.prune.tools.size, 5)
    assert.equal(store.peek(sessionID)?.prune.batches.length, 1)
})

const handledCases: Array<{ arguments_: string; marker: string }> = [
    { arguments_: "context", marker: "__DCP_CONTEXT_HANDLED__" },
    { arguments_: "stats", marker: "__DCP_STATS_HANDLED__" },
    { arguments_: "prune --older-than 5 --dry-run", marker: "__DCP_PRUNE_HANDLED__" },
    { arguments_: "unprune", marker: "__DCP_UNPRUNE_HANDLED__" },
    { arguments_: "topics", marker: "__DCP_TOPICS_HANDLED__" },
    { arguments_: "decompress", marker: "__DCP_DECOMPRESS_HANDLED__" },
    { arguments_: "help", marker: "__DCP_HELP_HANDLED__" },
    { arguments_: "bogus-subcommand", marker: "__DCP_HELP_HANDLED__" },
]

for (const { arguments_, marker } of handledCases) {
    test(`/dcp ${arguments_} throws ${marker} so arguments are not sent to the model`, async () => {
        const sent: string[] = []
        const { handler } = makeHandler(sent)
        const { thrown } = await runSubcommand(handler, arguments_)
        assert.equal(thrown, marker)
    })
}

test("/dcp topics lists local compressible topics and supports --llm with delegatedCompress.model out-of-band", async () => {
    const topicMessages = [
        {
            info: {
                id: "u1",
                sessionID: "session-dispatch",
                role: "user",
                model: { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
                time: { created: 1 },
            },
            parts: [{ type: "text", text: "Investigate DCP session token discrepancy" }],
        },
        {
            info: {
                id: "a1",
                sessionID: "session-dispatch",
                role: "assistant",
                time: { created: 2 },
            },
            parts: [
                {
                    type: "tool",
                    callID: "call_read_1",
                    tool: "read",
                    state: {
                        status: "completed",
                        input: { filePath: "/repo/lib/config.ts" },
                        output: "config contents ".repeat(900),
                    },
                },
            ],
        },
        {
            info: {
                id: "u2",
                sessionID: "session-dispatch",
                role: "user",
                model: { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
                time: { created: 3 },
            },
            parts: [{ type: "text", text: "Implement /dcp topics command" }],
        },
        {
            info: {
                id: "a2",
                sessionID: "session-dispatch",
                role: "assistant",
                time: { created: 4 },
            },
            parts: [
                {
                    type: "tool",
                    callID: "call_edit_2",
                    tool: "edit",
                    state: {
                        status: "completed",
                        input: { filePath: "/repo/lib/commands/topics.ts" },
                        output: "edited topics.ts ".repeat(900),
                    },
                },
            ],
        },
    ]

    const sent: string[] = []
    const { handler, client, config } = makeHandler(sent, topicMessages)
    config.delegatedCompress.model = "github-copilot/gpt-5.6-luna"

    let localThrown: string | undefined
    try {
        await handler(
            { command: "dcp", sessionID: "session-dispatch", arguments: "topics" },
            { parts: [] },
        )
    } catch (err) {
        localThrown = (err as Error).message
    }
    assert.equal(localThrown, "__DCP_TOPICS_HANDLED__")
    const localReport = sent.join("\n")
    assert.ok(localReport.includes("Mode: Local (instant)"))
    assert.ok(localReport.includes("Configured delegatedCompress.model: github-copilot/gpt-5.6-luna"))
    assert.ok(localReport.includes("#1  (~"))
    assert.ok(!localReport.includes("m0001"))
    assert.ok(localReport.includes("Topic: Investigate DCP session token discrepancy"))
    assert.ok(
        localReport.includes(
            'Run: dcp_compress({ args: "--rows 1 --keep \\"Investigate DCP session token discrepancy\\"" })',
        ),
    )
    assert.ok(localReport.includes("#2  (~"))
    assert.ok(localReport.includes("Topic: Implement /dcp topics command"))

    // Test --llm out-of-band ephemeral session
    sent.length = 0
    const createdSessions: string[] = []
    const deletedSessions: string[] = []
    let capturedPromptModel: any = null
    ;(client.session as any).create = async () => {
        createdSessions.push("temp-llm-session")
        return { data: { id: "temp-llm-session" } }
    }
    ;(client.session as any).delete = async (req: any) => {
        deletedSessions.push(req?.path?.id)
        return {}
    }
    const origPrompt = client.session.prompt
    client.session.prompt = async (req: any) => {
        if (req?.path?.id === "temp-llm-session") {
            capturedPromptModel = req?.body?.model
            return {
                data: {
                    parts: [
                        {
                            type: "text",
                            text: JSON.stringify([
                                {
                                    startRef: "m0001",
                                    endRef: "m0002",
                                    title: "Session Token Discrepancy Diagnosis",
                                    summary: "Inspected config.ts and diagnosed token discrepancy.",
                                },
                                {
                                    startRef: "m0003",
                                    endRef: "m0004",
                                    title: "Compress Topics Command Implementation",
                                    summary: "Added topics.ts command handler.",
                                },
                            ]),
                        },
                    ],
                },
            }
        }
        return origPrompt(req)
    }

    let llmThrown: string | undefined
    try {
        await handler(
            { command: "dcp", sessionID: "session-dispatch", arguments: "topics --llm" },
            { parts: [] },
        )
    } catch (err) {
        llmThrown = (err as Error).message
    }
    assert.equal(llmThrown, "__DCP_TOPICS_HANDLED__")
    assert.deepEqual(createdSessions, ["temp-llm-session"])
    assert.deepEqual(deletedSessions, ["temp-llm-session"])
    assert.deepEqual(capturedPromptModel, {
        providerID: "github-copilot",
        modelID: "gpt-5.6-luna",
    })
    const llmReport = sent.join("\n")
    assert.ok(llmReport.includes("Mode: LLM (github-copilot/gpt-5.6-luna)"))
    assert.ok(llmReport.includes("Topic: Session Token Discrepancy Diagnosis"))
    assert.ok(llmReport.includes("Summary: Inspected config.ts and diagnosed token discrepancy."))
    assert.ok(llmReport.includes("Topic: Compress Topics Command Implementation"))
})

test("context command dispatch forwards --full to show all breakdown rows instead of top-8 truncation", async () => {
    const sent: string[] = []
    const messages = [
        {
            info: {
                id: "u_ctx",
                sessionID: "session-dispatch",
                role: "user",
                time: { created: 1 },
            },
            parts: [{ id: "u_ctx_p", type: "text", text: "Hello" }],
        },
        {
            info: {
                id: "a_ctx",
                sessionID: "session-dispatch",
                role: "assistant",
                modelID: "claude-3-5-sonnet",
                providerID: "anthropic",
                time: { created: 2, completed: 3 },
                tokens: {
                    input: 200,
                    output: 50,
                    reasoning: 0,
                    cache: { read: 0, write: 1800 },
                },
            },
            parts: [{ id: "a_ctx_p", type: "text", text: "Hi" }],
        },
    ]
    const { store, handler } = makeHandler(sent, messages)
    const state = store.get("session-dispatch")!
    state.rawSystemPromptTokens = 1000
    state.rawSystemPromptBreakdown = {
        instructions: 200,
        instructionFiles: [{ label: "/repo/AGENTS.md", tokens: 200 }],
        skills: 500,
        skillCount: 10,
        skillItems: Array.from({ length: 10 }, (_, idx) => ({
            label: `skill_${String(idx + 1).padStart(2, "0")}`,
            tokens: 50,
        })),
        agentAndEnv: 300,
        agentPrompt: 200,
        codeMode: 0,
        mcpInstructions: 0,
        mcpInstructionItems: [],
        envAndModel: 100,
        other: 0,
    }
    state.rawToolSchemaGroups = [
        {
            label: "Core & plugins",
            tokens: 800,
            toolCount: 10,
            tools: Array.from({ length: 10 }, (_, idx) => ({
                label: `tool_${String(idx + 1).padStart(2, "0")}`,
                tokens: 80,
            })),
        },
    ]

    const defaultRun = await runSubcommand(handler, "context")
    assert.equal(defaultRun.thrown, "__DCP_CONTEXT_HANDLED__")
    assert.equal(sent.length, 1)
    assert.match(sent[0], /├─ skill_08/)
    assert.doesNotMatch(sent[0], /skill_09/)
    assert.match(sent[0], /└─ 2 more/)

    sent.length = 0
    const fullRun = await runSubcommand(handler, "context --full")
    assert.equal(fullRun.thrown, "__DCP_CONTEXT_HANDLED__")
    assert.equal(sent.length, 1)
    assert.match(sent[0], /├─ skill_09/)
    assert.match(sent[0], /└─ skill_10/)
    assert.match(sent[0], /└─ tool_10/)
    assert.doesNotMatch(sent[0], /└─ 2 more/)
})
