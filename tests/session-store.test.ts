import assert from "node:assert/strict"
import test from "node:test"
import { tmpdir } from "node:os"
import { SessionStateStore } from "../lib/state"
import {
    createChatMessageTransformHandler,
    createSystemPromptHandler,
    createEventHandler,
} from "../lib/hooks"
import { renderSystemPrompt } from "../lib/prompts"
import { buildProtectedToolsExtension } from "../lib/prompts/extensions/system"
import { PromptStore } from "../lib/prompts/store"
import { buildPruneConfig, testLogger } from "./prune-helpers"

function messages(sessionID: string): any[] {
    return [
        {
            info: {
                id: `${sessionID}-user`,
                sessionID,
                role: "user",
                model: { providerID: "test", modelID: "test" },
                time: { created: 1 },
            },
            parts: [{ type: "text", text: "question" }],
        },
        {
            info: {
                id: `${sessionID}-assistant`,
                sessionID,
                role: "assistant",
                model: { providerID: "test", modelID: "test" },
                time: { created: 2 },
            },
            parts: [{ type: "text", text: "answer" }],
        },
    ]
}

function createSystemPromptFixture(config = buildPruneConfig()) {
    const logger = testLogger()
    const store = new SessionStateStore()
    const prompts = new PromptStore(logger, tmpdir())
    const handler = createSystemPromptHandler(store, logger, config, prompts)
    return { config, handler, prompts, store }
}

function makeTransform(store: SessionStateStore, delays?: Record<string, number>) {
    const config = buildPruneConfig()
    config.manualMode.enabled = false
    config.experimental.allowSubAgents = true
    const client = {
        session: {
            get: async ({ path: { id } }: any) => {
                if (delays?.[id]) await new Promise((resolve) => setTimeout(resolve, delays[id]))
                return { data: { parentID: id === "child" ? "parent" : null } }
            },
        },
    }
    const handler = createChatMessageTransformHandler(
        client,
        store,
        testLogger(),
        config,
        {
            reload() {},
            getRuntimePrompts: () => ({
                manualExtension: "",
                subagentExtension: "",
                system: "",
                contextLimitNudge: "",
                turnNudge: "",
                iterationNudge: "",
            }),
        } as any,
        { global: undefined, agents: {} },
        "/tmp",
    )
    return async (id: string) => {
        const output = { messages: messages(id) }
        await handler({}, output)
        return output.messages
    }
}

test("ensureInitialized shares concurrent initialization and retries after failure", async () => {
    const store = new SessionStateStore()
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const initialize = async () => {
        calls++
        await gate
    }
    const one = store.ensureInitialized("same", initialize)
    const two = store.ensureInitialized("same", initialize)
    release()
    assert.equal(await one, await two)
    assert.equal(calls, 1)
    await assert.rejects(
        store.ensureInitialized("retry", async () => {
            throw new Error("fail")
        }),
    )
    await store.ensureInitialized("retry", async () => {
        calls++
    })
    assert.equal(calls, 2)
})

test("LRU eviction honors capacity and protects sessions initializing in flight", async () => {
    const store = new SessionStateStore(2)
    const a = store.get("a")
    store.get("b")
    store.get("a")
    store.get("c")
    assert.equal(store.peek("b"), undefined)
    assert.equal(store.peek("a"), a)

    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const inFlight = store.ensureInitialized("pending", async () => gate)
    store.get("latest")
    assert.ok(store.peek("pending"))
    release()
    await inFlight
    assert.ok(store.peek("pending"))
    assert.equal(store.peek("a"), undefined)
})

test("parent aliases and result cache survive child transforms; system hook selects parent", async () => {
    const store = new SessionStateStore()
    const transform = makeTransform(store)
    const first = await transform("parent")
    const parent = store.peek("parent")!
    parent.subAgentResultCache.set("task-call", "cached result")
    const aliases = [...parent.messageIds.byRawId]
    const firstUser = (first[0].parts[0] as any).text

    const child = await transform("child")
    assert.doesNotMatch((child[0].parts[0] as any).text, /dcp-message-id/)
    const third = await transform("parent")
    assert.equal((third[0].parts[0] as any).text, firstUser)
    assert.deepEqual([...parent.messageIds.byRawId], aliases)
    assert.equal(parent.subAgentResultCache.get("task-call"), "cached result")

    const system = createSystemPromptHandler(store, testLogger(), buildPruneConfig(), {
        reload() {},
        getRuntimePrompts: () => ({ manualExtension: "", subagentExtension: "", system: "" }),
    } as any)
    await system({ sessionID: "parent", model: { limit: { context: 123 } } }, { system: [] })
    assert.equal(parent.modelContextLimit, 123)
    assert.equal(store.peek("child")?.modelContextLimit, undefined)
})

test("configured manual mode injects manual-mode system prompt into empty and populated host system arrays without a session ID", async () => {
    const config = buildPruneConfig()
    config.manualMode.enabled = true
    const { handler, prompts } = createSystemPromptFixture(config)
    const expectedDcpPrompt = renderSystemPrompt(
        prompts.getRuntimePrompts(),
        buildProtectedToolsExtension(config.compress.protectedTools),
        true,
    )

    const emptyOutput = { system: [] as string[] }
    await handler({ model: { limit: { context: 123 } } }, emptyOutput)
    assert.deepEqual(emptyOutput.system, [expectedDcpPrompt])
    assert.match(expectedDcpPrompt, /Manual compression mode is active\./)
    assert.doesNotMatch(expectedDcpPrompt, /COMPRESS WHEN/)
    assert.doesNotMatch(expectedDcpPrompt, /Manage context continuously/)

    const hostSystem = ["host system instruction", "provider-specific system instruction"]
    const populatedOutput = { system: [...hostSystem] }
    await handler({ model: { limit: { context: 123 } } }, populatedOutput)
    assert.deepEqual(populatedOutput.system, [
        hostSystem[0],
        `${hostSystem[1]}\n\n${expectedDcpPrompt}`,
    ])
})

test("initialized manual session overrides config off, caches model context, and appends manual-mode extension", async () => {
    const config = buildPruneConfig()
    config.manualMode.enabled = false
    config.compress.protectedTools = ["task"]
    const { handler, prompts, store } = createSystemPromptFixture(config)
    const sessionID = "manual-session"
    const state = await store.ensureInitialized(sessionID, async (sessionState) => {
        sessionState.sessionId = sessionID
        sessionState.manualMode = "active"
    })
    const hostSystem = ["host system instruction", "provider-specific system instruction"]
    const output = { system: [...hostSystem] }
    const expectedDcpPrompt = renderSystemPrompt(
        prompts.getRuntimePrompts(),
        buildProtectedToolsExtension(config.compress.protectedTools),
        true,
    )

    await handler({ sessionID, model: { limit: { context: 200_000 } } }, output)

    assert.deepEqual(output.system, [hostSystem[0], `${hostSystem[1]}\n\n${expectedDcpPrompt}`])
    assert.match(expectedDcpPrompt, /Manual compression mode is active\./)
    assert.match(expectedDcpPrompt, /The following tools are environment-managed: `task`\./)
    assert.doesNotMatch(expectedDcpPrompt, /THE PHILOSOPHY OF COMPRESS/)
    assert.doesNotMatch(expectedDcpPrompt, /COMPRESS WHEN/)
    assert.doesNotMatch(expectedDcpPrompt, /Manage context continuously/)
    assert.equal(state.modelContextLimit, 200_000)
})

test("initialized manual-off session keeps normal base and protected-tool injection despite config on", async () => {
    const config = buildPruneConfig()
    config.manualMode.enabled = true
    config.compress.protectedTools = ["task"]
    const { handler, prompts, store } = createSystemPromptFixture(config)
    const sessionID = "manual-off-session"
    await store.ensureInitialized(sessionID, async (sessionState) => {
        sessionState.sessionId = sessionID
        sessionState.manualMode = false
    })

    const hostSystem = ["host system instruction", "provider-specific system instruction"]
    const output = { system: [...hostSystem] }
    const expectedDcpPrompt = renderSystemPrompt(
        prompts.getRuntimePrompts(),
        buildProtectedToolsExtension(config.compress.protectedTools),
        false,
    )

    await handler({ sessionID, model: { limit: { context: 200_000 } } }, output)

    assert.deepEqual(output.system, [hostSystem[0], `${hostSystem[1]}\n\n${expectedDcpPrompt}`])
    assert.match(expectedDcpPrompt, /COMPRESS WHEN/)
    assert.match(expectedDcpPrompt, /Manage context continuously/)
    assert.match(expectedDcpPrompt, /Evaluate conversation signal-to-noise REGULARLY/)
    assert.match(expectedDcpPrompt, /The following tools are environment-managed: `task`\./)
    assert.doesNotMatch(expectedDcpPrompt, /Manual compression mode is active\./)
})

test("first compaction appended after a non-compacted transform resets state", async () => {
    const store = new SessionStateStore()
    const messages_ = messages("parent")
    const handler = createChatMessageTransformHandler(
        {
            session: {
                get: async () => ({ data: { parentID: null } }),
            },
        },
        store,
        testLogger(),
        buildPruneConfig(),
        {
            reload() {},
            getRuntimePrompts: () => ({
                manualExtension: "",
                subagentExtension: "",
                system: "",
                contextLimitNudge: "",
                turnNudge: "",
                iterationNudge: "",
            }),
        } as any,
        { global: undefined, agents: {} },
        "/tmp",
    )
    await handler({}, { messages: messages_ })
    const state = store.peek("parent")!
    state.messageIds.byRawId.set("stale", "m9999")
    state.messageIds.byRef.set("m9999", "stale")
    messages_.push({
        info: {
            id: "compaction",
            sessionID: "parent",
            role: "assistant",
            summary: true,
            time: { created: 10 },
        } as any,
        parts: [{ type: "text", text: "summary" } as any],
    })
    await handler({}, { messages: messages_ })
    assert.equal(state.lastCompaction, 10)
    assert.equal(state.messageIds.byRawId.has("stale"), false)
})

test("uninitialized event-created state honors manual config and appends manual-mode prompt without marking initialized", async () => {
    const config = buildPruneConfig()
    config.manualMode.enabled = true
    const { handler: system, prompts, store } = createSystemPromptFixture(config)
    const eventHandler = createEventHandler(store, testLogger())
    await eventHandler({
        event: {
            type: "message.part.updated",
            properties: {
                part: {
                    type: "tool",
                    tool: "compress",
                    sessionID: "event-session",
                    state: { status: "pending" },
                },
            },
        },
    })
    assert.ok(store.peek("event-session"))
    assert.equal(store.peekInitialized("event-session"), undefined)

    const hostSystem = ["host system instruction", "provider-specific system instruction"]
    const output = { system: [...hostSystem] }
    const expectedDcpPrompt = renderSystemPrompt(
        prompts.getRuntimePrompts(),
        buildProtectedToolsExtension(config.compress.protectedTools),
        true,
    )
    await system({ sessionID: "event-session", model: { limit: { context: 100 } } }, output)
    assert.deepEqual(output.system, [hostSystem[0], `${hostSystem[1]}\n\n${expectedDcpPrompt}`])
    assert.equal(store.peekInitialized("event-session"), undefined)
})

test("system hook refreshes persisted manual mode and transform suppresses compression cues only when manualMode is active", async () => {
    const { saveManualModeSetting } = await import("../lib/state")
    const logger = testLogger()
    const config = buildPruneConfig()
    config.manualMode.enabled = false
    config.compress.mode = "message"
    const store = new SessionStateStore()
    const prompts = new PromptStore(logger, tmpdir())
    const sessionID = `persisted-manual-${process.pid}-${Date.now()}`

    await saveManualModeSetting(sessionID, true, logger)

    const client = {
        session: {
            get: async () => ({ data: { parentID: null } }),
            messages: async () => ({ data: messages(sessionID) }),
        },
    }
    const system = createSystemPromptHandler(store, logger, config, prompts, client)
    const sysOut = { system: ["base"] }
    await system({ sessionID, model: { limit: { context: 120_000 } } }, sysOut)
    assert.equal(store.peekInitialized(sessionID)?.manualMode, "active")
    assert.match(sysOut.system[0]!, /Manual compression mode is active\./)
    assert.doesNotMatch(sysOut.system[0]!, /THE PHILOSOPHY OF COMPRESS/)
    assert.doesNotMatch(sysOut.system[0]!, /COMPRESS WHEN/)
    assert.doesNotMatch(sysOut.system[0]!, /Manage context continuously/)

    // Transform while manualMode === "active" omits <dcp-message-id> and priority= cues
    const transform = createChatMessageTransformHandler(
        client,
        store,
        logger,
        config,
        prompts,
        { global: undefined, agents: {} },
        tmpdir(),
    )
    const activeMsgs = messages(sessionID)
    await transform({}, { messages: activeMsgs })
    assert.doesNotMatch((activeMsgs[0].parts[0] as any).text, /<dcp-message-id>/)
    assert.doesNotMatch((activeMsgs[0].parts[0] as any).text, /priority=/)

    // When manualMode === "compress-pending", transform injects <dcp-message-id> and priority= cues
    store.peekInitialized(sessionID)!.manualMode = "compress-pending"
    const pendingMsgs = messages(sessionID)
    await transform({}, { messages: pendingMsgs })
    assert.match(
        (pendingMsgs[0].parts[0] as any).text,
        /<dcp-message-id priority="low">m0001<\/dcp-message-id>/,
    )

    // Persisted manual off refreshes initialized state on next system hook call
    await saveManualModeSetting(sessionID, false, logger)
    store.peekInitialized(sessionID)!.manualMode = "active"
    const sysOutOff = { system: ["base"] }
    await system({ sessionID, model: { limit: { context: 120_000 } } }, sysOutOff)
    assert.equal(store.peekInitialized(sessionID)?.manualMode, false)
    assert.doesNotMatch(sysOutOff.system[0]!, /Manual compression mode is active\./)
    assert.match(sysOutOff.system[0]!, /COMPRESS WHEN/)
    assert.match(sysOutOff.system[0]!, /Manage context continuously/)
})

test("crossing concurrent initialization keeps parent aliases independent of child lookup", async () => {
    const soloStore = new SessionStateStore()
    await makeTransform(soloStore)("parent")
    const store = new SessionStateStore()
    const transform = makeTransform(store, { parent: 20, child: 1 })
    const [parentMessages, childMessages] = await Promise.all([
        transform("parent"),
        transform("child"),
    ])
    assert.match((parentMessages[0].parts[0] as any).text, /dcp-message-id/)
    assert.doesNotMatch((childMessages[0].parts[0] as any).text, /dcp-message-id/)
    assert.deepEqual(
        [...store.peek("parent")!.messageIds.byRawId],
        [...soloStore.peek("parent")!.messageIds.byRawId],
    )
})
