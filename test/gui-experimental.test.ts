import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, "..")
const BUNDLE_PATH = path.join(REPO_ROOT, "dist", "gui-experimental.cjs")
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, "package.json")

interface RegisteredCommand {
    readonly id: string
    readonly title: string
    readonly description?: string
    readonly group?: string
    readonly section?: string
    readonly slash?: { readonly name: string; readonly arguments?: true }
    readonly enabled?: boolean
    run(input?: string): void | false | Promise<void>
}

interface RecordedToast {
    readonly title: string
    readonly description?: string
    readonly variant?: string
    readonly duration?: number
}

interface RecordedSessionCommand {
    readonly sessionID: string
    readonly name: string
    readonly text: string
}

function loadBuiltGuiBundle() {
    const source = readFileSync(BUNDLE_PATH, "utf-8")
    const requiredModules: string[] = []
    const commandRegistry = { kind: "registry" as const, id: "command" }
    const keyedCleanups: Array<() => void> = []

    const hostModules: Record<string, unknown> = {
        "@opencode/plugin/gui": {
            Command: commandRegistry,
            Plugin: {
                define: (definition: unknown) => definition,
            },
            createKeyed: (sourceFn: () => unknown, runFn: (val: unknown) => void) => {
                const value = sourceFn()
                if (value !== undefined && value !== null && value !== false) {
                    runFn(value)
                }
            },
        },
        "solid-js": {
            onCleanup: (fn: () => void) => {
                keyedCleanups.push(fn)
            },
        },
        effect: {},
    }

    const customRequire = (id: string) => {
        requiredModules.push(id)
        if (Object.hasOwn(hostModules, id)) {
            return hostModules[id]
        }
        throw new Error(`Unexpected non-host module require in gui-experimental bundle: ${id}`)
    }

    const mod: { exports: Record<string, unknown> } = { exports: {} }
    const runner = new Function(
        "exports",
        "require",
        "module",
        "__filename",
        "__dirname",
        source,
    )
    runner(mod.exports, customRequire, mod, BUNDLE_PATH, path.dirname(BUNDLE_PATH))

    const plugin = mod.exports.default as {
        readonly id?: string
        readonly setup: (ctx: unknown) => (() => void) | void
    }

    return {
        plugin,
        commandRegistry,
        requiredModules,
        keyedCleanups,
    }
}

function createFakeGuiContext(options?: {
    activeSessionID?: string | null
    commandError?: Error
}) {
    const toasts: RecordedToast[] = []
    const commandsSent: RecordedSessionCommand[] = []
    const commandEntries = new Map<symbol, () => RegisteredCommand | undefined>()
    const rpcListeners = new Map<string, Set<(event: unknown) => void>>()
    const rpcDefinitions: Array<{ id: string; events: Record<string, unknown> }> = []
    let unsubscribedCount = 0

    let currentSessionID: string | null =
        options?.activeSessionID === undefined ? "ses_active" : options.activeSessionID

    const client = {
        rpc(definition: { id: string; methods: Record<string, unknown>; events: Record<string, unknown> }) {
            rpcDefinitions.push({ id: definition.id, events: definition.events })
            return {
                events: {
                    on(name: string, handler: (event: unknown) => void) {
                        const key = `rpc.${definition.id}.${name}`
                        let set = rpcListeners.get(key)
                        if (!set) {
                            set = new Set()
                            rpcListeners.set(key, set)
                        }
                        set.add(handler)
                        return () => {
                            if (set?.delete(handler)) {
                                unsubscribedCount += 1
                            }
                        }
                    },
                },
            }
        },
        session: {
            async command(input: RecordedSessionCommand) {
                if (options?.commandError) {
                    throw options.commandError
                }
                commandsSent.push(input)
                return {}
            },
        },
    }

    const serverRef = {
        id: "sidecar",
        name: "Local",
        url: "http://127.0.0.1:4096",
        client,
        connected: true,
    }

    const abortController = new AbortController()

    const ctx = {
        id: "opencode-dcp",
        client,
        signal: abortController.signal,
        sessions: {
            list: () =>
                currentSessionID
                    ? [{ key: `sidecar\n${currentSessionID}`, id: currentSessionID, server: serverRef, directory: "/tmp" }]
                    : [],
            current: () =>
                currentSessionID
                    ? { key: `sidecar\n${currentSessionID}`, id: currentSessionID, server: serverRef, directory: "/tmp" }
                    : undefined,
        },
        servers: {
            list: () => ["sidecar"],
            get: (id: string) => (id === "sidecar" ? serverRef : undefined),
        },
        toast: {
            show(opts: RecordedToast) {
                toasts.push(opts)
                return { dismiss() {} }
            },
        },
        add(_registry: unknown, item: RegisteredCommand | (() => RegisteredCommand | undefined)) {
            const token = Symbol("entry")
            const getter = typeof item === "function" ? item : () => item
            commandEntries.set(token, getter)
            return () => {
                commandEntries.delete(token)
            }
        },
    }

    const getCommands = (): RegisteredCommand[] =>
        [...commandEntries.values()]
            .map((getter) => getter())
            .filter((cmd): cmd is RegisteredCommand => cmd !== undefined)

    const emitRpcEvent = (type: string, event: unknown) => {
        for (const listener of rpcListeners.get(type) ?? []) {
            listener(event)
        }
    }

    const setActiveSession = (sessionID: string | null) => {
        currentSessionID = sessionID
    }

    return {
        ctx,
        toasts,
        commandsSent,
        rpcDefinitions,
        getCommands,
        emitRpcEvent,
        setActiveSession,
        getUnsubscribedCount: () => unsubscribedCount,
    }
}

test("package.json exports ./gui-experimental and bundle only requires host modules", () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf-8")) as {
        exports?: Record<string, unknown>
    }
    assert.equal(pkg.exports?.["./gui-experimental"], "./dist/gui-experimental.cjs")

    const { plugin, requiredModules } = loadBuiltGuiBundle()
    assert.equal(typeof plugin?.setup, "function")
    assert.equal(plugin.id, undefined)
    assert.deepEqual(
        [...new Set(requiredModules)].sort(),
        ["@opencode/plugin/gui", "solid-js"],
    )
})

test("setup(ctx) is synchronous, registers DCP slash + palette commands, and dispatches session.command", async () => {
    const { plugin } = loadBuiltGuiBundle()
    const harness = createFakeGuiContext({ activeSessionID: "ses_42" })

    const cleanup = plugin.setup(harness.ctx)
    assert.equal(typeof cleanup, "function")
    assert.equal(typeof (cleanup as { then?: unknown }).then, "undefined")

    const commands = harness.getCommands()
    const byId = new Map(commands.map((c) => [c.id, c]))

    assert.deepEqual(
        commands.map((c) => c.id),
        ["dcp", "context", "stats", "topics", "opportunity", "unprune"],
    )

    const rootCmd = byId.get("dcp")!
    assert.deepEqual(rootCmd.slash, { name: "dcp", arguments: true })
    assert.equal(rootCmd.enabled, true)

    await rootCmd.run("  prune --older-than 5  ")
    await byId.get("context")!.run()
    await byId.get("stats")!.run()
    await byId.get("topics")!.run()
    await byId.get("opportunity")!.run()
    await byId.get("unprune")!.run()

    assert.deepEqual(harness.commandsSent, [
        { sessionID: "ses_42", name: "dcp", text: "prune --older-than 5" },
        { sessionID: "ses_42", name: "dcp", text: "context" },
        { sessionID: "ses_42", name: "dcp", text: "stats" },
        { sessionID: "ses_42", name: "dcp", text: "topics" },
        { sessionID: "ses_42", name: "dcp", text: "opportunity" },
        { sessionID: "ses_42", name: "dcp", text: "unprune" },
    ])

    cleanup!()
    assert.equal(harness.getCommands().length, 0)
})

test("commands report disabled and show a toast without calling session.command when no session is open", async () => {
    const { plugin } = loadBuiltGuiBundle()
    const harness = createFakeGuiContext({ activeSessionID: null })

    const cleanup = plugin.setup(harness.ctx)
    const dcpCmd = harness.getCommands().find((c) => c.id === "dcp")!
    assert.equal(dcpCmd.enabled, false)

    await dcpCmd.run("stats")
    assert.equal(harness.commandsSent.length, 0)
    assert.deepEqual(harness.toasts, [
        {
            title: "DCP",
            description: "Open a session before running a DCP command.",
            variant: "default",
        },
    ])

    cleanup!()
})

test("command execution failure surfaces an error toast", async () => {
    const { plugin } = loadBuiltGuiBundle()
    const harness = createFakeGuiContext({
        activeSessionID: "ses_err",
        commandError: new Error("server offline"),
    })

    const cleanup = plugin.setup(harness.ctx)
    const statsCmd = harness.getCommands().find((c) => c.id === "stats")!
    await statsCmd.run()

    assert.deepEqual(harness.toasts, [
        {
            title: "DCP command failed",
            description: "server offline",
            variant: "error",
        },
    ])

    cleanup!()
})

test("forwards rpc.opencode-dcp.toast envelopes to ctx.toast.show with variant mapping, deduplication, and cleanup", () => {
    const { plugin } = loadBuiltGuiBundle()
    const harness = createFakeGuiContext({ activeSessionID: "ses_99" })

    const cleanup = plugin.setup(harness.ctx)
    assert.equal(harness.rpcDefinitions.length, 1)
    assert.equal(harness.rpcDefinitions[0].id, "opencode-dcp")
    assert.equal(Object.hasOwn(harness.rpcDefinitions[0].events, "toast"), true)

    harness.emitRpcEvent("rpc.opencode-dcp.toast", {
        id: "evt_1",
        type: "rpc.opencode-dcp.toast",
        data: {
            id: "toast_1",
            title: "DCP Pruned",
            message: "Saved ~12.4K tokens",
            variant: "success",
            duration: 4000,
            timestamp: Date.now(),
        },
    })

    // Duplicate toast id should be ignored
    harness.emitRpcEvent("rpc.opencode-dcp.toast", {
        id: "evt_1_dup",
        type: "rpc.opencode-dcp.toast",
        data: {
            id: "toast_1",
            title: "DCP Pruned",
            message: "Saved ~12.4K tokens",
            variant: "success",
            duration: 4000,
            timestamp: Date.now(),
        },
    })

    // info/warning map to "default"; missing title falls back to "DCP"
    harness.emitRpcEvent("rpc.opencode-dcp.toast", {
        id: "evt_2",
        type: "rpc.opencode-dcp.toast",
        data: {
            id: "toast_2",
            message: "Compression nudged",
            variant: "warning",
            timestamp: Date.now(),
        },
    })

    harness.emitRpcEvent("rpc.opencode-dcp.toast", {
        id: "evt_3",
        type: "rpc.opencode-dcp.toast",
        data: {
            id: "toast_3",
            title: "DCP Error",
            message: "Failed to compress block",
            variant: "error",
            timestamp: Date.now(),
        },
    })

    assert.deepEqual(harness.toasts, [
        {
            title: "DCP Pruned",
            description: "Saved ~12.4K tokens",
            variant: "success",
            duration: 4000,
        },
        {
            title: "DCP",
            description: "Compression nudged",
            variant: "default",
        },
        {
            title: "DCP Error",
            description: "Failed to compress block",
            variant: "error",
        },
    ])

    // Teardown unsubscribes and prevents further toast forwarding
    cleanup!()
    assert.equal(harness.getUnsubscribedCount(), 1)

    harness.emitRpcEvent("rpc.opencode-dcp.toast", {
        id: "evt_4",
        type: "rpc.opencode-dcp.toast",
        data: {
            id: "toast_4",
            title: "After cleanup",
            message: "Should not appear",
            variant: "info",
            timestamp: Date.now(),
        },
    })
    assert.equal(harness.toasts.length, 3)
})
