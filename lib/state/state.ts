import type { SessionState, ToolParameterEntry, WithParts } from "./types"
import type { Logger } from "../logger"
import { applyPendingCompressionDurations } from "../compress/timing"
import { loadManualModeSetting, loadSessionState, saveSessionState } from "./persistence"
import {
    isSubAgentSession,
    findLastCompactionTimestamp,
    countTurns,
    resetOnCompaction,
    createPruneMessagesState,
    loadPruneMessagesState,
    loadPruneMap,
    collectTurnNudgeAnchors,
} from "./utils"
import { getLastUserMessage } from "../messages/query"
import type { SessionStateStore } from "./store"

export const checkSession = async (
    client: any,
    store: SessionStateStore,
    logger: Logger,
    messages: WithParts[],
    manualModeDefault: boolean,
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
                manualModeDefault,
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
    await refreshManualMode(state, lastSessionId, logger, manualModeDefault)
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
        manualMode: false,
        compressPermission: undefined,
        pendingManualTrigger: null,
        prune: {
            pendingToolTokens: 0,
            pendingDefaultToolIds: new Set<string>(),
            pendingArgumentToolIds: new Set<string>(),
            tools: new Map<string, number>(),
            toolArguments: new Map<string, number>(),
            netToolIds: new Set<string>(),
            reasoning: new Map<string, number>(),
            messages: createPruneMessagesState(),
            explicitTools: new Set<string>(),
            explicitToolArguments: new Set<string>(),
            notifiedToolIds: new Set<string>(),
            notifiedArgumentIds: new Set<string>(),
            batches: [],
            preview: null,
        },
        nudges: {
            contextLimitAnchors: new Set<string>(),
            turnNudgeAnchors: new Set<string>(),
            iterationNudgeAnchors: new Set<string>(),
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
        subAgentResultCache: new Map<string, string>(),
        toolIdList: [],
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
    state.pruneEpisode = undefined
    state.delegatedCompressEpisode = undefined
    state.delegatedCompressListing = undefined
    state.sessionId = null
    state.isSubAgent = false
    state.manualMode = false
    state.compressPermission = undefined
    state.pendingManualTrigger = null
    state.prune = {
        pendingToolTokens: 0,
        pendingDefaultToolIds: new Set<string>(),
        pendingArgumentToolIds: new Set<string>(),
        tools: new Map<string, number>(),
        toolArguments: new Map<string, number>(),
        netToolIds: new Set<string>(),
        reasoning: new Map<string, number>(),
        messages: createPruneMessagesState(),
        explicitTools: new Set<string>(),
        explicitToolArguments: new Set<string>(),
        notifiedToolIds: new Set<string>(),
        notifiedArgumentIds: new Set<string>(),
        batches: [],
        preview: null,
    }
    state.nudges = {
        contextLimitAnchors: new Set<string>(),
        turnNudgeAnchors: new Set<string>(),
        iterationNudgeAnchors: new Set<string>(),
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
    state.subAgentResultCache.clear()
    state.toolIdList = []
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

export async function ensureSessionInitialized(
    client: any,
    state: SessionState,
    sessionId: string,
    logger: Logger,
    messages: WithParts[],
    manualModeEnabled: boolean,
): Promise<void> {
    if (state.sessionId === sessionId) {
        return
    }

    // logger.info("session ID = " + sessionId)
    // logger.info("Initializing session state", { sessionId: sessionId })

    resetSessionState(state)
    state.manualMode = manualModeEnabled ? "active" : false
    state.sessionId = sessionId

    const isSubAgent = await isSubAgentSession(client, sessionId)
    state.isSubAgent = isSubAgent
    // logger.info("isSubAgent = " + isSubAgent)

    state.lastCompaction = findLastCompactionTimestamp(messages)
    state.currentTurn = countTurns(state, messages)
    state.nudges.turnNudgeAnchors = collectTurnNudgeAnchors(messages)

    const persisted = await loadSessionState(sessionId, logger)
    if (persisted === null) {
        return
    }

    if (typeof persisted.manualMode === "boolean") {
        state.manualMode = persisted.manualMode ? "active" : false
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
    state.nudges.contextLimitAnchors = new Set<string>(persisted.nudges.contextLimitAnchors || [])
    state.nudges.turnNudgeAnchors = new Set<string>([
        ...state.nudges.turnNudgeAnchors,
        ...(persisted.nudges.turnNudgeAnchors || []),
    ])
    state.nudges.iterationNudgeAnchors = new Set<string>(
        persisted.nudges.iterationNudgeAnchors || [],
    )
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
            typeof b.agentAndEnv === "number" &&
            typeof b.dcpPrompt === "number"
        ) {
            state.rawSystemPromptBreakdown = {
                instructions: Math.max(0, b.instructions),
                agentAndEnv: Math.max(0, b.agentAndEnv),
                dcpPrompt: Math.max(0, b.dcpPrompt),
            }
        }
    }
    if (Array.isArray(persisted.rawToolSchemaGroups) && persisted.rawToolSchemaGroups.length > 0) {
        state.rawToolSchemaGroups = persisted.rawToolSchemaGroups.filter(
            (g) =>
                g &&
                typeof g.label === "string" &&
                typeof g.tokens === "number" &&
                Number.isFinite(g.tokens) &&
                g.tokens >= 0,
        )
    }

    const applied = applyPendingCompressionDurations(state)
    if (applied > 0) {
        await saveSessionState(state, logger)
    }
}

export async function refreshManualMode(
    state: SessionState,
    sessionId: string,
    logger: Logger,
    manualModeDefault: boolean,
): Promise<void> {
    if (state.manualMode === "compress-pending") {
        return
    }

    const persisted = await loadManualModeSetting(sessionId, logger)
    const enabled = persisted ?? manualModeDefault
    state.manualMode = enabled ? "active" : false
}
