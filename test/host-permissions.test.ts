import assert from "node:assert/strict"
import test from "node:test"
import {
    hasExplicitToolPermission,
    isSkillDisabledByPermissions,
    isToolDisabledByPermissions,
    resolveDelegatedCompressHostPermission,
    resolvePruneHostPermission,
    type PermissionRule,
} from "../lib/host-permissions"

test("wildcard deny disables tool", () => {
    assert.equal(isToolDisabledByPermissions("dcp_compress", { global: { "*": "deny" }, agents: {} }), true)
})

test("later explicit tool allow overrides wildcard deny", () => {
    assert.equal(
        isToolDisabledByPermissions("dcp_compress", {
            global: {
                "*": "deny",
                dcp_compress: "allow",
            },
            agents: {},
        }),
        false,
    )
})

test("agent wildcard deny disables dcp_prune and dcp_compress even when global config allows it", () => {
    const snapshot = {
        global: { question: "allow" } as const,
        agents: {
            fast: { "*": "deny", question: "allow" } as const,
        },
    }
    assert.equal(resolvePruneHostPermission(snapshot, "fast"), "deny")
    assert.equal(resolveDelegatedCompressHostPermission(snapshot, "fast"), "deny")
})

test("agent explicit allow overrides global wildcard deny", () => {
    const snapshot = {
        global: { "*": "deny" } as const,
        agents: {
            build: { dcp_prune: "allow", dcp_compress: "allow" } as const,
        },
    }
    assert.equal(resolvePruneHostPermission(snapshot, "build"), "allow")
    assert.equal(resolveDelegatedCompressHostPermission(snapshot, "build"), "allow")
})

test("dcp_opportunity inherits prune/compress access unless explicitly configured", () => {
    const build = {
        global: {},
        agents: { build: { "*": "deny", dcp_prune: "allow" } },
    } as const
    const explore = {
        global: {},
        agents: { explore: { "*": "deny" } },
    } as const
    const explicitDeny = {
        global: { dcp_opportunity: "deny" },
        agents: { build: { "*": "deny", dcp_prune: "allow" } },
    } as const
    const bothDenied = {
        global: {},
        agents: {
            build: { dcp_prune: "deny", dcp_compress: "deny" },
        },
    } as const

    assert.equal(isToolDisabledByPermissions("dcp_opportunity", build, "build"), false)
    assert.equal(isToolDisabledByPermissions("dcp_opportunity", explore, "explore"), true)
    assert.equal(isToolDisabledByPermissions("dcp_opportunity", bothDenied, "build"), true)
    assert.equal(
        isToolDisabledByPermissions("dcp_opportunity", explicitDeny, "build"),
        true,
    )
})

test("permission wildcards follow opencode-style matching", () => {
    assert.equal(
        isToolDisabledByPermissions("dcp_compress", {
            global: { "dcp_c?mpress": "deny" },
            agents: {},
        }),
        true,
    )
    assert.equal(
        isSkillDisabledByPermissions("dcp-pruning", {
            global: { skill: { "dcp-*": "deny" } },
            agents: {},
        }),
        true,
    )
})

test("pattern-specific denies do not disable the whole tool", () => {
    assert.equal(
        isToolDisabledByPermissions("dcp_compress", {
            global: {
                dcp_compress: {
                    "/tmp/*": "deny",
                },
            },
            agents: {},
        }),
        false,
    )
})

test("permission resolution works without Array.findLast", () => {
    const originalFindLast = Array.prototype.findLast

    try {
        delete (Array.prototype as any).findLast

        assert.equal(
            isToolDisabledByPermissions("dcp_compress", {
                global: {
                    "*": "deny",
                    dcp_compress: "allow",
                },
                agents: {},
            }),
            false,
        )
    } finally {
        Array.prototype.findLast = originalFindLast
    }
})

test("explicit tool permissions are detected", () => {
    assert.equal(hasExplicitToolPermission({ dcp_compress: "ask" }, "dcp_compress"), true)
    assert.equal(hasExplicitToolPermission({ "*": "deny" }, "dcp_compress"), false)
})

test("ordered PermissionRule arrays resolve in sequence and retain explicit tool identity", () => {
    const rules: PermissionRule[] = [
        { permission: "dcp_prune", pattern: "*", action: "allow" },
        { permission: "*", pattern: "*", action: "deny" },
        { permission: "dcp_prune", pattern: "specific", action: "allow" },
    ]
    const snapshot = { global: [], agents: { build: rules } }

    assert.equal(resolvePruneHostPermission(snapshot, "build", "other"), "deny")
    assert.equal(resolvePruneHostPermission(snapshot, "build", "specific"), "allow")
    assert.equal(hasExplicitToolPermission(rules, "dcp_prune"), true)
    assert.equal(hasExplicitToolPermission(rules, "dcp_compress"), false)
})

test("explicit permission detection works without Object.hasOwn", () => {
    const originalHasOwn = Object.hasOwn

    try {
        delete (Object as any).hasOwn

        assert.equal(hasExplicitToolPermission({ dcp_compress: "ask" }, "dcp_compress"), true)
        assert.equal(hasExplicitToolPermission({ "*": "deny" }, "dcp_compress"), false)
    } finally {
        Object.hasOwn = originalHasOwn
    }
})

test("v2 session permission rules ({ action, resource, effect }) do not throw and resolve accurately", () => {
    const snapshot = {
        global: {},
        agents: {
            runner: [{ permission: "dcp_prune", pattern: "*", action: "allow" as const }],
        },
    }
    const unrelatedV2SessionRules = [
        { action: "browser", resource: "*", effect: "allow" },
        { action: "skill", resource: "browser", effect: "allow" },
    ] as unknown as PermissionRule[]

    assert.equal(
        resolvePruneHostPermission(snapshot, "runner", "batch:123", unrelatedV2SessionRules),
        "allow",
    )
    assert.equal(
        resolveDelegatedCompressHostPermission(
            snapshot,
            "runner",
            "compress:123",
            unrelatedV2SessionRules,
        ),
        undefined,
    )

    const denyV2SessionRules = [
        ...unrelatedV2SessionRules,
        { action: "dcp_prune", resource: "*", effect: "deny" },
    ] as unknown as PermissionRule[]

    assert.equal(
        resolvePruneHostPermission(snapshot, "runner", "batch:123", denyV2SessionRules),
        "deny",
    )
})
