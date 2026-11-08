import assert from "node:assert/strict"
import test from "node:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { register } from "node:module"
import {
    buildPruneConfig,
    buildState,
    testLogger,
    fakeClient,
    toolMessage,
    addTool,
} from "./prune-helpers"
import { createSessionState } from "../lib/state"
import { ensureSessionInitialized } from "../lib/state"
import { resetOnCompaction } from "../lib/state/utils"
import { saveSessionState, loadSessionState } from "../lib/state/persistence"
import { resetSessionState } from "../lib/state/state"
import type { SessionState } from "../lib/state/types"
import { handlePruneCommand, handleUnpruneCommand } from "../lib/commands/prune"
import { prune, PRUNED_TOOL_OUTPUT_REPLACEMENT } from "../lib/messages/prune"
import { countTokens } from "../lib/token-utils"

// Match the existing direct-tsx loader convention: use the real jsonc-parser
// ESM source despite its package lacking a module declaration.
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
}
`)}`,
)
const { buildSessionState } = await import("../lib/tui/data")

async function initialize(source: SessionState): Promise<SessionState> {
    const state = createSessionState()
    await ensureSessionInitialized(
        { session: { get: async () => ({ data: { parentID: null } }) } },
        state,
        source.sessionId!,
        testLogger(),
        [],
        false,
    )
    return state
}

async function rewritePersisted(source: SessionState, update: (raw: any) => void): Promise<void> {
    await saveSessionState(source, testLogger())
    const path = join(
        process.env.XDG_DATA_HOME!,
        "opencode/storage/plugin/dcp",
        `${source.sessionId}.json`,
    )
    const raw = JSON.parse(await readFile(path, "utf8"))
    update(raw)
    await writeFile(path, JSON.stringify(raw), "utf8")
}

test("createSessionState initializes empty manual prune state", () => {
    const state = createSessionState()
    assert.deepEqual(state.prune.batches, [])
    assert.equal(state.prune.explicitTools.size, 0)
    assert.deepEqual([...state.prune.toolArguments], [])
    assert.deepEqual([...state.prune.netToolIds], [])
    assert.deepEqual([...state.prune.explicitToolArguments], [])
    assert.deepEqual([...state.prune.notifiedArgumentIds], [])
    assert.deepEqual(state.stats, {
        pruneTokenCounter: 0,
        totalPruneTokens: 0,
        accountingVersion: 2,
        toolDefaultPruneTokens: 0,
        toolArgumentPruneTokens: 0,
        hasLegacyEstimates: false,
    })
})

test("resetOnCompaction clears manual prune batches and explicit tools", () => {
    const state = buildState(10)
    state.prune.explicitTools.add("call_1")
    state.prune.batches.push({
        id: 1,
        at: "2026-08-13T00:00:00.000Z",
        selector: "older-than 5",
        toolIds: ["call_1"],
        estTokens: 100,
    })
    state.prune.preview = { olderThan: 5, groups: [{ tool: "bash", ids: ["call_1"] }] }
    state.prune.toolArguments.set("call_1", -7)
    state.prune.netToolIds.add("call_1")
    state.prune.explicitToolArguments.add("call_1")
    state.prune.notifiedArgumentIds.add("call_1")
    state.stats.toolDefaultPruneTokens = -3
    state.stats.toolArgumentPruneTokens = -7
    state.stats.totalPruneTokens = 90
    state.stats.pruneTokenCounter = 90
    state.stats.hasLegacyEstimates = true
    const stats = { ...state.stats }
    resetOnCompaction(state)
    assert.deepEqual(state.prune.batches, [])
    assert.equal(state.prune.explicitTools.size, 0)
    assert.equal(state.prune.preview, null)
    assert.deepEqual([...state.prune.toolArguments], [])
    assert.deepEqual([...state.prune.netToolIds], [])
    assert.deepEqual([...state.prune.explicitToolArguments], [])
    assert.deepEqual([...state.prune.notifiedArgumentIds], [])
    assert.deepEqual(state.stats, stats)
})

test("prune preview persists and restores across session initialization", async () => {
    const source = buildState(10)
    source.prune.preview = {
        olderThan: 10,
        toolGlobs: ["*"],
        groups: [{ tool: "bash", ids: ["call_preview"] }],
    }
    const logger = testLogger()
    await saveSessionState(source, logger)
    const loaded = await loadSessionState(source.sessionId!, logger)
    assert.deepEqual(loaded?.prune.preview, source.prune.preview)

    const state = createSessionState()
    await ensureSessionInitialized(
        { session: { get: async () => ({ data: { parentID: null } }) } } as any,
        state,
        source.sessionId!,
        logger,
        [],
        false,
    )
    assert.deepEqual(state.prune.preview, source.prune.preview)
})

test("manual prune batches and explicit tools persist across save/load", async () => {
    const state = buildState(10)
    state.prune.tools.set("call_9", 250)
    state.prune.explicitTools.add("call_9")
    state.prune.batches.push({
        id: 3,
        at: "2026-08-13T00:00:00.000Z",
        selector: "older-than 150, tools: serena_*",
        toolIds: ["call_9"],
        estTokens: 250,
    })
    const logger = testLogger()
    await saveSessionState(state, logger)
    const loaded = await loadSessionState(state.sessionId!, logger)
    assert.ok(loaded)
    assert.deepEqual(loaded!.prune.batches, [
        {
            id: 3,
            at: "2026-08-13T00:00:00.000Z",
            selector: "older-than 150, tools: serena_*",
            toolIds: ["call_9"],
            estTokens: 250,
        },
    ])
    assert.deepEqual(loaded!.prune.explicitTools, ["call_9"])
})

test("component marks, signed estimates and preview mode survive restart", async () => {
    const source = buildState(10)
    source.prune.tools.set("default", -3)
    source.prune.netToolIds.add("default")
    source.prune.toolArguments.set("arguments", 12)
    source.prune.explicitToolArguments.add("arguments")
    source.prune.notifiedArgumentIds.add("arguments")
    source.prune.preview = {
        olderThan: 2,
        groups: [{ tool: "bash", ids: ["arguments"] }],
        toolArguments: true,
    }
    source.prune.batches = [
        {
            id: 1,
            at: "2026-10-08",
            selector: "*",
            toolIds: ["default"],
            argumentToolIds: ["arguments"],
            defaultEstTokens: -3,
            argumentEstTokens: 12,
            estTokens: 9,
            accountingVersion: 2,
        },
    ]
    source.stats = {
        accountingVersion: 2,
        pruneTokenCounter: 9,
        totalPruneTokens: 9,
        toolDefaultPruneTokens: -3,
        toolArgumentPruneTokens: 12,
        hasLegacyEstimates: false,
    }
    await saveSessionState(source, testLogger())
    const restored = await initialize(source)
    assert.deepEqual([...restored.prune.tools], [["default", -3]])
    assert.deepEqual([...restored.prune.toolArguments], [["arguments", 12]])
    assert.deepEqual([...restored.prune.netToolIds], ["default"])
    assert.deepEqual([...restored.prune.explicitToolArguments], ["arguments"])
    assert.deepEqual([...restored.prune.notifiedArgumentIds], ["arguments"])
    assert.deepEqual(restored.prune.batches, source.prune.batches)
    assert.deepEqual(restored.prune.preview, source.prune.preview)
    assert.deepEqual(restored.stats, source.stats)
})

test("arguments-first batches survive restart and undo only their independently owned components", async () => {
    const state = buildState(20)
    const logger = testLogger()
    const config = buildPruneConfig()
    const source = toolMessage("worker", "task", "finding")
    source.info.sessionID = state.sessionId!
    ;(source.parts[0] as any).state.input = { prompt: "brief" }
    addTool(state, "worker", "task", { turn: 1 })
    const messages = [source]
    const original = structuredClone(messages)
    const command = {
        state,
        logger,
        config,
        messages,
        client: fakeClient([]),
        sessionId: state.sessionId!,
        workingDirectory: "/tmp",
    }
    const argumentTokens = countTokens('{"prompt":"brief"} finding') - countTokens("{} finding")
    const defaultTokens =
        countTokens("{} finding") - countTokens("{} " + PRUNED_TOOL_OUTPUT_REPLACEMENT)
    await handlePruneCommand({
        ...command,
        args: ["--older-than", "1", "--tools", "task", "--tool-arguments", "--skip-tool-outputs"],
    })
    await handlePruneCommand({ ...command, args: ["--older-than", "1", "--tools", "task"] })
    const persisted = await loadSessionState(state.sessionId!, logger)
    assert.deepEqual(
        persisted?.prune.batches?.map((batch) => [batch.toolIds, batch.argumentToolIds]),
        [
            [[], ["worker"]],
            [["worker"], []],
        ],
    )
    assert.doesNotMatch(JSON.stringify(persisted), /brief|finding/)
    let restored = await initialize(state)
    assert.equal(restored.stats.totalPruneTokens, argumentTokens + defaultTokens)
    assert.equal(restored.stats.toolDefaultPruneTokens, defaultTokens)
    assert.equal(restored.stats.toolArgumentPruneTokens, argumentTokens)
    await handleUnpruneCommand({ ...command, state: restored, args: [] })
    restored = await initialize(state)
    const argumentsOnly = structuredClone(messages)
    prune(restored, logger, config, argumentsOnly)
    assert.deepEqual((argumentsOnly[0].parts[0] as any).state.input, {})
    assert.equal((argumentsOnly[0].parts[0] as any).state.output, "finding")
    assert.equal(restored.stats.totalPruneTokens, argumentTokens)
    assert.equal(restored.stats.toolDefaultPruneTokens, 0)
    assert.equal(restored.stats.toolArgumentPruneTokens, argumentTokens)
    await handleUnpruneCommand({ ...command, state: restored, args: [] })
    restored = await initialize(state)
    const outbound = structuredClone(messages)
    prune(restored, logger, config, outbound)
    assert.deepEqual(outbound, original)
    assert.equal(restored.stats.totalPruneTokens, 0)
    assert.equal(restored.stats.toolArgumentPruneTokens, 0)
    assert.equal(restored.prune.tools.size, 0)
    assert.equal(restored.prune.toolArguments.size, 0)
    assert.deepEqual(restored.prune.batches, [])
    assert.deepEqual(messages, original)
})

test("legacy records preserve totals and default ownership without inventing argument savings", async () => {
    const source = buildState(10)
    source.prune.tools.set("legacy", 250)
    source.prune.batches = [
        { id: 1, at: "2026-08-13", selector: "*", toolIds: ["legacy"], estTokens: 250 },
    ]
    source.prune.preview = { olderThan: 2, groups: [{ tool: "bash", ids: ["legacy"] }] }
    await rewritePersisted(source, (raw) => {
        raw.stats = { pruneTokenCounter: 123, totalPruneTokens: 456 }
        delete raw.prune.toolArguments
        delete raw.prune.netToolIds
        delete raw.prune.explicitToolArguments
        delete raw.prune.notifiedArgumentIds
    })
    const restored = await initialize(source)
    assert.deepEqual([...restored.prune.tools], [["legacy", 250]])
    assert.deepEqual(restored.prune.batches, source.prune.batches)
    assert.deepEqual([...restored.prune.toolArguments], [])
    assert.deepEqual([...restored.prune.netToolIds], [])
    assert.equal(restored.prune.preview?.toolArguments ?? false, false)
    assert.deepEqual(restored.stats, {
        pruneTokenCounter: 123,
        totalPruneTokens: 456,
        accountingVersion: 2,
        toolDefaultPruneTokens: 0,
        toolArgumentPruneTokens: 0,
        hasLegacyEstimates: true,
    })
    await saveSessionState(restored, testLogger())
    assert.deepEqual((await initialize(restored)).stats, restored.stats)
})

test("empty unversioned records do not acquire legacy estimates", async () => {
    const source = buildState(0)
    await rewritePersisted(source, (raw) => {
        raw.stats = { pruneTokenCounter: 0, totalPruneTokens: 0 }
        raw.prune.toolArguments = { unauthorized: 42 }
    })
    const restored = await initialize(source)
    assert.equal(restored.stats.hasLegacyEstimates, false)
    assert.equal(restored.stats.toolArgumentPruneTokens, 0)
    assert.deepEqual([...restored.prune.toolArguments], [])
})

test("corrupt optional metadata fails closed without changing legacy marks or counters", async () => {
    const source = buildState(10)
    source.prune.tools.set("legacy", 250)
    await rewritePersisted(source, (raw) => {
        raw.prune.toolArguments = { validLooking: 10, corrupt: "secret-value" }
        raw.prune.netToolIds = "legacy"
        raw.prune.explicitToolArguments = ["validLooking", 42]
        raw.prune.notifiedArgumentIds = ["validLooking"]
        raw.prune.preview = { olderThan: 2, groups: [], toolArguments: "true" }
        raw.prune.batches = [
            {
                id: 1,
                at: "2026-10-08",
                selector: "*",
                toolIds: ["legacy"],
                estTokens: 250,
                argumentToolIds: ["validLooking", 42],
                accountingVersion: 2,
                defaultEstTokens: 250,
                argumentEstTokens: "invalid",
            },
        ]
        raw.stats.toolDefaultPruneTokens = "invalid"
        raw.stats.toolArgumentPruneTokens = null
        raw.stats.pruneTokenCounter = 250
        raw.stats.totalPruneTokens = 250
    })
    const restored = await initialize(source)
    assert.deepEqual([...restored.prune.tools], [["legacy", 250]])
    assert.deepEqual([...restored.prune.toolArguments], [])
    assert.deepEqual([...restored.prune.netToolIds], [])
    assert.deepEqual([...restored.prune.explicitToolArguments], [])
    assert.deepEqual([...restored.prune.notifiedArgumentIds], [])
    assert.equal(restored.prune.preview?.toolArguments, false)
    assert.deepEqual(restored.prune.batches, [
        { id: 1, at: "2026-10-08", selector: "*", toolIds: ["legacy"], estTokens: 250 },
    ])
    assert.deepEqual(restored.stats, {
        accountingVersion: 2,
        pruneTokenCounter: 250,
        totalPruneTokens: 250,
        toolDefaultPruneTokens: 0,
        toolArgumentPruneTokens: 0,
        hasLegacyEstimates: true,
    })
})

test("missing component metadata in versioned state defaults to empty without resetting signed totals", async () => {
    const source = buildState(10)
    await rewritePersisted(source, (raw) => {
        delete raw.prune.toolArguments
        delete raw.prune.netToolIds
        delete raw.prune.explicitToolArguments
        delete raw.prune.notifiedArgumentIds
        raw.stats.pruneTokenCounter = -9
        raw.stats.totalPruneTokens = -9
        raw.stats.toolDefaultPruneTokens = -9
    })
    const restored = await initialize(source)
    assert.deepEqual([...restored.prune.toolArguments], [])
    assert.deepEqual(restored.stats, {
        accountingVersion: 2,
        pruneTokenCounter: -9,
        totalPruneTokens: -9,
        toolDefaultPruneTokens: -9,
        toolArgumentPruneTokens: 0,
        hasLegacyEstimates: false,
    })
})

test("session reset discards component metadata and per-session caches", () => {
    const state = buildState(10)
    state.prune.toolArguments.set("old", 10)
    state.prune.netToolIds.add("old")
    state.prune.explicitToolArguments.add("old")
    state.prune.notifiedArgumentIds.add("old")
    state.pruneEpisode = { compaction: 0, baseline: 50, pending: "old" }
    state.toolParameters.set("old", { tool: "bash", parameters: {}, turn: 1 })
    state.subAgentResultCache.set("old", "old result")
    state.stats.toolArgumentPruneTokens = 10
    resetSessionState(state)
    assert.deepEqual(state, createSessionState())
})

test("TUI hydration preserves component ownership and signed accounting through a save", async () => {
    const source = buildState(10)
    source.prune.tools.set("default", -7)
    source.prune.netToolIds.add("default")
    source.prune.explicitTools.add("default")
    source.prune.notifiedToolIds.add("default")
    source.prune.toolArguments.set("arguments", 12)
    source.prune.explicitToolArguments.add("arguments")
    source.prune.notifiedArgumentIds.add("arguments")
    source.prune.batches = [
        {
            id: 1,
            at: "2026-10-08",
            selector: "*",
            toolIds: ["default"],
            argumentToolIds: ["arguments"],
            defaultEstTokens: -7,
            argumentEstTokens: 12,
            estTokens: 5,
            accountingVersion: 2,
        },
    ]
    source.prune.preview = { olderThan: 2, groups: [], toolArguments: true }
    source.stats = {
        accountingVersion: 2,
        pruneTokenCounter: 0,
        totalPruneTokens: 305,
        toolDefaultPruneTokens: -7,
        toolArgumentPruneTokens: 12,
        hasLegacyEstimates: true,
    }
    await saveSessionState(source, testLogger())
    const restored = await buildSessionState(source.sessionId!, [], buildPruneConfig())
    assert.deepEqual(restored.prune, source.prune)
    assert.deepEqual(restored.stats, source.stats)
    await saveSessionState(restored, testLogger())
    const afterSave = await initialize(source)
    assert.deepEqual(afterSave.prune, source.prune)
    assert.deepEqual(afterSave.stats, source.stats)
})

test("TUI hydration uses validated legacy defaults instead of raw argument authorization", async () => {
    const source = buildState(10)
    await rewritePersisted(source, (raw) => {
        raw.stats = { pruneTokenCounter: -9, totalPruneTokens: -9 }
        raw.prune.toolArguments = { unauthorized: 12 }
        raw.prune.explicitToolArguments = ["unauthorized"]
        raw.prune.notifiedArgumentIds = ["unauthorized"]
        raw.prune.preview = { olderThan: 2, groups: [], toolArguments: "true" }
    })
    const restored = await buildSessionState(source.sessionId!, [], buildPruneConfig())
    assert.deepEqual([...restored.prune.toolArguments], [])
    assert.deepEqual([...restored.prune.explicitToolArguments], [])
    assert.deepEqual([...restored.prune.notifiedArgumentIds], [])
    assert.equal(restored.prune.preview?.toolArguments, false)
    assert.deepEqual(restored.stats, {
        accountingVersion: 2,
        pruneTokenCounter: -9,
        totalPruneTokens: -9,
        toolDefaultPruneTokens: 0,
        toolArgumentPruneTokens: 0,
        hasLegacyEstimates: true,
    })
})
