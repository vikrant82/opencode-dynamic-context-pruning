import "./prune-env"
import assert from "node:assert/strict"
import test, { beforeEach } from "node:test"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { testRender } from "@opentui/solid"
import { RGBA } from "@opentui/core"
import { ContextDialog, StatsDialog } from "../lib/tui/dialogs"
import { buildStatsReport } from "../lib/commands/stats"
import { createSessionState, type SessionState, type WithParts } from "../lib/state"
import { saveSessionState } from "../lib/state/persistence"
import { Logger } from "../lib/logger"
import type { TuiApi } from "../lib/tui/types"

// OpenTUI 0.4's native FFI requires Bun. Keep the normal Node test entry point,
// but execute the actual views under their supported runtime, never a fake renderer.
if (!(process.versions as Record<string, string | undefined>).bun) {
    test("native TUI pruning reports", () => {
        const result = spawnSync(
            "bun",
            ["test", "--preload", "@opentui/solid/preload", fileURLToPath(import.meta.url)],
            { encoding: "utf8", timeout: 30_000 },
        )
        assert.ifError(result.error)
        assert.equal(result.status, 0, result.stdout + result.stderr)
    })
} else {
    const logger = new Logger(false)
    const storage = join(process.env.XDG_DATA_HOME!, "opencode/storage/plugin/dcp")
    const color = RGBA.fromHex("#ffffff")
    const api = {
        theme: {
            current: {
                primary: color,
                text: color,
                textMuted: color,
                borderSubtle: color,
                backgroundElement: color,
                selectedListItemText: color,
            },
        },
        ui: { dialog: { clear() {} } },
    } as unknown as TuiApi

    beforeEach(async () => {
        await rm(storage, { recursive: true, force: true })
        await mkdir(storage, { recursive: true })
    })

    function state(defaultTokens = 100, argumentTokens?: number) {
        const value = createSessionState()
        value.sessionId = "tui-synthetic"
        value.stats.totalPruneTokens = defaultTokens + (argumentTokens ?? 0)
        value.stats.toolDefaultPruneTokens = defaultTokens
        value.stats.toolArgumentPruneTokens = argumentTokens ?? 0
        value.prune.tools.set("call", defaultTokens)
        value.prune.netToolIds.add("call")
        if (argumentTokens !== undefined) value.prune.toolArguments.set("call", argumentTokens)
        return value
    }

    async function render(node: Parameters<typeof testRender>[0]) {
        const view = await testRender(node, { width: 110, height: 80 })
        try {
            await view.renderOnce()
            return view.captureCharFrame()
        } finally {
            view.renderer.destroy()
        }
    }

    async function stats(value: SessionState) {
        await saveSessionState(value, logger)
        const report = await buildStatsReport(value, logger)
        const before = structuredClone(value)
        const beforeReport = structuredClone(report)
        const text = await render(() => StatsDialog({ api, report, onBack() {} }))
        assert.deepEqual(value, before)
        assert.deepEqual(report, beforeReport)
        return {
            session: text.split("Session")[1]!.split("All time")[0]!,
            allTime: text.split("All time")[1]!,
        }
    }

    test("session and all-time render actual arguments included once in the 150 total", async () => {
        const result = await stats(state(100, 50))
        for (const section of [result.session, result.allTime]) {
            assert.match(section, /Estimated net reduction\s+~150 tokens/)
            assert.match(section, /Known net tool reduction\s+~150 tokens/)
            assert.match(
                section,
                /Explicit argument contribution: ~50 tokens \(included in total\)/,
            )
            assert.doesNotMatch(section, /~200|legacy\/unverified|Tokens saved/)
        }
        assert.match(result.allTime, /not measured prompt or billing savings/)
    })

    test("default-only reports omit argument potential and legacy warnings", async () => {
        const result = await stats(state())
        for (const section of [result.session, result.allTime]) {
            assert.match(section, /Estimated net reduction\s+~100 tokens/)
            assert.doesNotMatch(section, /argument|legacy\/unverified/i)
        }
    })

    test("zero net reduction retains the separate 14 argument contribution", async () => {
        const result = await stats(state(-14, 14))
        for (const section of [result.session, result.allTime]) {
            assert.match(section, /Estimated net reduction\s+~0 tokens/)
            assert.match(
                section,
                /Explicit argument contribution: ~14 tokens \(included in total\)/,
            )
        }
    })

    test("recorded zero-token argument changes still render their contribution", async () => {
        const result = await stats(state(100, 0))
        for (const section of [result.session, result.allTime]) {
            assert.match(section, /Explicit argument contribution: ~0 tokens \(included in total\)/)
        }
    })

    test("old persisted history is labeled separately from known tool estimates", async () => {
        await writeFile(
            join(storage, "old.json"),
            JSON.stringify({ prune: { tools: { old: 300 } }, stats: { totalPruneTokens: 300 } }),
        )
        const value = state(0)
        value.stats.totalPruneTokens = 300
        value.stats.hasLegacyEstimates = true
        value.prune.tools = new Map([["old", 300]])
        value.prune.netToolIds.clear()
        const result = await stats(value)
        assert.match(result.session, /Estimated net reduction\s+~300 tokens/)
        assert.match(result.allTime, /Estimated net reduction\s+~600 tokens/)
        for (const section of [result.session, result.allTime]) {
            assert.match(section, /Known net tool reduction\s+~0 tokens/)
            assert.match(section, /legacy\/unverified estimates; historical totals retained/)
            assert.doesNotMatch(section, /argument/i)
        }
    })

    test("mixed known arguments and legacy history show both without increasing the total", async () => {
        const value = state(100, 50)
        value.stats.hasLegacyEstimates = true
        value.stats.totalPruneTokens = 450
        const result = await stats(value)
        for (const section of [result.session, result.allTime]) {
            assert.match(section, /Estimated net reduction\s+~450 tokens/)
            assert.match(section, /Known net tool reduction\s+~150 tokens/)
            assert.match(
                section,
                /Explicit argument contribution: ~50 tokens \(included in total\)/,
            )
            assert.match(section, /legacy\/unverified/)
        }
    })

    test("negative estimated reductions preserve the sign instead of claiming savings", async () => {
        const result = await stats(state(-14))
        for (const section of [result.session, result.allTime]) {
            assert.match(section, /Estimated net reduction\s+~-14 tokens/)
            assert.match(section, /Known net tool reduction\s+~-14 tokens/)
            assert.doesNotMatch(section, /Tokens saved/)
        }
    })

    test("context shows real numeric breakdown plus included arguments and legacy notes read-only", async () => {
        const value = state(100, 50)
        value.stats.hasLegacyEstimates = true
        const messages: WithParts[] = [
            {
                info: {
                    id: "assistant",
                    role: "assistant",
                    tokens: { input: 400, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
                },
                parts: [
                    {
                        type: "tool",
                        callID: "call",
                        tool: "read",
                        state: { status: "completed", input: { path: "kept" }, output: "original" },
                    },
                ],
            } as unknown as WithParts,
        ]
        const before = structuredClone({ value, messages })
        const text = await render(() => ContextDialog({ api, state: value, messages, onBack() {} }))
        assert.match(text, /Total in context\s+~500 tokens/)
        assert.match(text, /Active pruned targets\s+1/)
        assert.match(text, /Estimated net reduction\s+~150 tokens/)
        assert.match(text, /Known net tool reduction\s+~150 tokens/)
        assert.match(text, /Explicit argument contribution: ~50 tokens \(included in total\)/)
        assert.match(text, /legacy\/unverified estimates; historical totals retained/)
        assert.match(text, /not measured prompt or billing savings/)
        assert.match(text, /System\s+80\.0% ~400 tokens/)
        // Effective input {} costs 1 token; the shipped output replacement costs 15.
        assert.match(text, /Assistant\s+16\.8% ~84 tokens/)
        assert.match(text, /Tools \(0\)\s+3\.2% ~16 tokens/)
        assert.deepEqual({ value, messages }, before)
    })

    test("fresh default-only context omits argument and legacy detail", async () => {
        const value = state()
        const text = await render(() =>
            ContextDialog({ api, state: value, messages: [], onBack() {} }),
        )
        assert.match(text, /Estimated net reduction\s+~100 tokens/)
        assert.doesNotMatch(text, /argument|legacy\/unverified/i)
    })

    test("context retains signed zero-net component offsets", async () => {
        const value = state(-14, 14)
        const text = await render(() =>
            ContextDialog({ api, state: value, messages: [], onBack() {} }),
        )
        assert.match(text, /Estimated net reduction\s+~0 tokens/)
        assert.match(text, /Known net tool reduction\s+~0 tokens/)
        assert.match(text, /Explicit argument contribution: ~14 tokens \(included in total\)/)
    })

    test("negative context reduction is not clamped or labeled tokens saved", async () => {
        const value = state(-14)
        const text = await render(() =>
            ContextDialog({ api, state: value, messages: [], onBack() {} }),
        )
        assert.match(text, /Estimated net reduction\s+~-14 tokens/)
        assert.doesNotMatch(text, /Tokens saved/)
    })
}
