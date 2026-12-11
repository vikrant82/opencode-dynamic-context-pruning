import assert from "node:assert/strict"
import test from "node:test"
import type { CompressionBlock } from "../lib/state"
import {
    appendMissingBlockSummaries,
    injectBlockPlaceholders,
    parseBlockPlaceholders,
    restoreSummary,
    validateSummaryPlaceholders,
} from "../lib/compress/range-utils"
import { wrapCompressedSummary } from "../lib/compress/state"
import type { BoundaryReference } from "../lib/compress/types"

function createBlock(blockId: number, body: string): CompressionBlock {
    return {
        blockId,
        runId: blockId,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 0,
        summaryTokens: 0,
        durationMs: 0,
        topic: `Block ${blockId}`,
        startId: "m0001",
        endId: "m0002",
        anchorMessageId: `msg-${blockId}`,
        compressMessageId: `compress-${blockId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [`msg-${blockId}`],
        effectiveToolIds: [],
        createdAt: blockId,
        summary: wrapCompressedSummary(blockId, body),
    }
}

function createMessageBoundary(messageId: string, rawIndex: number): BoundaryReference {
    return {
        kind: "message",
        messageId,
        rawIndex,
    }
}

test("compress range placeholder validation keeps valid placeholders and ignores invalid ones", () => {
    const summaryByBlockId = new Map([
        [1, createBlock(1, "First compressed summary")],
        [2, createBlock(2, "Second compressed summary")],
    ])
    const summary = "Intro (b1) unknown (b9) duplicate (b1) out-of-range (b2) outro"
    const parsed = parseBlockPlaceholders(summary)

    const missingBlockIds = validateSummaryPlaceholders(
        parsed,
        [1],
        createMessageBoundary("msg-a", 0),
        createMessageBoundary("msg-b", 1),
        summaryByBlockId,
    )

    assert.deepEqual(
        parsed.map((placeholder) => placeholder.blockId),
        [1],
    )
    assert.equal(missingBlockIds.length, 0)

    const injected = injectBlockPlaceholders(
        summary,
        parsed,
        summaryByBlockId,
        createMessageBoundary("msg-a", 0),
        createMessageBoundary("msg-b", 1),
    )

    assert.match(injected.expandedSummary, /First compressed summary/)
    assert.doesNotMatch(injected.expandedSummary, /Second compressed summary/)
    assert.match(injected.expandedSummary, /\(b9\)/)
    assert.match(injected.expandedSummary, /\(b2\)/)
    assert.deepEqual(injected.consumedBlockIds, [1])
})

test("compress range continues by appending required block summaries the model omitted", () => {
    const summaryByBlockId = new Map([[1, createBlock(1, "Recovered compressed summary")]])
    const summary = "The model forgot to include the prior block."
    const parsed = parseBlockPlaceholders(summary)

    const missingBlockIds = validateSummaryPlaceholders(
        parsed,
        [1],
        createMessageBoundary("msg-a", 0),
        createMessageBoundary("msg-b", 1),
        summaryByBlockId,
    )

    assert.deepEqual(missingBlockIds, [1])

    const injected = injectBlockPlaceholders(
        summary,
        parsed,
        summaryByBlockId,
        createMessageBoundary("msg-a", 0),
        createMessageBoundary("msg-b", 1),
    )
    const finalSummary = appendMissingBlockSummaries(
        injected.expandedSummary,
        missingBlockIds,
        summaryByBlockId,
        injected.consumedBlockIds,
    )

    assert.match(
        finalSummary.expandedSummary,
        /The following previously compressed summaries were also part of this conversation section:/,
    )
    assert.match(finalSummary.expandedSummary, /### \(b1\)/)
    assert.match(finalSummary.expandedSummary, /Recovered compressed summary/)
    assert.deepEqual(finalSummary.consumedBlockIds, [1])
})

test("wrapCompressedSummary formats self-discoverable (bN — topic) headers and restoreSummary strips new and legacy headers", () => {
    const withTopic = wrapCompressedSummary(
        1,
        "  Preserved auth (JWT) skew fix.  ",
        "  Auth (JWT)\n  login   fix  ",
    )
    assert.equal(
        withTopic,
        "[Compressed conversation section] (b1 — Auth (JWT) login fix)\nPreserved auth (JWT) skew fix.\n\n\n<dcp-message-id>b1</dcp-message-id>",
    )
    assert.equal(restoreSummary(withTopic), "Preserved auth (JWT) skew fix.")

    const withoutTopic = wrapCompressedSummary(2, "Billing retry summary", "   ")
    assert.equal(
        withoutTopic,
        "[Compressed conversation section] (b2)\nBilling retry summary\n\n\n<dcp-message-id>b2</dcp-message-id>",
    )
    assert.equal(restoreSummary(withoutTopic), "Billing retry summary")

    const emptyBody = wrapCompressedSummary(3, "   ", "Empty topic")
    assert.equal(
        emptyBody,
        "[Compressed conversation section] (b3 — Empty topic)\n\n<dcp-message-id>b3</dcp-message-id>",
    )
    assert.equal(restoreSummary(emptyBody), "")

    assert.equal(
        restoreSummary(
            "[Compressed conversation section]\nLegacy body line 1\nLegacy body line 2\n\n<dcp-message-id>b4</dcp-message-id>",
        ),
        "Legacy body line 1\nLegacy body line 2",
    )
    assert.equal(
        restoreSummary("[Compressed conversation b5]\nShort legacy body"),
        "Short legacy body",
    )
    assert.equal(
        restoreSummary(
            "[Compressed conversation section (b6 — Nested header)]\nBracketed body\n<dcp-message-id>b6</dcp-message-id>",
        ),
        "Bracketed body",
    )
    const punctuationTopic = "Fix parser (edge-case) & array[0] [STALE]"
    const wrappedPunctuation = wrapCompressedSummary(
        7,
        "Preserved (parenthesized) and [bracketed] summary.",
        punctuationTopic,
    )
    assert.equal(
        wrappedPunctuation,
        `[Compressed conversation section] (b7 — ${punctuationTopic})\nPreserved (parenthesized) and [bracketed] summary.\n\n\n<dcp-message-id>b7</dcp-message-id>`,
    )
    assert.equal(
        restoreSummary(wrappedPunctuation),
        "Preserved (parenthesized) and [bracketed] summary.",
    )
    assert.equal(restoreSummary("Unwrapped summary body"), "Unwrapped summary body")
})
