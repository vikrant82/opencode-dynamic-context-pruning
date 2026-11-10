import assert from "node:assert/strict"
import test from "node:test"
import {
    hasExplicitToolPermission,
    isSkillDisabledByPermissions,
    isToolDisabledByPermissions,
    resolveDelegatedCompressHostPermission,
    resolvePruneHostPermission,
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
