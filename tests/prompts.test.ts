import assert from "node:assert/strict"
import test from "node:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Logger } from "../lib/logger"
import { renderSystemPrompt } from "../lib/prompts"
import { MANUAL_MODE_SYSTEM_EXTENSION } from "../lib/prompts/extensions/system"
import { PromptStore } from "../lib/prompts/store"
import { SYSTEM as SYSTEM_PROMPT } from "../lib/prompts/system"

function createPromptStoreFixture(overrideContent?: string, overrideFileName = "system.md") {
    const rootDir = mkdtempSync(join(tmpdir(), "opencode-dcp-prompts-"))
    const configHome = join(rootDir, "config")
    const workspaceDir = join(rootDir, "workspace")

    mkdirSync(configHome, { recursive: true })
    mkdirSync(workspaceDir, { recursive: true })

    const previousConfigHome = process.env.XDG_CONFIG_HOME
    const previousOpencodeConfigDir = process.env.OPENCODE_CONFIG_DIR

    process.env.XDG_CONFIG_HOME = configHome
    delete process.env.OPENCODE_CONFIG_DIR

    if (overrideContent !== undefined) {
        const overrideDir = join(configHome, "opencode", "dcp-prompts", "overrides")
        mkdirSync(overrideDir, { recursive: true })
        writeFileSync(join(overrideDir, overrideFileName), overrideContent, "utf-8")
    }

    const store = new PromptStore(new Logger(false), workspaceDir, true)

    return {
        store,
        cleanup() {
            if (previousConfigHome === undefined) {
                delete process.env.XDG_CONFIG_HOME
            } else {
                process.env.XDG_CONFIG_HOME = previousConfigHome
            }

            if (previousOpencodeConfigDir === undefined) {
                delete process.env.OPENCODE_CONFIG_DIR
            } else {
                process.env.OPENCODE_CONFIG_DIR = previousOpencodeConfigDir
            }

            rmSync(rootDir, { recursive: true, force: true })
        },
    }
}

test("system prompt overrides handle reminder tags safely", async (t) => {
    await t.test("plain-text mentions do not invalidate copied system prompt overrides", () => {
        const fixture = createPromptStoreFixture(
            `${SYSTEM_PROMPT.trim()}\n\nExtra override line.\n`,
        )

        try {
            const runtimeSystemPrompt = fixture.store.getRuntimePrompts().system

            assert.match(runtimeSystemPrompt, /Extra override line\./)
            assert.match(runtimeSystemPrompt, /environment-injected metadata/)
        } finally {
            fixture.cleanup()
        }
    })

    await t.test("fully wrapped overrides are normalized to a single runtime wrapper", () => {
        const fixture = createPromptStoreFixture(
            `<dcp-system-reminder>\nWrapped override body\n</dcp-system-reminder>\n`,
        )

        try {
            const runtimeSystemPrompt = fixture.store.getRuntimePrompts().system
            const openingTags = runtimeSystemPrompt.match(/<dcp-system-reminder\b[^>]*>/g) ?? []
            const closingTags = runtimeSystemPrompt.match(/<\/dcp-system-reminder>/g) ?? []

            assert.equal(openingTags.length, 1)
            assert.equal(closingTags.length, 1)
            assert.match(runtimeSystemPrompt, /Wrapped override body/)
        } finally {
            fixture.cleanup()
        }
    })

    await t.test("malformed boundary wrappers are rejected", () => {
        const baselineFixture = createPromptStoreFixture()
        const malformedFixture = createPromptStoreFixture(
            `<dcp-system-reminder>\nMalformed override body\n`,
        )

        try {
            const baselineSystemPrompt = baselineFixture.store.getRuntimePrompts().system
            const malformedSystemPrompt = malformedFixture.store.getRuntimePrompts().system

            assert.equal(malformedSystemPrompt, baselineSystemPrompt)
            assert.doesNotMatch(malformedSystemPrompt, /Malformed override body/)
        } finally {
            malformedFixture.cleanup()
            baselineFixture.cleanup()
        }
    })
})

test("prompt store exposes bundled message-mode compress prompt", () => {
    const fixture = createPromptStoreFixture()

    try {
        const runtimePrompts = fixture.store.getRuntimePrompts()

        assert.match(runtimePrompts.compressMessage, /selected individual messages/i)
        assert.match(
            runtimePrompts.compressMessage,
            /Only use raw message IDs of the form `mNNNN`\./,
        )
        assert.match(runtimePrompts.compressMessage, /priority="high"/)
        assert.match(runtimePrompts.compressMessage, /high-priority messages/i)
        assert.match(runtimePrompts.compressMessage, /BLOCKED/)
        assert.match(runtimePrompts.compressMessage, /cannot be compressed/i)
        assert.doesNotMatch(runtimePrompts.compressMessage, /THE FORMAT OF COMPRESS/)
    } finally {
        fixture.cleanup()
    }
})

test("compress-message overrides preserve plain-text metadata mentions", () => {
    const fixture = createPromptStoreFixture(
        [
            "Override body.",
            "",
            'Each message has an ID inside XML metadata tags like `<dcp-message-id priority="high">m0007</dcp-message-id>`.',
            "Messages marked as `<dcp-message-id>BLOCKED</dcp-message-id>` cannot be compressed.",
        ].join("\n"),
        "compress-message.md",
    )

    try {
        const runtimePrompts = fixture.store.getRuntimePrompts()

        assert.match(runtimePrompts.compressMessage, /Override body\./)
        assert.match(
            runtimePrompts.compressMessage,
            /<dcp-message-id priority="high">m0007<\/dcp-message-id>/,
        )
        assert.match(runtimePrompts.compressMessage, /<dcp-message-id>BLOCKED<\/dcp-message-id>/)
    } finally {
        fixture.cleanup()
    }
})

test("prompt store exposes bundled range-mode compress prompt", () => {
    const fixture = createPromptStoreFixture()

    try {
        const runtimePrompts = fixture.store.getRuntimePrompts()

        assert.match(runtimePrompts.compressRange, /Collapse a range in the conversation/i)
        assert.match(runtimePrompts.compressRange, /COMPRESSED BLOCK PLACEHOLDERS/)
        assert.match(runtimePrompts.compressRange, /BATCHING/)
        assert.match(runtimePrompts.compressRange, /content` array/)
    } finally {
        fixture.cleanup()
    }
})

const MANUAL_EXTENSION_MARKER = "autonomous calls are blocked"
const MANUAL_NO_PROACTIVE_HINT =
    "Do not proactively recommend compression, ask for compression approval, or suggest `/dcp-compress`."

test("manual mode system extension is non-empty", () => {
    assert.ok(MANUAL_MODE_SYSTEM_EXTENSION.trim().length > 0)
})

test("renderSystemPrompt appends the manual mode extension when manual is enabled", () => {
    const fixture = createPromptStoreFixture()

    try {
        const runtimePrompts = fixture.store.getRuntimePrompts()

        assert.ok(runtimePrompts.manualExtension.includes(MANUAL_EXTENSION_MARKER))
        const rendered = renderSystemPrompt(runtimePrompts, undefined, true)

        assert.match(rendered, /Manual compression mode is active\./)
        assert.ok(rendered.includes(MANUAL_EXTENSION_MARKER))
        assert.ok(
            rendered.includes("The `compress` tool requires the explicit manual trigger."),
        )
        assert.ok(rendered.includes(MANUAL_NO_PROACTIVE_HINT))
        assert.ok(
            rendered.includes(
                "If `dcp_prune` is available, it is separate from manual compression.",
            ),
        )
        assert.ok(
            rendered.includes(
                "When a user message contains `<compress triggered manually>`, call the `compress` tool immediately and follow the instructions in that message.",
            ),
        )
        assert.doesNotMatch(rendered, /THE PHILOSOPHY OF COMPRESS/)
        assert.doesNotMatch(rendered, /COMPRESS WHEN/)
        assert.doesNotMatch(rendered, /Manage context continuously/)
        assert.doesNotMatch(rendered, /Evaluate conversation signal-to-noise REGULARLY/)

        const renderedWithExtensions = renderSystemPrompt(
            { ...runtimePrompts, subagentExtension: "Subagent extension note." },
            "Protected tools note.",
            true,
            true,
        )
        assert.match(renderedWithExtensions, /Manual compression mode is active\./)
        assert.match(renderedWithExtensions, /Protected tools note\./)
        assert.match(renderedWithExtensions, /Subagent extension note\./)
        assert.doesNotMatch(renderedWithExtensions, /THE PHILOSOPHY OF COMPRESS/)
        assert.doesNotMatch(renderedWithExtensions, /COMPRESS WHEN/)
        assert.doesNotMatch(renderedWithExtensions, /Manage context continuously/)
    } finally {
        fixture.cleanup()
    }
})

test("renderSystemPrompt omits the manual mode extension when manual is disabled", () => {
    const fixture = createPromptStoreFixture()

    try {
        const runtimePrompts = fixture.store.getRuntimePrompts()
        const rendered = renderSystemPrompt(runtimePrompts, undefined, false)

        assert.ok(!rendered.includes(MANUAL_EXTENSION_MARKER))
        assert.ok(!rendered.includes(MANUAL_NO_PROACTIVE_HINT))
        assert.match(rendered, /COMPRESS WHEN/)
        assert.match(rendered, /Manage context continuously/)
        assert.ok(
            rendered.includes(
                "Evaluate conversation signal-to-noise REGULARLY. Use `compress` deliberately with quality-first summaries.",
            ),
        )
    } finally {
        fixture.cleanup()
    }
})
