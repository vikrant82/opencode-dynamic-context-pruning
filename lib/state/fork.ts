import type { Logger } from "../logger"
import type {
    BlockArtifacts,
    CompressionBlock,
    ManualPruneBatch,
    PrunedMessageEntry,
    WithParts,
} from "./types"
import { loadSessionState, type PersistedSessionState } from "./persistence"
import { sanitizeBlockArtifacts } from "./utils"

export interface SessionForkBoundary {
    type: "before" | "through"
    messageID: string
}

export interface SessionForkMetadata {
    sessionID: string
    boundary: SessionForkBoundary
}

export interface ForkMessageAlignment {
    messageIdMap: Map<string, string>
    reasoningIdMap: Map<string, string>
    retainedCallIds: Set<string>
    forkPrefixMessages: WithParts[]
}

export interface InheritedForkState {
    persisted: PersistedSessionState
    syncMessages: WithParts[]
}

/**
 * Parse OpenCode v2 `session.fork` metadata defensively.
 * Returns null if missing or malformed so callers fail closed.
 */
export function parseSessionForkMetadata(raw: unknown): SessionForkMetadata | null {
    if (!raw || typeof raw !== "object") return null
    const candidate = raw as Record<string, unknown>
    const sessionID = typeof candidate.sessionID === "string" ? candidate.sessionID.trim() : ""
    const boundaryRaw = candidate.boundary
    if (!sessionID || !boundaryRaw || typeof boundaryRaw !== "object") return null
    const boundaryObj = boundaryRaw as Record<string, unknown>
    const boundaryType = boundaryObj.type
    const messageID = typeof boundaryObj.messageID === "string" ? boundaryObj.messageID.trim() : ""
    if ((boundaryType !== "before" && boundaryType !== "through") || !messageID) {
        return null
    }
    return {
        sessionID,
        boundary: {
            type: boundaryType,
            messageID,
        },
    }
}

function extractToolCallIds(msg: WithParts): string[] {
    const ids: string[] = []
    for (const part of msg.parts ?? []) {
        if (part?.type === "tool" && typeof (part as any).callID === "string") {
            ids.push((part as any).callID)
        }
    }
    return ids
}

function extractReasoningPartIds(msg: WithParts): string[] {
    const ids: string[] = []
    for (const part of msg.parts ?? []) {
        if (part?.type === "reasoning" && typeof (part as any).id === "string") {
            ids.push((part as any).id)
        }
    }
    return ids
}

function extractTextFingerprint(msg: WithParts): string {
    const chunks: string[] = []
    for (const part of msg.parts ?? []) {
        if (part?.type === "text" && typeof (part as any).text === "string") {
            chunks.push((part as any).text)
        }
    }
    return chunks.join("\n")
}

function readCreatedTimestamp(msg: WithParts): number | null {
    const created = (msg.info as any)?.time?.created
    return typeof created === "number" && Number.isFinite(created) && created > 0 ? created : null
}

/**
 * Align parent prefix messages (bounded by `boundary`) 1-to-1 with the forked
 * session's prefix messages. Fails closed (returns null) on any role, tool
 * callID, reasoning-part count, or timestamp/content mismatch.
 */
export function buildForkMessageAlignment(
    parentMessages: readonly WithParts[],
    forkMessages: readonly WithParts[],
    boundary: SessionForkBoundary,
    options?: { requireMatchingTimestamps?: boolean },
): ForkMessageAlignment | null {
    const boundaryIdx = parentMessages.findIndex((m) => m?.info?.id === boundary.messageID)
    if (boundaryIdx < 0) return null

    const parentPrefix =
        boundary.type === "through"
            ? parentMessages.slice(0, boundaryIdx + 1)
            : parentMessages.slice(0, boundaryIdx)
    if (parentPrefix.length === 0 || forkMessages.length < parentPrefix.length) {
        return null
    }

    const requireMatchingTimestamps = options?.requireMatchingTimestamps ?? true
    const messageIdMap = new Map<string, string>()
    const reasoningIdMap = new Map<string, string>()
    const retainedCallIds = new Set<string>()

    for (let i = 0; i < parentPrefix.length; i++) {
        const parentMsg = parentPrefix[i]
        const forkMsg = forkMessages[i]
        const parentMsgId = parentMsg?.info?.id
        const forkMsgId = forkMsg?.info?.id
        if (!parentMsgId || !forkMsgId) return null
        if (parentMsg.info.role !== forkMsg.info.role) return null

        const parentToolIds = extractToolCallIds(parentMsg)
        const forkToolIds = extractToolCallIds(forkMsg)
        if (parentToolIds.length !== forkToolIds.length) return null
        for (let t = 0; t < parentToolIds.length; t++) {
            if (parentToolIds[t] !== forkToolIds[t]) return null
            retainedCallIds.add(forkToolIds[t]!)
        }

        const parentReasoningIds = extractReasoningPartIds(parentMsg)
        const forkReasoningIds = extractReasoningPartIds(forkMsg)
        if (parentReasoningIds.length !== forkReasoningIds.length) return null
        for (let r = 0; r < parentReasoningIds.length; r++) {
            reasoningIdMap.set(parentReasoningIds[r]!, forkReasoningIds[r]!)
        }

        const parentCreated = readCreatedTimestamp(parentMsg)
        const forkCreated = readCreatedTimestamp(forkMsg)
        if (parentCreated !== null && forkCreated !== null && parentCreated !== forkCreated) {
            if (requireMatchingTimestamps) return null
            if (parentToolIds.length === 0 && extractTextFingerprint(parentMsg) !== extractTextFingerprint(forkMsg)) {
                return null
            }
        }

        messageIdMap.set(parentMsgId, forkMsgId)
    }

    return {
        messageIdMap,
        reasoningIdMap,
        retainedCallIds,
        forkPrefixMessages: forkMessages.slice(0, parentPrefix.length),
    }
}

function filterRecordBySet(
    record: Record<string, number> | undefined,
    allowed: ReadonlySet<string>,
): Record<string, number> {
    const out: Record<string, number> = {}
    if (!record) return out
    for (const [id, tokens] of Object.entries(record)) {
        if (allowed.has(id) && typeof tokens === "number" && Number.isFinite(tokens)) {
            out[id] = tokens
        }
    }
    return out
}

function filterIdsBySet(
    ids: readonly string[] | undefined,
    allowed: ReadonlySet<string>,
): string[] {
    if (!Array.isArray(ids)) return []
    const out: string[] = []
    for (const id of ids) {
        if (allowed.has(id)) out.push(id)
    }
    return out
}

function remapBlockArtifactsForFork(
    rawArtifacts: unknown,
    messageIdMap: ReadonlyMap<string, string>,
): BlockArtifacts | undefined {
    const sanitized = sanitizeBlockArtifacts(rawArtifacts)
    if (!sanitized) return undefined
    return {
        modifiedFiles: sanitized.modifiedFiles.map((file) => ({
            path: file.path,
            ops: [...file.ops],
            count: file.count,
        })),
        inspectedFiles: [...sanitized.inspectedFiles],
        symbols: [...sanitized.symbols],
        commands: sanitized.commands.map((cmd) => ({
            command: cmd.command,
            lastStatus: cmd.lastStatus,
            ...(cmd.summaryLine !== undefined ? { summaryLine: cmd.summaryLine } : {}),
            failCount: cmd.failCount,
            runCount: cmd.runCount,
        })),
        constraints: sanitized.constraints.map((constraint) => {
            const mappedId = constraint.messageId
                ? messageIdMap.get(constraint.messageId)
                : undefined
            return {
                messageRef: constraint.messageRef,
                ...(mappedId ? { messageId: mappedId } : {}),
                text: constraint.text,
            }
        }),
    }
}

/**
 * Remap and filter a parent session's persisted DCP state onto a forked session's
 * prefix messages. Compression blocks whose origin or effective range extends past
 * the fork boundary are dropped; caller runs `syncCompressionBlocks` to activate
 * the exact block set active at the fork point.
 *
 * Returns null if no pruned tools, reasoning parts, or compression blocks survive.
 */
export function remapPersistedStateForFork(
    parentPersisted: PersistedSessionState,
    alignment: ForkMessageAlignment,
): PersistedSessionState | null {
    const { messageIdMap, reasoningIdMap, retainedCallIds } = alignment

    const tools = filterRecordBySet(parentPersisted.prune.tools, retainedCallIds)
    const toolArguments = filterRecordBySet(parentPersisted.prune.toolArguments, retainedCallIds)
    const netToolIds = filterIdsBySet(parentPersisted.prune.netToolIds, retainedCallIds)
    const netToolIdSet = new Set(netToolIds)
    const explicitTools = filterIdsBySet(parentPersisted.prune.explicitTools, retainedCallIds)
    const explicitToolArguments = filterIdsBySet(
        parentPersisted.prune.explicitToolArguments,
        retainedCallIds,
    )
    const notifiedToolIds = filterIdsBySet(parentPersisted.prune.notifiedToolIds, retainedCallIds)
    const notifiedArgumentIds = filterIdsBySet(
        parentPersisted.prune.notifiedArgumentIds,
        retainedCallIds,
    )
    const strippedReminderCallIds = filterIdsBySet(
        parentPersisted.prune.strippedReminderCallIds,
        retainedCallIds,
    )

    const validForkReasoningIds = new Set(reasoningIdMap.values())
    const reasoning: Record<string, number> = {}
    if (parentPersisted.prune.reasoning) {
        for (const [oldId, tokens] of Object.entries(parentPersisted.prune.reasoning)) {
            if (typeof tokens !== "number" || !Number.isFinite(tokens)) continue
            const mappedId = reasoningIdMap.get(oldId)
            if (mappedId) {
                reasoning[mappedId] = tokens
            } else if (validForkReasoningIds.has(oldId)) {
                reasoning[oldId] = tokens
            }
        }
    }

    const retainedBatches: ManualPruneBatch[] = []
    for (const batch of parentPersisted.prune.batches ?? []) {
        const origToolIds = Array.isArray(batch.toolIds) ? batch.toolIds : []
        const origArgIds = Array.isArray(batch.argumentToolIds) ? batch.argumentToolIds : []
        if (origToolIds.length === 0 && origArgIds.length === 0) {
            // Reasoning-only batches cannot be attributed to specific message boundaries
            // and are ignored by /dcp unprune anyway; reasoning parts are already retained above.
            continue
        }
        const keptToolIds = origToolIds.filter((id) => retainedCallIds.has(id))
        const keptArgIds = origArgIds.filter((id) => retainedCallIds.has(id))
        if (keptToolIds.length === 0 && keptArgIds.length === 0) {
            continue
        }
        const trimmed =
            keptToolIds.length !== origToolIds.length || keptArgIds.length !== origArgIds.length
        if (!trimmed) {
            retainedBatches.push({
                ...batch,
                toolIds: [...keptToolIds],
                ...(batch.argumentToolIds !== undefined ? { argumentToolIds: [...keptArgIds] } : {}),
            })
            continue
        }
        const defaultEstTokens = keptToolIds.reduce((sum, id) => sum + (tools[id] ?? 0), 0)
        const argumentEstTokens = keptArgIds.reduce((sum, id) => sum + (toolArguments[id] ?? 0), 0)
        const nextBatch: ManualPruneBatch = {
            id: batch.id,
            at: batch.at,
            selector: batch.selector,
            toolIds: keptToolIds,
            estTokens: defaultEstTokens + argumentEstTokens,
            ...(batch.accountingVersion === 2
                ? {
                      accountingVersion: 2,
                      defaultEstTokens,
                      argumentEstTokens,
                      argumentToolIds: keptArgIds,
                  }
                : {}),
        }
        retainedBatches.push(nextBatch)
    }

    const parentBlocksById = parentPersisted.prune.messages?.blocksById ?? {}
    const keptBlocks: CompressionBlock[] = []
    const keptBlockIdSet = new Set<number>()
    for (const block of Object.values(parentBlocksById)) {
        if (!block || typeof block !== "object") continue
        if (!messageIdMap.has(block.compressMessageId)) continue
        if (!messageIdMap.has(block.anchorMessageId)) continue
        if (
            !Array.isArray(block.effectiveMessageIds) ||
            block.effectiveMessageIds.length === 0 ||
            !block.effectiveMessageIds.every((id) => messageIdMap.has(id))
        ) {
            continue
        }
        if (
            Array.isArray(block.directMessageIds) &&
            !block.directMessageIds.every((id) => messageIdMap.has(id))
        ) {
            continue
        }
        keptBlockIdSet.add(block.blockId)
        keptBlocks.push(block)
    }

    const blocksById: Record<string, CompressionBlock> = {}
    let maxBlockId = 0
    let maxRunId = 0
    for (const block of keptBlocks) {
        if (block.blockId > maxBlockId) maxBlockId = block.blockId
        if (block.runId > maxRunId) maxRunId = block.runId
        const { artifacts: rawArtifacts, ...restBlock } = block
        const remappedArtifacts = remapBlockArtifactsForFork(rawArtifacts, messageIdMap)
        const remappedBlock: CompressionBlock = {
            ...restBlock,
            active: false,
            anchorMessageId: messageIdMap.get(block.anchorMessageId)!,
            compressMessageId: messageIdMap.get(block.compressMessageId)!,
            includedBlockIds: (block.includedBlockIds ?? []).filter((id) => keptBlockIdSet.has(id)),
            consumedBlockIds: (block.consumedBlockIds ?? []).filter((id) => keptBlockIdSet.has(id)),
            parentBlockIds: (block.parentBlockIds ?? []).filter((id) => keptBlockIdSet.has(id)),
            directMessageIds: (block.directMessageIds ?? []).map((id) => messageIdMap.get(id)!),
            effectiveMessageIds: block.effectiveMessageIds.map((id) => messageIdMap.get(id)!),
            directToolIds: (block.directToolIds ?? []).filter((id) => retainedCallIds.has(id)),
            effectiveToolIds: (block.effectiveToolIds ?? []).filter((id) => retainedCallIds.has(id)),
            deactivatedByBlockId:
                block.deactivatedByBlockId !== undefined &&
                keptBlockIdSet.has(block.deactivatedByBlockId)
                    ? block.deactivatedByBlockId
                    : undefined,
            ...(remappedArtifacts ? { artifacts: remappedArtifacts } : {}),
        }
        blocksById[String(remappedBlock.blockId)] = remappedBlock
    }

    const byMessageId: Record<string, PrunedMessageEntry> = {}
    const parentByMessageId = parentPersisted.prune.messages?.byMessageId ?? {}
    for (const [oldMsgId, entry] of Object.entries(parentByMessageId)) {
        const newMsgId = messageIdMap.get(oldMsgId)
        if (!newMsgId || !entry || typeof entry !== "object") continue
        const allBlockIds = (entry.allBlockIds ?? []).filter((id) => keptBlockIdSet.has(id))
        if (allBlockIds.length === 0) continue
        byMessageId[newMsgId] = {
            tokenCount: entry.tokenCount,
            allBlockIds,
            activeBlockIds: [],
        }
    }

    const hasAnyRetainedState =
        Object.keys(tools).length > 0 ||
        Object.keys(toolArguments).length > 0 ||
        Object.keys(reasoning).length > 0 ||
        keptBlocks.length > 0
    if (!hasAnyRetainedState) {
        return null
    }

    let toolDefaultPruneTokens = 0
    let legacyToolPruneTokens = 0
    for (const [id, tokens] of Object.entries(tools)) {
        if (netToolIdSet.has(id)) {
            toolDefaultPruneTokens += tokens
        } else {
            legacyToolPruneTokens += tokens
        }
    }
    const toolArgumentPruneTokens = Object.values(toolArguments).reduce((sum, n) => sum + n, 0)
    const reasoningPruneTokens = Object.values(reasoning).reduce((sum, n) => sum + n, 0)
    const compressedPruneTokens = keptBlocks.reduce(
        (sum, block) =>
            !block.deactivatedByUser && Number.isFinite(block.compressedTokens)
                ? sum + block.compressedTokens
                : sum,
        0,
    )
    const totalPruneTokens =
        toolDefaultPruneTokens +
        legacyToolPruneTokens +
        toolArgumentPruneTokens +
        reasoningPruneTokens +
        compressedPruneTokens
    const hasLegacyEstimates =
        legacyToolPruneTokens !== 0 ||
        (parentPersisted.stats.hasLegacyEstimates === true &&
            retainedBatches.some((b) => b.accountingVersion !== 2))

    return {
        prune: {
            pendingToolTokens: 0,
            pendingDefaultToolIds: [],
            pendingArgumentToolIds: [],
            tools,
            toolArguments,
            netToolIds,
            reasoning,
            explicitTools,
            explicitToolArguments,
            notifiedToolIds,
            notifiedArgumentIds,
            strippedReminderCallIds,
            batches: retainedBatches,
            preview: null,
            messages: {
                byMessageId,
                blocksById,
                activeBlockIds: [],
                activeByAnchorMessageId: {},
                nextBlockId: maxBlockId + 1,
                nextRunId: maxRunId + 1,
            },
        },
        stats: {
            pruneTokenCounter: 0,
            totalPruneTokens,
            accountingVersion: 2,
            toolDefaultPruneTokens,
            toolArgumentPruneTokens,
            hasLegacyEstimates,
        },
        lastUpdated: new Date().toISOString(),
    }
}

async function fetchSessionMessages(client: any, sessionId: string): Promise<WithParts[] | null> {
    if (typeof client?.session?.messages !== "function") return null
    try {
        const response = await client.session.messages({ path: { id: sessionId } })
        const data = response?.data
        return Array.isArray(data) && data.length > 0 ? data : null
    } catch {
        return null
    }
}

/**
 * Attempt to inherit persisted DCP state from a forked session's parent.
 * Fails closed (returns null) if the parent has no DCP state, messages cannot be
 * loaded, or the copied prefix cannot be aligned cleanly.
 */
export async function inheritForkSessionState(
    client: any,
    sessionId: string,
    fork: SessionForkMetadata,
    fallbackForkMessages: readonly WithParts[],
    logger: Logger,
): Promise<InheritedForkState | null> {
    if (fork.sessionID === sessionId) {
        return null
    }

    const parentPersisted = await loadSessionState(fork.sessionID, logger)
    if (!parentPersisted) {
        return null
    }

    const parentMessages = await fetchSessionMessages(client, fork.sessionID)
    if (!parentMessages) {
        logger.debug("Skipping fork DCP inheritance: parent messages unavailable", {
            sessionId,
            parentSessionId: fork.sessionID,
        })
        return null
    }

    const apiForkMessages = await fetchSessionMessages(client, sessionId)
    const forkMessages = apiForkMessages ?? [...fallbackForkMessages]
    if (forkMessages.length === 0) {
        return null
    }

    const alignment = buildForkMessageAlignment(parentMessages, forkMessages, fork.boundary, {
        requireMatchingTimestamps: apiForkMessages !== null,
    })
    if (!alignment) {
        logger.warn("Skipping fork DCP inheritance: parent/fork prefix alignment mismatch", {
            sessionId,
            parentSessionId: fork.sessionID,
            boundary: fork.boundary,
            parentMessageCount: parentMessages.length,
            forkMessageCount: forkMessages.length,
        })
        return null
    }

    const remapped = remapPersistedStateForFork(parentPersisted, alignment)
    if (!remapped) {
        return null
    }

    return {
        persisted: remapped,
        syncMessages: forkMessages,
    }
}
