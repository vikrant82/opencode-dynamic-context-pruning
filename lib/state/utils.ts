import type {
    ArtifactCommandOutcome,
    ArtifactFileOp,
    ArtifactModifiedFile,
    ArtifactPinnedConstraint,
    BlockArtifacts,
    CompressionBlock,
    PruneMessagesState,
    PrunedMessageEntry,
    SessionState,
    WithParts,
} from "./types"
import { isMessageWithInfo } from "../messages/shape"
import { countTokens } from "../token-utils"

export const isMessageCompacted = (state: SessionState, msg: WithParts): boolean => {
    if (!isMessageWithInfo(msg)) {
        return false
    }

    if (msg.info.time.created < state.lastCompaction) {
        return true
    }
    const pruneEntry = state.prune.messages.byMessageId.get(msg.info.id)
    if (pruneEntry && pruneEntry.activeBlockIds.length > 0) {
        return true
    }
    return false
}

interface PersistedPruneMessagesState {
    byMessageId: Record<string, PrunedMessageEntry>
    blocksById: Record<string, CompressionBlock>
    activeBlockIds: number[]
    activeByAnchorMessageId: Record<string, number>
    nextBlockId: number
    nextRunId: number
}

export function serializePruneMessagesState(
    messagesState: PruneMessagesState,
): PersistedPruneMessagesState {
    return {
        byMessageId: Object.fromEntries(messagesState.byMessageId),
        blocksById: Object.fromEntries(
            Array.from(messagesState.blocksById.entries()).map(([blockId, block]) => [
                String(blockId),
                block,
            ]),
        ),
        activeBlockIds: Array.from(messagesState.activeBlockIds),
        activeByAnchorMessageId: Object.fromEntries(messagesState.activeByAnchorMessageId),
        nextBlockId: messagesState.nextBlockId,
        nextRunId: messagesState.nextRunId,
    }
}

export async function isSubAgentSession(client: any, sessionID: string): Promise<boolean> {
    try {
        const result = await client.session.get({ path: { id: sessionID } })
        return !!result.data?.parentID
    } catch (error: any) {
        return false
    }
}

export function findLastCompactionTimestamp(messages: WithParts[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (!isMessageWithInfo(msg)) {
            continue
        }
        if (msg.info.role === "assistant" && msg.info.summary === true) {
            return msg.info.time.created
        }
    }
    return 0
}

export function countTurns(state: SessionState, messages: WithParts[]): number {
    let turnCount = 0
    for (const msg of messages) {
        if (!isMessageWithInfo(msg)) {
            continue
        }
        if (isMessageCompacted(state, msg)) {
            continue
        }
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type === "step-start") {
                turnCount++
            }
        }
    }
    return turnCount
}

export function loadPruneMap(obj?: Record<string, number>): Map<string, number> {
    if (!obj || typeof obj !== "object") {
        return new Map()
    }

    const entries = Object.entries(obj).filter(
        (entry): entry is [string, number] =>
            typeof entry[0] === "string" && typeof entry[1] === "number",
    )
    return new Map(entries)
}

export function createPruneMessagesState(): PruneMessagesState {
    return {
        byMessageId: new Map<string, PrunedMessageEntry>(),
        blocksById: new Map<number, CompressionBlock>(),
        activeBlockIds: new Set<number>(),
        activeByAnchorMessageId: new Map<string, number>(),
        nextBlockId: 1,
        nextRunId: 1,
    }
}

const VALID_ARTIFACT_FILE_OPS: ReadonlySet<ArtifactFileOp> = new Set([
    "write",
    "edit",
    "patch",
    "delete",
    "move",
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0
}

/**
 * Validate and deep-clone persisted `BlockArtifacts` fail-closed.
 * Returns `undefined` if `raw` is absent, empty across all five arrays, or
 * contains any malformed field or item, without throwing or invalidating the
 * parent `CompressionBlock`. Synchronous and side-effect-free.
 */
export function sanitizeBlockArtifacts(raw: unknown): BlockArtifacts | undefined {
    if (!isPlainObject(raw)) {
        return undefined
    }

    const { modifiedFiles, inspectedFiles, symbols, commands, constraints } = raw
    if (
        !Array.isArray(modifiedFiles) ||
        !Array.isArray(inspectedFiles) ||
        !Array.isArray(symbols) ||
        !Array.isArray(commands) ||
        !Array.isArray(constraints)
    ) {
        return undefined
    }

    const cleanModified: ArtifactModifiedFile[] = []
    for (const item of modifiedFiles) {
        if (!isPlainObject(item)) return undefined
        if (!isNonEmptyString(item.path)) return undefined
        if (
            typeof item.count !== "number" ||
            !Number.isInteger(item.count) ||
            item.count <= 0
        ) {
            return undefined
        }
        if (!Array.isArray(item.ops) || item.ops.length === 0) return undefined
        const ops: ArtifactFileOp[] = []
        for (const op of item.ops) {
            if (typeof op !== "string" || !VALID_ARTIFACT_FILE_OPS.has(op as ArtifactFileOp)) {
                return undefined
            }
            if (!ops.includes(op as ArtifactFileOp)) {
                ops.push(op as ArtifactFileOp)
            }
        }
        cleanModified.push({
            path: item.path,
            ops,
            count: item.count,
        })
    }

    const cleanInspected: string[] = []
    for (const item of inspectedFiles) {
        if (!isNonEmptyString(item)) return undefined
        cleanInspected.push(item)
    }

    const cleanSymbols: string[] = []
    for (const item of symbols) {
        if (!isNonEmptyString(item)) return undefined
        cleanSymbols.push(item)
    }

    const cleanCommands: ArtifactCommandOutcome[] = []
    for (const item of commands) {
        if (!isPlainObject(item)) return undefined
        if (!isNonEmptyString(item.command)) return undefined
        if (item.lastStatus !== "ok" && item.lastStatus !== "error") return undefined
        if (item.summaryLine !== undefined && typeof item.summaryLine !== "string") {
            return undefined
        }
        if (
            typeof item.failCount !== "number" ||
            !Number.isInteger(item.failCount) ||
            item.failCount < 0
        ) {
            return undefined
        }
        if (
            typeof item.runCount !== "number" ||
            !Number.isInteger(item.runCount) ||
            item.runCount <= 0
        ) {
            return undefined
        }
        if (item.failCount > item.runCount) {
            return undefined
        }
        cleanCommands.push({
            command: item.command,
            lastStatus: item.lastStatus,
            ...(item.summaryLine !== undefined ? { summaryLine: item.summaryLine } : {}),
            failCount: item.failCount,
            runCount: item.runCount,
        })
    }

    const cleanConstraints: ArtifactPinnedConstraint[] = []
    for (const item of constraints) {
        if (!isPlainObject(item)) return undefined
        if (!isNonEmptyString(item.messageRef)) return undefined
        if (item.messageId !== undefined && !isNonEmptyString(item.messageId)) {
            return undefined
        }
        if (!isNonEmptyString(item.text)) return undefined
        cleanConstraints.push({
            messageRef: item.messageRef,
            ...(item.messageId !== undefined ? { messageId: item.messageId } : {}),
            text: item.text,
        })
    }

    if (
        cleanModified.length === 0 &&
        cleanInspected.length === 0 &&
        cleanSymbols.length === 0 &&
        cleanCommands.length === 0 &&
        cleanConstraints.length === 0
    ) {
        return undefined
    }

    return {
        modifiedFiles: cleanModified,
        inspectedFiles: cleanInspected,
        symbols: cleanSymbols,
        commands: cleanCommands,
        constraints: cleanConstraints,
    }
}

export function loadPruneMessagesState(
    persisted?: PersistedPruneMessagesState,
): PruneMessagesState {
    const state = createPruneMessagesState()
    if (!persisted || typeof persisted !== "object") {
        return state
    }

    if (typeof persisted.nextBlockId === "number" && Number.isInteger(persisted.nextBlockId)) {
        state.nextBlockId = Math.max(1, persisted.nextBlockId)
    }
    if (typeof persisted.nextRunId === "number" && Number.isInteger(persisted.nextRunId)) {
        state.nextRunId = Math.max(1, persisted.nextRunId)
    }

    if (persisted.byMessageId && typeof persisted.byMessageId === "object") {
        for (const [messageId, entry] of Object.entries(persisted.byMessageId)) {
            if (!entry || typeof entry !== "object") {
                continue
            }

            const tokenCount = typeof entry.tokenCount === "number" ? entry.tokenCount : 0
            const allBlockIds = Array.isArray(entry.allBlockIds)
                ? [
                      ...new Set(
                          entry.allBlockIds.filter(
                              (id): id is number => Number.isInteger(id) && id > 0,
                          ),
                      ),
                  ]
                : []
            const activeBlockIds = Array.isArray(entry.activeBlockIds)
                ? [
                      ...new Set(
                          entry.activeBlockIds.filter(
                              (id): id is number => Number.isInteger(id) && id > 0,
                          ),
                      ),
                  ]
                : []

            state.byMessageId.set(messageId, {
                tokenCount,
                allBlockIds,
                activeBlockIds,
            })
        }
    }

    if (persisted.blocksById && typeof persisted.blocksById === "object") {
        for (const [blockIdStr, block] of Object.entries(persisted.blocksById)) {
            const blockId = Number.parseInt(blockIdStr, 10)
            if (!Number.isInteger(blockId) || blockId < 1 || !block || typeof block !== "object") {
                continue
            }

            const toNumberArray = (value: unknown): number[] =>
                Array.isArray(value)
                    ? [
                          ...new Set(
                              value.filter(
                                  (item): item is number => Number.isInteger(item) && item > 0,
                              ),
                          ),
                      ]
                    : []
            const toStringArray = (value: unknown): string[] =>
                Array.isArray(value)
                    ? [...new Set(value.filter((item): item is string => typeof item === "string"))]
                    : []

            const artifacts = sanitizeBlockArtifacts((block as any).artifacts)

            state.blocksById.set(blockId, {
                blockId,
                runId:
                    typeof block.runId === "number" &&
                    Number.isInteger(block.runId) &&
                    block.runId > 0
                        ? block.runId
                        : blockId,
                active: block.active === true,
                deactivatedByUser: block.deactivatedByUser === true,
                compressedTokens:
                    typeof block.compressedTokens === "number" &&
                    Number.isFinite(block.compressedTokens)
                        ? Math.max(0, block.compressedTokens)
                        : 0,
                summaryTokens:
                    typeof block.summaryTokens === "number" && Number.isFinite(block.summaryTokens)
                        ? Math.max(0, block.summaryTokens)
                        : typeof block.summary === "string"
                          ? countTokens(block.summary)
                          : 0,
                durationMs:
                    typeof block.durationMs === "number" && Number.isFinite(block.durationMs)
                        ? Math.max(0, block.durationMs)
                        : 0,
                mode: block.mode === "range" ? "range" : undefined,
                topic: typeof block.topic === "string" ? block.topic : "",
                batchTopic:
                    typeof block.batchTopic === "string"
                        ? block.batchTopic
                        : typeof block.topic === "string"
                          ? block.topic
                          : "",
                startId: typeof block.startId === "string" ? block.startId : "",
                endId: typeof block.endId === "string" ? block.endId : "",
                anchorMessageId:
                    typeof block.anchorMessageId === "string" ? block.anchorMessageId : "",
                compressMessageId:
                    typeof block.compressMessageId === "string" ? block.compressMessageId : "",
                compressCallId:
                    typeof block.compressCallId === "string" ? block.compressCallId : undefined,
                includedBlockIds: toNumberArray(block.includedBlockIds),
                consumedBlockIds: toNumberArray(block.consumedBlockIds),
                parentBlockIds: toNumberArray(block.parentBlockIds),
                directMessageIds: toStringArray(block.directMessageIds),
                directToolIds: toStringArray(block.directToolIds),
                effectiveMessageIds: toStringArray(block.effectiveMessageIds),
                effectiveToolIds: toStringArray(block.effectiveToolIds),
                createdAt: typeof block.createdAt === "number" ? block.createdAt : 0,
                deactivatedAt:
                    typeof block.deactivatedAt === "number" ? block.deactivatedAt : undefined,
                deactivatedByBlockId:
                    typeof block.deactivatedByBlockId === "number" &&
                    Number.isInteger(block.deactivatedByBlockId)
                        ? block.deactivatedByBlockId
                        : undefined,
                summary: typeof block.summary === "string" ? block.summary : "",
                ...(artifacts ? { artifacts } : {}),
            })
        }
    }

    if (Array.isArray(persisted.activeBlockIds)) {
        for (const blockId of persisted.activeBlockIds) {
            if (!Number.isInteger(blockId) || blockId < 1) {
                continue
            }
            state.activeBlockIds.add(blockId)
        }
    }

    if (
        persisted.activeByAnchorMessageId &&
        typeof persisted.activeByAnchorMessageId === "object"
    ) {
        for (const [anchorMessageId, blockId] of Object.entries(
            persisted.activeByAnchorMessageId,
        )) {
            if (typeof blockId !== "number" || !Number.isInteger(blockId) || blockId < 1) {
                continue
            }
            state.activeByAnchorMessageId.set(anchorMessageId, blockId)
        }
    }

    for (const [blockId, block] of state.blocksById) {
        if (block.active) {
            state.activeBlockIds.add(blockId)
            if (block.anchorMessageId) {
                state.activeByAnchorMessageId.set(block.anchorMessageId, blockId)
            }
        }
        if (blockId >= state.nextBlockId) {
            state.nextBlockId = blockId + 1
        }
        if (block.runId >= state.nextRunId) {
            state.nextRunId = block.runId + 1
        }
    }

    return state
}

export function getActiveSummaryTokenUsage(state: SessionState): number {
    let total = 0
    for (const blockId of state.prune.messages.activeBlockIds) {
        const block = state.prune.messages.blocksById.get(blockId)
        if (!block || !block.active) {
            continue
        }
        total += block.summaryTokens
    }
    return total
}

/**
 * Clear transient selection/component marks synchronously, preserving cumulative
 * estimates. Callers serialize access to this session; no persistence or I/O.
 */
export function resetOnCompaction(state: SessionState): void {
    state.inFlightCompress = undefined
    // The pending counter survives compaction; its signed contribution does too.
    state.prune.pendingDefaultToolIds.clear()
    state.prune.pendingArgumentToolIds.clear()
    state.pruneEpisode = undefined
    state.delegatedCompressEpisode = undefined
    state.delegatedCompressListing = undefined
    state.toolParameters.clear()
    state.prune.tools = new Map<string, number>()
    state.prune.toolArguments = new Map<string, number>()
    state.prune.netToolIds = new Set<string>()
    state.prune.reasoning = new Map<string, number>()
    state.prune.messages = createPruneMessagesState()
    state.prune.explicitTools = new Set<string>()
    state.prune.explicitToolArguments = new Set<string>()
    state.prune.notifiedToolIds = new Set<string>()
    state.prune.notifiedArgumentIds = new Set<string>()
    state.prune.strippedReminderCallIds = new Set<string>()
    state.prune.batches = []
    state.prune.preview = null
    state.messageIds = {
        byRawId: new Map<string, string>(),
        byRef: new Map<string, string>(),
        nextRef: 1,
    }
}

// opencode hands over fresh message copies on every transform pass, so prune() re-reports
// already-pruned tool ids each time; this delta keeps only the ids not yet notified and
// marks them as notified so repeats never fire again.
/**
 * Consume component notification marks synchronously once per component, returning
 * each affected call once. An argument upgrade can notify after its default mark.
 * Callers serialize session mutation; no accounting, payload storage or I/O.
 */
export function takeUnnotifiedPrunedToolIds(
    state: SessionState,
    prunedToolIds: string[],
): string[] {
    const unnotified: string[] = []
    for (const id of new Set(prunedToolIds)) {
        const defaultNew = state.prune.tools.has(id) && !state.prune.notifiedToolIds.has(id)
        const argumentNew =
            state.prune.toolArguments.has(id) && !state.prune.notifiedArgumentIds.has(id)
        if (!defaultNew && !argumentNew) continue
        if (defaultNew) state.prune.notifiedToolIds.add(id)
        if (argumentNew) state.prune.notifiedArgumentIds.add(id)
        unnotified.push(id)
    }
    return unnotified
}
