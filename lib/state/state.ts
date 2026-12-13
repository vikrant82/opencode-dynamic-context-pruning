import type { BreakdownItem, SessionState, ToolParameterEntry, WithParts } from "./types"
import type { Logger } from "../logger"
import { applyPendingCompressionDurations } from "../compress/timing"
import { loadSessionState, saveSessionState } from "./persistence"
import {
    inheritForkSessionState,
    parseSessionForkMetadata,
    type SessionForkMetadata,
} from "./fork"
import { syncCompressionBlocks } from "../messages/sync"
import {
    findLastCompactionTimestamp,
    countTurns,
    resetOnCompaction,
    createPruneMessagesState,
    loadPruneMessagesState,
    loadPruneMap,
} from "./utils"
import { getLastUserMessage } from "../messages/query"
import type { SessionStateStore } from "./store"

export const checkSession = async (
    client: any,
    store: SessionStateStore,
    logger: Logger,
    messages: WithParts[],
): Promise<SessionState | null> => {
    const lastUserMessage = getLastUserMessage(messages)
    const lastSessionId =
        lastUserMessage?.info.sessionID ??
        messages.find((message) => message.info?.sessionID)?.info.sessionID
    if (!lastSessionId) return null

    const state = store.get(lastSessionId)
    try {
        await store.ensureInitialized(lastSessionId, (sessionState) =>
            ensureSessionInitialized(
                client,
                sessionState,
                lastSessionId,
                logger,
                messages,
            ),
        )
    } catch (err: any) {
        logger.error("Failed to initialize session state", { error: err.message })
    }

    const lastCompactionTimestamp = findLastCompactionTimestamp(messages)
    if (lastCompactionTimestamp > state.lastCompaction) {
        state.lastCompaction = lastCompactionTimestamp
        resetOnCompaction(state)
        logger.info("Detected compaction - reset stale state", {
            timestamp: lastCompactionTimestamp,
        })

        saveSessionState(state, logger).catch((error) => {
            logger.warn("Failed to persist state reset after compaction", {
                error: error instanceof Error ? error.message : String(error),
            })
        })
    }

    state.currentTurn = countTurns(state, messages)
    return state
}

/** Create isolated mutable session state with empty marks and finite signed counters. No I/O. */
export function createSessionState(): SessionState {
    return {
        pruneEpisode: undefined,
        delegatedCompressEpisode: undefined,
        delegatedCompressListing: undefined,
        sessionId: null,
        isSubAgent: false,
        prune: {
            pendingToolTokens: 0,
            pendingDefaultToolIds: new Set<string>(),
            pendingArgumentToolIds: new Set<string>(),
            tools: new Map<string, number>(),
            toolArguments: new Map<string, number>(),
            netToolIds: new Set<string>(),
            reasoning: new Map<string, number>(),
            strippedReminderCallIds: new Set<string>(),
            messages: createPruneMessagesState(),
            explicitTools: new Set<string>(),
            explicitToolArguments: new Set<string>(),
            notifiedToolIds: new Set<string>(),
            notifiedArgumentIds: new Set<string>(),
            batches: [],
            preview: null,
        },
        stats: {
            pruneTokenCounter: 0,
            totalPruneTokens: 0,
            accountingVersion: 2,
            toolDefaultPruneTokens: 0,
            toolArgumentPruneTokens: 0,
            hasLegacyEstimates: false,
        },
        compressionTiming: {
            startsByCallId: new Map<string, number>(),
            pendingByCallId: new Map(),
        },
        toolParameters: new Map<string, ToolParameterEntry>(),
        messageIds: {
            byRawId: new Map<string, string>(),
            byRef: new Map<string, string>(),
            nextRef: 1,
        },
        lastCompaction: 0,
        currentTurn: 0,
        modelContextLimit: undefined,
        systemPromptTokens: undefined,
        rawSystemPromptTokens: undefined,
        rawSystemPromptBreakdown: undefined,
        rawToolSchemaGroups: undefined,
    }
}

/**
 * Synchronously discard pruning/session metadata before reuse for another session.
 * Callers serialize access; cumulative history belongs only to the old session.
 * No persistence or I/O errors are raised.
 */
export function resetSessionState(state: SessionState): void {
    delete state.inFlightCompress
    state.pruneEpisode = undefined
    state.delegatedCompressEpisode = undefined
    state.delegatedCompressListing = undefined
    state.sessionId = null
    state.isSubAgent = false
    state.prune = {
        pendingToolTokens: 0,
        pendingDefaultToolIds: new Set<string>(),
        pendingArgumentToolIds: new Set<string>(),
        tools: new Map<string, number>(),
        toolArguments: new Map<string, number>(),
        netToolIds: new Set<string>(),
        reasoning: new Map<string, number>(),
        strippedReminderCallIds: new Set<string>(),
        messages: createPruneMessagesState(),
        explicitTools: new Set<string>(),
        explicitToolArguments: new Set<string>(),
        notifiedToolIds: new Set<string>(),
        notifiedArgumentIds: new Set<string>(),
        batches: [],
        preview: null,
    }
    state.stats = {
        pruneTokenCounter: 0,
        totalPruneTokens: 0,
        accountingVersion: 2,
        toolDefaultPruneTokens: 0,
        toolArgumentPruneTokens: 0,
        hasLegacyEstimates: false,
    }
    state.toolParameters.clear()
    state.messageIds = {
        byRawId: new Map<string, string>(),
        byRef: new Map<string, string>(),
        nextRef: 1,
    }
    state.lastCompaction = 0
    state.currentTurn = 0
    state.modelContextLimit = undefined
    state.systemPromptTokens = undefined
    state.rawSystemPromptTokens = undefined
    state.rawSystemPromptBreakdown = undefined
    state.rawToolSchemaGroups = undefined
}

async function fetchSessionMeta(
    client: any,
    sessionId: string,
): Promise<{ isSubAgent: boolean; fork: SessionForkMetadata | null }> {
    try {
        const result = await client.session.get({ path: { id: sessionId } })
        const data = result?.data
        return {
            isSubAgent: !!data?.parentID,
            fork: parseSessionForkMetadata(data?.fork),
        }
    } catch {
        return { isSubAgent: false, fork: null }
    }
}

export async function ensureSessionInitialized(
    client: any,
    state: SessionState,
    sessionId: string,
    logger: Logger,
    messages: WithParts[],
): Promise<void> {
    if (state.sessionId === sessionId) {
        return
    }

    // logger.info("session ID = " + sessionId)
    // logger.info("Initializing session state", { sessionId: sessionId })

    // Initialization may start after a parallel compression registered its barrier.
    const inFlightCompress = state.inFlightCompress
    resetSessionState(state)
    state.inFlightCompress = inFlightCompress
    state.sessionId = sessionId

    const sessionMeta = await fetchSessionMeta(client, sessionId)
    state.isSubAgent = sessionMeta.isSubAgent
    // logger.info("isSubAgent = " + sessionMeta.isSubAgent)

    state.lastCompaction = findLastCompactionTimestamp(messages)
    state.currentTurn = countTurns(state, messages)

    let persisted = await loadSessionState(sessionId, logger)
    let inheritedSyncMessages: WithParts[] | null = null
    if (persisted === null && sessionMeta.fork) {
        const inherited = await inheritForkSessionState(
            client,
            sessionId,
            sessionMeta.fork,
            messages,
            logger,
        )
        if (inherited) {
            persisted = inherited.persisted
            inheritedSyncMessages = inherited.syncMessages
        }
    }
    if (persisted === null) {
        return
    }

    state.prune.tools = loadPruneMap(persisted.prune.tools)
    state.prune.pendingToolTokens = persisted.prune.pendingToolTokens ?? 0
    state.prune.pendingDefaultToolIds = new Set(persisted.prune.pendingDefaultToolIds ?? [])
    state.prune.pendingArgumentToolIds = new Set(persisted.prune.pendingArgumentToolIds ?? [])
    state.prune.toolArguments = loadPruneMap(persisted.prune.toolArguments)
    state.prune.netToolIds = new Set(persisted.prune.netToolIds ?? [])
    state.prune.reasoning = loadPruneMap(persisted.prune.reasoning)
    state.prune.explicitTools = new Set(persisted.prune.explicitTools ?? [])
    state.prune.explicitToolArguments = new Set(persisted.prune.explicitToolArguments ?? [])
    state.prune.notifiedToolIds = new Set(persisted.prune.notifiedToolIds ?? [])
    state.prune.notifiedArgumentIds = new Set(persisted.prune.notifiedArgumentIds ?? [])
    state.prune.strippedReminderCallIds = new Set(persisted.prune.strippedReminderCallIds ?? [])
    state.prune.batches = Array.isArray(persisted.prune.batches) ? persisted.prune.batches : []
    state.prune.preview = persisted.prune.preview ?? null
    state.prune.messages = loadPruneMessagesState(persisted.prune.messages)
    if (persisted.pruneEpisode?.compaction === state.lastCompaction) {
        const { pending: _pending, delivered: _delivered, ...rest } =
            persisted.pruneEpisode as SessionState["pruneEpisode"] & { delivered?: unknown }
        state.pruneEpisode = rest
    }
    if (persisted.delegatedCompressEpisode?.compaction === state.lastCompaction) {
        const { pending: _pending, delivered: _delivered, ...rest } =
            persisted.delegatedCompressEpisode as SessionState["delegatedCompressEpisode"] & {
                delivered?: unknown
            }
        state.delegatedCompressEpisode = rest
    }
    if (persisted.delegatedCompressListing?.compaction === state.lastCompaction) {
        state.delegatedCompressListing = persisted.delegatedCompressListing
    }
    state.stats = { ...persisted.stats }
    if (
        typeof persisted.rawSystemPromptTokens === "number" &&
        Number.isFinite(persisted.rawSystemPromptTokens) &&
        persisted.rawSystemPromptTokens > 0
    ) {
        state.rawSystemPromptTokens = persisted.rawSystemPromptTokens
    }
    if (
        persisted.rawSystemPromptBreakdown &&
        typeof persisted.rawSystemPromptBreakdown === "object"
    ) {
        const b = persisted.rawSystemPromptBreakdown
        if (
            typeof b.instructions === "number" &&
            typeof b.agentAndEnv === "number"
        ) {
            const instructionFiles = sanitizeBreakdownItems(b.instructionFiles)
            const skillItems = sanitizeBreakdownItems(b.skillItems)
            const codeModeItems = sanitizeBreakdownItems(b.codeModeItems)
            const mcpInstructionItems = sanitizeBreakdownItems(b.mcpInstructionItems)
            state.rawSystemPromptBreakdown = {
                instructions: Math.max(0, b.instructions),
                ...(instructionFiles !== undefined ? { instructionFiles } : {}),
                ...(typeof b.skills === "number" && Number.isFinite(b.skills)
                    ? { skills: Math.max(0, b.skills) }
                    : {}),
                ...(typeof b.skillCount === "number" && Number.isFinite(b.skillCount)
                    ? { skillCount: Math.max(0, b.skillCount) }
                    : {}),
                ...(skillItems !== undefined ? { skillItems } : {}),
                agentAndEnv: Math.max(0, b.agentAndEnv),
                ...(typeof b.agentPrompt === "number" && Number.isFinite(b.agentPrompt)
                    ? { agentPrompt: Math.max(0, b.agentPrompt) }
                    : {}),
                ...(typeof b.agentName === "string" && b.agentName.trim()
                    ? { agentName: b.agentName.trim() }
                    : {}),
                ...(typeof b.agentPromptPath === "string" && b.agentPromptPath.trim()
                    ? { agentPromptPath: b.agentPromptPath.trim() }
                    : {}),
                ...(typeof b.codeMode === "number" && Number.isFinite(b.codeMode)
                    ? { codeMode: Math.max(0, b.codeMode) }
                    : {}),
                ...(codeModeItems !== undefined ? { codeModeItems } : {}),
                ...(typeof b.mcpInstructions === "number" && Number.isFinite(b.mcpInstructions)
                    ? { mcpInstructions: Math.max(0, b.mcpInstructions) }
                    : {}),
                ...(mcpInstructionItems !== undefined ? { mcpInstructionItems } : {}),
                ...(typeof b.envAndModel === "number" && Number.isFinite(b.envAndModel)
                    ? { envAndModel: Math.max(0, b.envAndModel) }
                    : {}),
                ...(typeof b.other === "number" && Number.isFinite(b.other)
                    ? { other: Math.max(0, b.other) }
                    : {}),
            }
        }
    }
    if (Array.isArray(persisted.rawToolSchemaGroups) && persisted.rawToolSchemaGroups.length > 0) {
        state.rawToolSchemaGroups = persisted.rawToolSchemaGroups
            .filter(
                (g) =>
                    g &&
                    typeof g.label === "string" &&
                    typeof g.tokens === "number" &&
                    Number.isFinite(g.tokens) &&
                    g.tokens >= 0,
            )
            .map((g) => {
                const tools = sanitizeBreakdownItems(g.tools)
                return {
                    label: g.label,
                    tokens: Math.max(0, g.tokens),
                    toolCount: typeof g.toolCount === "number" ? Math.max(0, g.toolCount) : 0,
                    ...(tools !== undefined ? { tools } : {}),
                }
            })
    }

    if (inheritedSyncMessages !== null) {
        syncCompressionBlocks(state, logger, inheritedSyncMessages)
        logger.info("Inherited DCP state from forked parent session", {
            sessionId,
            parentSessionId: sessionMeta.fork?.sessionID,
            tools: state.prune.tools.size,
            toolArguments: state.prune.toolArguments.size,
            reasoning: state.prune.reasoning.size,
            activeBlocks: state.prune.messages.activeBlockIds.size,
        })
        await saveSessionState(state, logger)
        return
    }

    const applied = applyPendingCompressionDurations(state)
    if (applied > 0) {
        await saveSessionState(state, logger)
    }
}

function sanitizeBreakdownItems(items: unknown): BreakdownItem[] | undefined {
    if (!Array.isArray(items)) return undefined
    return items
        .filter(
            (item): item is BreakdownItem =>
                Boolean(item) &&
                typeof item.label === "string" &&
                typeof item.tokens === "number" &&
                Number.isFinite(item.tokens) &&
                item.tokens >= 0,
        )
        .map((item) => ({
            label: item.label,
            tokens: Math.max(0, item.tokens),
        }))
}
