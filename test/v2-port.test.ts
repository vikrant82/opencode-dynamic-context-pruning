import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, it } from "node:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { register } from "node:module"

// lib/config.ts imports jsonc-parser's ESM build, which Node/tsx loads as CJS
// (the package has no "type": "module"). The esbuild bundle sidesteps this by
// bundling jsonc-parser; for direct tsx runs of src/server.ts, force those files
// back to real ESM with an inline load hook (matching tests/command-registration.test.ts).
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

// Isolate HOME, XDG_*, and OPENCODE_* before importing ../src/server so verbatim
// lib/config.ts:918 (GLOBAL_CONFIG_DIR) and lib/state/persistence.ts:72 (STORAGE_DIR)
// bind to an isolated temp root rather than host ~/.config or shell OPENCODE_CONFIG_DIR.
const initialIsolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dcp-v2-init-"))
const initialModuleStorageDir = path.join(
    initialIsolatedRoot,
    "data",
    "opencode",
    "storage",
    "plugin",
    "dcp",
)
const savedInitialEnv = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    OPENCODE_PROFILE: process.env.OPENCODE_PROFILE,
    OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
    OPENCODE_CONFIG: process.env.OPENCODE_CONFIG,
    OPENCODE_SERVER_PASSWORD: process.env.OPENCODE_SERVER_PASSWORD,
    OPENCODE_SERVER_USERNAME: process.env.OPENCODE_SERVER_USERNAME,
}
process.env.HOME = path.join(initialIsolatedRoot, "home")
process.env.XDG_CONFIG_HOME = path.join(initialIsolatedRoot, "config")
process.env.XDG_DATA_HOME = path.join(initialIsolatedRoot, "data")
process.env.XDG_STATE_HOME = path.join(initialIsolatedRoot, "state")
process.env.XDG_CACHE_HOME = path.join(initialIsolatedRoot, "cache")
process.env.OPENCODE_PROFILE = "work"
delete process.env.OPENCODE_CONFIG_DIR
delete process.env.OPENCODE_CONFIG
delete process.env.OPENCODE_SERVER_PASSWORD
delete process.env.OPENCODE_SERVER_USERNAME
process.on("exit", () => {
    for (const [key, val] of Object.entries(savedInitialEnv)) {
        if (val === undefined) delete process.env[key]
        else process.env[key] = val
    }
    try {
        fs.rmSync(initialIsolatedRoot, { recursive: true, force: true })
    } catch {}
})

const { default: serverPlugin, setupDcpServer } = await import("../src/server")
import tuiPlugin, { setupDcpTuiCompanion } from "../src/tui"
import {
    DCP_SYNTHETIC_MARKER,
    applyWithPartsToV2Messages,
    convertV2MessagesToWithParts,
    createV2CompatClient,
    createV2AdapterRuntime,
    filterContextToolsAndSkillsInPlugin,
    handleGenerateHook,
    handleSideGenerateHttpRequest,
} from "../src/v2-adapter"
import { DcpToastRpc, emitDcpToast, type DcpToastPayload } from "../src/toast-bus"
import { getCurrentParams } from "../lib/token-utils"
import { resolveSessionAgent } from "../lib/messages/query"
import type { Plugin as ServerPlugin } from "@opencode/plugin"
import type { Plugin as TuiPluginNs } from "@opencode/plugin/tui"

function makeMockServerContext(
    tmpDir: string,
    overrides?: Partial<Record<string, any>>,
): ServerPlugin.Context {
    const base: Record<string, any> = {
        options: {},
        location: {
            directory: tmpDir,
            worktree: tmpDir,
        },
        tool: {
            list: async () => [],
            hook: async () => ({ dispose: async () => {} }),
            transform: async () => ({ dispose: async () => {} }),
        },
        command: {
            list: async () => [],
            transform: async () => ({ dispose: async () => {} }),
        },
        session: {
            hook: async () => ({ dispose: async () => {} }),
            get: async () => ({ id: "ses_1" }),
            context: async () => [],
            todo: async () => [],
            prompt: async () => ({ messageID: "msg_p1" }),
            synthetic: async () => ({ messageID: "msg_s1" }),
            generate: async () => ({ text: "" }),
            abort: async () => {},
        },
        permission: {
            list: async () => [],
            check: async () => "allow",
            assert: async () => {},
            reply: async () => {},
            hook: async () => ({ dispose: async () => {} }),
        },
        agent: {
            get: async () => undefined,
            list: async () => [],
            transform: async () => ({ dispose: async () => {} }),
        },
        skill: {
            get: async () => undefined,
            list: async () => [],
            transform: async () => ({ dispose: async () => {} }),
        },
        mcp: {
            list: async () => [],
            transform: async () => ({ dispose: async () => {} }),
        },
        rpc: {
            register: async () => ({
                events: { emit: async () => {} },
                dispose: async () => {},
            }),
        },
        storage: {
            read: async () => undefined,
            write: async () => {},
            remove: async () => {},
            list: async () => [],
        },
        event: {
            subscribe: () => ({
                async *[Symbol.asyncIterator]() {},
            }),
        },
    }
    return { ...base, ...(overrides ?? {}) } as unknown as ServerPlugin.Context
}

async function waitForPendingGenerateCalls(
    pendingCalls: ReadonlyArray<unknown>,
    expectedCount: number,
    timeoutMs = 5000,
): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (pendingCalls.length < expectedCount) {
        if (Date.now() >= deadline) {
            throw new assert.AssertionError({
                message: `Timed out after ${timeoutMs}ms waiting for pendingGenerateCalls (expected >= ${expectedCount}, actual ${pendingCalls.length})`,
                actual: pendingCalls.length,
                expected: expectedCount,
                operator: ">=",
            })
        }
        await new Promise((r) => setTimeout(r, 5))
    }
}

describe("07-opencode-dcp v2 port seams", () => {
    let tmpDir: string
    let prevHome: string | undefined
    let prevXdgConfig: string | undefined
    let prevXdgData: string | undefined
    let prevXdgState: string | undefined
    let prevXdgCache: string | undefined
    let prevProfile: string | undefined
    let prevOpencodeConfigDir: string | undefined
    let prevOpencodeConfig: string | undefined
    let prevServerPassword: string | undefined
    let prevServerUsername: string | undefined

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dcp-v2-test-"))
        fs.rmSync(initialModuleStorageDir, { recursive: true, force: true })

        prevHome = process.env.HOME
        prevXdgConfig = process.env.XDG_CONFIG_HOME
        prevXdgData = process.env.XDG_DATA_HOME
        prevXdgState = process.env.XDG_STATE_HOME
        prevXdgCache = process.env.XDG_CACHE_HOME
        prevProfile = process.env.OPENCODE_PROFILE
        prevOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR
        prevOpencodeConfig = process.env.OPENCODE_CONFIG
        prevServerPassword = process.env.OPENCODE_SERVER_PASSWORD
        prevServerUsername = process.env.OPENCODE_SERVER_USERNAME

        process.env.HOME = path.join(tmpDir, "home")
        process.env.XDG_CONFIG_HOME = path.join(tmpDir, "config")
        process.env.XDG_DATA_HOME = path.join(tmpDir, "data")
        process.env.XDG_STATE_HOME = path.join(tmpDir, "state")
        process.env.XDG_CACHE_HOME = path.join(tmpDir, "cache")
        process.env.OPENCODE_PROFILE = "work"
        delete process.env.OPENCODE_CONFIG_DIR
        delete process.env.OPENCODE_CONFIG
        delete process.env.OPENCODE_SERVER_PASSWORD
        delete process.env.OPENCODE_SERVER_USERNAME

        const opencodeConfigDir = path.join(process.env.XDG_CONFIG_HOME, "opencode")
        fs.mkdirSync(opencodeConfigDir, { recursive: true })
        fs.writeFileSync(
            path.join(opencodeConfigDir, "dcp.jsonc"),
            JSON.stringify({
                enabled: true,
                debug: false,
                pruneNotification: "minimal",
                pruneNotificationType: "toast",
                commands: { enabled: true, protectedTools: [] },
                prune: {
                    enabled: true,
                    permission: "allow",
                    nudge: {
                        enabled: true,
                        contextThreshold: 200000,
                        minSavingsRatio: 0.2,
                        growthTokens: 50000,
                        olderThan: 1,
                        tools: ["*"],
                    },
                },
                delegatedCompress: {
                    enabled: true,
                    permission: "ask",
                    showCompression: true,
                },
            }),
            "utf8",
        )
    })

    afterEach(() => {
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
        if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME
        else process.env.XDG_CONFIG_HOME = prevXdgConfig
        if (prevXdgData === undefined) delete process.env.XDG_DATA_HOME
        else process.env.XDG_DATA_HOME = prevXdgData
        if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME
        else process.env.XDG_STATE_HOME = prevXdgState
        if (prevXdgCache === undefined) delete process.env.XDG_CACHE_HOME
        else process.env.XDG_CACHE_HOME = prevXdgCache
        if (prevProfile === undefined) delete process.env.OPENCODE_PROFILE
        else process.env.OPENCODE_PROFILE = prevProfile
        if (prevOpencodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR
        else process.env.OPENCODE_CONFIG_DIR = prevOpencodeConfigDir
        if (prevOpencodeConfig === undefined) delete process.env.OPENCODE_CONFIG
        else process.env.OPENCODE_CONFIG = prevOpencodeConfig
        if (prevServerPassword === undefined) delete process.env.OPENCODE_SERVER_PASSWORD
        else process.env.OPENCODE_SERVER_PASSWORD = prevServerPassword
        if (prevServerUsername === undefined) delete process.env.OPENCODE_SERVER_USERNAME
        else process.env.OPENCODE_SERVER_USERNAME = prevServerUsername
        fs.rmSync(initialModuleStorageDir, { recursive: true, force: true })
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it("exports server and tui plugin definitions with @opencode/plugin@2.1.4 Plugin.define({ id, setup }) shape", () => {
        assert.equal(serverPlugin.id, "opencode-dcp")
        assert.equal(typeof serverPlugin.setup, "function")
        assert.equal(tuiPlugin.id, "opencode-dcp")
        assert.equal(typeof tuiPlugin.setup, "function")
    })

    it("respects Work-only registration when OPENCODE_PROFILE=personal", async () => {
        process.env.OPENCODE_PROFILE = "personal"
        let toolTransformCalled = false
        let hookCalled = false
        let cmdTransformCalled = false

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                tool: {
                    list: async () => [],
                    hook: async () => ({ dispose: async () => {} }),
                    transform: async () => {
                        toolTransformCalled = true
                        return { dispose: async () => {} }
                    },
                },
                command: {
                    list: async () => [],
                    transform: async () => {
                        cmdTransformCalled = true
                        return { dispose: async () => {} }
                    },
                },
                session: {
                    hook: async () => {
                        hookCalled = true
                        return { dispose: async () => {} }
                    },
                    get: async () => ({ id: "ses_1" }),
                    context: async () => [],
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_1" }),
                    synthetic: async () => ({ messageID: "msg_2" }),
                    generate: async () => ({ text: "" }),
                    abort: async () => {},
                },
            }),
        )

        assert.equal(res.enabled, false)
        assert.equal(toolTransformCalled, false)
        assert.equal(hookCalled, false)
        assert.equal(cmdTransformCalled, false)
    })

    it("round-trips v2 context.messages through 1.x WithParts transformations and strips synthetic DCP notices", () => {
        const runtime = createV2AdapterRuntime()
        runtime.dcpIgnoredMessageIds.add("msg_dcp_notice_1")

        const v2Messages: any[] = [
            {
                id: "m1",
                role: "user",
                content: [{ type: "text", text: "Hello world" }],
            },
            {
                id: "msg_dcp_notice_1",
                role: "user",
                content: [{ type: "text", text: "📊 DCP Context Notice" }],
            },
            {
                id: "m2",
                role: "assistant",
                content: [
                    {
                        type: "tool-call",
                        id: "call_1",
                        name: "read",
                        input: { filePath: "/tmp/a.txt" },
                    },
                ],
            },
            {
                id: "m2_tool",
                role: "tool",
                content: [
                    {
                        type: "tool-result",
                        id: "call_1",
                        name: "read",
                        result: { type: "text", value: "original file content" },
                    },
                ],
            },
        ]

        const withParts = convertV2MessagesToWithParts("ses_1", v2Messages, runtime)
        assert.equal(withParts.length, 3)
        const assistantWp = withParts.find((wp) => wp.info.id === "m2")!
        const toolPart = assistantWp.parts.find((p: any) => p.type === "tool") as any
        toolPart.state.output = "[Output removed to save context]"

        applyWithPartsToV2Messages(v2Messages, withParts, runtime)
        assert.deepEqual(
            v2Messages.map((m) => m.id),
            ["m1", "m2", "m2_tool"],
        )
        const toolMsg = v2Messages.find((m) => m.role === "tool")!
        assert.equal(toolMsg.content[0].result.value, "[Output removed to save context]")
    })

    it("filters only DCP-managed SessionContext.tools and preserves Core-filtered host tools and skills", () => {
        const context = {
            agent: "build",
            tools: {
                compress: {
                    description: "Compress context",
                    input: { type: "object" as const },
                },
                dcp_prune: {
                    description: "Prune context",
                    input: { type: "object" as const },
                },
                read: {
                    description: "Read files",
                    input: { type: "object" as const },
                },
                serena_find_symbol: {
                    description: "Find code symbols",
                    input: { type: "object" as const },
                },
                "codebase-memory-mcp_search_graph": {
                    description: "Search indexed symbols",
                    input: { type: "object" as const },
                },
                skill: {
                    description:
                        "<available_skills>\n<skill><name>secret-skill</name></skill>\n<skill><name>public-skill</name></skill>\n</available_skills>",
                    input: { type: "object" as const },
                },
            } as Record<string, { description: string; input: any }>,
        }

        const hostPermissions = {
            global: undefined,
            agents: {
                build: {
                    compress: "deny" as const,
                    dcp_prune: "allow" as const,
                    skill: {
                        "secret-skill": "deny" as const,
                        "public-skill": "allow" as const,
                    },
                },
            },
            mcpServers: [],
            instructions: [],
            agentPrompts: {},
            seenToolDefinitions: new Map(),
        }

        filterContextToolsAndSkillsInPlugin(context, hostPermissions)

        assert.deepEqual(Object.keys(context.tools), [
            "dcp_prune",
            "read",
            "serena_find_symbol",
            "codebase-memory-mcp_search_graph",
            "skill",
        ])
        assert.equal(
            context.tools.skill.description,
            "<available_skills>\n<skill><name>secret-skill</name></skill>\n<skill><name>public-skill</name></skill>\n</available_skills>",
        )
        assert.deepEqual(
            [...hostPermissions.seenToolDefinitions.keys()],
            [
                "compress",
                "dcp_prune",
                "read",
                "serena_find_symbol",
                "codebase-memory-mcp_search_graph",
                "skill",
            ],
        )
    })

    it("preserves host and MCP tools while inherited primary-session denies hide DCP tools", () => {
        const context = {
            agent: "build",
            tools: {
                dcp_prune: { description: "Prune", input: {} },
                dcp_compress: { description: "Compress", input: {} },
                dcp_opportunity: { description: "Opportunity", input: {} },
                read: { description: "Read", input: {} },
                shell: { description: "Run shell", input: {} },
            },
        }
        const hostPermissions = {
            global: {},
            agents: {
                build: { dcp_prune: "deny" as const, dcp_compress: "deny" as const },
            },
            mcpServers: [],
            instructions: [],
            agentPrompts: {},
            seenToolDefinitions: new Map(),
        }

        filterContextToolsAndSkillsInPlugin(context, hostPermissions)

        assert.deepEqual(Object.keys(context.tools), ["read", "shell"])
        assert.deepEqual(
            [...hostPermissions.seenToolDefinitions.keys()],
            ["dcp_prune", "dcp_compress", "dcp_opportunity", "read", "shell"],
        )
    })

    it("applies DCP-only filtering to array-shaped context tools", () => {
        const skillDescription = "<available_skills><skill><name>hidden</name></skill></available_skills>"
        const tools = [
            { name: "compress", description: "Legacy DCP", parameters: {} },
            { name: "dcp_prune", description: "DCP prune", parameters: {} },
            { name: "read", description: "Read", parameters: {} },
            { name: "skill", description: skillDescription, parameters: {} },
            {
                name: "serena_find_symbol",
                description: "Find symbols",
                parameters: {},
            },
        ]
        const hostPermissions = {
            global: {},
            agents: {
                build: { compress: "deny" as const, dcp_prune: "deny" as const },
            },
            seenToolDefinitions: new Map(),
        }

        filterContextToolsAndSkillsInPlugin({ agent: "build", tools }, hostPermissions)

        assert.deepEqual(
            tools.map((tool) => tool.name),
            ["read", "skill", "serena_find_symbol"],
        )
        assert.equal(tools[1]?.description, skillDescription)
        assert.deepEqual([...hostPermissions.seenToolDefinitions.keys()], [
            "compress",
            "dcp_prune",
            "read",
            "skill",
            "serena_find_symbol",
        ])
    })

    it("refreshes resolved host agents lazily and preserves host/MCP tools in subagent context", async () => {
        const { resolvePruneHostPermission } = await import("../lib/host-permissions")
        let contextHookFn: ((input: any) => Promise<void>) | undefined
        let agentListCalls = 0
        const stockExplorePermissions = [
            { action: "*", resource: "*", effect: "deny" },
            { action: "read", resource: "*", effect: "allow" },
        ]
        const resolvedExplorePermissions = [
            ...stockExplorePermissions,
            { action: "dcp_prune", resource: "*", effect: "allow" },
        ]
        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                agent: {
                    list: async () => {
                        agentListCalls += 1
                        return [
                            {
                                id: "explore",
                                name: "explore",
                                permissions:
                                    agentListCalls === 1
                                        ? stockExplorePermissions
                                        : resolvedExplorePermissions,
                                system:
                                    agentListCalls === 1
                                        ? "Stock explore prompt"
                                        : "Resolved explore prompt",
                            },
                        ]
                    },
                },
                session: {
                    hook: async (hookName: string, fn: any) => {
                        if (hookName === "context") contextHookFn = fn
                        return { dispose: async () => {} }
                    },
                    get: async (arg: any) => ({
                        id: typeof arg === "string" ? arg : (arg?.id ?? "ses_explore"),
                        parentID: "ses_parent_root",
                    }),
                    context: async () => [],
                },
            }),
        )

        assert.equal(agentListCalls, 1, "setup performs only the pre-startup discovery")
        assert.ok(contextHookFn)
        const hostTools: Record<string, { description: string; input: object }> = {
            read: { description: "Read files", input: { type: "object" } },
            grep: { description: "Search text", input: { type: "object" } },
            glob: { description: "Find paths", input: { type: "object" } },
            shell: { description: "Run commands", input: { type: "object" } },
            skill: {
                description: "<available_skills><skill><name>example</name></skill></available_skills>",
                input: { type: "object" },
            },
            serena_find_symbol: { description: "Find symbols", input: { type: "object" } },
            "codebase-memory-mcp_search_graph": {
                description: "Search graph",
                input: { type: "object" },
            },
            dcp_prune: { description: "Prune", input: { type: "object" } },
            dcp_compress: { description: "Compress", input: { type: "object" } },
            dcp_opportunity: { description: "Opportunity", input: { type: "object" } },
        }
        const skillDescription = hostTools.skill.description
        await contextHookFn({
            sessionID: "ses_explore_subagent",
            agent: "explore",
            system: [],
            messages: [],
            tools: hostTools,
        })

        assert.equal(agentListCalls, 2, "the first context hook refreshes agents once")
        assert.deepEqual(
            Object.keys(hostTools),
            [
                "read",
                "grep",
                "glob",
                "shell",
                "skill",
                "serena_find_symbol",
                "codebase-memory-mcp_search_graph",
                "dcp_prune",
            ],
        )
        assert.equal(hostTools.skill.description, skillDescription)
        for (const name of [
            "read",
            "grep",
            "glob",
            "shell",
            "skill",
            "serena_find_symbol",
            "codebase-memory-mcp_search_graph",
        ]) {
            assert.ok(res.hostPermissions?.seenToolDefinitions?.has(name), name)
        }
        assert.deepEqual(
            res.hostPermissions?.seenToolDefinitions?.get("serena_find_symbol"),
            { description: "Find symbols", parameters: { type: "object" } },
        )
        assert.deepEqual(
            res.hostPermissions?.seenToolDefinitions?.get(
                "codebase-memory-mcp_search_graph",
            ),
            { description: "Search graph", parameters: { type: "object" } },
        )
        assert.equal(res.hostPermissions?.agentPrompts?.explore, "Resolved explore prompt")
        assert.equal(resolvePruneHostPermission(res.hostPermissions!, "explore"), "allow")
        await res.cleanup()
    })

    it("retains raw agent permissions and prompts when a refreshed agent omits those fields", async () => {
        let contextHookFn: ((input: any) => Promise<void>) | undefined
        let agentListCalls = 0
        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                options: {
                    agents: {
                        build: {
                            permissions: { dcp_prune: "deny" },
                            prompt: "Configured build prompt",
                        },
                    },
                },
                agent: {
                    list: async () => {
                        agentListCalls += 1
                        return agentListCalls === 1 ? [] : [{ name: "build" }]
                    },
                },
                session: {
                    hook: async (name: string, fn: any) => {
                        if (name === "context") contextHookFn = fn
                        return { dispose: async () => {} }
                    },
                    get: async (arg: any) => ({
                        id: typeof arg === "string" ? arg : (arg?.id ?? "ses_build_fallback"),
                        parentID: null,
                    }),
                    context: async () => [],
                },
            }),
        )

        assert.ok(contextHookFn)
        await contextHookFn({
            sessionID: "ses_build_fallback",
            agent: "build",
            system: [],
            messages: [],
            tools: { read: { description: "Read", input: {} } },
        })

        assert.equal(agentListCalls, 2)
        assert.deepEqual(res.hostPermissions?.agents.build, { dcp_prune: "deny" })
        assert.equal(res.hostPermissions?.agentPrompts?.build, "Configured build prompt")
        await res.cleanup()
    })

    it("retries resolved-agent discovery after a transient list failure", async () => {
        let contextHookFn: ((input: any) => Promise<void>) | undefined
        let agentListCalls = 0
        const startupPermissions = [
            { action: "dcp_prune", resource: "*", effect: "deny" },
        ]
        const refreshedPermissions = [
            { action: "dcp_prune", resource: "*", effect: "allow" },
        ]
        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                agent: {
                    list: async () => {
                        agentListCalls += 1
                        if (agentListCalls === 1) {
                            return [
                                {
                                    id: "build",
                                    name: "build",
                                    permissions: startupPermissions,
                                    system: "Startup build prompt",
                                },
                            ]
                        }
                        if (agentListCalls === 2) throw new Error("transient agent-list failure")
                        return [
                            {
                                id: "build",
                                name: "build",
                                permissions: refreshedPermissions,
                                system: "Refreshed build prompt",
                            },
                        ]
                    },
                },
                session: {
                    hook: async (name: string, fn: any) => {
                        if (name === "context") contextHookFn = fn
                        return { dispose: async () => {} }
                    },
                    get: async (arg: any) => ({
                        id: typeof arg === "string" ? arg : (arg?.id ?? "ses_build_retry"),
                        parentID: null,
                    }),
                    context: async () => [],
                },
            }),
        )
        const { resolvePruneHostPermission } = await import("../lib/host-permissions")

        assert.ok(contextHookFn)
        await contextHookFn({
            sessionID: "ses_build_retry_1",
            agent: "build",
            system: [],
            messages: [],
            tools: { read: { description: "Read", input: {} } },
        })
        assert.equal(agentListCalls, 2)
        assert.equal(resolvePruneHostPermission(res.hostPermissions!, "build"), "deny")

        await contextHookFn({
            sessionID: "ses_build_retry_2",
            agent: "build",
            system: [],
            messages: [],
            tools: { read: { description: "Read", input: {} } },
        })
        assert.equal(agentListCalls, 3)
        assert.equal(resolvePruneHostPermission(res.hostPermissions!, "build"), "allow")
        assert.equal(res.hostPermissions?.agentPrompts?.build, "Refreshed build prompt")
        await res.cleanup()
    })

    it("counts Core-supplied host schemas despite an explore wildcard deny", async () => {
        let contextHookFn: ((input: any) => Promise<void>) | undefined
        const sessionID = "ses_explore_schema_groups"
        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                session: {
                    hook: async (name: string, fn: any) => {
                        if (name === "context") contextHookFn = fn
                        return { dispose: async () => {} }
                    },
                    get: async (arg: any) => ({
                        id: typeof arg === "string" ? arg : (arg?.id ?? sessionID),
                        parentID: null,
                    }),
                    context: async () => [],
                },
            }),
            {
                hostPermissionsOverride: {
                    agents: { explore: { "*": "deny" } },
                    mcpServers: ["serena"],
                },
            },
        )
        const state = await res.store!.ensureInitialized(sessionID, async (current) => {
            current.sessionId = sessionID
        })
        const tools = {
            serena_find_symbol: { description: "Find source symbols", input: { type: "object" } },
            skill: {
                description:
                    "<available_skills><skill><name>example</name></skill></available_skills>",
                input: { type: "object" },
            },
        }

        assert.ok(contextHookFn)
        await contextHookFn({
            sessionID,
            agent: "explore",
            system: [],
            messages: [],
            tools,
        })

        assert.deepEqual(Object.keys(tools), ["serena_find_symbol", "skill"])
        const groups = state.rawToolSchemaGroups ?? []
        assert.ok(groups.some((group) => group.label === "MCP: serena" && group.toolCount === 1))
        assert.ok(groups.some((group) => group.label === "Skills (skill)" && group.toolCount === 1))
        await res.cleanup()
    })

    it("preserves exact V2 permission rule order through normalization and resolution", async () => {
        const { normalizeToPermissionConfig } = await import("../src/v2-adapter")
        const { isToolDisabledByPermissions, resolvePruneHostPermission } = await import(
            "../lib/host-permissions"
        )
        const lateAllow = {
            global: normalizeToPermissionConfig([
                { action: "dcp_prune", resource: "*", effect: "allow" },
                { action: "*", resource: "*", effect: "deny" },
                { action: "dcp_prune", resource: "*", effect: "allow" },
            ]),
            agents: {},
        }
        const wildcardDeny = {
            global: normalizeToPermissionConfig([
                { action: "dcp_prune", resource: "*", effect: "allow" },
                { action: "*", resource: "*", effect: "deny" },
            ]),
            agents: {},
        }

        assert.equal(resolvePruneHostPermission(lateAllow), "allow")
        assert.equal(isToolDisabledByPermissions("dcp_prune", lateAllow), false)
        assert.equal(resolvePruneHostPermission(wildcardDeny), "deny")
        assert.equal(isToolDisabledByPermissions("dcp_prune", wildcardDeny), true)

        const interleavedRules = [
            { action: "dcp_prune", resource: "*", effect: "allow" },
            { action: "*", resource: "*", effect: "deny" },
            { action: "dcp_prune", resource: "specific", effect: "allow" },
        ] as const
        const interleaved = {
            global: {},
            agents: {
                build: normalizeToPermissionConfig(interleavedRules),
            },
        }

        assert.deepEqual(interleaved.agents.build, [
            { permission: "dcp_prune", pattern: "*", action: "allow" },
            { permission: "*", pattern: "*", action: "deny" },
            { permission: "dcp_prune", pattern: "specific", action: "allow" },
        ])
        assert.equal(resolvePruneHostPermission(interleaved, "build", "other"), "deny")
        assert.equal(resolvePruneHostPermission(interleaved, "build", "specific"), "allow")

        const merged = {
            global: {},
            agents: {
                build: normalizeToPermissionConfig([
                    { action: "dcp_prune", resource: "*", effect: "allow" },
                    { action: "*", resource: "*", effect: "deny" },
                ]),
            },
            seenToolDefinitions: new Map(),
        }
        filterContextToolsAndSkillsInPlugin(
            {
                agent: {
                    name: "build",
                    permissions: [
                        { action: "dcp_prune", resource: "specific", effect: "allow" },
                    ],
                },
                tools: {},
            },
            merged,
        )
        assert.deepEqual(merged.agents.build, interleaved.agents.build)
        assert.equal(resolvePruneHostPermission(merged, "build", "other"), "deny")
        assert.equal(resolvePruneHostPermission(merged, "build", "specific"), "allow")
    })

    it("supports single-input SessionGenerate hook and Request-based SessionHttpRequest model rewrite", async () => {
        const runtime = createV2AdapterRuntime()
        runtime.activeSideGenerateBySession.set(
            "ses_1",
            new Set([
                {
                    sessionID: "ses_1",
                    promptText: "Summarize this conversation",
                    systemPrompt: "You are a context compressor.",
                    requestedModel: {
                        providerID: "github-copilot",
                        modelID: "gpt-4.1",
                    },
                    createdAt: Date.now(),
                },
            ]),
        )

        const genInput = {
            sessionID: "ses_1",
            system: [{ type: "text" as const, text: "default system" }],
            messages: [
                { id: "m1", role: "user", content: [{ type: "text", text: "old" }] },
                {
                    id: "m2",
                    role: "user",
                    content: [{ type: "text", text: "Summarize this conversation" }],
                },
            ],
            tools: {
                bash: { description: "Run bash", input: { type: "object" as const } },
            } as Record<string, any>,
        }
        handleGenerateHook(genInput, runtime)

        assert.deepEqual(genInput.system, [
            { type: "text", text: "You are a context compressor." },
        ])
        assert.deepEqual(Object.keys(genInput.tools), [])
        assert.equal(genInput.messages.length, 1)
        assert.equal(genInput.messages[0].content[0].text, "Summarize this conversation")

        const httpInput = {
            sessionID: "ses_1",
            agent: "build",
            model: { providerID: "github-copilot", id: "claude-sonnet-4" },
            kind: "generate" as const,
            request: new Request("https://api.githubcopilot.com/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "claude-sonnet-4",
                    messages: [{ role: "user", content: "Summarize this conversation" }],
                }),
            }),
        }

        await handleSideGenerateHttpRequest(httpInput, runtime)

        const parsed = JSON.parse(await httpInput.request.text())
        assert.equal(parsed.model, "gpt-4.1")
    })

    it("records cross-provider skip and leaves Request untouched when compression.model uses a different provider", async () => {
        const runtime = createV2AdapterRuntime()
        runtime.activeSideGenerateBySession.set(
            "ses_1",
            new Set([
                {
                    sessionID: "ses_1",
                    promptText: "Summarize",
                    systemPrompt: "Sys",
                    requestedModel: {
                        providerID: "anthropic",
                        modelID: "claude-3-5-haiku",
                    },
                    createdAt: Date.now(),
                    handled: true,
                },
            ]),
        )

        const httpInput = {
            sessionID: "ses_1",
            agent: "build",
            model: { providerID: "github-copilot", id: "gpt-4.1" },
            kind: "generate" as const,
            request: new Request("https://api.githubcopilot.com/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gpt-4.1",
                    messages: [{ role: "user", content: "Summarize" }],
                }),
            }),
        }

        await handleSideGenerateHttpRequest(httpInput, runtime)

        const parsed = JSON.parse(await httpInput.request.text())
        assert.equal(parsed.model, "gpt-4.1")
        assert.equal(runtime.crossProviderSkips.length, 1)
        assert.equal(runtime.crossProviderSkips[0].requestedProviderID, "anthropic")
    })

    it("wires /dcp command via ctx.command.transform editor.add and posts output via ctx.session.synthetic({ resume: false })", async () => {
        const addedCommands: any[] = []
        const syntheticCalls: any[] = []

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                command: {
                    list: async () => [],
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(cmd: any) {
                                addedCommands.push(cmd)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedCommands,
                        })
                        return { dispose: async () => {} }
                    },
                },
                session: {
                    hook: async () => ({ dispose: async () => {} }),
                    get: async () => ({ id: "ses_cmd_1" }),
                    context: async () => [],
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_p1" }),
                    synthetic: async (arg: any) => {
                        syntheticCalls.push(arg)
                        return { messageID: "msg_syn_1" }
                    },
                    generate: async () => ({ text: "" }),
                    abort: async () => {},
                },
            }),
        )

        assert.equal(res.enabled, true)
        const dcpCmd = addedCommands.find((c) => c.name === "dcp")
        assert.ok(dcpCmd)

        await dcpCmd.execute({
            sessionID: "ses_cmd_1",
            prompt: { text: "help" },
            delivery: "steer",
        })

        assert.equal(syntheticCalls.length, 1)
        const callArg = syntheticCalls[0]
        assert.equal(callArg.sessionID, "ses_cmd_1")
        assert.equal(callArg.resume, false)
        assert.equal(callArg.metadata?.dcpIgnored, true)
        assert.equal(callArg.text.includes("/dcp"), true)
        await res.cleanup()
    })

    it("wires dcp_prune and dcp_compress tools via editor.add with codemode:false, ctx.permission.assert, and toolCtx.progress", async () => {
        const addedTools: any[] = []
        const assertCalls: any[] = []

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                tool: {
                    list: async () => [],
                    hook: async () => ({ dispose: async () => {} }),
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(tool: any) {
                                addedTools.push(tool)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedTools,
                        })
                        return { dispose: async () => {} }
                    },
                },
                session: {
                    hook: async () => ({ dispose: async () => {} }),
                    get: async () => ({ id: "ses_tool_1" }),
                    context: async () => [
                        {
                            type: "user",
                            id: "m1",
                            time: { created: 1000 },
                            text: "first user message",
                        },
                        {
                            type: "assistant",
                            id: "m2",
                            time: { created: 2000, updated: 2000 },
                            content: [{ type: "text", text: "assistant reply" }],
                        },
                        {
                            type: "user",
                            id: "m3",
                            time: { created: 3000 },
                            text: "second user message",
                        },
                        {
                            type: "assistant",
                            id: "m4",
                            time: { created: 4000, updated: 4000 },
                            content: [{ type: "text", text: "second assistant reply" }],
                        },
                        {
                            type: "user",
                            id: "m5",
                            time: { created: 5000 },
                            text: "third user message",
                        },
                        {
                            type: "assistant",
                            id: "m6",
                            time: { created: 6000, updated: 6000 },
                            content: [{ type: "text", text: "third assistant reply" }],
                        },
                    ],
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_p1" }),
                    synthetic: async () => ({ messageID: "msg_syn" }),
                    generate: async () => ({ text: "Compressed summary of m1..m2" }),
                    abort: async () => {},
                },
                permission: {
                    list: async () => [],
                    check: async () => "allow",
                    assert: async (arg: any) => {
                        assertCalls.push(arg)
                    },
                    reply: async () => {},
                    hook: async () => ({ dispose: async () => {} }),
                },
            }),
        )

        const pruneTool = addedTools.find((t) => t.name === "dcp_prune")
        const compressTool = addedTools.find((t) => t.name === "dcp_compress")
        const opportunityTool = addedTools.find((t) => t.name === "dcp_opportunity")
        assert.ok(pruneTool)
        assert.ok(compressTool)
        assert.ok(opportunityTool)
        assert.deepEqual(pruneTool.options, { codemode: false })
        assert.deepEqual(compressTool.options, { codemode: false })
        assert.deepEqual(opportunityTool.options, { codemode: false })
        assert.ok(pruneTool.input)
        assert.ok(compressTool.input)
        assert.ok(opportunityTool.input)

        const progressCalls: any[] = []
        await compressTool.execute(
            { args: "topics" },
            {
                sessionID: "ses_tool_1",
                messageID: "m6",
                id: "call_topics_1",
                agent: "build",
                signal: new AbortController().signal,
            },
        )
        const compressResult = await compressTool.execute(
            { args: '--rows 1 --keep "preserve auth"' },
            {
                sessionID: "ses_tool_1",
                messageID: "m6",
                id: "call_compress_1",
                agent: "build",
                signal: new AbortController().signal,
                progress: async (meta: any) => {
                    progressCalls.push(meta)
                },
            },
        )
        assert.equal("output" in compressResult, false)
        assert.equal(compressResult.content[0]?.type, "text")
        assert.match(compressResult.content[0]?.text ?? "", /row #1 → b1/)

        const pruneResult = await pruneTool.execute(
            { args: "--dry-run" },
            {
                sessionID: "ses_tool_1",
                messageID: "m6",
                id: "call_prune_1",
                agent: "build",
                signal: new AbortController().signal,
            },
        )
        assert.equal("output" in pruneResult, false)
        assert.deepEqual(pruneResult, {
            content: [
                {
                    type: "text",
                    text: [
                        "DCP prune opportunity (dry-run)",
                        "# tool | calls | estimated net tokens",
                        "Last reported prompt: unavailable tokens",
                        "Estimated net tool savings: 0 tokens",
                        "Tool figures estimate net payload reduction, not measured prompt or billing savings.",
                        "Reasoning potential separately: 0 tokens (not included in tool savings).",
                        "Reasoning is selected by all or explicit --reasoning, only saves context on models retaining prior reasoning, and cannot be restored by current /dcp unprune.",
                    ].join("\n"),
                },
            ],
        })

        assert.equal(assertCalls.length, 1)
        assert.equal(assertCalls[0].action, "dcp_compress")
        assert.equal(assertCalls[0].sessionID, "ses_tool_1")
        assert.deepEqual(assertCalls[0].source, {
            type: "tool",
            messageID: "m6",
            id: "call_compress_1",
        })
        await res.cleanup()
    })

    it("wires dcp_compress and dcp_opportunity and hides primary-only DCP tools from subagent schemas", async () => {
        const addedTools: any[] = []
        let contextHookFn: ((input: any) => Promise<void>) | undefined
        let isSubAgentSession = false

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                tool: {
                    list: async () => [],
                    hook: async () => ({ dispose: async () => {} }),
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(tool: any) {
                                addedTools.push(tool)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedTools,
                        })
                        return { dispose: async () => {} }
                    },
                },
                session: {
                    hook: async (hookName: string, fn: any) => {
                        if (hookName === "context") {
                            contextHookFn = fn
                        }
                        return { dispose: async () => {} }
                    },
                    get: async (arg: any) => ({
                        id: typeof arg === "string" ? arg : (arg?.id ?? "ses_dc_1"),
                        ...(isSubAgentSession ? { parentID: "ses_parent_root" } : {}),
                    }),
                    context: async () => [
                        {
                            type: "user",
                            id: "m1",
                            time: { created: 1000 },
                            text: "first user message on auth",
                        },
                        {
                            type: "assistant",
                            id: "m2",
                            time: { created: 2000, updated: 2000 },
                            content: [{ type: "text", text: "assistant reply on auth" }],
                        },
                        {
                            type: "user",
                            id: "m3",
                            time: { created: 3000 },
                            text: "active user message",
                        },
                    ],
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_p1" }),
                    synthetic: async () => ({ messageID: "msg_syn" }),
                    generate: async () => ({ text: "" }),
                    abort: async () => {},
                },
            }),
            {
                configOverride: {
                    delegatedCompress: {
                        enabled: true,
                        permission: "ask",
                        llmTopics: true,
                        showCompression: true,
                        summaryBudget: 6000,
                        concurrency: 2,
                        protectRecentTurns: 1,
                        maxRangeTokens: 60000,
                        nudge: {
                            enabled: true,
                            contextThreshold: 100000,
                            staleTurns: 6,
                            minStaleTokens: 10000,
                            growthTokens: 30000,
                        },
                    },
                },
            },
        )

        const delegatedTool = addedTools.find((t) => t.name === "dcp_compress")
        const opportunityTool = addedTools.find((t) => t.name === "dcp_opportunity")
        assert.ok(delegatedTool)
        assert.ok(opportunityTool)
        assert.deepEqual(delegatedTool.options, { codemode: false })
        assert.deepEqual(opportunityTool.options, { codemode: false })
        assert.ok(delegatedTool.input)

        const topicsResult = await delegatedTool.execute(
            { args: "topics" },
            {
                sessionID: "ses_dc_1",
                messageID: "m3",
                id: "call_dc_1",
                agent: "build",
                signal: new AbortController().signal,
            },
        )
        assert.equal("output" in topicsResult, false)
        assert.equal(topicsResult.content.length, 1)
        assert.equal(topicsResult.content[0].type, "text")
        assert.match(topicsResult.content[0].text, /#1 first user message on auth/)
        assert.doesNotMatch(topicsResult.content[0].text, /\bm\d{4,}\b/i)

        // Verify context hook keeps dcp_compress on primary session and deletes it on subagent session
        assert.ok(contextHookFn)
        const primaryTools: Record<string, any> = {
            dcp_compress: { description: "delegated" },
            dcp_prune: { description: "prune" },
            dcp_opportunity: { description: "opportunity" },
            read: { description: "read" },
        }
        await contextHookFn({
            sessionID: "ses_dc_1",
            agent: { name: "build", permission: [] },
            system: [],
            messages: [
                {
                    type: "user",
                    id: "m1",
                    time: { created: 1000 },
                    text: "hello",
                },
            ],
            tools: primaryTools,
            skills: [],
        })
        assert.ok(primaryTools.dcp_compress)
        assert.ok(primaryTools.dcp_prune)
        assert.ok(primaryTools.dcp_opportunity)

        isSubAgentSession = true
        const subagentTools: Record<string, any> = {
            dcp_compress: { description: "delegated" },
            dcp_prune: { description: "prune" },
            dcp_opportunity: { description: "opportunity" },
            read: { description: "read" },
        }
        await contextHookFn({
            sessionID: "ses_dc_sub_1",
            agent: { name: "implementer", permission: [] },
            system: [],
            messages: [
                {
                    type: "user",
                    id: "m_sub_1",
                    time: { created: 1000 },
                    text: "subagent task",
                },
            ],
            tools: subagentTools,
            skills: [],
        })
        assert.equal("dcp_compress" in subagentTools, false)
        assert.equal("dcp_prune" in subagentTools, true)
        assert.equal("dcp_opportunity" in subagentTools, false)
        assert.ok(subagentTools.read)

        await res.cleanup()
    })

    it("delivers server-emitted toasts over the official 2.1.4 RPC/data event stream and cleans up opt-in 0600 fallback file", async () => {
        const toastShowCalls: any[] = []
        const dataListeners: Array<(evt: any) => void> = []

        const serverRes = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                rpc: {
                    register: async (def: any) => {
                        assert.equal(def.id, DcpToastRpc.id)
                        return {
                            events: {
                                emit: async (name: string, payload: DcpToastPayload) => {
                                    assert.equal(name, "toast")
                                    for (const listener of dataListeners) {
                                        listener({
                                            details: {
                                                type: "rpc.opencode-dcp.toast",
                                                data: payload,
                                                location: { directory: tmpDir, worktree: tmpDir },
                                            },
                                        })
                                    }
                                },
                            },
                            dispose: async () => {},
                        }
                    },
                },
            }),
        )

        const queueFile = path.join(tmpDir, "state", "dcp-toasts.json")
        const companion = setupDcpTuiCompanion(
            {
                ui: {
                    toast: {
                        show: (toast: any) => {
                            toastShowCalls.push(toast)
                        },
                        dismiss: () => {},
                    },
                },
                data: {
                    listen: (cb: (evt: any) => void) => {
                        dataListeners.push(cb)
                        return () => {}
                    },
                },
            } as unknown as TuiPluginNs.Context,
            { queuePath: queueFile, pollIntervalMs: 0 },
        )

        emitDcpToast(
            {
                variant: "info",
                title: "DCP Pruned",
                message: "Saved ~1,200 tokens",
                duration: 5000,
            },
            { queuePath: queueFile, persist: true },
        )

        assert.equal(toastShowCalls.length, 1)
        assert.deepEqual(toastShowCalls[0], {
            variant: "info",
            title: "DCP Pruned",
            message: "Saved ~1,200 tokens",
            duration: 5000,
        })

        // Verify opt-in fallback file has 0600 permissions and is removed on dispose
        const stat = fs.statSync(queueFile)
        assert.equal(stat.mode & 0o777, 0o600)

        companion.dispose()
        assert.equal(fs.existsSync(queueFile), false)
        await serverRes.cleanup()
    })

    it("B1: loads built dist/server.js and dist/tui.js in plain Node ESM without register-hooks.mjs", async () => {
        const { spawnSync } = await import("node:child_process")
        const portRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..")
        assert.equal(
            fs.existsSync(path.join(portRoot, "src/compat/register-hooks.mjs")),
            false,
            "register-hooks.mjs should be removed once bundling and direct imports are fixed",
        )
        assert.equal(
            fs.existsSync(path.join(portRoot, "dist/index.js")),
            false,
            "1.x dist/index.js should not be emitted",
        )
        const res = spawnSync(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                'const s = await import("./dist/server.js"); const t = await import("./dist/tui.js"); if (!s.default || !t.default) process.exit(1);',
            ],
            {
                cwd: portRoot,
                encoding: "utf8",
                env: {
                    HOME: tmpDir,
                    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
                    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
                    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
                    PATH: process.env.PATH,
                },
            },
        )
        assert.equal(res.status, 0, `Plain Node dist import failed:\n${res.stderr}`)
    })

    it("B2: posts idle-session synthetic notices with TUI description, DCP_SYNTHETIC_MARKER in text, resume:false, and strips promoted notices across simulated server restarts", async () => {
        const addedCommands: any[] = []
        const syntheticCalls: any[] = []
        const promptCalls: any[] = []

        const res1 = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                command: {
                    list: async () => [],
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(cmd: any) {
                                addedCommands.push(cmd)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedCommands,
                        })
                        return { dispose: async () => {} }
                    },
                },
                session: {
                    hook: async () => ({ dispose: async () => {} }),
                    get: async () => ({ id: "ses_idle_b2" }),
                    context: async () => [],
                    todo: async () => [],
                    prompt: async (arg: any) => {
                        promptCalls.push(arg)
                        return { messageID: "msg_p_b2" }
                    },
                    synthetic: async (arg: any) => {
                        syntheticCalls.push(arg)
                        return { messageID: "msg_syn_b2_persisted" }
                    },
                    generate: async () => ({ text: "" }),
                    abort: async () => {},
                },
            }),
        )

        const dcpCmd = addedCommands.find((c) => c.name === "dcp")
        assert.ok(dcpCmd)

        await dcpCmd.execute({
            sessionID: "ses_idle_b2",
            prompt: { text: "help" },
            delivery: "steer",
        })

        // 1. No wake: prompt never called, synthetic called with resume: false
        assert.equal(promptCalls.length, 0)
        assert.equal(syntheticCalls.length, 1)
        const synCall = syntheticCalls[0]
        assert.equal(synCall.sessionID, "ses_idle_b2")
        assert.equal(synCall.resume, false)
        // 2. TUI rows.ts/index.tsx renders description on idle session (not just "DCP")
        assert.equal(typeof synCall.description, "string")
        assert.equal(synCall.description.includes("/dcp"), true)
        assert.equal(synCall.description.includes(DCP_SYNTHETIC_MARKER), false)
        // 3. Model-bound text carries DCP_SYNTHETIC_MARKER so promotion via to-llm-message.ts preserves marker
        assert.equal(synCall.text.includes(DCP_SYNTHETIC_MARKER), true)
        assert.equal(synCall.text.includes("/dcp"), true)

        await res1.cleanup()

        // 4. Simulate server restart: fresh setupDcpServer instance with empty in-memory sets.
        // Promoted synthetic message from to-llm-message.ts:275 only has { id, role: "user", content: [{ type: "text", text }] } (no metadata, no description).
        let contextHook2: ((input: any) => Promise<void>) | undefined
        const res2 = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                session: {
                    hook: async (name: string, cb: any) => {
                        if (name === "context") contextHook2 = cb
                        return { dispose: async () => {} }
                    },
                    get: async () => ({ id: "ses_idle_b2" }),
                    context: async () => [],
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_p2" }),
                    synthetic: async () => ({ messageID: "msg_s2" }),
                    generate: async () => ({ text: "" }),
                    abort: async () => {},
                },
            }),
        )
        assert.ok(contextHook2)

        const contextInput = {
            sessionID: "ses_idle_b2",
            agent: "build",
            model: { providerID: "openai", id: "gpt-5" },
            system: [{ type: "text", text: "Host system" }],
            messages: [
                {
                    id: "msg_user_real",
                    role: "user",
                    content: [{ type: "text", text: "Real user question" }],
                },
                // Promoted synthetic message where text still has marker (to-llm-message.ts:275)
                {
                    id: "msg_syn_promoted_marker",
                    role: "user",
                    content: [{ type: "text", text: synCall.text }],
                },
                // Promoted synthetic message matched by durable persisted ID after restart
                {
                    id: synCall.id ?? "msg_syn_b2_persisted",
                    role: "user",
                    content: [{ type: "text", text: "DCP notice without marker" }],
                },
            ],
            tools: {},
            skills: [],
        }

        await contextHook2(contextInput)
        assert.equal(contextInput.messages.length, 1)
        assert.equal(contextInput.messages[0].id, "msg_user_real")
        await res2.cleanup()
    })

    it("I1: preserves providerMetadata across text, reasoning, tool-call, and tool-result parts in applyWithPartsToV2Messages", () => {
        const runtime = createV2AdapterRuntime()
        const cacheMeta = { anthropic: { cacheControl: { type: "ephemeral" } } }
        const v2Messages: any[] = [
            {
                id: "msg_i1_u1",
                role: "user",
                content: [
                    {
                        type: "text",
                        text: "User text with providerMetadata",
                        providerMetadata: cacheMeta,
                    },
                ],
            },
            {
                id: "msg_i1_a1",
                role: "assistant",
                content: [
                    {
                        type: "reasoning",
                        text: "Thinking step",
                        providerMetadata: { openai: { reasoningId: "rs_1" } },
                    },
                    {
                        type: "text",
                        text: "Assistant text with providerMetadata",
                        providerMetadata: cacheMeta,
                    },
                    {
                        type: "tool-call",
                        id: "call_i1_1",
                        name: "read_file",
                        input: { filePath: "/repo/a.ts" },
                        providerMetadata: { anthropic: { signature: "sig_tc" } },
                    },
                ],
            },
            {
                id: "msg_i1_t1",
                role: "tool",
                content: [
                    {
                        type: "tool-result",
                        id: "call_i1_1",
                        name: "read_file",
                        result: { type: "text", value: "file body" },
                        providerMetadata: { anthropic: { signature: "sig_tr" } },
                    },
                ],
            },
        ]

        const withParts = convertV2MessagesToWithParts("ses_i1", v2Messages, runtime, {
            providerID: "anthropic",
            modelID: "claude-sonnet-4",
            agent: "build",
        })
        applyWithPartsToV2Messages(v2Messages, withParts, runtime)

        const userTextPart = v2Messages[0].content[0]
        assert.deepEqual(userTextPart.providerMetadata, cacheMeta)

        const reasoningPart = v2Messages[1].content[0]
        const assistantTextPart = v2Messages[1].content[1]
        const toolCallPart = v2Messages[1].content[2]
        const toolResultPart = v2Messages[2].content[0]
        assert.deepEqual(reasoningPart.providerMetadata, { openai: { reasoningId: "rs_1" } })
        assert.deepEqual(assistantTextPart.providerMetadata, cacheMeta)
        assert.deepEqual(toolCallPart.providerMetadata, { anthropic: { signature: "sig_tc" } })
        assert.deepEqual(toolResultPart.providerMetadata, { anthropic: { signature: "sig_tr" } })
    })

    it("I3: adapts 2.1.4 session.tool.called/success and session.compaction.ended events in ctx.event.subscribe", async () => {
        const eventsToEmit: any[] = [
            {
                type: "session.tool.called",
                created: 1000,
                data: {
                    sessionID: "ses_i3",
                    assistantMessageID: "msg_i3_1",
                    id: "call_i3_1",
                    name: "dcp_compress",
                    input: {},
                },
            },
            {
                type: "session.tool.success",
                created: 1350,
                data: {
                    sessionID: "ses_i3",
                    assistantMessageID: "msg_i3_1",
                    id: "call_i3_1",
                    name: "dcp_compress",
                    content: [{ type: "text", text: "compressed" }],
                    metadata: {},
                },
            },
            {
                type: "session.compaction.ended",
                created: 1500,
                data: {
                    sessionID: "ses_i3",
                    reason: "manual",
                    text: "compacted summary",
                },
            },
        ]

        let resolveStreamDone!: () => void
        const streamDone = new Promise<void>((r) => {
            resolveStreamDone = r
        })

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                event: {
                    subscribe: () => ({
                        async *[Symbol.asyncIterator]() {
                            for (const ev of eventsToEmit) {
                                yield ev
                            }
                            resolveStreamDone()
                        },
                    }),
                },
            }),
        )

        await streamDone
        await new Promise((r) => setTimeout(r, 30))

        const state = res.store?.get("ses_i3")
        assert.ok(state, "session state for ses_i3 must exist")
        const pendingTiming = state.compressionTiming.pendingByCallId.get("msg_i3_1:call_i3_1")
        assert.ok(pendingTiming, "session.tool.called + session.tool.success must record pending compression timing")
        assert.equal(pendingTiming.durationMs, 350)
        assert.ok(
            state.lastCompaction > 0,
            "session.compaction.ended must trigger resetOnCompaction and set lastCompaction > 0",
        )
        await res.cleanup()
    })

    it("I4: runs chatMessageTransformHandler and applyWithPartsToV2Messages end-to-end inside setupDcpServer context hook without mutating system prompt or injecting message IDs", async () => {
        let contextHook: ((input: any) => Promise<void>) | undefined
        const sessionMessages = [
            {
                id: "msg_i4_u1",
                role: "user",
                content: [
                    {
                        type: "text",
                        text: "Please inspect the logs",
                        providerMetadata: { anthropic: { cacheControl: { type: "ephemeral" } } },
                    },
                ],
            },
            {
                id: "msg_i4_a1",
                role: "assistant",
                content: [
                    {
                        type: "text",
                        text: "Here is my response",
                    },
                ],
            },
        ]

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                session: {
                    hook: async (name: string, cb: any) => {
                        if (name === "context") contextHook = cb
                        return { dispose: async () => {} }
                    },
                    get: async () => ({
                        id: "ses_i4",
                        messages: sessionMessages,
                    }),
                    context: async () => sessionMessages,
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_p_i4" }),
                    synthetic: async () => ({ messageID: "msg_s_i4" }),
                    generate: async () => ({ text: "" }),
                    abort: async () => {},
                },
            }),
        )

        assert.ok(contextHook)
        const contextInput: any = {
            sessionID: "ses_i4",
            agent: "build",
            model: { providerID: "anthropic", id: "claude-sonnet-4", limit: { context: 200_000 } },
            system: [{ type: "text", text: "Base host system prompt" }],
            messages: structuredClone(sessionMessages),
            tools: {},
            skills: [],
        }

        await contextHook(contextInput)

        assert.equal(
            contextInput.system[0].text,
            "Base host system prompt",
            "context hook must leave input.system unchanged",
        )
        const state = res.store!.peek("ses_i4")!
        assert.equal(state.modelContextLimit, 200_000)
        assert.ok((state.rawSystemPromptTokens ?? 0) > 0)

        const uText = contextInput.messages[0].content[0].text
        const aText = contextInput.messages[1].content[0].text
        assert.equal(
            uText.includes("<dcp-message-id>"),
            false,
            "chatMessageTransformHandler must not inject <dcp-message-id> into regular messages",
        )
        assert.equal(aText, "Here is my response")
        assert.deepEqual(contextInput.messages[0].content[0].providerMetadata, {
            anthropic: { cacheControl: { type: "ephemeral" } },
        })

        await res.cleanup()
    })

    it("C1: preserves <conversation-checkpoint> user messages while stripping embedded [Synthetic context] DCP notice blocks in context and generate hooks", async () => {
        const ignoredFile = path.join(
            tmpDir,
            "data",
            "opencode",
            "storage",
            "plugin",
            "dcp",
            "ignored-messages.json",
        )
        let contextHook: any = null
        let generateHook: any = null

        const checkpointBody = [
            "<conversation-checkpoint>",
            "The conversation history before this point was compacted into the following summary:",
            "",
            "<summary>",
            "## Goal",
            "Fix token refresh handling in src/auth.ts.",
            "</summary>",
            "",
            "<recent-context>",
            "[User]: Please inspect src/auth.ts",
            "",
            `[Synthetic context]: ${DCP_SYNTHETIC_MARKER}\n📊 DCP Context Analysis\n── Session Context ──`,
            "",
            "[Assistant]: I inspected src/auth.ts and found the bug.",
            "</recent-context>",
            "</conversation-checkpoint>",
        ].join("\n")

        const standaloneNoticeText = `${DCP_SYNTHETIC_MARKER}\n📊 Standalone DCP Notice`

        const sessionMessages: any[] = [
            {
                id: "msg_checkpoint_c1",
                role: "user",
                time: { created: 100 },
                text: checkpointBody,
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_standalone_notice_c1",
                role: "user",
                time: { created: 101 },
                text: standaloneNoticeText,
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_assistant_c1",
                role: "assistant",
                time: { created: 102 },
                agent: "build",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                content: [{ type: "text", text: "Ready to proceed with the fix." }],
            },
        ]

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                session: {
                    hook: async (name: string, cb: any) => {
                        if (name === "context") contextHook = cb
                        if (name === "generate") generateHook = cb
                        return { dispose: async () => {} }
                    },
                    get: async () => ({
                        id: "ses_c1",
                        messages: sessionMessages,
                    }),
                    context: async () => sessionMessages,
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_p_c1" }),
                    synthetic: async () => ({ messageID: "msg_s_c1" }),
                    generate: async () => ({ text: "" }),
                    abort: async () => {},
                },
            }),
        )

        assert.ok(contextHook)
        assert.ok(generateHook)

        // 1. Verify context hook keeps the checkpoint message, strips only the embedded DCP notice block,
        // drops the standalone DCP notice, and never persists msg_checkpoint_c1 in ignored-messages.json.
        const contextInput: any = {
            sessionID: "ses_c1",
            agent: "build",
            model: { providerID: "anthropic", id: "claude-sonnet-4", limit: { context: 200_000 } },
            system: [{ type: "text", text: "System prompt" }],
            messages: structuredClone(sessionMessages),
            tools: {},
            skills: [],
        }

        await contextHook(contextInput)

        assert.equal(
            contextInput.messages.some((m: any) => m.id === "msg_standalone_notice_c1"),
            false,
            "standalone DCP synthetic notice must be dropped from context messages",
        )
        const keptCheckpoint = contextInput.messages.find((m: any) => m.id === "msg_checkpoint_c1")
        assert.ok(keptCheckpoint, "<conversation-checkpoint> message must NOT be dropped")
        assert.equal(
            keptCheckpoint.text.includes("<conversation-checkpoint>"),
            true,
            "checkpoint wrapper must be preserved",
        )
        assert.equal(
            keptCheckpoint.text.includes("Fix token refresh handling in src/auth.ts."),
            true,
            "checkpoint <summary> must be preserved",
        )
        assert.equal(
            keptCheckpoint.text.includes("[User]: Please inspect src/auth.ts"),
            true,
            "non-DCP <recent-context> user entry must be preserved",
        )
        assert.equal(
            keptCheckpoint.text.includes("[Assistant]: I inspected src/auth.ts and found the bug."),
            true,
            "non-DCP <recent-context> assistant entry must be preserved",
        )
        assert.equal(
            keptCheckpoint.text.includes(DCP_SYNTHETIC_MARKER),
            false,
            "embedded DCP_SYNTHETIC_MARKER must be stripped from checkpoint text",
        )
        assert.equal(
            keptCheckpoint.text.includes("📊 DCP Context Analysis"),
            false,
            "embedded DCP synthetic notice body must be stripped from checkpoint text",
        )

        if (fs.existsSync(ignoredFile)) {
            const persistedIds = JSON.parse(fs.readFileSync(ignoredFile, "utf8"))
            assert.equal(
                persistedIds.includes("msg_checkpoint_c1"),
                false,
                "checkpoint message ID must never be persisted to ignored-messages.json",
            )
            assert.equal(
                persistedIds.includes("msg_standalone_notice_c1"),
                true,
                "standalone DCP notice ID should be persisted",
            )
        }

        // 2. Verify generate hook (LLM content-array message shape) also keeps the checkpoint
        // and strips only the embedded DCP notice block.
        const generateInput: any = {
            sessionID: "ses_c1",
            system: [{ type: "text", text: "Gen system" }],
            messages: [
                {
                    id: "msg_checkpoint_gen_c1",
                    role: "user",
                    content: [{ type: "text", text: checkpointBody }],
                },
                {
                    id: "msg_standalone_gen_c1",
                    role: "user",
                    content: [{ type: "text", text: standaloneNoticeText }],
                },
            ],
            tools: [],
        }

        await generateHook(generateInput)

        assert.equal(generateInput.messages.length, 1, "generate hook should keep checkpoint and drop standalone notice")
        assert.equal(generateInput.messages[0].id, "msg_checkpoint_gen_c1")
        const genCheckpointText = generateInput.messages[0].content[0].text
        assert.equal(genCheckpointText.includes("<conversation-checkpoint>"), true)
        assert.equal(genCheckpointText.includes("[User]: Please inspect src/auth.ts"), true)
        assert.equal(genCheckpointText.includes("[Assistant]: I inspected src/auth.ts and found the bug."), true)
        assert.equal(genCheckpointText.includes(DCP_SYNTHETIC_MARKER), false)
        assert.equal(genCheckpointText.includes("📊 DCP Context Analysis"), false)

        if (fs.existsSync(ignoredFile)) {
            const persistedIds = JSON.parse(fs.readFileSync(ignoredFile, "utf8"))
            assert.equal(
                persistedIds.includes("msg_checkpoint_gen_c1"),
                false,
                "generate checkpoint message ID must never be persisted",
            )
        }

        await res.cleanup()
    })

    it("I5: loads ignored-messages.json once at init (or mtime change), enforces bounded cap keeping newest IDs with 0600 mode, and strips on restart", async () => {
        const ignoredFile = path.join(
            tmpDir,
            "data",
            "opencode",
            "storage",
            "plugin",
            "dcp",
            "ignored-messages.json",
        )
        fs.mkdirSync(path.dirname(ignoredFile), { recursive: true })
        fs.writeFileSync(ignoredFile, JSON.stringify(["msg_seed_init"]), { encoding: "utf8", mode: 0o600 })

        const runtime = createV2AdapterRuntime()
        assert.equal(runtime.dcpIgnoredMessageIds.has("msg_seed_init"), true, "init should load persisted IDs")

        // Overwrite file on disk with a new ID while keeping the exact same mtime.
        // Because mtime has not changed, subsequent context/generate hooks with non-cached messages
        // must NOT re-read ignored-messages.json from disk on every message.
        const statBefore = fs.statSync(ignoredFile)
        fs.writeFileSync(ignoredFile, JSON.stringify(["msg_seed_init", "msg_same_mtime_unseen"]), {
            encoding: "utf8",
            mode: 0o600,
        })
        fs.utimesSync(ignoredFile, statBefore.atime, statBefore.mtime)

        const generateInputSameMtime: any = {
            sessionID: "ses_i5",
            system: [],
            messages: [
                { id: "msg_seed_init", role: "user", text: "Initially ignored message" },
                { id: "msg_same_mtime_unseen", role: "user", text: "Normal message 1" },
                { id: "msg_normal_2", role: "user", text: "Normal message 2" },
            ],
            tools: [],
        }
        handleGenerateHook(generateInputSameMtime, runtime)
        assert.deepEqual(
            generateInputSameMtime.messages.map((m: any) => m.id),
            ["msg_same_mtime_unseen", "msg_normal_2"],
            "must not re-read ignored-messages.json per message when mtime is unchanged",
        )

        // When mtime advances externally, the updated file is reloaded.
        const bumpedMtime = new Date(statBefore.mtimeMs + 5000)
        fs.utimesSync(ignoredFile, bumpedMtime, bumpedMtime)
        const generateInputBumpedMtime: any = {
            sessionID: "ses_i5",
            system: [],
            messages: [
                { id: "msg_same_mtime_unseen", role: "user", text: "Now ignored after mtime bump" },
                { id: "msg_normal_2", role: "user", text: "Normal message 2" },
            ],
            tools: [],
        }
        handleGenerateHook(generateInputBumpedMtime, runtime)
        assert.deepEqual(
            generateInputBumpedMtime.messages.map((m: any) => m.id),
            ["msg_normal_2"],
            "should reload ignored-messages.json when mtime changes",
        )

        // Enforce bounded cap (keep newest IDs) and 0600 permissions when persisting many notices.
        const manyNoticeMessages: any[] = []
        for (let i = 1; i <= 600; i++) {
            manyNoticeMessages.push({
                id: `msg_notice_${i}`,
                role: "user",
                text: `${DCP_SYNTHETIC_MARKER}\nNotice #${i}`,
            })
        }
        manyNoticeMessages.push({ id: "msg_keep_after_cap", role: "user", text: "Keep me" })

        const capInput: any = {
            sessionID: "ses_i5",
            system: [],
            messages: manyNoticeMessages,
            tools: [],
        }
        handleGenerateHook(capInput, runtime)
        assert.deepEqual(capInput.messages.map((m: any) => m.id), ["msg_keep_after_cap"])

        const persistedAfterCap: string[] = JSON.parse(fs.readFileSync(ignoredFile, "utf8"))
        assert.equal(
            persistedAfterCap.length <= 500,
            true,
            `persisted ignored IDs must be capped (got ${persistedAfterCap.length})`,
        )
        assert.equal(persistedAfterCap.includes("msg_notice_600"), true, "newest IDs must be retained")
        assert.equal(persistedAfterCap.includes("msg_notice_1"), false, "oldest IDs beyond cap must be evicted")

        const mode = fs.statSync(ignoredFile).mode & 0o777
        assert.equal(mode, 0o600, "ignored-messages.json must maintain 0600 permissions")

        // Simulated restart with a fresh runtime must still strip persisted newest IDs even if marker was stripped.
        const restartedRuntime = createV2AdapterRuntime()
        const restartInput: any = {
            sessionID: "ses_i5",
            system: [],
            messages: [
                { id: "msg_notice_600", role: "user", text: "Marker already stripped before restart" },
                { id: "msg_survives_restart", role: "user", text: "Real user message" },
            ],
            tools: [],
        }
        handleGenerateHook(restartInput, restartedRuntime)
        assert.deepEqual(restartInput.messages.map((m: any) => m.id), ["msg_survives_restart"])
    })

    it("restores /dcp topics --llm and /dcp-compress topics --llm via side ctx.session.generate without creating visible sessions or turns", async () => {
        const addedCommands: any[] = []
        let generateHook: any = null
        const generateCalls: any[] = []
        const promptCalls: any[] = []
        const syntheticCalls: any[] = []

        const sessionMessages: any[] = [
            {
                id: "msg_t_u1",
                role: "user",
                time: { created: 10 },
                text: "Please inspect the authentication token expiry logic in src/auth.ts and explain why refresh fails.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_t_a1",
                role: "assistant",
                time: { created: 11 },
                agent: "build",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                content: [
                    {
                        type: "tool",
                        id: "call_read_auth",
                        name: "read",
                        state: {
                            status: "completed",
                            input: { filePath: "src/auth.ts" },
                            content: [{ type: "text", text: "export function verifyToken() {}\n".repeat(80) }],
                            time: { start: 10, end: 11 },
                        },
                    },
                    {
                        type: "text",
                        text: "I inspected src/auth.ts and found that clock skew is not handled.",
                    },
                ],
            },
            {
                id: "msg_t_u2",
                role: "user",
                time: { created: 20 },
                text: "Now update src/refresh.ts to add a 30-second clock skew leeway and verify.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_t_a2",
                role: "assistant",
                time: { created: 21 },
                agent: "build",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                content: [
                    {
                        type: "tool",
                        id: "call_edit_refresh",
                        name: "edit",
                        state: {
                            status: "completed",
                            input: { filePath: "src/refresh.ts" },
                            content: [{ type: "text", text: "export const SKEW_SECONDS = 30;\n".repeat(80) }],
                            time: { start: 20, end: 21 },
                        },
                    },
                    {
                        type: "text",
                        text: "Updated src/refresh.ts with 30-second leeway.",
                    },
                ],
            },
            {
                id: "msg_t_u3",
                role: "user",
                time: { created: 30 },
                text: "Great, summarize the current status.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_t_a3",
                role: "assistant",
                time: { created: 31 },
                agent: "build",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                content: [{ type: "text", text: "All changes are complete." }],
            },
        ]

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                command: {
                    list: async () => [],
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(cmd: any) {
                                addedCommands.push(cmd)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedCommands,
                        })
                        return { dispose: async () => {} }
                    },
                },
                session: {
                    hook: async (name: string, cb: any) => {
                        if (name === "generate") generateHook = cb
                        return { dispose: async () => {} }
                    },
                    get: async (opts: any) => ({
                        id: opts.sessionID,
                        messages: sessionMessages,
                    }),
                    context: async () => sessionMessages,
                    todo: async () => [],
                    prompt: async (opts: any) => {
                        promptCalls.push(opts)
                        return { messageID: "msg_unexpected_prompt" }
                    },
                    synthetic: async (opts: any) => {
                        syntheticCalls.push(opts)
                        return { messageID: `msg_syn_${syntheticCalls.length}` }
                    },
                    generate: async (opts: any) => {
                        generateCalls.push(opts)
                        if (generateHook) {
                            const genHookInput: any = {
                                sessionID: opts.sessionID,
                                system: [{ type: "text", text: "Host system prompt" }],
                                messages: [
                                    ...structuredClone(sessionMessages),
                                    {
                                        id: "msg_side_prompt",
                                        role: "user",
                                        content: [{ type: "text", text: opts.prompt }],
                                    },
                                ],
                                tools: [{ name: "compress" }],
                            }
                            await generateHook(genHookInput)
                            // Side-LLM call must be isolated to just the single classification prompt message
                            assert.equal(genHookInput.messages.length, 1)
                            assert.equal(genHookInput.tools.length, 0)
                        }
                        return {
                            text: JSON.stringify([
                                {
                                    startRef: "m0001",
                                    endRef: "m0004",
                                    title: "Auth token expiry & clock skew fix",
                                    summary: "Investigated src/auth.ts and added 30s skew leeway in src/refresh.ts",
                                },
                            ]),
                        }
                    },
                    abort: async () => {},
                },
            }),
        )

        const dcpCmd = addedCommands.find((c: any) => c.name === "dcp")
        assert.ok(dcpCmd)

        await dcpCmd.execute({
            sessionID: "ses_topics_llm",
            prompt: { text: "topics --llm" },
            delivery: "steer",
        })

        assert.equal(promptCalls.length, 0, "/dcp topics --llm must not call session.prompt or create visible turns")
        assert.equal(generateCalls.length, 1, "/dcp topics --llm must invoke side ctx.session.generate")
        assert.equal(syntheticCalls.length, 1, "/dcp topics --llm must post synthetic topic analysis notice")
        assert.equal(syntheticCalls[0].resume, false)
        assert.equal(
            syntheticCalls[0].text.includes("Mode: LLM (anthropic/claude-sonnet-4)"),
            true,
            `expected LLM mode header in synthetic output, got:\n${syntheticCalls[0].text}`,
        )
        assert.equal(
            syntheticCalls[0].text.includes("Auth token expiry & clock skew fix"),
            true,
            "expected LLM topic title in synthetic output",
        )

        await res.cleanup()
    })

    it("I8a: does not rewrite an unrelated concurrent generate call on the same session while a side --llm call is pending", async () => {
        const addedCommands: any[] = []
        let generateHook: any = null
        const syntheticCalls: any[] = []

        const sessionMessages: any[] = [
            {
                id: "msg_i8_u1",
                role: "user",
                time: { created: 10 },
                text: "Inspect authentication token expiry in src/auth.ts and explain why refresh fails.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_i8_a1",
                role: "assistant",
                time: { created: 11 },
                agent: "build",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                content: [
                    {
                        type: "tool",
                        id: "call_read_auth",
                        name: "read",
                        state: {
                            status: "completed",
                            input: { filePath: "src/auth.ts" },
                            content: [{ type: "text", text: "export function verifyToken() {}\n".repeat(80) }],
                            time: { start: 10, end: 11 },
                        },
                    },
                    {
                        type: "text",
                        text: "Clock skew is not handled in src/auth.ts.",
                    },
                ],
            },
            {
                id: "msg_i8_u2",
                role: "user",
                time: { created: 20 },
                text: "Update src/refresh.ts to add a 30-second clock skew leeway and verify.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_i8_a2",
                role: "assistant",
                time: { created: 21 },
                agent: "build",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                content: [
                    {
                        type: "tool",
                        id: "call_edit_refresh",
                        name: "edit",
                        state: {
                            status: "completed",
                            input: { filePath: "src/refresh.ts" },
                            content: [{ type: "text", text: "export const SKEW_SECONDS = 30;\n".repeat(80) }],
                            time: { start: 20, end: 21 },
                        },
                    },
                    {
                        type: "text",
                        text: "Updated src/refresh.ts with 30-second leeway.",
                    },
                ],
            },
            {
                id: "msg_i8_u3",
                role: "user",
                time: { created: 30 },
                text: "Summarize the current status.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_i8_a3",
                role: "assistant",
                time: { created: 31 },
                agent: "build",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                content: [{ type: "text", text: "All changes are complete." }],
            },
        ]

        const pendingGenerateCalls: Array<{
            opts: any
            resolve: (val: { text: string }) => void
        }> = []

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                command: {
                    list: async () => [],
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(cmd: any) {
                                addedCommands.push(cmd)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedCommands,
                        })
                        return { dispose: async () => {} }
                    },
                },
                session: {
                    hook: async (name: string, cb: any) => {
                        if (name === "generate") generateHook = cb
                        return { dispose: async () => {} }
                    },
                    get: async (opts: any) => ({
                        id: opts.sessionID,
                        messages: sessionMessages,
                    }),
                    context: async () => sessionMessages,
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_unexpected" }),
                    synthetic: async (opts: any) => {
                        syntheticCalls.push(opts)
                        return { messageID: `msg_syn_${syntheticCalls.length}` }
                    },
                    generate: (opts: any) =>
                        new Promise<{ text: string }>((resolve) => {
                            pendingGenerateCalls.push({ opts, resolve })
                        }),
                    abort: async () => {},
                },
            }),
        )

        const dcpCmd = addedCommands.find((c: any) => c.name === "dcp")
        assert.ok(dcpCmd)
        assert.ok(generateHook)

        const cmdPromise = dcpCmd.execute({
            sessionID: "ses_i8",
            prompt: { text: "topics --llm" },
            delivery: "steer",
        })

        await waitForPendingGenerateCalls(pendingGenerateCalls, 1)
        const { opts, resolve } = pendingGenerateCalls[0]

        // 1. While the side --llm call is pending, an unrelated concurrent generate call
        // on the same session runs through the generate hook first.
        const unrelatedBeforeInput: any = {
            sessionID: opts.sessionID,
            system: [{ type: "text", text: "Unrelated caller system prompt" }],
            messages: [
                {
                    id: "msg_hist_1",
                    role: "user",
                    content: [{ type: "text", text: "Existing user turn" }],
                },
                {
                    id: "msg_dcp_syn_notice",
                    role: "user",
                    content: [{ type: "text", text: `${DCP_SYNTHETIC_MARKER}\nStandalone DCP notice` }],
                },
                {
                    id: "msg_unrelated_prompt",
                    role: "user",
                    content: [{ type: "text", text: "Draft a commit message for the auth fix" }],
                },
            ],
            tools: {
                read: { description: "Read file", input: { type: "object" } },
            },
        }
        await generateHook(unrelatedBeforeInput)

        // Normal DCP notice stripping still applies, but side-call rewriting must NOT touch it
        assert.deepEqual(unrelatedBeforeInput.system, [
            { type: "text", text: "Unrelated caller system prompt" },
        ])
        assert.deepEqual(Object.keys(unrelatedBeforeInput.tools), ["read"])
        assert.deepEqual(
            unrelatedBeforeInput.messages.map((m: any) => m.content[0].text),
            ["Existing user turn", "Draft a commit message for the auth fix"],
        )

        // 2. Now the side --llm call's own generate hook fires with its trailing user prompt
        const sideHookInput: any = {
            sessionID: opts.sessionID,
            system: [{ type: "text", text: "Host system prompt" }],
            messages: [
                ...structuredClone(sessionMessages),
                {
                    id: "msg_side_prompt",
                    role: "user",
                    content: [{ type: "text", text: opts.prompt }],
                },
            ],
            tools: {
                compress: { description: "Compress", input: { type: "object" } },
            },
        }
        await generateHook(sideHookInput)
        assert.equal(sideHookInput.messages.length, 1)
        assert.equal(sideHookInput.messages[0].content[0].text, opts.prompt)
        assert.deepEqual(Object.keys(sideHookInput.tools), [])

        // 3. Even if another generate hook fires before ctx.session.generate resolves
        // (including one with the same trailing prompt), the already-handled tag is not consumed again
        const duplicateOrConcurrentInput: any = {
            sessionID: opts.sessionID,
            system: [{ type: "text", text: "Keep this system prompt" }],
            messages: [
                {
                    id: "msg_hist_2",
                    role: "user",
                    content: [{ type: "text", text: "Keep this history message" }],
                },
                {
                    id: "msg_same_prompt_retry",
                    role: "user",
                    content: [{ type: "text", text: opts.prompt }],
                },
            ],
            tools: {
                bash: { description: "Bash", input: { type: "object" } },
            },
        }
        await generateHook(duplicateOrConcurrentInput)
        assert.equal(duplicateOrConcurrentInput.messages.length, 2)
        assert.deepEqual(Object.keys(duplicateOrConcurrentInput.tools), ["bash"])

        resolve({
            text: JSON.stringify([
                {
                    startRef: "m0001",
                    endRef: "m0004",
                    title: "Auth token expiry & clock skew fix",
                    summary: "Investigated src/auth.ts and added 30s skew leeway in src/refresh.ts",
                },
            ]),
        })
        await cmdPromise

        assert.equal(syntheticCalls.length, 1)
        assert.equal(syntheticCalls[0].text.includes("Auth token expiry & clock skew fix"), true)
        assert.equal(res.runtime.activeSideGenerateBySession.size, 0)

        await res.cleanup()
    })

    it("I8b: isolates two overlapping side --llm calls on the same session with their own prompts and cleans up both", async () => {
        const addedCommands: any[] = []
        let generateHook: any = null
        const syntheticCalls: any[] = []

        const sessionMessages: any[] = [
            {
                id: "msg_ov_u1",
                role: "user",
                time: { created: 10 },
                text: "Inspect authentication token expiry in src/auth.ts and explain why refresh fails.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_ov_a1",
                role: "assistant",
                time: { created: 11 },
                agent: "build",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                content: [
                    {
                        type: "tool",
                        id: "call_read_auth",
                        name: "read",
                        state: {
                            status: "completed",
                            input: { filePath: "src/auth.ts" },
                            content: [{ type: "text", text: "export function verifyToken() {}\n".repeat(80) }],
                            time: { start: 10, end: 11 },
                        },
                    },
                    {
                        type: "text",
                        text: "Clock skew is not handled in src/auth.ts.",
                    },
                ],
            },
            {
                id: "msg_ov_u2",
                role: "user",
                time: { created: 20 },
                text: "Update src/refresh.ts to add a 30-second clock skew leeway and verify.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_ov_a2",
                role: "assistant",
                time: { created: 21 },
                agent: "build",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                content: [
                    {
                        type: "tool",
                        id: "call_edit_refresh",
                        name: "edit",
                        state: {
                            status: "completed",
                            input: { filePath: "src/refresh.ts" },
                            content: [{ type: "text", text: "export const SKEW_SECONDS = 30;\n".repeat(80) }],
                            time: { start: 20, end: 21 },
                        },
                    },
                    {
                        type: "text",
                        text: "Updated src/refresh.ts with 30-second leeway.",
                    },
                ],
            },
            {
                id: "msg_ov_u3",
                role: "user",
                time: { created: 30 },
                text: "Summarize the current status.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_ov_a3",
                role: "assistant",
                time: { created: 31 },
                agent: "build",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                content: [{ type: "text", text: "All changes are complete." }],
            },
        ]

        const pendingGenerateCalls: Array<{
            opts: any
            resolve: (val: { text: string }) => void
        }> = []

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                command: {
                    list: async () => [],
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(cmd: any) {
                                addedCommands.push(cmd)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedCommands,
                        })
                        return { dispose: async () => {} }
                    },
                },
                session: {
                    hook: async (name: string, cb: any) => {
                        if (name === "generate") generateHook = cb
                        return { dispose: async () => {} }
                    },
                    get: async (opts: any) => ({
                        id: opts.sessionID,
                        messages: sessionMessages,
                    }),
                    context: async () => structuredClone(sessionMessages),
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_unexpected" }),
                    synthetic: async (opts: any) => {
                        syntheticCalls.push(opts)
                        return { messageID: `msg_syn_${syntheticCalls.length}` }
                    },
                    generate: (opts: any) =>
                        new Promise<{ text: string }>((resolve) => {
                            pendingGenerateCalls.push({ opts, resolve })
                        }),
                    abort: async () => {},
                },
            }),
        )

        const dcpCmd = addedCommands.find((c: any) => c.name === "dcp")
        assert.ok(dcpCmd)
        assert.ok(generateHook)

        // Start side call 1 (/dcp topics --llm) on ses_overlap
        const call1Promise = dcpCmd.execute({
            sessionID: "ses_overlap",
            prompt: { text: "topics --llm" },
            delivery: "steer",
        })

        // Wait until call 1 reaches ctx.session.generate
        await waitForPendingGenerateCalls(pendingGenerateCalls, 1)

        // Add another turn to sessionMessages so call 2 generates a distinct promptText
        sessionMessages.splice(
            sessionMessages.length - 2,
            0,
            {
                id: "msg_ov_u2b",
                role: "user",
                time: { created: 25 },
                text: "Also migrate database connection pool settings in src/db-pool.ts.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_ov_a2b",
                role: "assistant",
                time: { created: 26 },
                agent: "build",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                content: [
                    {
                        type: "tool",
                        id: "call_edit_db_pool",
                        name: "edit",
                        state: {
                            status: "completed",
                            input: { filePath: "src/db-pool.ts" },
                            content: [{ type: "text", text: "export const MAX_POOL = 20;\n".repeat(80) }],
                            time: { start: 25, end: 26 },
                        },
                    },
                    {
                        type: "text",
                        text: "Updated src/db-pool.ts pool settings.",
                    },
                ],
            },
        )

        // Start overlapping side call 2 (/dcp topics --llm) on the SAME session before call 1's generateHook runs
        const call2Promise = dcpCmd.execute({
            sessionID: "ses_overlap",
            prompt: { text: "topics --llm" },
            delivery: "steer",
        })

        await waitForPendingGenerateCalls(pendingGenerateCalls, 2)

        const prompt1 = pendingGenerateCalls[0].opts.prompt
        const prompt2 = pendingGenerateCalls[1].opts.prompt
        assert.notEqual(prompt1, prompt2, "two overlapping side calls should have distinct prompts")

        // Run generateHook for call 1 first: must get prompt1 (not clobbered by call 2's prompt2)
        const genHookInput1: any = {
            sessionID: "ses_overlap",
            system: [{ type: "text", text: "Host system prompt" }],
            messages: [
                ...structuredClone(sessionMessages),
                {
                    id: "msg_side_1",
                    role: "user",
                    content: [{ type: "text", text: prompt1 }],
                },
            ],
            tools: [{ name: "compress" }],
        }
        await generateHook(genHookInput1)
        assert.equal(genHookInput1.messages.length, 1)
        assert.equal(genHookInput1.messages[0].content[0].text, prompt1)
        assert.equal(genHookInput1.tools.length, 0)

        // Complete call 1 so its finally block runs while call 2 is still in flight
        pendingGenerateCalls[0].resolve({
            text: JSON.stringify([
                {
                    startRef: "m0001",
                    endRef: "m0004",
                    title: "Call 1 Auth Topic",
                    summary: "Auth skew fix",
                },
            ]),
        })
        await call1Promise

        // Now run generateHook for call 2 AFTER call 1 cleaned up: call 2's tag must still be active and match prompt2
        const genHookInput2: any = {
            sessionID: "ses_overlap",
            system: [{ type: "text", text: "Host system prompt" }],
            messages: [
                ...structuredClone(sessionMessages),
                {
                    id: "msg_side_2",
                    role: "user",
                    content: [{ type: "text", text: prompt2 }],
                },
            ],
            tools: [{ name: "compress" }],
        }
        await generateHook(genHookInput2)
        assert.equal(
            genHookInput2.messages.length,
            1,
            "call 2 generateHook must still isolate messages after call 1 finally ran",
        )
        assert.equal(genHookInput2.messages[0].content[0].text, prompt2)
        assert.equal(genHookInput2.tools.length, 0)

        pendingGenerateCalls[1].resolve({
            text: JSON.stringify([
                {
                    startRef: "m0001",
                    endRef: "m0006",
                    title: "Call 2 Auth and DB Pool Topic",
                    summary: "Auth skew and DB pool migration",
                },
            ]),
        })
        await call2Promise

        assert.equal(syntheticCalls.length, 2)
        assert.equal(syntheticCalls[0].text.includes("Call 1 Auth Topic"), true)
        assert.equal(syntheticCalls[1].text.includes("Call 2 Auth and DB Pool Topic"), true)
        assert.equal(res.runtime.activeSideGenerateBySession.size, 0)

        await res.cleanup()
    })

    it("I8c: matches isolated side calls across Responses/Gemini/Anthropic/Bedrock HTTP shapes while passing through unrelated concurrent or unknown-shape requests", async () => {
        const addedCommands: any[] = []
        let generateHook: any = null
        let httpHook: any = null
        const syntheticCalls: any[] = []

        const sessionMessages: any[] = [
            {
                id: "msg_i8c_u1",
                role: "user",
                time: { created: 10 },
                text: "Inspect authentication token expiry in src/auth.ts and explain why refresh fails.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_i8c_a1",
                role: "assistant",
                time: { created: 11 },
                agent: "build",
                model: { providerID: "openai", id: "gpt-5" },
                content: [
                    {
                        type: "tool",
                        id: "call_read_auth",
                        name: "read",
                        state: {
                            status: "completed",
                            input: { filePath: "src/auth.ts" },
                            content: [{ type: "text", text: "export function verifyToken() {}\n".repeat(80) }],
                            time: { start: 10, end: 11 },
                        },
                    },
                    {
                        type: "text",
                        text: "Clock skew is not handled in src/auth.ts.",
                    },
                ],
            },
            {
                id: "msg_i8c_u2",
                role: "user",
                time: { created: 20 },
                text: "Update src/refresh.ts to add a 30-second clock skew leeway and verify.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_i8c_a2",
                role: "assistant",
                time: { created: 21 },
                agent: "build",
                model: { providerID: "openai", id: "gpt-5" },
                content: [
                    {
                        type: "tool",
                        id: "call_edit_refresh",
                        name: "edit",
                        state: {
                            status: "completed",
                            input: { filePath: "src/refresh.ts" },
                            content: [{ type: "text", text: "export const SKEW_SECONDS = 30;\n".repeat(80) }],
                            time: { start: 20, end: 21 },
                        },
                    },
                    {
                        type: "text",
                        text: "Updated src/refresh.ts with 30-second leeway.",
                    },
                ],
            },
            {
                id: "msg_i8c_u3",
                role: "user",
                time: { created: 30 },
                text: "Summarize the current status.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_i8c_a3",
                role: "assistant",
                time: { created: 31 },
                agent: "build",
                model: { providerID: "openai", id: "gpt-5" },
                content: [{ type: "text", text: "All changes are complete." }],
            },
        ]

        const pendingGenerateCalls: Array<{
            opts: any
            resolve: (val: { text: string }) => void
        }> = []

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                command: {
                    list: async () => [],
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(cmd: any) {
                                addedCommands.push(cmd)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedCommands,
                        })
                        return { dispose: async () => {} }
                    },
                },
                session: {
                    hook: async (name: string, cb: any) => {
                        if (name === "generate") generateHook = cb
                        if (name === "http.request") httpHook = cb
                        return { dispose: async () => {} }
                    },
                    get: async (opts: any) => ({
                        id: opts.sessionID,
                        messages: sessionMessages,
                    }),
                    context: async () => structuredClone(sessionMessages),
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_unexpected" }),
                    synthetic: async (opts: any) => {
                        syntheticCalls.push(opts)
                        return { messageID: `msg_syn_${syntheticCalls.length}` }
                    },
                    generate: (opts: any) =>
                        new Promise<{ text: string }>((resolve) => {
                            pendingGenerateCalls.push({ opts, resolve })
                        }),
                    abort: async () => {},
                },
            }),
            {
                configOverride: {
                    delegatedCompress: {
                        model: "openai/gpt-4.1-mini",
                    } as any,
                },
            },
        )

        res.runtime.sessionActiveProvider.set("ses_i8c", "openai")
        const dcpCmd = addedCommands.find((c: any) => c.name === "dcp")
        assert.ok(dcpCmd)
        assert.ok(generateHook)
        assert.ok(httpHook)

        const cmdPromise = dcpCmd.execute({
            sessionID: "ses_i8c",
            prompt: { text: "topics --llm" },
            delivery: "steer",
        })

        await waitForPendingGenerateCalls(pendingGenerateCalls, 1)
        const { opts, resolve } = pendingGenerateCalls[0]

        // 1. Before generateHook marks the tag handled, an http.request with the same prompt must NOT be rewritten
        const preHandledHttpInput: any = {
            sessionID: "ses_i8c",
            agent: "build",
            model: { providerID: "openai", id: "gpt-5" },
            kind: "generate",
            request: new Request("https://api.openai.com/v1/responses", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gpt-5",
                    input: [
                        {
                            type: "message",
                            role: "user",
                            content: [{ type: "input_text", text: opts.prompt }],
                        },
                    ],
                }),
            }),
        }
        await httpHook(preHandledHttpInput)
        assert.equal(
            JSON.parse(await preHandledHttpInput.request.text()).model,
            "gpt-5",
            "http.request before generateHook handled the tag must not be rewritten",
        )

        // 2. Run the side call's generateHook so tag.handled = true and messages are isolated
        const sideHookInput: any = {
            sessionID: "ses_i8c",
            system: [{ type: "text", text: "Host system prompt" }],
            messages: [
                ...structuredClone(sessionMessages),
                {
                    id: "msg_side_prompt",
                    role: "user",
                    content: [{ type: "text", text: opts.prompt }],
                },
            ],
            tools: { read: { description: "Read", input: { type: "object" } } },
        }
        await generateHook(sideHookInput)
        assert.equal(sideHookInput.messages.length, 1)

        // 3. Unrelated concurrent Responses-format request (single user message with different prompt) while 1 side call is pending: MUST NOT be rewritten
        const unrelatedResponsesSingle: any = {
            sessionID: "ses_i8c",
            agent: "build",
            model: { providerID: "openai", id: "gpt-5" },
            kind: "generate",
            request: new Request("https://api.openai.com/v1/responses", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gpt-5",
                    input: [
                        {
                            type: "message",
                            role: "user",
                            content: [
                                {
                                    type: "input_text",
                                    text: "Draft a commit message for the auth fix",
                                },
                            ],
                        },
                    ],
                }),
            }),
        }
        await httpHook(unrelatedResponsesSingle)
        assert.equal(
            JSON.parse(await unrelatedResponsesSingle.request.text()).model,
            "gpt-5",
            "unrelated concurrent Responses-format request must NOT be rewritten",
        )

        // 4. Multi-message Responses-format request whose trailing user message happens to match opts.prompt: MUST NOT be rewritten (not isolated)
        const multiTurnResponsesSameTrailing: any = {
            sessionID: "ses_i8c",
            agent: "build",
            model: { providerID: "openai", id: "gpt-5" },
            kind: "generate",
            request: new Request("https://api.openai.com/v1/responses", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gpt-5",
                    input: [
                        {
                            type: "message",
                            role: "user",
                            content: [{ type: "input_text", text: "Earlier user turn" }],
                        },
                        {
                            type: "message",
                            role: "assistant",
                            status: "completed",
                            content: [{ type: "output_text", text: "Earlier assistant reply" }],
                        },
                        {
                            type: "message",
                            role: "user",
                            content: [{ type: "input_text", text: opts.prompt }],
                        },
                    ],
                }),
            }),
        }
        await httpHook(multiTurnResponsesSameTrailing)
        assert.equal(
            JSON.parse(await multiTurnResponsesSameTrailing.request.text()).model,
            "gpt-5",
            "multi-turn Responses request must NOT be rewritten even if trailing user text matches",
        )

        // 5. Multi-message Chat Completions request whose trailing user message matches opts.prompt: MUST NOT be rewritten (not isolated)
        const multiTurnChatSameTrailing: any = {
            sessionID: "ses_i8c",
            agent: "build",
            model: { providerID: "openai", id: "gpt-5" },
            kind: "generate",
            request: new Request("https://api.openai.com/v1/chat/completions", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gpt-5",
                    messages: [
                        { role: "user", content: "Earlier user turn" },
                        { role: "user", content: opts.prompt },
                    ],
                }),
            }),
        }
        await httpHook(multiTurnChatSameTrailing)
        assert.equal(
            JSON.parse(await multiTurnChatSameTrailing.request.text()).model,
            "gpt-5",
            "multi-user-message chat-completions request must NOT be rewritten",
        )

        // 6. Unknown body shape during pending side call: MUST pass through untouched
        const unknownBodyShapeInput: any = {
            sessionID: "ses_i8c",
            agent: "build",
            model: { providerID: "openai", id: "gpt-5" },
            kind: "generate",
            request: new Request("https://api.openai.com/v1/custom", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gpt-5",
                    prompt: opts.prompt,
                    customEnvelope: { text: opts.prompt },
                }),
            }),
        }
        await httpHook(unknownBodyShapeInput)
        assert.equal(
            JSON.parse(await unknownBodyShapeInput.request.text()).model,
            "gpt-5",
            "unknown body shape must pass through without rewrite",
        )

        // 7. Side call in OpenAI Responses format (isolated single user message with input_text): MUST be rewritten
        const sideResponsesHttpInput: any = {
            sessionID: "ses_i8c",
            agent: "build",
            model: { providerID: "openai", id: "gpt-5" },
            kind: "generate",
            request: new Request("https://api.openai.com/v1/responses", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gpt-5",
                    instructions: "Host system prompt",
                    input: [
                        {
                            type: "message",
                            role: "user",
                            content: [{ type: "input_text", text: opts.prompt }],
                        },
                    ],
                }),
            }),
        }
        await httpHook(sideResponsesHttpInput)
        assert.equal(
            JSON.parse(await sideResponsesHttpInput.request.text()).model,
            "gpt-4.1-mini",
            "isolated side call in Responses format must be rewritten to compress.model",
        )

        // 8. Duplicate/subsequent Responses request with the same prompt before generate resolves: MUST NOT be rewritten (already httpHandled)
        const duplicateResponsesHttpInput: any = {
            sessionID: "ses_i8c",
            agent: "build",
            model: { providerID: "openai", id: "gpt-5" },
            kind: "generate",
            request: new Request("https://api.openai.com/v1/responses", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gpt-5",
                    input: [
                        {
                            type: "message",
                            role: "user",
                            content: [{ type: "input_text", text: opts.prompt }],
                        },
                    ],
                }),
            }),
        }
        await httpHook(duplicateResponsesHttpInput)
        assert.equal(
            JSON.parse(await duplicateResponsesHttpInput.request.text()).model,
            "gpt-5",
            "already-consumed httpHandled tag must not rewrite a second HTTP request",
        )

        resolve({
            text: JSON.stringify([
                {
                    startRef: "m0001",
                    endRef: "m0004",
                    title: "Auth token expiry & clock skew fix",
                    summary: "Investigated src/auth.ts and added 30s skew leeway in src/refresh.ts",
                },
            ]),
        })
        await cmdPromise

        // 9. Also verify Gemini (contents[].parts[].text) and Bedrock/Anthropic (messages[].content[].text) shapes on subsequent side calls
        for (const msg of sessionMessages) {
            if (msg.model) msg.model.providerID = "google"
        }
        res.runtime.sessionActiveProvider.set("ses_i8c", "google")
        res.config!.delegatedCompress.model = "google/gemini-2.5-flash"
        const geminiCmdPromise = dcpCmd.execute({
            sessionID: "ses_i8c",
            prompt: { text: "topics --llm" },
            delivery: "steer",
        })
        await waitForPendingGenerateCalls(pendingGenerateCalls, 2)
        const geminiCall = pendingGenerateCalls[1]
        await generateHook({
            sessionID: "ses_i8c",
            system: [],
            messages: [{ role: "user", content: [{ type: "text", text: geminiCall.opts.prompt }] }],
            tools: {},
        })
        const geminiHttpInput: any = {
            sessionID: "ses_i8c",
            agent: "build",
            model: { providerID: "google", id: "gemini-2.5-pro" },
            kind: "generate",
            request: new Request("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gemini-2.5-pro",
                    contents: [
                        {
                            role: "user",
                            parts: [{ text: geminiCall.opts.prompt }],
                        },
                    ],
                }),
            }),
        }
        await httpHook(geminiHttpInput)
        assert.equal(
            JSON.parse(await geminiHttpInput.request.text()).model,
            "gemini-2.5-flash",
            "isolated side call in Gemini contents[].parts[].text format must be rewritten",
        )
        geminiCall.resolve({
            text: JSON.stringify([
                {
                    startRef: "m0001",
                    endRef: "m0004",
                    title: "Gemini Auth Topic",
                    summary: "Gemini topic summary",
                },
            ]),
        })
        await geminiCmdPromise

        for (const msg of sessionMessages) {
            if (msg.model) msg.model.providerID = "bedrock"
        }
        res.runtime.sessionActiveProvider.set("ses_i8c", "bedrock")
        res.config!.delegatedCompress.model = "bedrock/anthropic.claude-3-5-haiku"
        const bedrockCmdPromise = dcpCmd.execute({
            sessionID: "ses_i8c",
            prompt: { text: "topics --llm" },
            delivery: "steer",
        })
        await waitForPendingGenerateCalls(pendingGenerateCalls, 3)
        const bedrockCall = pendingGenerateCalls[2]
        await generateHook({
            sessionID: "ses_i8c",
            system: [],
            messages: [{ role: "user", content: [{ type: "text", text: bedrockCall.opts.prompt }] }],
            tools: {},
        })
        const bedrockHttpInput: any = {
            sessionID: "ses_i8c",
            agent: "build",
            model: { providerID: "bedrock", id: "anthropic.claude-sonnet-4" },
            kind: "generate",
            request: new Request("https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-sonnet-4/converse-stream", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    modelId: "anthropic.claude-sonnet-4",
                    messages: [
                        {
                            role: "user",
                            content: [{ text: bedrockCall.opts.prompt }],
                        },
                    ],
                }),
            }),
        }
        await httpHook(bedrockHttpInput)
        const parsedBedrock = JSON.parse(await bedrockHttpInput.request.text())
        assert.equal(
            parsedBedrock.modelId,
            "anthropic.claude-3-5-haiku",
            "isolated side call in Bedrock messages[].content[].text format must rewrite modelId",
        )
        assert.equal(
            parsedBedrock.model,
            "anthropic.claude-3-5-haiku",
            "isolated side call in Bedrock format must also set model",
        )
        bedrockCall.resolve({
            text: JSON.stringify([
                {
                    startRef: "m0001",
                    endRef: "m0004",
                    title: "Bedrock Auth Topic",
                    summary: "Bedrock topic summary",
                },
            ]),
        })
        await bedrockCmdPromise

        await res.cleanup()
    })

    it("I8d: rewrites two overlapping identical-prompt side calls with different requestedModel once each to its own model", async () => {
        const addedCommands: any[] = []
        let generateHook: any = null
        let httpHook: any = null
        const syntheticCalls: any[] = []

        const sessionMessages: any[] = [
            {
                id: "msg_i8d_u1",
                role: "user",
                time: { created: 10 },
                text: "Inspect authentication token expiry in src/auth.ts and explain why refresh fails.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_i8d_a1",
                role: "assistant",
                time: { created: 11 },
                agent: "build",
                model: { providerID: "openai", id: "gpt-5" },
                content: [
                    {
                        type: "tool",
                        id: "call_read_auth",
                        name: "read",
                        state: {
                            status: "completed",
                            input: { filePath: "src/auth.ts" },
                            content: [{ type: "text", text: "export function verifyToken() {}\n".repeat(80) }],
                            time: { start: 10, end: 11 },
                        },
                    },
                    {
                        type: "text",
                        text: "Clock skew is not handled in src/auth.ts.",
                    },
                ],
            },
            {
                id: "msg_i8d_u2",
                role: "user",
                time: { created: 20 },
                text: "Update src/refresh.ts to add a 30-second clock skew leeway and verify.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_i8d_a2",
                role: "assistant",
                time: { created: 21 },
                agent: "build",
                model: { providerID: "openai", id: "gpt-5" },
                content: [
                    {
                        type: "tool",
                        id: "call_edit_refresh",
                        name: "edit",
                        state: {
                            status: "completed",
                            input: { filePath: "src/refresh.ts" },
                            content: [{ type: "text", text: "export const SKEW_SECONDS = 30;\n".repeat(80) }],
                            time: { start: 20, end: 21 },
                        },
                    },
                    {
                        type: "text",
                        text: "Updated src/refresh.ts with 30-second leeway.",
                    },
                ],
            },
            {
                id: "msg_i8d_u3",
                role: "user",
                time: { created: 30 },
                text: "Summarize the current status.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_i8d_a3",
                role: "assistant",
                time: { created: 31 },
                agent: "build",
                model: { providerID: "openai", id: "gpt-5" },
                content: [{ type: "text", text: "All changes are complete." }],
            },
        ]

        const pendingGenerateCalls: Array<{
            opts: any
            resolve: (val: { text: string }) => void
        }> = []

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                command: {
                    list: async () => [],
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(cmd: any) {
                                addedCommands.push(cmd)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedCommands,
                        })
                        return { dispose: async () => {} }
                    },
                },
                session: {
                    hook: async (name: string, cb: any) => {
                        if (name === "generate") generateHook = cb
                        if (name === "http.request") httpHook = cb
                        return { dispose: async () => {} }
                    },
                    get: async (opts: any) => ({
                        id: opts.sessionID,
                        messages: sessionMessages,
                    }),
                    context: async () => structuredClone(sessionMessages),
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_unexpected" }),
                    synthetic: async (opts: any) => {
                        syntheticCalls.push(opts)
                        return { messageID: `msg_syn_${syntheticCalls.length}` }
                    },
                    generate: (opts: any) =>
                        new Promise<{ text: string }>((resolve) => {
                            pendingGenerateCalls.push({ opts, resolve })
                        }),
                    abort: async () => {},
                },
            }),
            {
                configOverride: {
                    delegatedCompress: {
                        model: "openai/gpt-4.1-mini",
                    } as any,
                },
            },
        )

        res.runtime.sessionActiveProvider.set("ses_i8d", "openai")
        const dcpCmd = addedCommands.find((c: any) => c.name === "dcp")
        assert.ok(dcpCmd)
        assert.ok(generateHook)
        assert.ok(httpHook)

        // Start call 1 with compress.model = openai/gpt-4.1-mini
        const call1Promise = dcpCmd.execute({
            sessionID: "ses_i8d",
            prompt: { text: "topics --llm" },
            delivery: "steer",
        })
        await waitForPendingGenerateCalls(pendingGenerateCalls, 1)

        // Update delegatedCompress.model to openai/gpt-4.1-nano and start overlapping call 2 on the exact same messages
        res.config!.delegatedCompress.model = "openai/gpt-4.1-nano"
        const call2Promise = dcpCmd.execute({
            sessionID: "ses_i8d",
            prompt: { text: "topics --llm" },
            delivery: "steer",
        })
        await waitForPendingGenerateCalls(pendingGenerateCalls, 2)

        const prompt1 = pendingGenerateCalls[0].opts.prompt
        const prompt2 = pendingGenerateCalls[1].opts.prompt
        assert.equal(prompt1, prompt2, "both overlapping side calls must have identical promptText")

        // 1. Run generateHook for call 1 (marks tag 1 handled = true; tag 2 is still handled = false)
        const genHook1: any = {
            sessionID: "ses_i8d",
            system: [{ type: "text", text: "Host system" }],
            messages: [
                ...structuredClone(sessionMessages),
                { id: "m_side_1", role: "user", content: [{ type: "text", text: prompt1 }] },
            ],
            tools: [{ name: "compress" }],
        }
        await generateHook(genHook1)
        assert.equal(genHook1.messages.length, 1)

        // 2. Run http.request for call 1: must match tag 1 and rewrite to gpt-4.1-mini
        const httpInput1: any = {
            sessionID: "ses_i8d",
            agent: "build",
            model: { providerID: "openai", id: "gpt-5" },
            kind: "generate",
            request: new Request("https://api.openai.com/v1/responses", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gpt-5",
                    input: [
                        {
                            type: "message",
                            role: "user",
                            content: [{ type: "input_text", text: prompt1 }],
                        },
                    ],
                }),
            }),
        }
        await httpHook(httpInput1)
        assert.equal(
            JSON.parse(await httpInput1.request.text()).model,
            "gpt-4.1-mini",
            "first identical-prompt side call must be rewritten to its own requestedModel (gpt-4.1-mini)",
        )

        // 3. Before call 2's generateHook runs (tag 2 handled === false), an http.request with the same prompt must NOT consume tag 2 or re-consume tag 1
        const prematureHttpInput: any = {
            sessionID: "ses_i8d",
            agent: "build",
            model: { providerID: "openai", id: "gpt-5" },
            kind: "generate",
            request: new Request("https://api.openai.com/v1/responses", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gpt-5",
                    input: [
                        {
                            type: "message",
                            role: "user",
                            content: [{ type: "input_text", text: prompt2 }],
                        },
                    ],
                }),
            }),
        }
        await httpHook(prematureHttpInput)
        assert.equal(
            JSON.parse(await prematureHttpInput.request.text()).model,
            "gpt-5",
            "must not rewrite before second tag is handled by generateHook",
        )

        // 4. Now run generateHook for call 2 (marks tag 2 handled = true)
        const genHook2: any = {
            sessionID: "ses_i8d",
            system: [{ type: "text", text: "Host system" }],
            messages: [
                ...structuredClone(sessionMessages),
                { id: "m_side_2", role: "user", content: [{ type: "text", text: prompt2 }] },
            ],
            tools: [{ name: "compress" }],
        }
        await generateHook(genHook2)
        assert.equal(genHook2.messages.length, 1)

        // 5. Run http.request for call 2: must skip httpHandled tag 1 and match tag 2, rewriting to gpt-4.1-nano
        const httpInput2: any = {
            sessionID: "ses_i8d",
            agent: "build",
            model: { providerID: "openai", id: "gpt-5" },
            kind: "generate",
            request: new Request("https://api.openai.com/v1/responses", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gpt-5",
                    input: [
                        {
                            type: "message",
                            role: "user",
                            content: [{ type: "input_text", text: prompt2 }],
                        },
                    ],
                }),
            }),
        }
        await httpHook(httpInput2)
        assert.equal(
            JSON.parse(await httpInput2.request.text()).model,
            "gpt-4.1-nano",
            "second identical-prompt side call must be rewritten to its own requestedModel (gpt-4.1-nano)",
        )

        // 6. A 3rd http.request with the same prompt while both calls are still in flight must NOT be rewritten
        const extraHttpInput: any = {
            sessionID: "ses_i8d",
            agent: "build",
            model: { providerID: "openai", id: "gpt-5" },
            kind: "generate",
            request: new Request("https://api.openai.com/v1/responses", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gpt-5",
                    input: [
                        {
                            type: "message",
                            role: "user",
                            content: [{ type: "input_text", text: prompt2 }],
                        },
                    ],
                }),
            }),
        }
        await httpHook(extraHttpInput)
        assert.equal(
            JSON.parse(await extraHttpInput.request.text()).model,
            "gpt-5",
            "third HTTP request with identical prompt after both tags are httpHandled must not be rewritten",
        )

        pendingGenerateCalls[0].resolve({
            text: JSON.stringify([
                {
                    startRef: "m0001",
                    endRef: "m0004",
                    title: "Call 1 Mini Topic",
                    summary: "Mini summary",
                },
            ]),
        })
        pendingGenerateCalls[1].resolve({
            text: JSON.stringify([
                {
                    startRef: "m0001",
                    endRef: "m0004",
                    title: "Call 2 Nano Topic",
                    summary: "Nano summary",
                },
            ]),
        })
        await Promise.all([call1Promise, call2Promise])

        assert.equal(syntheticCalls.length, 2)
        assert.equal(syntheticCalls[0].text.includes("Call 1 Mini Topic"), true)
        assert.equal(syntheticCalls[1].text.includes("Call 2 Nano Topic"), true)
        assert.equal(res.runtime.activeSideGenerateBySession.size, 0)

        await res.cleanup()
    })

    it("Row #10: maps real 2.1.4 ctx.agent.list ({ location, data: Agent.Info[] }) and ctx.mcp.list ({ location, data: Mcp.Server[] }) shapes into agentPrompts and active mcpServers for /dcp context", async () => {
        const addedCommands: any[] = []
        const syntheticCalls: any[] = []
        let contextHook: any = null

        const buildSystemPrompt =
            "You are Build with a custom 2.1.4 agent.system prompt for floor token estimation. ".repeat(200)
        const sessionMessages: any[] = [
            {
                id: "msg_r10_u1",
                role: "user",
                time: { created: 100 },
                text: "Check context breakdown",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_r10_a1",
                role: "assistant",
                time: { created: 101 },
                agent: "build",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                tokens: { input: 200, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
                content: [{ type: "text", text: "Checking context." }],
            },
        ]

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                agent: {
                    list: async () =>
                        ({
                            location: { directory: tmpDir, worktree: tmpDir },
                            data: [
                                {
                                    id: "build",
                                    name: "Build",
                                    mode: "primary",
                                    hidden: false,
                                    native: true,
                                    system: buildSystemPrompt,
                                    permissions: [{ action: "*", resource: "*", effect: "allow" }],
                                    options: {},
                                },
                            ],
                        }) as any,
                },
                mcp: {
                    list: async () =>
                        ({
                            location: { directory: tmpDir, worktree: tmpDir },
                            data: [
                                { name: "serena", status: { status: "connected" } },
                                { name: "my_custom_mcp", status: { status: "pending" } },
                                { name: "disabled_custom_mcp", status: { status: "disabled" } },
                            ],
                        }) as any,
                },
                command: {
                    list: async () => [],
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(cmd: any) {
                                addedCommands.push(cmd)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedCommands,
                        })
                        return { dispose: async () => {} }
                    },
                },
                session: {
                    hook: async (name: string, cb: any) => {
                        if (name === "context") contextHook = cb
                        return { dispose: async () => {} }
                    },
                    get: async ({ sessionID }: any) => ({
                        id: sessionID,
                        parentID: null,
                        permissions: [{ action: "*", resource: "*", effect: "ask" }],
                        messages: sessionMessages,
                    }),
                    context: async () => sessionMessages,
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_p_r10" }),
                    synthetic: async (arg: any) => {
                        syntheticCalls.push(arg)
                        return { messageID: "msg_s_r10" }
                    },
                    generate: async () => ({ text: "" }),
                    abort: async () => {},
                },
            }),
        )

        assert.ok(contextHook)
        assert.equal(res.hostPermissions?.agentPrompts?.build, buildSystemPrompt)
        assert.equal(res.hostPermissions?.agentPrompts?.Build, buildSystemPrompt)
        assert.deepEqual(res.hostPermissions?.mcpServers, ["serena", "my_custom_mcp"])

        // Populate seenToolDefinitions via context hook (without system strings so /dcp context uses agentPrompts floor)
        const buildContextInput: any = {
            sessionID: "ses_r10_build",
            agent: "build",
            model: { providerID: "anthropic", id: "claude-sonnet-4", limit: { context: 200_000 } },
            messages: structuredClone(sessionMessages),
            tools: {
                serena_find_symbol: {
                    description: "Find symbol in workspace ".repeat(20),
                    input: { type: "object", properties: { name: { type: "string" } } },
                },
                my_custom_mcp_query: {
                    description: "Query custom MCP server ".repeat(20),
                    input: { type: "object", properties: { query: { type: "string" } } },
                },
                disabled_custom_mcp_ping: {
                    description: "Ping disabled server ".repeat(20),
                    input: { type: "object", properties: {} },
                },
            },
            skills: [],
        }
        await contextHook(buildContextInput)

        const dcpCmd = addedCommands.find((c) => c.name === "dcp")
        assert.ok(dcpCmd)
        await dcpCmd.execute({
            sessionID: "ses_r10_resumed",
            prompt: { text: "context" },
            delivery: "steer",
        })
        assert.equal(syntheticCalls.length, 1)
        const contextReport = syntheticCalls[0].text as string
        assert.equal(
            contextReport.includes("MCP: serena"),
            true,
            "/dcp context must group active 'connected' MCP server tools under MCP: serena",
        )
        assert.equal(
            contextReport.includes("MCP: my_custom"),
            true,
            "/dcp context must match non-disabled 'pending' multi-underscore MCP server from hostPermissions.mcpServers",
        )
        assert.equal(
            contextReport.includes("MCP: disabled_custom"),
            false,
            "/dcp context must not include 'disabled' MCP server in hostPermissions.mcpServers",
        )
        const stateAfterContext = res.store?.get("ses_r10_resumed")
        assert.equal(
            (stateAfterContext?.rawSystemPromptBreakdown?.agentAndEnv ?? 0) > 2000,
            true,
            "/dcp context must use discovered 2.1.4 agent.system prompt (>2000 tok vs 1200 default floor) when rawSystemPromptTokens is absent",
        )

        await res.cleanup()
    })

    it("Row #12: setupDcpTuiCompanion uses a single ctx.data.listen toast listener without opening an extra makeRpc SSE stream when both exist, and unwraps the real 2.1.4 makeRpc RpcEventPayload envelope when using ctx.client.rpc fallback", async () => {
        const { makeRpc } = await import("../node_modules/@opencode/client/dist/promise/rpc.js")
        const queueFile = path.join(tmpDir, "state", "dcp-toasts-r12.json")

        let eventsSubscribeCount = 0
        const activeSubscribers = new Set<(evt: any) => void>()
        const rpcApi = makeRpc(
            {} as never,
            {
                subscribe({ signal }: { signal?: AbortSignal } = {}) {
                    eventsSubscribeCount += 1
                    const queue: any[] = []
                    let resolveNext: ((res: IteratorResult<any>) => void) | undefined
                    const push = (evt: any) => {
                        if (resolveNext) {
                            const r = resolveNext
                            resolveNext = undefined
                            r({ value: evt, done: false })
                        } else {
                            queue.push(evt)
                        }
                    }
                    activeSubscribers.add(push)
                    signal?.addEventListener(
                        "abort",
                        () => {
                            activeSubscribers.delete(push)
                            if (resolveNext) {
                                const r = resolveNext
                                resolveNext = undefined
                                r({ value: undefined, done: true })
                            }
                        },
                        { once: true },
                    )
                    return {
                        [Symbol.asyncIterator]() {
                            return {
                                next(): Promise<IteratorResult<any>> {
                                    if (queue.length > 0) {
                                        return Promise.resolve({ value: queue.shift()!, done: false })
                                    }
                                    if (signal?.aborted) {
                                        return Promise.resolve({ value: undefined, done: true })
                                    }
                                    return new Promise((resolve) => {
                                        resolveNext = resolve
                                    })
                                },
                                return(): Promise<IteratorResult<any>> {
                                    activeSubscribers.delete(push)
                                    return Promise.resolve({ value: undefined, done: true })
                                },
                            }
                        },
                    }
                },
            },
        )

        // Part 1: Real 2.1.4 TUI host context with BOTH ctx.data.listen and ctx.client.rpc
        const dataListeners: Array<(evt: any) => void> = []
        const toastShowCalls: any[] = []
        const companionBoth = setupDcpTuiCompanion(
            {
                client: { rpc: rpcApi },
                data: {
                    listen(cb: (evt: any) => void) {
                        dataListeners.push(cb)
                        return () => {
                            const idx = dataListeners.indexOf(cb)
                            if (idx >= 0) dataListeners.splice(idx, 1)
                        }
                    },
                },
                ui: {
                    toast: {
                        show(toast: any) {
                            toastShowCalls.push(toast)
                        },
                        dismiss() {},
                    },
                },
            } as unknown as TuiPluginNs.Context,
            { queuePath: queueFile, pollIntervalMs: 0 },
        )

        assert.equal(dataListeners.length, 1, "must register a single ctx.data.listen handler")
        assert.equal(
            eventsSubscribeCount,
            0,
            "must not open a second SSE connection via client.rpc(DcpToastRpc).events.on when ctx.data.listen is present",
        )

        dataListeners[0]({
            details: {
                id: "evt_data_1",
                created: Date.now(),
                type: "rpc.opencode-dcp.toast",
                data: {
                    id: "toast_data_1",
                    variant: "info",
                    title: "DCP Pruned",
                    message: "Delivered via shared TUI data.listen",
                    duration: 4000,
                },
            },
        })
        assert.equal(toastShowCalls.length, 1)
        assert.equal(toastShowCalls[0].message, "Delivered via shared TUI data.listen")
        companionBoth.dispose()

        // Part 2: Fallback when ctx.data.listen is absent — real 2.1.4 makeRpc passes full RpcEventPayload { id, created, type, data }
        const fallbackToasts: any[] = []
        const companionRpcOnly = setupDcpTuiCompanion(
            {
                client: { rpc: rpcApi },
                ui: {
                    toast: {
                        show(toast: any) {
                            fallbackToasts.push(toast)
                        },
                        dismiss() {},
                    },
                },
            } as unknown as TuiPluginNs.Context,
            { queuePath: queueFile, pollIntervalMs: 0 },
        )

        assert.equal(eventsSubscribeCount, 1, "fallback must subscribe via makeRpc when ctx.data.listen is absent")
        for (const push of activeSubscribers) {
            push({
                id: "evt_rpc_1",
                created: Date.now(),
                type: "rpc.opencode-dcp.toast",
                data: {
                    id: "toast_rpc_1",
                    variant: "warning",
                    title: "DCP Fallback",
                    message: "Unwrapped from 2.1.4 RpcEventPayload envelope",
                    duration: 3500,
                },
            })
        }
        await new Promise((resolve) => setTimeout(resolve, 20))

        assert.equal(fallbackToasts.length, 1)
        assert.deepEqual(fallbackToasts[0], {
            variant: "warning",
            title: "DCP Fallback",
            message: "Unwrapped from 2.1.4 RpcEventPayload envelope",
            duration: 3500,
        })
        companionRpcOnly.dispose()
        assert.equal(activeSubscribers.size, 0, "disposing fallback must abort the makeRpc SSE stream")
    })

    it("v2 tool-name aliases: preserves subagent on dcp_prune all/--skip-subagents, protects subagent via protectedTools task, and selects across task/subagent and bash/shell and apply_patch/patch while keeping v2 tool names in display", async () => {
        const { Schema } = await import("effect")
        const { SessionMessage } = await import("@opencode/schema/session-message")
        const { Message, ToolCallPart, ToolResultPart } = await import("@opencode/ai")
        const decodeSessionMessage = Schema.decodeUnknownSync(SessionMessage.Info)

        const addedTools: any[] = []
        const addedCommands: any[] = []
        const syntheticCalls: any[] = []
        let contextHook: any = null

        const completedSubagentOutput =
            '<subagent sessionID="ses_child_sub_1" state="completed">\nplaceholder subagent output\n</subagent>'
        const backgroundSubagentOutput = [
            "The subagent is working in the background (sessionID: ses_child_sub_1). You will be notified automatically when it finishes.",
            "DO NOT sleep, poll for progress, ask the subagent for status, or duplicate this subagent's work; avoid working with the same files or topics it is using.",
            "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
        ].join("\n")

        const makeSessionMessages = () =>
            [
                {
                    type: "user",
                    id: "msg_u1",
                    time: { created: 100 },
                    text: "Run subagent and shell checks",
                },
                {
                    type: "assistant",
                    id: "msg_a1",
                    time: { created: 200, streamed: 204, completed: 250 },
                    agent: "build",
                    model: { providerID: "anthropic", id: "claude-sonnet-4" },
                    tokens: {
                        input: 500,
                        output: 120,
                        reasoning: 0,
                        cache: { read: 0, write: 0 },
                    },
                    content: [
                        {
                            type: "tool",
                            id: "call_sub_1",
                            name: "subagent",
                            state: {
                                status: "completed",
                                input: {
                                    agent: "implementer",
                                    description: "Audit auth module",
                                    prompt: "Detailed subagent instructions ".repeat(30),
                                },
                                content: [{ type: "text", text: completedSubagentOutput }],
                                metadata: {
                                    sessionID: "ses_child_sub_1",
                                    status: "completed",
                                },
                            },
                            time: { created: 200, ran: 205, completed: 240 },
                        },
                        {
                            type: "tool",
                            id: "call_sub_bg",
                            name: "subagent",
                            state: {
                                status: "completed",
                                input: {
                                    agent: "implementer",
                                    description: "Background audit",
                                    prompt: "Background subagent instructions ".repeat(10),
                                    sessionID: "ses_child_sub_1",
                                    background: true,
                                },
                                content: [{ type: "text", text: backgroundSubagentOutput }],
                                metadata: {
                                    sessionID: "ses_child_sub_1",
                                    status: "running",
                                },
                            },
                            time: { created: 205, ran: 206, completed: 210 },
                        },
                        {
                            type: "tool",
                            id: "call_sh_1",
                            name: "shell",
                            state: {
                                status: "completed",
                                input: {
                                    description: "Run test suite",
                                    command: "npm test -- --grep auth ".repeat(20),
                                },
                                content: [
                                    {
                                        type: "text",
                                        text: "PASS auth suite output ".repeat(40),
                                    },
                                ],
                            },
                            time: { created: 210, ran: 211, completed: 245 },
                        },
                        {
                            type: "tool",
                            id: "call_patch_1",
                            name: "patch",
                            state: {
                                status: "completed",
                                input: {
                                    patchText:
                                        "*** Begin Patch\n*** Update File: src/protected.ts\n@@\n-old\n+new\n".repeat(
                                            15,
                                        ),
                                },
                                content: [
                                    {
                                        type: "text",
                                        text: "Applied patch to src/protected.ts ".repeat(25),
                                    },
                                ],
                            },
                            time: { created: 220, ran: 221, completed: 248 },
                        },
                    ],
                },
                {
                    type: "user",
                    id: "msg_u2",
                    time: { created: 300 },
                    text: "Continue with next step",
                },
                {
                    type: "assistant",
                    id: "msg_a2",
                    time: { created: 400, completed: 450 },
                    agent: "build",
                    model: { providerID: "anthropic", id: "claude-sonnet-4" },
                    tokens: {
                        input: 600,
                        output: 80,
                        reasoning: 0,
                        cache: { read: 0, write: 0 },
                    },
                    content: [{ type: "text", text: "Ready for pruning." }],
                },
            ].map((m) => decodeSessionMessage(m))

        const childMessages = [
            {
                type: "assistant",
                id: "msg_child_a1",
                // Created at 230: AFTER call_sub_1.time.created (200) and BEFORE call_sub_1.time.completed (240)
                time: { created: 230, completed: 235 },
                agent: "implementer",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                content: [
                    {
                        type: "text",
                        text: "Extended subagent finding from child session ses_child_sub_1",
                    },
                ],
            },
            {
                type: "assistant",
                id: "msg_child_a2",
                // Created at 260: AFTER call_sub_1.time.completed (240) — must be excluded by endTime filtering
                time: { created: 260, completed: 265 },
                agent: "implementer",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                content: [
                    {
                        type: "text",
                        text: "Later child message after call_sub_1 completed",
                    },
                ],
            },
        ].map((m) => decodeSessionMessage(m))

        let currentMessages = makeSessionMessages()

        // Lower SessionMessage.Info[] into @opencode/ai Message[] using the exact 2.1.4 toLLMMessages
        // toolCall/toolResult constructors (which drop tool.state.metadata and tool.time).
        const lowerTo214LlmMessages = (sessionMsgs: ReadonlyArray<any>) =>
            sessionMsgs.flatMap((msg) => {
                if (msg.type === "user") {
                    return [
                        Message.make({
                            id: msg.id,
                            role: "user",
                            content: [Message.text(msg.text)],
                        }),
                    ]
                }
                if (msg.type === "assistant") {
                    const toolItems = msg.content.filter((item: any) => item.type === "tool")
                    const meaningful = msg.content.flatMap((item: any) => {
                        if (item.type === "text") return [{ type: "text" as const, text: item.text }]
                        if (item.type === "tool") {
                            return [
                                ToolCallPart.make({
                                    id: item.id,
                                    name: item.name,
                                    input: item.state.input,
                                    providerExecuted: item.executed,
                                }),
                            ]
                        }
                        return []
                    })
                    const toolResultMsgs = toolItems.map((item: any) =>
                        Message.tool(
                            ToolResultPart.make({
                                id: item.id,
                                name: item.name,
                                result: {
                                    type: "text" as const,
                                    value: item.state.content[0].text,
                                },
                                providerExecuted: item.executed,
                            }),
                        ),
                    )
                    return [
                        Message.make({
                            id: msg.id,
                            role: "assistant",
                            content: meaningful,
                        }),
                        ...toolResultMsgs,
                    ]
                }
                return []
            })

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                tool: {
                    list: async () => [],
                    hook: async () => ({ dispose: async () => {} }),
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(t: any) {
                                addedTools.push(t)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedTools,
                        })
                        return { dispose: async () => {} }
                    },
                },
                command: {
                    list: async () => [],
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(cmd: any) {
                                addedCommands.push(cmd)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedCommands,
                        })
                        return { dispose: async () => {} }
                    },
                },
                session: {
                    hook: async (name: string, cb: any) => {
                        if (name === "context") contextHook = cb
                        return { dispose: async () => {} }
                    },
                    get: async ({ sessionID }: any) => ({
                        id: sessionID,
                        parentID: null,
                        permission: [],
                    }),
                    context: async ({ sessionID }: any) =>
                        sessionID === "ses_child_sub_1" ? childMessages : currentMessages,
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_p_alias" }),
                    synthetic: async (arg: any) => {
                        syntheticCalls.push(arg)
                        return { messageID: `msg_s_alias_${syntheticCalls.length}` }
                    },
                    generate: async () => ({ text: "" }),
                    abort: async () => {},
                },
            }),
            {
                configOverride: {
                    commands: {
                        enabled: true,
                        protectedTools: ["task"],
                    },
                    protectedFilePatterns: ["src/protected.ts"],
                },
            },
        )

        const pruneTool = addedTools.find((t) => t.name === "dcp_prune")
        const dcpCmd = addedCommands.find((c) => c.name === "dcp")
        assert.ok(pruneTool)
        assert.ok(dcpCmd)
        assert.ok(contextHook)

        // Verify extractToolStateFromSessionItem maps 2.1.4 AssistantTool time.completed (240)
        // so endTime filtering includes msg_child_a1 (created: 230) and excludes msg_child_a2 (created: 260)
        const convertedParent = convertV2MessagesToWithParts(
            "ses_alias_1",
            currentMessages,
            res.runtime,
        )
        const convertedSubTool = convertedParent
            .flatMap((m) => m.parts)
            .find((p: any) => p.type === "tool" && p.callID === "call_sub_1") as any
        assert.equal(
            convertedSubTool?.state?.time?.start,
            200,
            "extractToolStateFromSessionItem must map 2.1.4 DateTime.Utc time.created to start ms",
        )
        assert.equal(
            convertedSubTool?.state?.time?.end,
            240,
            "extractToolStateFromSessionItem must map 2.1.4 DateTime.Utc time.completed to end ms",
        )

        // 1. Default /dcp prune --older-than 1 --dry-run (no explicit --tools):
        //    `commands.protectedTools: ["task"]` must protect `subagent` calls, and
        //    protectedFilePatterns must also protect the patch of `src/protected.ts`.
        await dcpCmd.execute({
            sessionID: "ses_alias_1",
            prompt: { text: "prune --older-than 1 --dry-run" },
            delivery: "steer",
        })
        const defaultDryRunText = syntheticCalls.at(-1)?.text as string
        assert.match(defaultDryRunText, /\bshell\b/)
        assert.doesNotMatch(defaultDryRunText, /\bsubagent\b/)
        assert.doesNotMatch(defaultDryRunText, /\bpatch\b/)
        assert.match(defaultDryRunText, /3 protected/)

        // 2. `dcp_prune` with `all --tool-arguments`:
        //    `all` adds `--skip-subagents` and `--tools *`, so `subagent` input & output MUST be preserved,
        //    while `shell` and `patch` are pruned.
        const allResult = await pruneTool.execute(
            { args: "all --tool-arguments" },
            {
                sessionID: "ses_alias_1",
                messageID: "msg_a2",
                id: "call_prune_all",
                agent: "build",
                signal: new AbortController().signal,
            },
        )
        assert.equal("output" in allResult, false)
        const allText = allResult.content[0].text
        assert.match(allText, /\bshell\b/)
        assert.doesNotMatch(allText, /\bsubagent\b/)

        const state1 = res.store!.get("ses_alias_1")
        assert.equal(
            state1.prune.tools.has("call_sub_1"),
            false,
            "dcp_prune all must preserve subagent output via --skip-subagents",
        )
        assert.equal(
            state1.prune.toolArguments.has("call_sub_1"),
            false,
            "dcp_prune all --tool-arguments must preserve subagent input via --skip-subagents",
        )
        assert.equal(state1.prune.tools.has("call_sh_1"), true)
        assert.equal(
            state1.prune.toolArguments.has("call_sh_1"),
            false,
            "dcp_prune all --tool-arguments must preserve shell breadcrumb input",
        )

        // 3. Outbound context hook transform on real 2.1.4 toLLMMessages shapes (no tool.state.metadata on tool-result):
        //    - Completed `subagent` (`call_sub_1`) and background `subagent` (`call_sub_bg`) outputs remain intact
        //    - `shell` output IS pruned
        const llmContextMessages: any[] = lowerTo214LlmMessages(
            currentMessages.slice(0, 3),
        )
        await contextHook({
            sessionID: "ses_alias_1",
            agent: "build",
            model: { providerID: "anthropic", id: "claude-sonnet-4", limit: { context: 200_000 } },
            system: [{ type: "text", text: "System prompt" }],
            messages: llmContextMessages,
            tools: {},
        })
        const transformedToolResults = llmContextMessages
            .filter((m) => m.role === "tool")
            .flatMap((m) => m.content)
        const subResult = transformedToolResults.find((c: any) => c.id === "call_sub_1")
        const bgResult = transformedToolResults.find((c: any) => c.id === "call_sub_bg")
        const shResult = transformedToolResults.find((c: any) => c.id === "call_sh_1")
        assert.equal(
            subResult.result.value,
            completedSubagentOutput,
            "completed subagent output must remain unpruned",
        )
        assert.match(
            bgResult.result.value,
            /^The subagent is working in the background \(sessionID: ses_child_sub_1\)\./,
            "background subagent launch placeholder must remain unchanged",
        )
        assert.match(shResult.result.value, /\[Output removed to save context/)

        // 4. Explicit `--tools task` selects `subagent` call (and keeps display name `subagent`),
        //    and explicit `--tools subagent` also selects `subagent` call:
        const dryRunBySubagent = await pruneTool.execute(
            { args: "--older-than 1 --tools subagent --dry-run" },
            {
                sessionID: "ses_alias_1",
                messageID: "msg_a2",
                id: "call_prune_sub_dry",
                agent: "build",
                signal: new AbortController().signal,
            },
        )
        assert.equal("output" in dryRunBySubagent, false)
        const dryRunSubText = dryRunBySubagent.content[0].text
        assert.match(dryRunSubText, /1 subagent \| 2 \|/)

        const pruneByTaskSelector = await pruneTool.execute(
            { args: "--older-than 1 --tools task" },
            {
                sessionID: "ses_alias_1",
                messageID: "msg_a2",
                id: "call_prune_task_sel",
                agent: "build",
                signal: new AbortController().signal,
            },
        )
        assert.equal("output" in pruneByTaskSelector, false)
        const pruneByTaskText = pruneByTaskSelector.content[0].text
        assert.match(
            pruneByTaskText,
            /1 subagent \| 2 \|/,
            "--tools task must select subagent call and display its actual tool name subagent",
        )
        assert.equal(state1.prune.tools.has("call_sub_1"), true)

        // 5. Unprune and verify `--tools bash` selects `shell` and `--tools apply_patch` selects `patch`:
        await dcpCmd.execute({
            sessionID: "ses_alias_1",
            prompt: { text: "unprune --all" },
            delivery: "steer",
        })
        assert.equal(state1.prune.tools.size, 0)

        const dryRunBash = await pruneTool.execute(
            { args: "--older-than 1 --tools bash,apply_patch --dry-run" },
            {
                sessionID: "ses_alias_1",
                messageID: "msg_a2",
                id: "call_prune_bash_patch",
                agent: "build",
                signal: new AbortController().signal,
            },
        )
        assert.equal("output" in dryRunBash, false)
        const dryRunBashText = dryRunBash.content[0].text
        assert.match(dryRunBashText, /\bshell \| 1 \|/)
        assert.match(dryRunBashText, /\bpatch \| 1 \|/)

        await res.cleanup()
    })

    it("v2 permission aliasing and edit normalization preserve Core-owned tools while DCP groups host schemas by permission", async () => {
        const { groupToolSchemas } = await import("../lib/commands/context")
        const { isToolDisabledByPermissions } = await import("../lib/host-permissions")
        const { normalizeToPermissionConfig } = await import("../src/v2-adapter")

        // 1. 2.1.4 `edit: "deny"` (including 2.1.4 Permission.Ruleset `{ action: "edit", resource: "*", effect: "deny" }`)
        //    must disable `edit`, `write`, `patch`, and `apply_patch` in permission resolution and schema grouping.
        const editDenyPermissions = {
            global: normalizeToPermissionConfig([
                { action: "edit", resource: "*", effect: "deny" },
            ]),
            agents: {},
            mcpServers: [],
            instructions: [],
            agentPrompts: {},
            seenToolDefinitions: new Map(),
        }
        for (const toolId of ["edit", "write", "patch", "apply_patch"]) {
            assert.equal(
                isToolDisabledByPermissions(toolId, editDenyPermissions, "build"),
                true,
                `edit: deny must disable ${toolId} in isToolDisabledByPermissions`,
            )
        }
        const schemaGroupsUnderEditDeny = groupToolSchemas(
            [
                { id: "edit", description: "Edit file", parameters: {} },
                { id: "write", description: "Write file", parameters: {} },
                { id: "patch", description: "Patch file", parameters: {} },
                { id: "apply_patch", description: "Apply patch", parameters: {} },
                { id: "read", description: "Read file", parameters: {} },
            ],
            editDenyPermissions,
            "build",
        )
        assert.equal(schemaGroupsUnderEditDeny.length, 1)
        assert.equal(
            schemaGroupsUnderEditDeny[0].toolCount,
            1,
            "groupToolSchemas must exclude edit, write, patch, and apply_patch when edit is denied, keeping only read",
        )

        const contextUnderEditDeny = {
            agent: "build",
            tools: {
                edit: { description: "Edit file", input: {} },
                write: { description: "Write file", input: {} },
                patch: { description: "Patch file", input: {} },
                apply_patch: { description: "Apply patch", input: {} },
                read: { description: "Read file", input: {} },
            } as Record<string, { description: string; input: any }>,
        }
        filterContextToolsAndSkillsInPlugin(contextUnderEditDeny, editDenyPermissions)
        assert.deepEqual(Object.keys(contextUnderEditDeny.tools), [
            "edit",
            "write",
            "patch",
            "apply_patch",
            "read",
        ])

        // 2. Tool-specific write/patch/apply_patch rules are honored by permission resolution and
        //    groupToolSchemas without destructively filtering host tools in the plugin context hook.
        const toolSpecificPermissions = {
            global: {
                edit: "allow" as const,
                apply_patch: "deny" as const,
                write: "deny" as const,
                task: "deny" as const,
                bash: "deny" as const,
            },
            agents: {
                build: {
                    write: "allow" as const,
                },
            },
            mcpServers: [],
            instructions: [],
            agentPrompts: {},
            seenToolDefinitions: new Map(),
        }
        const contextToolSpecific = {
            agent: "build",
            tools: {
                edit: { description: "Edit file", input: {} },
                write: { description: "Write file", input: {} },
                patch: { description: "Patch file", input: {} },
                apply_patch: { description: "Apply patch", input: {} },
                subagent: { description: "Subagent", input: {} },
                shell: { description: "Shell", input: {} },
            } as Record<string, { description: string; input: any }>,
        }
        filterContextToolsAndSkillsInPlugin(contextToolSpecific, toolSpecificPermissions)
        assert.deepEqual(
            Object.keys(contextToolSpecific.tools),
            ["edit", "write", "patch", "apply_patch", "subagent", "shell"],
            "the context hook must preserve tools that OpenCode Core has already filtered",
        )

        const schemaGroupsToolSpecific = groupToolSchemas(
            [
                { id: "edit", description: "Edit file", parameters: {} },
                { id: "write", description: "Write file", parameters: {} },
                { id: "patch", description: "Patch file", parameters: {} },
                { id: "apply_patch", description: "Apply patch", parameters: {} },
                { id: "subagent", description: "Subagent", parameters: {} },
                { id: "shell", description: "Shell", parameters: {} },
            ],
            toolSpecificPermissions,
            "build",
        )
        assert.equal(schemaGroupsToolSpecific.length, 1)
        assert.equal(
            schemaGroupsToolSpecific[0].toolCount,
            2,
            "groupToolSchemas must honor host permission rules and keep only edit and write",
        )
    })

    it("separates flat metadata from providerMetadata when hydrating tool state.metadata in setupDcpServer context hook so all output messages pass @opencode/ai Message.make", async () => {
        const { Schema } = await import("effect")
        const { SessionMessage } = await import("@opencode/schema/session-message")
        const { Message, ToolCallPart, ToolResultPart } = await import("@opencode/ai")
        const decodeSessionMessage = Schema.decodeUnknownSync(SessionMessage.Info)

        let contextHook: any = null

        const skillFlatMetadata = {
            name: "start-session",
            directory: "/path",
            truncated: false,
        }
        const bashFlatMetadata = {
            truncated: false,
        }
        const nestedProviderMeta = {
            anthropic: {
                cacheControl: { type: "ephemeral" },
            },
        }

        const sessionMessages = [
            {
                type: "user",
                id: "msg_meta_u1",
                time: { created: 100 },
                text: "Start session and run status check",
            },
            {
                type: "assistant",
                id: "msg_meta_a1",
                time: { created: 200, streamed: 205, completed: 260 },
                agent: "build",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                tokens: {
                    input: 400,
                    output: 100,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                },
                content: [
                    {
                        type: "reasoning",
                        text: "Checking session state",
                    },
                    {
                        type: "text",
                        text: "Loading start-session skill and running git status.",
                    },
                    {
                        type: "tool",
                        id: "call_skill_start",
                        name: "skill",
                        state: {
                            status: "completed",
                            input: { name: "start-session" },
                            content: [{ type: "text", text: "Loaded start-session skill instructions." }],
                            metadata: skillFlatMetadata,
                        },
                        time: { created: 210, ran: 212, completed: 230 },
                    },
                    {
                        type: "tool",
                        id: "call_bash_status",
                        name: "bash",
                        state: {
                            status: "completed",
                            input: { command: "git status --short" },
                            content: [{ type: "text", text: "M src/v2-adapter.ts" }],
                            metadata: bashFlatMetadata,
                        },
                        time: { created: 235, ran: 236, completed: 255 },
                    },
                ],
            },
        ].map((m) => decodeSessionMessage(m))

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                session: {
                    hook: async (name: string, cb: any) => {
                        if (name === "context") contextHook = cb
                        return { dispose: async () => {} }
                    },
                    get: async ({ sessionID }: any) => ({
                        id: sessionID,
                        parentID: null,
                        permission: [],
                    }),
                    context: async () => sessionMessages,
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_p_meta" }),
                    synthetic: async () => ({ messageID: "msg_s_meta" }),
                    generate: async () => ({ text: "" }),
                    abort: async () => {},
                },
            }),
        )

        assert.ok(contextHook)

        const llmMessages: any[] = [
            Message.make({
                id: "msg_meta_u1",
                role: "user",
                content: [
                    {
                        type: "text" as const,
                        text: "Start session and run status check",
                        metadata: { clientTag: "user_flat" },
                        providerMetadata: nestedProviderMeta,
                    },
                ],
            }),
            Message.make({
                id: "msg_meta_a1",
                role: "assistant",
                content: [
                    {
                        type: "reasoning" as const,
                        text: "Checking session state",
                        metadata: { stepIndex: 1 },
                        providerMetadata: { anthropic: { signature: "sig_reason_1" } },
                    },
                    {
                        type: "text" as const,
                        text: "Loading start-session skill and running git status.",
                        metadata: { textFlat: true },
                        providerMetadata: nestedProviderMeta,
                    },
                    ToolCallPart.make({
                        id: "call_skill_start",
                        name: "skill",
                        input: { name: "start-session" },
                        metadata: { callFlat: "skill_call" },
                        providerMetadata: nestedProviderMeta,
                    }),
                    ToolCallPart.make({
                        id: "call_bash_status",
                        name: "bash",
                        input: { command: "git status --short" },
                    }),
                ],
            }),
            Message.tool(
                ToolResultPart.make({
                    id: "call_skill_start",
                    name: "skill",
                    result: { type: "text" as const, value: "Loaded start-session skill instructions." },
                }),
            ),
            Message.tool(
                ToolResultPart.make({
                    id: "call_bash_status",
                    name: "bash",
                    result: { type: "text" as const, value: "M src/v2-adapter.ts" },
                    providerMetadata: nestedProviderMeta,
                }),
            ),
        ]

        const contextInput: any = {
            sessionID: "ses_meta_1",
            agent: "build",
            model: { providerID: "anthropic", id: "claude-sonnet-4", limit: { context: 200_000 } },
            system: [{ type: "text", text: "System prompt" }],
            messages: llmMessages,
            tools: {},
        }

        await contextHook(contextInput)

        // Every output message must pass @opencode/ai Message.make schema validation
        const validated = contextInput.messages.map((m: any) => Message.make(m))
        assert.equal(validated.length, 4)

        const userPart = validated[0].content[0] as any
        assert.deepEqual(userPart.providerMetadata, nestedProviderMeta)
        assert.deepEqual(userPart.metadata, { clientTag: "user_flat" })

        const reasoningPart = validated[1].content[0] as any
        const assistantTextPart = validated[1].content[1] as any
        const skillCallPart = validated[1].content[2] as any
        const bashCallPart = validated[1].content[3] as any
        assert.deepEqual(reasoningPart.providerMetadata, { anthropic: { signature: "sig_reason_1" } })
        assert.deepEqual(reasoningPart.metadata, { stepIndex: 1 })
        assert.deepEqual(assistantTextPart.providerMetadata, nestedProviderMeta)
        assert.deepEqual(assistantTextPart.metadata, { textFlat: true })
        assert.deepEqual(skillCallPart.providerMetadata, nestedProviderMeta)
        assert.deepEqual(skillCallPart.metadata, { callFlat: "skill_call" })
        assert.equal(bashCallPart.providerMetadata, undefined)

        const skillResultPart = validated[2].content[0] as any
        const bashResultPart = validated[3].content[0] as any
        assert.equal(
            skillResultPart.providerMetadata,
            undefined,
            "hydrated flat tool state.metadata must never be written into ToolResult.providerMetadata",
        )
        assert.deepEqual(
            bashResultPart.providerMetadata,
            nestedProviderMeta,
            "original nested providerMetadata on ToolResult must survive round-trip untouched",
        )

        await res.cleanup()
    })

    it("strips stale providerMetadata and metadata on reasoning/text/tool-call/tool-result from a different provider/model while preserving them on same-model turns", async () => {
        const { Schema } = await import("effect")
        const { SessionMessage } = await import("@opencode/schema/session-message")
        const { Message, ToolCallPart, ToolResultPart } = await import("@opencode/ai")
        const decodeSessionMessage = Schema.decodeUnknownSync(SessionMessage.Info)

        let contextHook: any = null

        const staleOpenAiProviderMeta = {
            openai: {
                itemId: "rs_stale_openai_item",
                encryptedContent: "enc_stale_payload",
            },
        }
        const activeAnthropicProviderMeta = {
            anthropic: {
                signature: "sig_active_claude",
                cacheControl: { type: "ephemeral" },
            },
        }

        const sessionMessages = [
            {
                type: "user",
                id: "msg_switch_u1",
                time: { created: 100 },
                text: "Inspect config with gpt-5",
            },
            {
                type: "assistant",
                id: "msg_switch_a1",
                time: { created: 200, streamed: 205, completed: 250 },
                agent: "build",
                model: { providerID: "openai", id: "gpt-5" },
                tokens: {
                    input: 300,
                    output: 80,
                    reasoning: 20,
                    cache: { read: 0, write: 0 },
                },
                content: [
                    {
                        type: "reasoning",
                        text: "Thinking in gpt-5",
                        providerMetadata: staleOpenAiProviderMeta,
                    },
                    {
                        type: "text",
                        text: "Running read with gpt-5.",
                        providerMetadata: staleOpenAiProviderMeta,
                    },
                    {
                        type: "tool",
                        id: "call_switch_old",
                        name: "read",
                        state: {
                            status: "completed",
                            input: { filePath: "a.ts" },
                            content: [{ type: "text", text: "const a = 1;" }],
                            metadata: { truncated: false },
                        },
                        providerMetadata: staleOpenAiProviderMeta,
                        time: { created: 210, ran: 212, completed: 240 },
                    },
                ],
            },
            {
                type: "user",
                id: "msg_switch_u2",
                time: { created: 300 },
                text: "Switch to claude-sonnet-4 and inspect b.ts",
            },
            {
                type: "assistant",
                id: "msg_switch_a2",
                time: { created: 400, streamed: 405, completed: 450 },
                agent: "build",
                model: { providerID: "anthropic", id: "claude-sonnet-4" },
                tokens: {
                    input: 350,
                    output: 90,
                    reasoning: 25,
                    cache: { read: 0, write: 0 },
                },
                content: [
                    {
                        type: "reasoning",
                        text: "Thinking in claude-sonnet-4",
                        providerMetadata: activeAnthropicProviderMeta,
                    },
                    {
                        type: "text",
                        text: "Running read with claude-sonnet-4.",
                        providerMetadata: activeAnthropicProviderMeta,
                    },
                    {
                        type: "tool",
                        id: "call_switch_same",
                        name: "read",
                        state: {
                            status: "completed",
                            input: { filePath: "b.ts" },
                            content: [{ type: "text", text: "const b = 2;" }],
                            metadata: { truncated: false },
                        },
                        providerMetadata: activeAnthropicProviderMeta,
                        time: { created: 410, ran: 412, completed: 440 },
                    },
                ],
            },
            {
                type: "user",
                id: "msg_switch_u3",
                time: { created: 500 },
                text: "Continue on claude-sonnet-4",
            },
        ].map((m) => decodeSessionMessage(m))

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                session: {
                    hook: async (name: string, cb: any) => {
                        if (name === "context") contextHook = cb
                        return { dispose: async () => {} }
                    },
                    get: async ({ sessionID }: any) => ({
                        id: sessionID,
                        parentID: null,
                        permission: [],
                    }),
                    context: async () => sessionMessages,
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_p_switch" }),
                    synthetic: async () => ({ messageID: "msg_s_switch" }),
                    generate: async () => ({ text: "" }),
                    abort: async () => {},
                },
            }),
        )

        assert.ok(contextHook)

        const llmMessages: any[] = [
            Message.make({
                id: "msg_switch_u1",
                role: "user",
                content: [{ type: "text" as const, text: "Inspect config with gpt-5" }],
            }),
            Message.make({
                id: "msg_switch_a1",
                role: "assistant",
                content: [
                    {
                        type: "reasoning" as const,
                        text: "Thinking in gpt-5",
                        metadata: { staleFlat: "r1" },
                        providerMetadata: staleOpenAiProviderMeta,
                    },
                    {
                        type: "text" as const,
                        text: "Running read with gpt-5.",
                        metadata: { staleFlat: "t1" },
                        providerMetadata: staleOpenAiProviderMeta,
                    },
                    ToolCallPart.make({
                        id: "call_switch_old",
                        name: "read",
                        input: { filePath: "a.ts" },
                        metadata: { staleFlat: "tc1" },
                        providerMetadata: staleOpenAiProviderMeta,
                    }),
                ],
            }),
            Message.tool(
                ToolResultPart.make({
                    id: "call_switch_old",
                    name: "read",
                    result: { type: "text" as const, value: "const a = 1;" },
                    providerMetadata: staleOpenAiProviderMeta,
                }),
            ),
            Message.make({
                id: "msg_switch_u2",
                role: "user",
                content: [{ type: "text" as const, text: "Switch to claude-sonnet-4 and inspect b.ts" }],
            }),
            Message.make({
                id: "msg_switch_a2",
                role: "assistant",
                content: [
                    {
                        type: "reasoning" as const,
                        text: "Thinking in claude-sonnet-4",
                        metadata: { activeFlat: "r2" },
                        providerMetadata: activeAnthropicProviderMeta,
                    },
                    {
                        type: "text" as const,
                        text: "Running read with claude-sonnet-4.",
                        metadata: { activeFlat: "t2" },
                        providerMetadata: activeAnthropicProviderMeta,
                    },
                    ToolCallPart.make({
                        id: "call_switch_same",
                        name: "read",
                        input: { filePath: "b.ts" },
                        metadata: { activeFlat: "tc2" },
                        providerMetadata: activeAnthropicProviderMeta,
                    }),
                ],
            }),
            Message.tool(
                ToolResultPart.make({
                    id: "call_switch_same",
                    name: "read",
                    result: { type: "text" as const, value: "const b = 2;" },
                    providerMetadata: activeAnthropicProviderMeta,
                }),
            ),
            Message.make({
                id: "msg_switch_u3",
                role: "user",
                content: [{ type: "text" as const, text: "Continue on claude-sonnet-4" }],
            }),
        ]

        const contextInput: any = {
            sessionID: "ses_model_switch_1",
            agent: "build",
            model: { providerID: "anthropic", id: "claude-sonnet-4", limit: { context: 200_000 } },
            system: [{ type: "text", text: "System prompt" }],
            messages: llmMessages,
            tools: {},
        }

        await contextHook(contextInput)

        const validated = contextInput.messages.map((m: any) => Message.make(m))
        assert.equal(validated.length, 7)

        // Different-model assistant turn (openai/gpt-5) and its tool-result must have NO stale metadata or providerMetadata
        const staleAssistant = validated[1]
        const staleReasoning = staleAssistant.content[0] as any
        const staleText = staleAssistant.content[1] as any
        const staleToolCall = staleAssistant.content[2] as any
        const staleToolResult = validated[2].content[0] as any
        assert.equal(staleReasoning.metadata, undefined)
        assert.equal(staleReasoning.providerMetadata, undefined)
        assert.equal(staleText.metadata, undefined)
        assert.equal(staleText.providerMetadata, undefined)
        assert.equal(staleToolCall.metadata, undefined)
        assert.equal(staleToolCall.providerMetadata, undefined)
        assert.equal(staleToolResult.providerMetadata, undefined)

        // Same-model assistant turn (anthropic/claude-sonnet-4) and its tool-result must preserve metadata and providerMetadata
        const sameAssistant = validated[4]
        const sameReasoning = sameAssistant.content[0] as any
        const sameText = sameAssistant.content[1] as any
        const sameToolCall = sameAssistant.content[2] as any
        const sameToolResult = validated[5].content[0] as any
        assert.deepEqual(sameReasoning.metadata, { activeFlat: "r2" })
        assert.deepEqual(sameReasoning.providerMetadata, activeAnthropicProviderMeta)
        assert.deepEqual(sameText.metadata, { activeFlat: "t2" })
        assert.deepEqual(sameText.providerMetadata, activeAnthropicProviderMeta)
        assert.deepEqual(sameToolCall.metadata, { activeFlat: "tc2" })
        assert.deepEqual(sameToolCall.providerMetadata, activeAnthropicProviderMeta)
        assert.deepEqual(sameToolResult.providerMetadata, activeAnthropicProviderMeta)

        await res.cleanup()
    })

    it("routes /dcp-compress topics --llm through stateless ctx.generate.text with compress.model when session uses a different Copilot endpoint (claude-opus-5.5 -> gpt-6-luna)", async () => {
        const addedCommands: any[] = []
        const generateTextCalls: any[] = []
        const sessionGenerateCalls: any[] = []
        const promptCalls: any[] = []
        const syntheticCalls: any[] = []

        const sessionMessages: any[] = [
            {
                id: "msg_cop_u1",
                role: "user",
                time: { created: 10 },
                text: "Fix DCP v2 port Schema validation failure for metadata vs providerMetadata.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_cop_a1",
                role: "assistant",
                time: { created: 11 },
                agent: "build_peer",
                model: { providerID: "github-copilot", id: "claude-opus-5.5" },
                content: [
                    {
                        type: "tool",
                        id: "call_read_v2",
                        name: "read",
                        state: {
                            status: "completed",
                            input: { filePath: "src/v2-adapter.ts" },
                            content: [{ type: "text", text: "export function applyWithPartsToV2Messages() {}\n".repeat(60) }],
                            time: { start: 10, end: 11 },
                        },
                    },
                    {
                        type: "text",
                        text: "Split flat metadata from nested providerMetadata in src/v2-adapter.ts.",
                    },
                ],
            },
            {
                id: "msg_cop_u2",
                role: "user",
                time: { created: 20 },
                text: "Verify model-switch stripping of stale providerMetadata across parts.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_cop_a2",
                role: "assistant",
                time: { created: 21 },
                agent: "build_peer",
                model: { providerID: "github-copilot", id: "claude-opus-5.5" },
                content: [
                    {
                        type: "text",
                        text: "Verified stripStaleMetadata removes stale providerMetadata on model switch.",
                    },
                ],
            },
        ]

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                command: {
                    list: async () => [],
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(cmd: any) {
                                addedCommands.push(cmd)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedCommands,
                        })
                        return { dispose: async () => {} }
                    },
                },
                generate: {
                    text: async (input: any) => {
                        generateTextCalls.push(input)
                        return {
                            text: JSON.stringify([
                                {
                                    startRef: "m0001",
                                    endRef: "m0004",
                                    title: "DCP v2 providerMetadata & model-switch fix",
                                    summary: "Split metadata from providerMetadata and stripped stale providerMetadata across model switches.",
                                },
                            ]),
                        }
                    },
                },
                session: {
                    hook: async () => ({ dispose: async () => {} }),
                    get: async (opts: any) => ({
                        id: opts.sessionID,
                        messages: sessionMessages,
                    }),
                    context: async () => sessionMessages,
                    todo: async () => [],
                    prompt: async (opts: any) => {
                        promptCalls.push(opts)
                        return { messageID: "msg_unexpected_prompt" }
                    },
                    synthetic: async (opts: any) => {
                        syntheticCalls.push(opts)
                        return { messageID: `msg_syn_cop_${syntheticCalls.length}` }
                    },
                    generate: async (opts: any) => {
                        sessionGenerateCalls.push(opts)
                        throw new Error(
                            "Provider request failed with HTTP 400: no model endpoints available given user constraints",
                        )
                    },
                    abort: async () => {},
                },
            }),
            {
                configOverride: {
                    delegatedCompress: {
                        model: "github-copilot/gpt-6-luna",
                    } as any,
                },
            },
        )

        const dcpCmd = addedCommands.find((c: any) => c.name === "dcp")
        assert.ok(dcpCmd)

        await dcpCmd.execute({
            sessionID: "ses_copilot_opus",
            prompt: { text: "topics --llm" },
            delivery: "steer",
        })

        assert.equal(promptCalls.length, 0, "must not call session.prompt or create visible turns")
        assert.equal(
            sessionGenerateCalls.length,
            0,
            "must not call session-scoped ctx.session.generate when stateless ctx.generate.text is available",
        )
        assert.equal(generateTextCalls.length, 1, "must invoke ctx.generate.text once")
        assert.deepEqual(generateTextCalls[0].model, {
            providerID: "github-copilot",
            id: "gpt-6-luna",
        })
        assert.equal(
            generateTextCalls[0].prompt.includes("m0001..m0002"),
            true,
            "prompt passed to ctx.generate.text must include turn skeleton",
        )
        assert.equal(
            res.runtime.ephemeralSessions.size,
            0,
            "ephemeral session must be cleaned up after completion",
        )
        assert.equal(syntheticCalls.length, 1)
        assert.equal(syntheticCalls[0].resume, false)
        assert.equal(
            syntheticCalls[0].text.includes("Mode: LLM (github-copilot/gpt-6-luna)"),
            true,
            `expected Mode: LLM (github-copilot/gpt-6-luna), got:\n${syntheticCalls[0].text}`,
        )
        assert.equal(
            syntheticCalls[0].text.includes("DCP v2 providerMetadata & model-switch fix"),
            true,
            "expected LLM topic title in report",
        )

        await res.cleanup()
    })

    it("falls back to local topics with diagnostic note when ctx.generate.text fails during /dcp-compress topics --llm", async () => {
        const addedCommands: any[] = []
        const generateTextCalls: any[] = []
        const promptCalls: any[] = []
        const syntheticCalls: any[] = []

        const sessionMessages: any[] = [
            {
                id: "msg_fail_u1",
                role: "user",
                time: { created: 10 },
                text: "Investigate why /dcp-compress topics --llm fell back to local topics.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_fail_a1",
                role: "assistant",
                time: { created: 11 },
                agent: "build",
                model: { providerID: "github-copilot", id: "claude-opus-5.5" },
                content: [
                    {
                        type: "text",
                        text: "Found endpoint mismatch on /v1/messages when rewriting to gpt-6-luna.",
                    },
                ],
            },
        ]

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                command: {
                    list: async () => [],
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(cmd: any) {
                                addedCommands.push(cmd)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedCommands,
                        })
                        return { dispose: async () => {} }
                    },
                },
                generate: {
                    text: async (input: any) => {
                        generateTextCalls.push(input)
                        throw new Error("Generate.UnavailableError: upstream rate limit exceeded")
                    },
                },
                session: {
                    hook: async () => ({ dispose: async () => {} }),
                    get: async (opts: any) => ({
                        id: opts.sessionID,
                        messages: sessionMessages,
                    }),
                    context: async () => sessionMessages,
                    todo: async () => [],
                    prompt: async (opts: any) => {
                        promptCalls.push(opts)
                        return { messageID: "msg_unexpected_prompt" }
                    },
                    synthetic: async (opts: any) => {
                        syntheticCalls.push(opts)
                        return { messageID: `msg_syn_fail_${syntheticCalls.length}` }
                    },
                    generate: async () => ({ text: "[]" }),
                    abort: async () => {},
                },
            }),
            {
                configOverride: {
                    delegatedCompress: {
                        model: "github-copilot/gpt-6-luna",
                    } as any,
                },
            },
        )

        const dcpCmd = addedCommands.find((c: any) => c.name === "dcp")
        assert.ok(dcpCmd)

        await dcpCmd.execute({
            sessionID: "ses_copilot_fail",
            prompt: { text: "topics --llm" },
            delivery: "steer",
        })

        assert.equal(generateTextCalls.length, 1)
        assert.equal(promptCalls.length, 0)
        assert.equal(res.runtime.ephemeralSessions.size, 0)
        assert.equal(syntheticCalls.length, 1)
        assert.equal(syntheticCalls[0].resume, false)
        assert.equal(
            syntheticCalls[0].text.includes("Mode: Local (instant)"),
            true,
            `expected local fallback mode header, got:\n${syntheticCalls[0].text}`,
        )
        assert.equal(
            syntheticCalls[0].text.includes(
                "Note: LLM topic analysis unavailable (Generate.UnavailableError: upstream rate limit exceeded); showing local topics.",
            ),
            true,
            `expected fallback reason note, got:\n${syntheticCalls[0].text}`,
        )

        await res.cleanup()
    })

    it("guards handleSideGenerateHttpRequest against cross-endpoint model rewrites while preserving compatible same-endpoint rewrites", async () => {
        const runtime = createV2AdapterRuntime()
        runtime.activeSideGenerateBySession.set(
            "ses_ep_guard",
            new Set([
                {
                    sessionID: "ses_ep_guard",
                    promptText: "Cluster turns into topics",
                    requestedModel: {
                        providerID: "github-copilot",
                        modelID: "gpt-6-luna",
                    },
                    createdAt: Date.now(),
                    handled: true,
                    httpHandled: false,
                },
                {
                    sessionID: "ses_ep_guard",
                    promptText: "Cluster turns on responses endpoint",
                    requestedModel: {
                        providerID: "github-copilot",
                        modelID: "gpt-6-luna",
                    },
                    createdAt: Date.now(),
                    handled: true,
                    httpHandled: false,
                },
            ]),
        )

        // 1. Incompatible endpoint: active session is claude-opus-5.5 on /v1/messages, target is gpt-6-luna (/responses)
        const anthropicMessagesInput = {
            sessionID: "ses_ep_guard",
            agent: "build_peer",
            model: { providerID: "github-copilot", id: "claude-opus-5.5" },
            kind: "generate" as const,
            request: new Request("https://api.githubcopilot.com/v1/messages", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "claude-opus-5.5",
                    messages: [{ role: "user", content: [{ type: "text", text: "Cluster turns into topics" }] }],
                }),
            }),
        }
        await handleSideGenerateHttpRequest(anthropicMessagesInput, runtime)
        assert.equal(
            JSON.parse(await anthropicMessagesInput.request.text()).model,
            "claude-opus-5.5",
            "must NOT rewrite /v1/messages request model to a /responses model (gpt-6-luna)",
        )

        // 2. Compatible endpoint: active session is gpt-5.5 on /responses, target is gpt-6-luna (/responses)
        const copilotResponsesInput = {
            sessionID: "ses_ep_guard",
            agent: "build",
            model: { providerID: "github-copilot", id: "gpt-5.5" },
            kind: "generate" as const,
            request: new Request("https://api.githubcopilot.com/responses", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    model: "gpt-5.5",
                    input: [
                        {
                            type: "message",
                            role: "user",
                            content: [{ type: "input_text", text: "Cluster turns on responses endpoint" }],
                        },
                    ],
                }),
            }),
        }
        await handleSideGenerateHttpRequest(copilotResponsesInput, runtime)
        assert.equal(
            JSON.parse(await copilotResponsesInput.request.text()).model,
            "gpt-6-luna",
            "must rewrite compatible /responses request model from gpt-5.5 to gpt-6-luna",
        )
    })

    it("hydrates assistant token usage from ctx.session.context in context hook and delivers reportedPrompt-driven prune reminder via execute.after above contextThreshold", async () => {
        let contextHook: ((input: any) => Promise<void>) | undefined
        let toolAfterHook: ((event: any) => Promise<void>) | undefined
        const largeReadOutput = "stale file content line for pruning estimate\n".repeat(400)

        const sessionMessages: any[] = [
            {
                id: "msg_hyd_u1",
                type: "user",
                time: { created: 100 },
                text: "Read the large file first.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_hyd_a1",
                type: "assistant",
                time: { created: 110, completed: 120 },
                agent: "build",
                model: { providerID: "github-copilot", id: "claude-opus-5.5" },
                tokens: {
                    input: 4,
                    output: 120,
                    reasoning: 50,
                    cache: {
                        read: 244714,
                        write: 459,
                    },
                },
                content: [
                    {
                        type: "tool",
                        id: "call_hyd_read_1",
                        name: "read",
                        state: {
                            status: "completed",
                            input: { filePath: "/repo/large.ts" },
                            output: largeReadOutput,
                            time: { created: 111, completed: 115 },
                        },
                    },
                    {
                        type: "text",
                        text: "Read large.ts.",
                    },
                ],
            },
            {
                id: "msg_hyd_u2",
                type: "user",
                time: { created: 200 },
                text: "Continue to the next step.",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_hyd_a2",
                type: "assistant",
                time: { created: 210, completed: 220 },
                agent: "build",
                model: { providerID: "github-copilot", id: "claude-opus-5.5" },
                tokens: {
                    input: 4,
                    output: 120,
                    reasoning: 50,
                    cache: {
                        read: 244714,
                        write: 459,
                    },
                },
                content: [
                    {
                        type: "text",
                        text: "Checked step 2.",
                    },
                ],
            },
            {
                id: "msg_hyd_u3",
                type: "user",
                time: { created: 300 },
                text: "Proceed with step 3.",
                files: [],
                agents: [],
                skills: [],
            },
        ]

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                tool: {
                    list: async () => [],
                    hook: async (name: string, fn: any) => {
                        if (name === "execute.after") toolAfterHook = fn
                        return { dispose: async () => {} }
                    },
                    transform: async () => ({ dispose: async () => {} }),
                },
                session: {
                    hook: async (name: string, fn: any) => {
                        if (name === "context") contextHook = fn
                        return { dispose: async () => {} }
                    },
                    get: async (opts: any) => ({
                        id: opts.sessionID,
                        parentID: null,
                        permission: [],
                    }),
                    context: async () => sessionMessages,
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_p" }),
                    synthetic: async () => ({ messageID: "msg_s" }),
                    generate: async () => ({ text: "" }),
                    abort: async () => {},
                },
            }),
            {
                configOverride: {
                    turnProtection: {
                        enabled: false,
                        turns: 0,
                    },
                    prune: {
                        enabled: true,
                        permission: "ask",
                        showPrune: true,
                        protectedTools: [],
                        nudge: {
                            enabled: true,
                            contextThreshold: 200000,
                            minSavingsRatio: 0.001,
                            growthTokens: 50000,
                            olderThan: 1,
                            tools: ["*"],
                        },
                    } as any,
                },
                hostPermissionsOverride: {
                    global: { dcp_prune: "ask" },
                    agents: {},
                },
            },
        )

        assert.ok(contextHook, "expected context hook to be registered")

        // Lowered @opencode/ai Message[] passed to context hook carry NO tokens field
        const contextInput = {
            sessionID: "ses_hydrate_tokens",
            agent: "build",
            model: {
                providerID: "github-copilot",
                id: "claude-opus-5.5",
                limit: { context: 250000 },
            },
            system: [{ type: "text", text: "Base system prompt" }],
            tools: {},
            messages: [
                {
                    id: "msg_hyd_u1",
                    role: "user",
                    content: [{ type: "text", text: "Read the large file first." }],
                },
                {
                    id: "msg_hyd_a1",
                    role: "assistant",
                    content: [
                        {
                            type: "tool-call",
                            id: "call_hyd_read_1",
                            name: "read",
                            input: { filePath: "/repo/large.ts" },
                        },
                        {
                            type: "text",
                            text: "Read large.ts.",
                        },
                    ],
                },
                {
                    id: "msg_hyd_a1_tools",
                    role: "tool",
                    content: [
                        {
                            type: "tool-result",
                            id: "call_hyd_read_1",
                            name: "read",
                            result: { type: "text", value: largeReadOutput },
                        },
                    ],
                },
                {
                    id: "msg_hyd_u2",
                    role: "user",
                    content: [{ type: "text", text: "Continue to the next step." }],
                },
                {
                    id: "msg_hyd_a2",
                    role: "assistant",
                    content: [{ type: "text", text: "Checked step 2." }],
                },
                {
                    id: "msg_hyd_u3",
                    role: "user",
                    content: [{ type: "text", text: "Proceed with step 3." }],
                },
            ],
        }

        await contextHook!(contextInput)
        assert.doesNotMatch(
            JSON.stringify(contextInput.messages),
            /DCP context opportunity \(prompt:/,
            "context hook must not deliver reminders directly",
        )

        const afterEvent = {
            sessionID: "ses_hydrate_tokens",
            id: "call_hyd_read_1",
            tool: "read",
            status: "completed",
            input: { filePath: "/repo/large.ts" },
            result: {
                output: largeReadOutput,
                content: [{ type: "text", text: largeReadOutput }],
            },
        }
        await toolAfterHook!(afterEvent)

        assert.match(
            afterEvent.result.output,
            /DCP context opportunity \(prompt:/,
            "expected prune opportunity reminder to fire in execute.after when ctx.session.context has assistant tokens > 200000",
        )
        assert.match(afterEvent.result.output, /DCP context opportunity \(prompt: 245177 tokens(?:; session: [^)]+)?\)/)

        await res.cleanup()
    })

    it("delivers combined prune and stale-topics reminders inside tool results via execute.after and context hooks, persists in that tool result across later requests, and disappears when pruned", async () => {
        let contextHook: ((input: any) => Promise<void>) | undefined
        let toolAfterHook: ((event: any) => Promise<void>) | undefined
        const largeReadOutput = "stale auth token line for pruning estimate\n".repeat(400)
        const grepOutput = "grep match in src/ui.tsx\n".repeat(40)

        const sessionMessages: any[] = [
            {
                id: "msg_tr_u1",
                type: "user",
                time: { created: 100 },
                text: "Investigate auth login failure in src/auth.ts",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_tr_a1",
                type: "assistant",
                time: { created: 110, completed: 120 },
                agent: "build",
                model: { providerID: "github-copilot", id: "claude-opus-5.5" },
                tokens: { input: 50000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
                content: [
                    {
                        type: "tool",
                        id: "call_tr_1",
                        name: "read",
                        state: {
                            status: "completed",
                            input: { filePath: "src/auth.ts" },
                            output: largeReadOutput,
                            time: { created: 111, completed: 115 },
                        },
                    },
                    { type: "text", text: "Inspected src/auth.ts." },
                ],
            },
            {
                id: "msg_tr_u2",
                type: "user",
                time: { created: 200 },
                text: "Fix billing webhook retry in src/billing.ts",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_tr_a2",
                type: "assistant",
                time: { created: 210, completed: 220 },
                agent: "build",
                model: { providerID: "github-copilot", id: "claude-opus-5.5" },
                tokens: { input: 100000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
                content: [
                    {
                        type: "tool",
                        id: "call_tr_2",
                        name: "bash",
                        state: {
                            status: "completed",
                            input: { command: "echo billing", filePath: "src/billing.ts" },
                            output: largeReadOutput,
                            time: { created: 211, completed: 215 },
                        },
                    },
                    { type: "text", text: "Updated src/billing.ts." },
                ],
            },
            {
                id: "msg_tr_u3",
                type: "user",
                time: { created: 300 },
                text: "Update UI layout in src/ui.tsx",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_tr_a3",
                type: "assistant",
                time: { created: 310, completed: 320 },
                agent: "build",
                model: { providerID: "github-copilot", id: "claude-opus-5.5" },
                tokens: { input: 150000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
                content: [
                    {
                        type: "tool",
                        id: "call_tr_3",
                        name: "edit",
                        state: {
                            status: "completed",
                            input: { filePath: "src/ui.tsx" },
                            output: "Edited src/ui.tsx.",
                            time: { created: 311, completed: 315 },
                        },
                    },
                    { type: "text", text: "Edited src/ui.tsx." },
                ],
            },
            {
                id: "msg_tr_u4",
                type: "user",
                time: { created: 400 },
                text: "Verify UI styles in src/ui.tsx",
                files: [],
                agents: [],
                skills: [],
            },
            {
                id: "msg_tr_a4",
                type: "assistant",
                time: { created: 410, completed: 420 },
                agent: "build",
                model: { providerID: "github-copilot", id: "claude-opus-5.5" },
                tokens: {
                    input: 10,
                    output: 100,
                    reasoning: 0,
                    cache: { read: 220000, write: 500 },
                },
                content: [
                    {
                        type: "tool",
                        id: "call_tr_4",
                        name: "grep",
                        state: {
                            status: "completed",
                            input: { filePath: "src/ui.tsx", pattern: "button" },
                            output: grepOutput,
                            time: { created: 411, completed: 415 },
                        },
                    },
                    { type: "text", text: "Verified UI styles." },
                ],
            },
        ]

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                tool: {
                    list: async () => [],
                    hook: async (name: string, fn: any) => {
                        if (name === "execute.after") toolAfterHook = fn
                        return { dispose: async () => {} }
                    },
                    transform: async () => ({ dispose: async () => {} }),
                },
                session: {
                    hook: async (name: string, fn: any) => {
                        if (name === "context") contextHook = fn
                        return { dispose: async () => {} }
                    },
                    get: async (opts: any) => ({
                        id: opts.sessionID,
                        parentID: null,
                        permission: [],
                    }),
                    context: async () => sessionMessages,
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_p" }),
                    synthetic: async () => ({ messageID: "msg_s" }),
                    generate: async () => ({ text: "" }),
                    abort: async () => {},
                },
            }),
            {
                configOverride: {
                    turnProtection: { enabled: false, turns: 0 },
                    prune: {
                        enabled: true,
                        permission: "ask",
                        showPrune: true,
                        protectedTools: [],
                        nudge: {
                            enabled: true,
                            contextThreshold: 200000,
                            minSavingsRatio: 0.001,
                            growthTokens: 50000,
                            olderThan: 1,
                            tools: ["*"],
                        },
                    } as any,
                    delegatedCompress: {
                        enabled: true,
                        permission: "ask",
                        protectRecentTurns: 1,
                        nudge: {
                            enabled: true,
                            contextThreshold: 200000,
                            growthTokens: 50000,
                            staleTurns: 2,
                            minStaleTokens: 100,
                        },
                    } as any,
                },
                hostPermissionsOverride: {
                    global: { dcp_prune: "ask", dcp_compress: "ask" },
                    agents: {},
                },
            },
        )

        assert.ok(toolAfterHook, "expected tool execute.after hook to be registered")
        assert.ok(contextHook, "expected session context hook to be registered")

        // 0a. Context hook alone must NOT deliver reminders (execute.after is the single delivery path)
        const preAfterCtx = {
            sessionID: "ses_tool_result_nudge",
            agent: "build",
            model: {
                providerID: "github-copilot",
                id: "claude-opus-5.5",
                limit: { context: 250000 },
            },
            system: [{ type: "text", text: "Base system prompt" }],
            tools: {},
            messages: [
                {
                    id: "msg_tr_u1",
                    role: "user",
                    content: [{ type: "text", text: "Investigate auth login failure in src/auth.ts" }],
                },
                {
                    id: "msg_tr_a1",
                    role: "assistant",
                    content: [
                        {
                            type: "tool-call",
                            id: "call_tr_1",
                            name: "read",
                            input: { filePath: "src/auth.ts" },
                        },
                    ],
                },
                {
                    id: "msg_tr_a1_tools",
                    role: "tool",
                    content: [
                        {
                            type: "tool-result",
                            id: "call_tr_1",
                            name: "read",
                            result: { type: "text", value: largeReadOutput },
                        },
                    ],
                },
                {
                    id: "msg_tr_u4",
                    role: "user",
                    content: [{ type: "text", text: "Verify UI styles in src/ui.tsx" }],
                },
                {
                    id: "msg_tr_a4",
                    role: "assistant",
                    content: [
                        {
                            type: "tool-call",
                            id: "call_tr_4",
                            name: "grep",
                            input: { filePath: "src/ui.tsx", pattern: "button" },
                        },
                    ],
                },
                {
                    id: "msg_tr_a4_tools",
                    role: "tool",
                    content: [
                        {
                            type: "tool-result",
                            id: "call_tr_4",
                            name: "grep",
                            result: { type: "text", value: grepOutput },
                        },
                    ],
                },
            ],
        }
        await contextHook!(preAfterCtx)
        assert.doesNotMatch(
            JSON.stringify(preAfterCtx.messages),
            /DCP context opportunity/,
            "context hook must not inject reminders on its own",
        )

        // 0b. M1: An errored/aborted execute.after event (status !== 'completed' or missing result) must NOT consume the episode
        await toolAfterHook!({
            sessionID: "ses_tool_result_nudge",
            id: "call_tr_4",
            tool: "grep",
            status: "error",
            input: { filePath: "src/ui.tsx", pattern: "button" },
            error: { message: "grep failed" },
        })

        // 1. Trigger execute.after on completing tool call_tr_4 -> both reminders are appended into event.result
        const afterEvent = {
            sessionID: "ses_tool_result_nudge",
            id: "call_tr_4",
            tool: "grep",
            status: "completed",
            input: { filePath: "src/ui.tsx", pattern: "button" },
            result: {
                output: grepOutput,
                content: [{ type: "text", text: grepOutput }],
            },
        }
        await toolAfterHook!(afterEvent)
        assert.match(afterEvent.result.output, /DCP context opportunity \(prompt:/)
        assert.match(afterEvent.result.output, /#1 \[STALE · 3t idle\]/)
        assert.equal(afterEvent.result.content[0]!.text, afterEvent.result.output)

        // Persist the modified tool result in sessionMessages (as OpenCode v2 projector does in session_message)
        sessionMessages[7].content[0].state.output = afterEvent.result.output

        // 2. Subsequent context hook requests keep the persisted reminder in call_tr_4's tool-result (even if nudges are disabled later) and do not move to call_tr_5
        res.config!.prune.nudge.enabled = false
        res.config!.delegatedCompress.nudge.enabled = false
        const buildContextInput = (withExtraTool = false) => ({
            sessionID: "ses_tool_result_nudge",
            agent: "build",
            model: {
                providerID: "github-copilot",
                id: "claude-opus-5.5",
                limit: { context: 250000 },
            },
            system: [{ type: "text", text: "Base system prompt" }],
            tools: {},
            messages: [
                {
                    id: "msg_tr_u1",
                    role: "user",
                    content: [{ type: "text", text: "Investigate auth login failure in src/auth.ts" }],
                },
                {
                    id: "msg_tr_a1",
                    role: "assistant",
                    content: [
                        {
                            type: "tool-call",
                            id: "call_tr_1",
                            name: "read",
                            input: { filePath: "src/auth.ts" },
                        },
                    ],
                },
                {
                    id: "msg_tr_a1_tools",
                    role: "tool",
                    content: [
                        {
                            type: "tool-result",
                            id: "call_tr_1",
                            name: "read",
                            result: { type: "text", value: largeReadOutput },
                        },
                    ],
                },
                {
                    id: "msg_tr_u2",
                    role: "user",
                    content: [{ type: "text", text: "Fix billing webhook retry in src/billing.ts" }],
                },
                {
                    id: "msg_tr_a2",
                    role: "assistant",
                    content: [
                        {
                            type: "tool-call",
                            id: "call_tr_2",
                            name: "bash",
                            input: { command: "echo billing", filePath: "src/billing.ts" },
                        },
                    ],
                },
                {
                    id: "msg_tr_a2_tools",
                    role: "tool",
                    content: [
                        {
                            type: "tool-result",
                            id: "call_tr_2",
                            name: "bash",
                            result: { type: "text", value: largeReadOutput },
                        },
                    ],
                },
                {
                    id: "msg_tr_u3",
                    role: "user",
                    content: [{ type: "text", text: "Update UI layout in src/ui.tsx" }],
                },
                {
                    id: "msg_tr_a3",
                    role: "assistant",
                    content: [
                        {
                            type: "tool-call",
                            id: "call_tr_3",
                            name: "edit",
                            input: { filePath: "src/ui.tsx" },
                        },
                    ],
                },
                {
                    id: "msg_tr_a3_tools",
                    role: "tool",
                    content: [
                        {
                            type: "tool-result",
                            id: "call_tr_3",
                            name: "edit",
                            result: { type: "text", value: "Edited src/ui.tsx." },
                        },
                    ],
                },
                {
                    id: "msg_tr_u4",
                    role: "user",
                    content: [{ type: "text", text: "Verify UI styles in src/ui.tsx" }],
                },
                {
                    id: "msg_tr_a4",
                    role: "assistant",
                    content: [
                        {
                            type: "tool-call",
                            id: "call_tr_4",
                            name: "grep",
                            input: { filePath: "src/ui.tsx", pattern: "button" },
                        },
                        ...(withExtraTool
                            ? [
                                  {
                                      type: "tool-call",
                                      id: "call_tr_5",
                                      name: "grep",
                                      input: { filePath: "src/ui.tsx", pattern: "padding" },
                                  },
                              ]
                            : []),
                    ],
                },
                {
                    id: "msg_tr_a4_tools",
                    role: "tool",
                    content: [
                        {
                            type: "tool-result",
                            id: "call_tr_4",
                            name: "grep",
                            result: { type: "text", value: afterEvent.result.output },
                        },
                        ...(withExtraTool
                            ? [
                                  {
                                      type: "tool-result",
                                      id: "call_tr_5",
                                      name: "grep",
                                      result: { type: "text", value: "padding match" },
                                  },
                              ]
                            : []),
                    ],
                },
            ],
        })

        const ctxReq1 = buildContextInput(true)
        const initialLen = ctxReq1.messages.length
        await contextHook!(ctxReq1)
        assert.equal(ctxReq1.messages.length, initialLen, "must not push a synthetic user message")
        const toolMsg1 = ctxReq1.messages.find((m) => m.id === "msg_tr_a4_tools")!
        const tr4 = toolMsg1.content.find((c: any) => c.id === "call_tr_4") as any
        const tr5 = toolMsg1.content.find((c: any) => c.id === "call_tr_5") as any
        assert.match(tr4.result.value, /DCP context opportunity \(prompt:/)
        assert.match(tr4.result.value, /#1 \[STALE · 3t idle\]/)
        assert.doesNotMatch(tr5.result.value, /DCP context opportunity/)

        // 2b. M3: Simulate server restart (fresh setupDcpServer loading persisted session file) -> execute.after must NOT re-fire on the same episode
        res.config!.prune.nudge.enabled = true
        res.config!.delegatedCompress.nudge.enabled = true
        let restartedAfterHook: ((event: any) => Promise<void>) | undefined
        const restartedServer = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                tool: {
                    list: async () => [],
                    hook: async (name: string, fn: any) => {
                        if (name === "execute.after") restartedAfterHook = fn
                        return { dispose: async () => {} }
                    },
                    transform: async () => ({ dispose: async () => {} }),
                },
                session: {
                    hook: async () => ({ dispose: async () => {} }),
                    get: async (opts: any) => ({
                        id: opts.sessionID,
                        parentID: null,
                        permission: [],
                    }),
                    context: async () => sessionMessages,
                    todo: async () => [],
                    prompt: async () => ({ messageID: "msg_p" }),
                    synthetic: async () => ({ messageID: "msg_s" }),
                    generate: async () => ({ text: "" }),
                    abort: async () => {},
                },
            }),
            {
                configOverride: {
                    turnProtection: { enabled: false, turns: 0 },
                    prune: res.config!.prune as any,
                    delegatedCompress: res.config!.delegatedCompress as any,
                },
                hostPermissionsOverride: {
                    global: { dcp_prune: "ask", dcp_compress: "ask" },
                    agents: {},
                },
            },
        )
        const postRestartEvent = {
            sessionID: "ses_tool_result_nudge",
            id: "call_tr_5",
            tool: "grep",
            status: "completed",
            input: { filePath: "src/ui.tsx", pattern: "padding" },
            result: {
                output: "padding match",
                content: [{ type: "text", text: "padding match" }],
            },
        }
        await restartedAfterHook!(postRestartEvent)
        assert.equal(
            postRestartEvent.result.output,
            "padding match",
            "restarted server must preserve episode baseline/notifiedReportKey and not re-fire",
        )
        await restartedServer.cleanup()

        // 3. When call_tr_4 is pruned, the reminder disappears with that tool output
        const state = res.store!.get("ses_tool_result_nudge")!
        state.prune.tools.set("call_tr_4", 100)
        const ctxReqPruned = buildContextInput(true)
        await contextHook!(ctxReqPruned)
        const toolMsgPruned = ctxReqPruned.messages.find((m) => m.id === "msg_tr_a4_tools")!
        const tr4Pruned = toolMsgPruned.content.find((c: any) => c.id === "call_tr_4") as any
        assert.doesNotMatch(tr4Pruned.result.value, /DCP context opportunity/)
        assert.doesNotMatch(tr4Pruned.result.value, /DCP delegated-compress opportunity/)

        await res.cleanup()
    })

    it("keeps subagent synthetic metadata from poisoning parent identity or execute.after permissions", async () => {
        const parentModel = { providerID: "github-copilot", id: "gpt-5.5" }
        const sessionMessages: any[] = [
            {
                id: "msg_parent_user",
                type: "user",
                time: { created: 100 },
                text: "Inspect the large file.",
            },
            {
                id: "msg_subagent_completion",
                type: "synthetic",
                time: { created: 105 },
                text: '<subagent name="lite-worker">completed child work</subagent>',
                metadata: {
                    agent: "lite-worker",
                    model: { providerID: "github-copilot", id: "gpt-5-mini" },
                },
            },
            {
                id: "msg_parent_assistant",
                type: "assistant",
                time: { created: 110, completed: 120 },
                agent: "build_oc_peers",
                model: parentModel,
                tokens: {
                    input: 220000,
                    output: 120,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                },
                content: [
                    {
                        type: "tool",
                        id: "call_parent_read",
                        name: "read",
                        state: {
                            status: "completed",
                            input: { filePath: "/repo/large.ts" },
                            output: "large stale file output line\n".repeat(500),
                            time: { created: 111, completed: 115 },
                        },
                    },
                ],
            },
            {
                id: "msg_followup_user",
                type: "user",
                time: { created: 200 },
                text: "Continue with the next step.",
            },
            {
                id: "msg_followup_assistant",
                type: "assistant",
                time: { created: 210, completed: 220 },
                agent: "build_oc_peers",
                model: parentModel,
                tokens: {
                    input: 220000,
                    output: 120,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                },
                content: [{ type: "text", text: "Continuing the parent task." }],
            },
            {
                id: "msg_dcp_ignored_notice",
                type: "synthetic",
                time: { created: 130 },
                text: "DCP status notice",
                metadata: {
                    dcpIgnored: true,
                    agent: "reviewer",
                    model: parentModel,
                },
            },
        ]
        const runtime = createV2AdapterRuntime()
        const converted = convertV2MessagesToWithParts("ses_subagent_poison", sessionMessages, runtime)
        const child = converted.find((message) => message.info.id === "msg_subagent_completion")!
        assert.equal(child.info.agent, "build_oc_peers")
        assert.deepEqual((child.info as any).model, {
            providerID: "github-copilot",
            modelID: "gpt-5.5",
        })
        const ignoredNotice = converted.find((message) => message.info.id === "msg_dcp_ignored_notice")!
        assert.equal(ignoredNotice.info.agent, "reviewer")
        assert.equal((ignoredNotice.parts[0] as any).ignored, true)

        const oldModel = { providerID: "github-copilot", id: "gpt-5.5" }
        const newModel = { providerID: "anthropic", id: "claude-sonnet-4.5", variant: "new-variant" }
        const switched = convertV2MessagesToWithParts(
            "ses_switch_then_subagent",
            [
                {
                    id: "msg_switch_assistant",
                    type: "assistant",
                    time: { created: 1 },
                    agent: "build",
                    model: oldModel,
                    content: [{ type: "text", text: "Parent response." }],
                },
                { id: "switch_agent", type: "agent-switched", agent: "plan" },
                { id: "switch_model", type: "model-switched", model: newModel },
                {
                    id: "msg_switch_subagent",
                    type: "synthetic",
                    text: '<subagent name="lite-worker">done</subagent>',
                    metadata: {
                        agent: "lite-worker",
                        model: { providerID: "github-copilot", id: "gpt-5-mini" },
                    },
                },
            ],
            createV2AdapterRuntime(),
        )
        assert.equal(resolveSessionAgent(switched), "plan")
        assert.deepEqual(
            (({ providerId, modelId, agent, variant }) => ({ providerId, modelId, agent, variant }))(
                getCurrentParams({} as any, switched, { debug() {} } as any),
            ),
            {
                providerId: "anthropic",
                modelId: "claude-sonnet-4.5",
                agent: "plan",
                variant: "new-variant",
            },
        )

        const trailingSwitches = convertV2MessagesToWithParts(
            "ses_trailing_switches",
            [
                {
                    id: "msg_trailing_assistant",
                    type: "assistant",
                    time: { created: 1 },
                    agent: "build",
                    model: oldModel,
                    content: [{ type: "text", text: "Parent response." }],
                },
                { id: "trailing_agent", type: "agent-switched", agent: "plan" },
                { id: "trailing_model", type: "model-switched", model: newModel },
            ],
            createV2AdapterRuntime(),
        )
        assert.equal(resolveSessionAgent(trailingSwitches), "plan")
        assert.equal(
            getCurrentParams({} as any, trailingSwitches, { debug() {} } as any).modelId,
            "claude-sonnet-4.5",
        )

        const peerOnly = convertV2MessagesToWithParts(
            "ses_peer_only",
            [
                { id: "peer_agent_switch", type: "agent-switched", agent: "plan" },
                {
                    id: "peer_sender_message",
                    type: "user",
                    text: "[Dedicated pair B]\nhello",
                    metadata: {
                        agent: "build",
                        model: { providerID: "openai", id: "sender-model" },
                    },
                },
            ],
            createV2AdapterRuntime(),
        )
        assert.equal(resolveSessionAgent(peerOnly), "plan")
        assert.deepEqual((peerOnly[0]!.info as any).v2SessionModel, {
            providerID: "github-copilot",
            modelID: "claude-sonnet-4",
        })
        assert.equal(
            getCurrentParams({} as any, peerOnly, { debug() {} } as any).modelId,
            "claude-sonnet-4",
        )

        const peerLlm = convertV2MessagesToWithParts(
            "ses_peer_llm_only",
            [
                {
                    id: "peer_llm_sender",
                    role: "user",
                    content: [{ type: "text", text: "[Dedicated pair B]\nhello" }],
                    metadata: {
                        agent: "build",
                        model: { providerID: "openai", id: "sender-model" },
                        variant: "sender-variant",
                        senderAgent: "build",
                    },
                },
            ],
            createV2AdapterRuntime(),
        )
        assert.equal(peerLlm[0]!.info.agent, "build")
        assert.deepEqual((peerLlm[0]!.info as any).model, {
            providerID: "github-copilot",
            modelID: "claude-sonnet-4",
        })
        assert.equal((peerLlm[0]!.info as any).variant, undefined)

        const llmConverted = convertV2MessagesToWithParts(
            "ses_llm_subagent_poison",
            [
                {
                    id: "msg_llm_subagent",
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: '<subagent name="lite-worker">completed child work</subagent>',
                            synthetic: true,
                        },
                    ],
                    metadata: {
                        agent: "lite-worker",
                        model: { providerID: "github-copilot", id: "gpt-5-mini" },
                        variant: "child-variant",
                    },
                },
                {
                    id: "msg_llm_parent",
                    role: "assistant",
                    agent: "build_oc_peers",
                    model: parentModel,
                    content: [{ type: "text", text: "Parent response." }],
                },
            ],
            createV2AdapterRuntime(),
            { variant: "parent-variant" },
        )
        assert.equal(llmConverted[0]!.info.agent, "build_oc_peers")
        assert.deepEqual((llmConverted[0]!.info as any).model, {
            providerID: "github-copilot",
            modelID: "gpt-5.5",
        })
        assert.equal((llmConverted[0]!.info as any).variant, "parent-variant")

        const genuineUser = convertV2MessagesToWithParts(
            "ses_genuine_user_switch",
            [
                {
                    id: "msg_genuine_assistant",
                    type: "assistant",
                    time: { created: 1 },
                    agent: "build",
                    model: oldModel,
                    content: [{ type: "text", text: "Parent response." }],
                },
                {
                    id: "msg_genuine_user",
                    type: "user",
                    time: { created: 2 },
                    text: "Continue in plan mode.",
                    metadata: { agent: "plan", model: newModel },
                },
            ],
            createV2AdapterRuntime(),
        )
        assert.equal(resolveSessionAgent(genuineUser), "plan")
        assert.deepEqual(
            (({ providerId, modelId }) => ({ providerId, modelId }))(
                getCurrentParams({} as any, genuineUser, { debug() {} } as any),
            ),
            { providerId: "anthropic", modelId: "claude-sonnet-4.5" },
        )

        const compactionTail = convertV2MessagesToWithParts(
            "ses_switch_compaction_tail",
            [
                {
                    id: "msg_compaction_assistant",
                    type: "assistant",
                    time: { created: 1 },
                    agent: "build",
                    model: oldModel,
                    content: [{ type: "text", text: "Parent response." }],
                },
                { id: "msg_compaction_agent_switch", type: "agent-switched", agent: "plan" },
                { id: "msg_compaction_model_switch", type: "model-switched", model: newModel },
                {
                    id: "msg_compaction_summary",
                    type: "compaction",
                    status: "completed",
                    time: { created: 3, completed: 4 },
                    summary: "Compacted session.",
                },
            ],
            createV2AdapterRuntime(),
        )
        assert.equal(resolveSessionAgent(compactionTail), "plan")
        assert.deepEqual(
            (({ providerId, modelId }) => ({ providerId, modelId }))(
                getCurrentParams({} as any, compactionTail, { debug() {} } as any),
            ),
            { providerId: "anthropic", modelId: "claude-sonnet-4.5" },
        )

        const compat = createV2CompatClient(
            {
                location: { directory: tmpDir },
                session: {
                    get: async () => ({
                        id: "ses_compat_recipient",
                        agent: "plan",
                        model: { providerID: "host", id: "target" },
                    }),
                    context: async () => [
                        {
                            id: "msg_compat_peer",
                            type: "user",
                            text: "[Dedicated pair p1]\nhello",
                            metadata: {
                                agent: "build",
                                model: { providerID: "openai", id: "sender-model" },
                            },
                        },
                    ],
                    synthetic: async () => ({}),
                    generate: async () => ({ text: "" }),
                },
            } as any,
            createV2AdapterRuntime(),
        )
        const compatPeer = (await compat.session.messages({
            path: { id: "ses_compat_recipient" },
        })).data
        assert.equal(resolveSessionAgent(compatPeer), "plan")
        assert.deepEqual(
            (({ providerId, modelId }) => ({ providerId, modelId }))(
                getCurrentParams({} as any, compatPeer, { debug() {} } as any),
            ),
            { providerId: "host", modelId: "target" },
        )

        for (const [id, text] of [
            ["llm_quoted_subagent", '<subagent name="x"> why?'],
            ["llm_quoted_peer", "[Peer message · pair p1 · from a · deadline 5m]\nwhy?"],
        ]) {
            const loweredHuman = convertV2MessagesToWithParts(
                id,
                [
                    {
                        id: `${id}_assistant`,
                        role: "assistant",
                        agent: "build",
                        model: oldModel,
                        content: [{ type: "text", text: "Parent response." }],
                    },
                    {
                        id,
                        role: "user",
                        content: [{ type: "text", text }],
                        metadata: { agent: "plan" },
                    },
                ],
                createV2AdapterRuntime(),
            )
            assert.equal(resolveSessionAgent(loweredHuman), "plan")
        }

        const loweredSubagent = convertV2MessagesToWithParts(
            "ses_lowered_subagent",
            [
                {
                    id: "msg_lowered_parent",
                    role: "assistant",
                    agent: "build",
                    model: oldModel,
                    content: [{ type: "text", text: "Parent response." }],
                },
                {
                    id: "msg_lowered_human",
                    role: "user",
                    content: [{ type: "text", text: "Continue in plan mode." }],
                    metadata: { agent: "plan", model: newModel },
                },
                {
                    id: "msg_lowered_child",
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: '<subagent name="lite-worker">completed</subagent>',
                            synthetic: true,
                        },
                    ],
                    metadata: {
                        sessionID: "ses_child",
                        agent: "lite-worker",
                        state: "completed",
                    },
                },
            ],
            createV2AdapterRuntime(),
        )
        const loweredChild = loweredSubagent.find((message) => message.info.id === "msg_lowered_child")!
        assert.equal((loweredChild.parts[0] as any).synthetic, true)
        assert.equal(resolveSessionAgent(loweredSubagent), "plan")
        assert.deepEqual(
            (({ providerId, modelId }) => ({ providerId, modelId }))(
                getCurrentParams({} as any, loweredSubagent, { debug() {} } as any),
            ),
            { providerId: "anthropic", modelId: "claude-sonnet-4.5" },
        )

        let executeAfter: ((event: any) => Promise<void>) | undefined
        const server = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                tool: {
                    list: async () => [],
                    hook: async (name: string, fn: any) => {
                        if (name === "execute.after") executeAfter = fn
                        return { dispose: async () => {} }
                    },
                    transform: async () => ({ dispose: async () => {} }),
                },
                session: {
                    hook: async () => ({ dispose: async () => {} }),
                    get: async (opts: any) => ({
                        id: opts.sessionID,
                        parentID: null,
                        permission: [],
                    }),
                    context: async () => sessionMessages,
                },
            }),
            {
                configOverride: {
                    turnProtection: { enabled: false, turns: 0 },
                    prune: {
                        enabled: true,
                        permission: "allow",
                        showPrune: true,
                        protectedTools: [],
                        nudge: {
                            enabled: true,
                            contextThreshold: 10,
                            minSavingsRatio: 0,
                            growthTokens: 0,
                            olderThan: 1,
                            tools: ["*"],
                        },
                    } as any,
                },
                hostPermissionsOverride: {
                    global: {},
                    agents: {
                        build_oc_peers: { dcp_prune: "allow", dcp_compress: "allow" },
                        plan: { dcp_prune: "deny", dcp_compress: "deny" },
                        "lite-worker": { "*": "deny" },
                        reviewer: { "*": "deny" },
                    },
                } as any,
            },
        )
        assert.ok(executeAfter)
        const originalOutput = "large stale file output\n".repeat(500)
        const deniedEvent = {
            agent: "plan",
            sessionID: "ses_subagent_poison",
            id: "call_parent_read",
            tool: "read",
            status: "completed",
            input: { filePath: "/repo/large.ts" },
            result: { output: originalOutput },
        }
        await executeAfter!(deniedEvent)
        assert.doesNotMatch(deniedEvent.result.output, /DCP context opportunity/)
        const event = {
            agent: "build_oc_peers",
            sessionID: "ses_subagent_poison",
            id: "call_parent_read",
            tool: "read",
            status: "completed",
            input: { filePath: "/repo/large.ts" },
            result: { output: originalOutput },
        }
        await executeAfter!(event)
        assert.match(event.result.output, /DCP context opportunity/)
        assert.match(event.result.output, /Autonomous execution is allowed/)
        await server.cleanup()
    })

    it("registers dcp_recall with codemode:false when prune or compress is enabled, omits when both disabled/denied, and keeps dcp_recall visible to subagents", async () => {
        const addedTools: any[] = []
        let contextHookFn: ((input: any) => Promise<void>) | undefined
        let isSubAgentSession = false

        const res = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                tool: {
                    list: async () => [],
                    hook: async () => ({ dispose: async () => {} }),
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(tool: any) {
                                addedTools.push(tool)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => addedTools,
                        })
                        return { dispose: async () => {} }
                    },
                },
                session: {
                    hook: async (hookName: string, fn: any) => {
                        if (hookName === "context") {
                            contextHookFn = fn
                        }
                        return { dispose: async () => {} }
                    },
                    get: async (arg: any) => ({
                        id: typeof arg === "string" ? arg : (arg?.id ?? "ses_recall_1"),
                        ...(isSubAgentSession ? { parentID: "ses_parent_root" } : {}),
                        permission: [],
                    }),
                    context: async () => [
                        {
                            type: "user",
                            id: "u1",
                            time: { created: 1000 },
                            text: "check logs",
                        },
                    ],
                },
            }),
            {
                configOverride: {
                    prune: {
                        enabled: true,
                        permission: "allow",
                        protectedSkills: [],
                        nudge: {
                            enabled: true,
                            contextThreshold: 200000,
                            minSavingsRatio: 0.2,
                            growthTokens: 50000,
                            olderThan: 1,
                            tools: ["*"],
                        },
                    },
                    delegatedCompress: {
                        enabled: false,
                        permission: "deny",
                        llmTopics: false,
                        showCompression: false,
                        summaryBudget: 0,
                        concurrency: 1,
                        protectRecentTurns: 2,
                        maxRangeTokens: 60000,
                        nudge: {
                            enabled: false,
                            contextThreshold: 200000,
                            staleTurns: 6,
                            minStaleTokens: 10000,
                            growthTokens: 30000,
                        },
                    },
                },
            },
        )

        const recallTool = addedTools.find((t) => t.name === "dcp_recall")
        assert.ok(recallTool, "expected dcp_recall to be registered when prune is enabled")
        assert.deepEqual(recallTool.options, { codemode: false })

        // Subagent context hook hides dcp_compress & dcp_opportunity while keeping dcp_prune & dcp_recall
        assert.ok(contextHookFn)
        isSubAgentSession = true
        const subagentTools: Record<string, any> = {
            dcp_compress: { description: "compress" },
            dcp_opportunity: { description: "opportunity" },
            dcp_prune: { description: "prune" },
            dcp_recall: { description: "recall" },
            read: { description: "read" },
        }
        await contextHookFn({
            sessionID: "ses_recall_sub_1",
            agent: { name: "runner", permission: [] },
            system: [],
            messages: [
                {
                    type: "user",
                    id: "u_sub_1",
                    time: { created: 1000 },
                    text: "subagent task",
                },
            ],
            tools: subagentTools,
            skills: [],
        })
        assert.equal("dcp_compress" in subagentTools, false)
        assert.equal("dcp_opportunity" in subagentTools, false)
        assert.equal("dcp_prune" in subagentTools, true)
        assert.equal("dcp_recall" in subagentTools, true)

        await res.cleanup()

        // Omitted when both prune and delegatedCompress are disabled/denied
        const disabledTools: any[] = []
        const disabledRes = await setupDcpServer(
            makeMockServerContext(tmpDir, {
                tool: {
                    list: async () => [],
                    hook: async () => ({ dispose: async () => {} }),
                    transform: async (cb: (editor: any) => void) => {
                        cb({
                            add(tool: any) {
                                disabledTools.push(tool)
                            },
                            get: () => undefined,
                            replace: () => {},
                            remove: () => {},
                            list: () => disabledTools,
                        })
                        return { dispose: async () => {} }
                    },
                },
            }),
            {
                configOverride: {
                    prune: {
                        enabled: false,
                        permission: "deny",
                        protectedSkills: [],
                        nudge: {
                            enabled: false,
                            contextThreshold: 200000,
                            minSavingsRatio: 0.2,
                            growthTokens: 50000,
                            olderThan: 1,
                            tools: ["*"],
                        },
                    },
                    delegatedCompress: {
                        enabled: false,
                        permission: "deny",
                        llmTopics: false,
                        showCompression: false,
                        summaryBudget: 0,
                        concurrency: 1,
                        protectRecentTurns: 2,
                        maxRangeTokens: 60000,
                        nudge: {
                            enabled: false,
                            contextThreshold: 200000,
                            staleTurns: 6,
                            minStaleTokens: 10000,
                            growthTokens: 30000,
                        },
                    },
                },
            },
        )
        assert.equal(disabledTools.some((t) => t.name === "dcp_recall"), false)
        await disabledRes.cleanup()
    })

    it("filterContextToolsAndSkillsInPlugin filters dcp_recall on explicit deny or dual deny while keeping it for prune-only subagents", () => {
        const makeTools = () => ({
            dcp_prune: { description: "Prune", input: {} },
            dcp_compress: { description: "Compress", input: {} },
            dcp_opportunity: { description: "Opportunity", input: {} },
            dcp_recall: { description: "Recall", input: {} },
            read: { description: "Read", input: {} },
        })

        // Subagent with dcp_prune allow + dcp_compress/dcp_opportunity deny keeps dcp_recall
        const subagentContext = { agent: "runner", tools: makeTools() }
        filterContextToolsAndSkillsInPlugin(subagentContext, {
            global: {},
            agents: {
                runner: {
                    dcp_prune: "allow" as const,
                    dcp_compress: "deny" as const,
                    dcp_opportunity: "deny" as const,
                },
            },
            mcpServers: [],
            instructions: [],
            agentPrompts: {},
            seenToolDefinitions: new Map(),
        })
        assert.equal("dcp_recall" in subagentContext.tools, true)
        assert.equal("dcp_prune" in subagentContext.tools, true)
        assert.equal("dcp_compress" in subagentContext.tools, false)
        assert.equal("dcp_opportunity" in subagentContext.tools, false)

        // Explicit dcp_recall: deny removes dcp_recall even when dcp_prune is allowed
        const explicitDenyContext = { agent: "runner", tools: makeTools() }
        filterContextToolsAndSkillsInPlugin(explicitDenyContext, {
            global: { dcp_recall: "deny" as const },
            agents: { runner: { dcp_prune: "allow" as const } },
            mcpServers: [],
            instructions: [],
            agentPrompts: {},
            seenToolDefinitions: new Map(),
        })
        assert.equal("dcp_recall" in explicitDenyContext.tools, false)
        assert.equal("dcp_prune" in explicitDenyContext.tools, true)

        // Dual deny of dcp_prune + dcp_compress removes dcp_recall
        const dualDenyContext = { agent: "build", tools: makeTools() }
        filterContextToolsAndSkillsInPlugin(dualDenyContext, {
            global: {},
            agents: { build: { dcp_prune: "deny" as const, dcp_compress: "deny" as const } },
            mcpServers: [],
            instructions: [],
            agentPrompts: {},
            seenToolDefinitions: new Map(),
        })
        assert.equal("dcp_recall" in dualDenyContext.tools, false)
        assert.deepEqual(Object.keys(dualDenyContext.tools), ["read"])
    })
})
