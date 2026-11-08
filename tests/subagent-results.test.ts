import assert from "node:assert/strict"
import test from "node:test"
import { injectExtendedSubAgentResults } from "../lib/messages/inject/subagent-results"
import { createSessionState, SessionStateStore, type WithParts } from "../lib/state"
import { testLogger, toolMessage, buildPruneConfig, fakeClient, addTool } from "./prune-helpers"
import { handlePruneCommand, handleUnpruneCommand } from "../lib/commands/prune"
import { createChatMessageTransformHandler } from "../lib/hooks"
import { PromptStore } from "../lib/prompts/store"
import { PRUNED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/prune"

function taskPart(callID: string, sessionId: string, end: number): WithParts {
    const message = toolMessage(callID, "task", "<task_result>placeholder</task_result>")
    const part = message.parts[0] as any
    part.state.time = { end }
    part.state.metadata = { sessionId }
    return message
}

function childMessage(id: string, created: number, text: string, compress = false): WithParts {
    return {
        info: { id, sessionID: "child", role: "assistant", time: { created } } as any,
        parts: [
            ...(compress
                ? [{ type: "tool", tool: "compress", state: { status: "completed" } } as any]
                : []),
            { type: "text", text },
        ],
    }
}

test("task call results are bounded by call end and stable after restart", async () => {
    const children = [childMessage("a1", 10, "answer 1"), childMessage("a2", 20, "answer 2")]
    const parent = [taskPart("call-1", "child", 15), taskPart("call-2", "child", 25)]
    const run = async (state: ReturnType<typeof createSessionState>) =>
        injectExtendedSubAgentResults(
            { session: { messages: async () => ({ data: children }) } },
            state,
            testLogger(),
            parent,
            true,
        )

    await run(createSessionState())
    const firstOutputs = parent.map((message) => (message.parts[0] as any).state.output)
    assert.match(firstOutputs[0], /answer 1/)
    assert.doesNotMatch(firstOutputs[0], /answer 2/)
    assert.match(firstOutputs[1], /answer 2/)

    const restarted = [taskPart("call-1", "child", 15), taskPart("call-2", "child", 25)]
    await injectExtendedSubAgentResults(
        { session: { messages: async () => ({ data: children }) } },
        createSessionState(),
        testLogger(),
        restarted,
        true,
    )
    assert.deepEqual(
        restarted.map((message) => (message.parts[0] as any).state.output),
        firstOutputs,
    )
})

test("bounded final text joins the preceding compressed assistant text", async () => {
    const message = childMessage("compressed", 10, "earlier summary", true)
    const final = childMessage("final", 20, "final answer")
    const task = taskPart("call-1", "child", 20)
    await injectExtendedSubAgentResults(
        { session: { messages: async () => ({ data: [message, final] }) } },
        createSessionState(),
        testLogger(),
        [task],
        true,
    )
    const output = (task.parts[0] as any).state.output
    assert.match(output, /earlier summary/)
    assert.match(output, /final answer/)
})

test("empty bounded result is cached and not fetched again", async () => {
    let calls = 0
    const task = taskPart("call-empty", "child", 5)
    const messages = [childMessage("later", 10, "too late")]
    const client = {
        session: {
            messages: async () => {
                calls++
                return { data: messages }
            },
        },
    }
    const state = createSessionState()
    const transform = () => injectExtendedSubAgentResults(client, state, testLogger(), [task], true)

    const original = (task.parts[0] as any).state.output
    await transform()
    await transform()
    assert.equal((task.parts[0] as any).state.output, original)
    assert.equal(state.subAgentResultCache.get("call-empty"), "")
    assert.equal(calls, 1)
})

test("background launch placeholder stays unchanged across repeated transforms", async () => {
    const original =
        '<task id="ses_x" state="running">\nBackground task started\n<task_result>The task is working in the background. You will be notified automatically when it finishes…</task_result>\n</task>'
    const launch = toolMessage("call-background", "task", original)
    const part = launch.parts[0] as any
    part.state.time = { end: 10 }
    part.state.metadata = { sessionId: "ses_x" }
    const state = createSessionState()
    const client = {
        session: {
            messages: async () => ({ data: [childMessage("later", 11, "The task completed")] }),
        },
    }

    await injectExtendedSubAgentResults(client, state, testLogger(), [launch], true)
    const firstOutput = part.state.output
    await injectExtendedSubAgentResults(client, state, testLogger(), [launch], true)
    assert.equal(firstOutput, original)
    assert.equal(part.state.output, original)
})

let sequence = 0
for (const [args, expectedInput, findingsRetained] of [
    [["--older-than", "1", "--tools", "task", "--tool-arguments", "--skip-tool-outputs"], {}, true],
    [
        ["--older-than", "1", "--tools", "task", "--tool-arguments", "--skip-subagents-inputs"],
        { prompt: "brief" },
        false,
    ],
    [["all", "--tool-arguments"], { prompt: "brief" }, true],
] as [string[], Record<string, string>, boolean][]) {
    test(`real outbound transform preserves task-result expansion according to default ownership: ${args.join(" ")}`, async () => {
        const sessionId = `ses_task_results_${process.pid}_${++sequence}`
        const store = new SessionStateStore()
        const state = store.get(sessionId)
        state.sessionId = sessionId
        state.currentTurn = 2
        const config = buildPruneConfig()
        config.experimental.allowSubAgents = true
        config.compress.permission = "deny"
        const logger = testLogger()
        const task = taskPart("worker", "child", 15)
        task.info.sessionID = sessionId
        task.info.time.created = 2
        ;(task.parts[0] as any).state.input = { prompt: "brief" }
        task.parts.unshift({ type: "step-start" } as any)
        const user = {
            info: {
                id: "user",
                sessionID: sessionId,
                role: "user",
                agent: "build",
                model: { providerID: "test", modelID: "test" },
                time: { created: 1 },
            },
            parts: [{ type: "text", text: "start" }],
        } as any
        const messages: WithParts[] = [
            user,
            task,
            {
                ...structuredClone(user),
                info: { ...user.info, id: "next", time: { created: 3 } },
            },
            {
                info: {
                    id: "current",
                    sessionID: sessionId,
                    role: "assistant",
                    time: { created: 4 },
                },
                parts: [{ type: "step-start" }],
            } as any,
        ]
        const children = [
            childMessage("finding", 10, "worker finding"),
            childMessage("later", 20, "not yet available"),
        ]
        const source = structuredClone(messages)
        const childSource = structuredClone(children)
        addTool(state, "worker", "task", { turn: 1 })
        const client = {
            ...fakeClient([]),
            session: {
                ...fakeClient([]).session,
                get: async () => ({ data: { parentID: null } }),
                messages: async ({ path }: any) => ({
                    data: structuredClone(path.id === "child" ? children : messages),
                }),
            },
        }
        const command = {
            client,
            state,
            config,
            logger,
            sessionId,
            messages,
            workingDirectory: "/tmp",
        }
        await handlePruneCommand({ ...command, args })
        const transform = createChatMessageTransformHandler(
            client,
            store,
            logger,
            config,
            new PromptStore(logger, "/tmp", false),
            { global: {}, agents: {} },
            "/tmp",
        )
        const outbound = { messages: structuredClone(messages) }
        await transform({}, outbound)
        const part = outbound.messages
            .flatMap((message) => message.parts)
            .find((part) => part.type === "tool" && part.callID === "worker") as any
        assert.deepEqual(part.state.input, expectedInput)
        if (findingsRetained) {
            assert.match(part.state.output, /worker finding/)
            assert.doesNotMatch(part.state.output, /not yet available/)
        } else {
            assert.equal(part.state.output, PRUNED_TOOL_OUTPUT_REPLACEMENT)
        }
        await handleUnpruneCommand({ ...command, args: [] })
        const restored = { messages: structuredClone(messages) }
        await transform({}, restored)
        const restoredPart = restored.messages
            .flatMap((message) => message.parts)
            .find((part) => part.type === "tool" && part.callID === "worker") as any
        assert.deepEqual(restoredPart.state.input, { prompt: "brief" })
        assert.match(restoredPart.state.output, /worker finding/)
        assert.deepEqual(messages, source)
        assert.deepEqual(children, childSource)
    })
}
