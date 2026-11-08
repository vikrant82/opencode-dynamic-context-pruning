import assert from "node:assert/strict"
import test from "node:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdirSync, writeFileSync } from "node:fs"
import { register } from "node:module"

// Must run before importing ../index: lib/config.ts resolves XDG config paths
// and lib/state/persistence.ts resolves XDG data paths at module load.
const testDataHome = join(tmpdir(), `opencode-dcp-cmdreg-data-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-cmdreg-config-${process.pid}`)
process.env.XDG_DATA_HOME = testDataHome
process.env.XDG_CONFIG_HOME = testConfigHome
delete process.env.OPENCODE_CONFIG_DIR
delete process.env.OPENCODE_SERVER_PASSWORD

const globalConfigDir = join(testConfigHome, "opencode")
mkdirSync(globalConfigDir, { recursive: true })
mkdirSync(testDataHome, { recursive: true })

const writeDcpConfig = (data: Record<string, unknown>): void => {
    writeFileSync(join(globalConfigDir, "dcp.jsonc"), JSON.stringify(data), "utf-8")
}

// lib/config.ts imports jsonc-parser's ESM build, which Node/tsx loads as CJS
// (the package has no "type": "module"), dropping the named exports. The tsup
// bundle sidesteps this via noExternal; for direct tsx runs, force those files
// back to real ESM with a load hook.
register(
    `data:text/javascript,${encodeURIComponent(`
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
export async function load(url, context, next) {
    if (url.includes("/node_modules/jsonc-parser/lib/esm/") && url.endsWith(".js")) {
        const source = await readFile(fileURLToPath(url), "utf-8")
        return { format: "module", source, shortCircuit: true }
    }
const result = await next(url, context)
// lib/compress/index.ts re-exports the type-only ToolContext interface.
// esbuild cannot know it is a type, so the transformed module still
// imports and re-exports it, which fails ESM linking at runtime. Strip
// the type-only import and drop ToolContext from the combined export list.
if (typeof result.source === "string" && url.includes("/lib/compress/index.ts")) {
let source = result.source.replace(
/import\s*\{\s*ToolContext\s*\}\s*from\s*["'][^"']+["'];?/,
"",
)
source = source.replace(/export\s*\{([^}]*)\}/, (match, names) => {
const kept = names.split(",").filter((name) => name.trim() !== "ToolContext")
return "export{" + kept.join(",") + "}"
})
return { ...result, source, shortCircuit: true }
}
return result
}
`)}`,
)

// tsup injects __DCP_VERSION__ at build time; provide it for direct tsx runs.
;(globalThis as any).__DCP_VERSION__ = "0.0.0-test"

// autoUpdate: false keeps startAutoUpdate from hitting the npm registry.
writeDcpConfig({ autoUpdate: false })
const { default: plugin } = await import("../index")

const workdir = join(testDataHome, "workdir")
mkdirSync(workdir, { recursive: true })

function createPluginInput(): any {
    return {
        client: { tui: { showToast: () => {} } },
        project: {},
        directory: workdir,
        worktree: workdir,
        serverUrl: new URL("http://localhost:0"),
        $: undefined,
    }
}

test("config hook registers both dcp and dcp-compress commands", async () => {
    writeDcpConfig({ autoUpdate: false })
    const hooks: any = await plugin(createPluginInput())
    assert.equal(typeof hooks.config, "function", "plugin must expose a config hook")

    const cfg: any = {}
    await hooks.config(cfg)

    assert.ok(cfg.command, "config hook must create the command map")
    assert.ok(cfg.command["dcp"], "dcp command must be registered")
    assert.ok(cfg.command["dcp-compress"], "dcp-compress command must be registered")
    assert.equal(typeof cfg.command["dcp"].description, "string")
    assert.equal(typeof cfg.command["dcp-compress"].description, "string")
    assert.equal(cfg.command["dcp-compress"].model, undefined)
})

test("config hook wires compress.model to dcp-compress command unless host command config already sets model", async () => {
    writeDcpConfig({
        autoUpdate: false,
        compress: { model: "github-copilot/gpt-5.6-luna" },
    })
    const hooks: any = await plugin(createPluginInput())

    const cfg: any = {}
    await hooks.config(cfg)
    assert.equal(cfg.command["dcp-compress"].model, "github-copilot/gpt-5.6-luna")

    const hostOverrideCfg: any = {
        command: {
            "dcp-compress": {
                model: "anthropic/claude-haiku-4-5",
            },
        },
    }
    await hooks.config(hostOverrideCfg)
    assert.equal(hostOverrideCfg.command["dcp-compress"].model, "anthropic/claude-haiku-4-5")
})

test("manual mode keeps compress, enabled dcp_prune, and dcp-compress available", async () => {
    writeDcpConfig({
        autoUpdate: false,
        manualMode: { enabled: true },
        compress: { permission: "ask" },
        prune: { enabled: true, permission: "ask" },
    })
    const hooks: any = await plugin(createPluginInput())

    assert.equal(typeof hooks.tool.compress.execute, "function")
    assert.equal(typeof hooks.tool.dcp_prune.execute, "function")

    const cfg: any = {}
    await hooks.config(cfg)
    assert.equal(typeof cfg.command?.["dcp-compress"]?.description, "string")
})

test("agent pruning is opt-in and stays primary-only even when other DCP support allows subagents", async () => {
    writeDcpConfig({ autoUpdate: false })
    const defaults: any = await plugin(createPluginInput())
    assert.equal(defaults.tool.dcp_prune, undefined)
    writeDcpConfig({
        autoUpdate: false,
        prune: { enabled: true, nudge: { growthTokens: 42 } },
        experimental: { allowSubAgents: true },
    })
    const hooks: any = await plugin(createPluginInput())
    assert.equal(typeof hooks.tool.dcp_prune.execute, "function")
    const cfg: any = {}
    await hooks.config(cfg)
    assert.equal(cfg.permission.dcp_prune, "ask")
    assert.deepEqual(cfg.experimental.primary_tools, ["dcp_prune"])
})

test("agent pruning preserves explicit host deny", async () => {
    writeDcpConfig({ autoUpdate: false, prune: { enabled: true } })
    const hooks: any = await plugin(createPluginInput())
    const cfg: any = { permission: { dcp_prune: "deny" } }
    await hooks.config(cfg)
    assert.equal(cfg.permission.dcp_prune, "deny")
    await assert.rejects(
        hooks.tool.dcp_prune.execute({ args: "" }, { sessionID: "unavailable" }),
        /disabled/,
    )
})

test("config hook skips command registration when commands are disabled", async () => {
    writeDcpConfig({ autoUpdate: false, commands: { enabled: false } })
    const hooks: any = await plugin(createPluginInput())

    const cfg: any = {}
    await hooks.config(cfg)

    assert.equal(cfg.command?.["dcp"], undefined)
    assert.equal(cfg.command?.["dcp-compress"], undefined)
})

test("explicit partial prune permission maps receive ask fallback while retaining denies", async () => {
    writeDcpConfig({ autoUpdate: false, prune: { enabled: true } })
    const hooks: any = await plugin(createPluginInput())
    const cfg: any = { permission: { dcp_prune: { "batch:never": "deny" } } }
    await hooks.config(cfg)
    assert.deepEqual(cfg.permission.dcp_prune, { "*": "ask", "batch:never": "deny" })
    const { resolvePruneHostPermission } = await import("../lib/host-permissions")
    assert.equal(
        resolvePruneHostPermission({ global: cfg.permission, agents: {} }, "build", "batch:fresh"),
        "ask",
    )
    assert.equal(
        resolvePruneHostPermission({ global: cfg.permission, agents: {} }, "build", "batch:never"),
        "deny",
    )
})

test("existing catchall ordering and explicit host allows are preserved and resolved", async () => {
    writeDcpConfig({ autoUpdate: false, prune: { enabled: true } })
    const hooks: any = await plugin(createPluginInput())
    const cfg: any = { permission: { dcp_prune: { "batch:*": "deny", "*": "allow" } } }
    await hooks.config(cfg)
    assert.deepEqual(Object.keys(cfg.permission.dcp_prune), ["batch:*", "*"])
    const { resolvePruneHostPermission } = await import("../lib/host-permissions")
    assert.equal(
        resolvePruneHostPermission({ global: cfg.permission, agents: {} }, "build", "batch:fresh"),
        "allow",
    )
})

test("config hook with prune.permission allow preserves global string and wildcard rules without overwriting", async () => {
    writeDcpConfig({ autoUpdate: false, prune: { enabled: true, permission: "allow" } })
    const { resolvePruneHostPermission } = await import("../lib/host-permissions")

    // Unset global permission receives fallback dcp_prune: "allow"
    const hooksUnset: any = await plugin(createPluginInput())
    const cfgUnset: any = {}
    await hooksUnset.config(cfgUnset)
    assert.equal(cfgUnset.permission.dcp_prune, "allow")
    assert.equal(
        resolvePruneHostPermission({ global: cfgUnset.permission, agents: {} }, "build", "batch:1"),
        "allow",
    )

    // Global string permission "ask" / "deny" / "allow" is preserved (not overwritten by dcp_prune: "allow")
    for (const globalRule of ["ask", "deny", "allow"] as const) {
        const hooksStr: any = await plugin(createPluginInput())
        const cfgStr: any = { permission: globalRule }
        await hooksStr.config(cfgStr)
        assert.equal(cfgStr.permission.dcp_prune, undefined)
        assert.equal(
            resolvePruneHostPermission({ global: cfgStr.permission, agents: {} }, "build", "batch:1"),
            globalRule,
        )
    }

    // Wildcard dcp_*: "ask" / "deny" and *: "ask" / "deny" are preserved
    for (const [pattern, rule] of [
        ["dcp_*", "ask"],
        ["dcp_*", "deny"],
        ["*", "ask"],
        ["*", "deny"],
    ] as const) {
        const hooksWild: any = await plugin(createPluginInput())
        const cfgWild: any = {
            permission: { [pattern]: rule },
            agent: { build: { permission: { dcp_prune: "allow" } } },
        }
        await hooksWild.config(cfgWild)
        assert.equal(cfgWild.permission.dcp_prune, undefined)
        assert.equal(
            resolvePruneHostPermission({ global: cfgWild.permission, agents: {} }, "other", "batch:1"),
            rule,
        )
        // Agent override still wins over global wildcard
        assert.equal(
            resolvePruneHostPermission(
                { global: cfgWild.permission, agents: { build: cfgWild.agent.build.permission } },
                "build",
                "batch:1",
            ),
            "allow",
        )
        // Session rules still win over global wildcard
        assert.equal(
            resolvePruneHostPermission(
                { global: cfgWild.permission, agents: {} },
                "other",
                "batch:1",
                [{ permission: "dcp_prune", pattern: "*", action: "allow" }],
            ),
            "allow",
        )
        assert.equal(
            resolvePruneHostPermission(
                { global: cfgWild.permission, agents: {} },
                "other",
                "batch:1",
                [{ permission: "dcp_prune", pattern: "*", action: "deny" }],
            ),
            "deny",
        )
    }

    // Partial dcp_prune map under global wildcard *: "ask" inherits "ask" for "*" instead of "allow"
    const hooksPartial: any = await plugin(createPluginInput())
    const cfgPartial: any = {
        permission: { "*": "ask", dcp_prune: { "batch:never": "deny" } },
    }
    await hooksPartial.config(cfgPartial)
    assert.deepEqual(cfgPartial.permission.dcp_prune, { "*": "ask", "batch:never": "deny" })
    assert.equal(
        resolvePruneHostPermission({ global: cfgPartial.permission, agents: {} }, "build", "batch:ok"),
        "ask",
    )
})

test("partial permission registration asks through the public tool boundary", async () => {
    writeDcpConfig({ autoUpdate: false, prune: { enabled: true } })
    const input = createPluginInput()
    const id = `ses_partial_${process.pid}`
    const messages = [
        {
            info: { id: "u", sessionID: id, role: "user", time: { created: 1 } },
            parts: [{ type: "text", text: "start" }],
        },
        {
            info: { id: "a", sessionID: id, role: "assistant", time: { created: 2 } },
            parts: [
                { type: "step-start" },
                {
                    type: "tool",
                    id: "p",
                    callID: "c",
                    tool: "read",
                    state: {
                        status: "completed",
                        input: {},
                        output: "result ".repeat(100),
                        time: { start: 1, end: 2 },
                    },
                },
            ],
        },
        {
            info: { id: "u2", sessionID: id, role: "user", time: { created: 3 } },
            parts: [{ type: "text", text: "next" }],
        },
        {
            info: { id: "a2", sessionID: id, role: "assistant", time: { created: 4 } },
            parts: [{ type: "step-start" }],
        },
    ]
    input.client.session = {
        messages: async () => ({ data: structuredClone(messages) }),
        get: async () => ({ data: { id } }),
    }
    const hooks: any = await plugin(input)
    const cfg: any = { permission: { dcp_prune: { "batch:never": "deny" } } }
    await hooks.config(cfg)
    const { resolvePruneHostPermission } = await import("../lib/host-permissions")
    let approval: any
    await assert.rejects(
        hooks.tool.dcp_prune.execute(
            { args: "--tools read" },
            {
                sessionID: id,
                messageID: "a2",
                agent: "build",
                abort: new AbortController().signal,
                ask: async (request: any) => {
                    approval = request
                    assert.equal(
                        resolvePruneHostPermission(
                            { global: cfg.permission, agents: {} },
                            "build",
                            request.patterns[0],
                        ),
                        "ask",
                    )
                    throw Object.assign(new Error("declined"), { name: "PermissionRejectedError" })
                },
            },
        ),
        /declined/,
    )
    assert.equal(approval.permission, "dcp_prune")
    assert.deepEqual(approval.always, [])
})
