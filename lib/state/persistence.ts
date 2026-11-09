/**
 * State persistence module for DCP plugin.
 * Persists pruned tool IDs across sessions so they survive OpenCode restarts.
 * Storage location: ~/.local/share/opencode/storage/plugin/dcp/{sessionId}.json
 * Only IDs and estimates are stored, never original tool arguments. Older readers
 * may discard component metadata on save; downgrades do not preserve argument marks.
 */

import * as fs from "fs/promises"
import { existsSync } from "fs"
import { homedir } from "os"
import { join } from "path"
import type {
    CompressionBlock,
    ManualPruneBatch,
    PrunePreview,
    PrunedMessageEntry,
    SessionState,
    SessionStats,
    SystemPromptBreakdown,
    ToolSchemaGroup,
} from "./types"
import type { Logger } from "../logger"
import { serializePruneMessagesState } from "./utils"

/** Prune state as stored on disk */
export interface PersistedPruneMessagesState {
    byMessageId: Record<string, PrunedMessageEntry>
    blocksById: Record<string, CompressionBlock>
    activeBlockIds: number[]
    activeByAnchorMessageId: Record<string, number>
    nextBlockId: number
    nextRunId: number
}

export interface PersistedPrune {
    pendingToolTokens?: number
    pendingDefaultToolIds?: string[]
    pendingArgumentToolIds?: string[]
    tools?: Record<string, number>
    toolArguments?: Record<string, number>
    netToolIds?: string[]
    reasoning?: Record<string, number>
    messages?: PersistedPruneMessagesState
    explicitTools?: string[]
    explicitToolArguments?: string[]
    notifiedToolIds?: string[]
    notifiedArgumentIds?: string[]
    batches?: ManualPruneBatch[]
    preview?: PrunePreview | null
}

export interface PersistedNudges {
    contextLimitAnchors: string[]
    turnNudgeAnchors?: string[]
    iterationNudgeAnchors?: string[]
}

export interface PersistedSessionState {
    pruneEpisode?: SessionState["pruneEpisode"]
    delegatedCompressEpisode?: SessionState["delegatedCompressEpisode"]
    delegatedCompressListing?: SessionState["delegatedCompressListing"]
    sessionName?: string
    manualMode?: boolean
    rawSystemPromptTokens?: number
    rawSystemPromptBreakdown?: SystemPromptBreakdown
    rawToolSchemaGroups?: ToolSchemaGroup[]
    prune: PersistedPrune
    nudges: PersistedNudges
    stats: SessionStats
    lastUpdated: string
}

const STORAGE_DIR = join(
    process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
    "opencode",
    "storage",
    "plugin",
    "dcp",
)

async function ensureStorageDir(): Promise<void> {
    if (!existsSync(STORAGE_DIR)) {
        await fs.mkdir(STORAGE_DIR, { recursive: true })
    }
}

function getSessionFilePath(sessionId: string): string {
    return join(STORAGE_DIR, `${sessionId}.json`)
}

async function writePersistedSessionState(
    sessionId: string,
    state: PersistedSessionState,
    logger: Logger,
): Promise<void> {
    await ensureStorageDir()

    const filePath = getSessionFilePath(sessionId)
    const content = JSON.stringify(state, null, 2)
    await fs.writeFile(filePath, content, "utf-8")

    logger.info("Saved session state to disk", {
        sessionId,
        totalTokensSaved: state.stats.totalPruneTokens,
    })
}

export async function saveSessionState(
    sessionState: SessionState,
    logger: Logger,
    sessionName?: string,
): Promise<void> {
    try {
        if (!sessionState.sessionId) {
            return
        }

        const state: PersistedSessionState = {
            pruneEpisode: sessionState.pruneEpisode,
            delegatedCompressEpisode: sessionState.delegatedCompressEpisode,
            delegatedCompressListing: sessionState.delegatedCompressListing,
            sessionName: sessionName,
            manualMode: !!sessionState.manualMode,
            ...(typeof sessionState.rawSystemPromptTokens === "number" &&
            Number.isFinite(sessionState.rawSystemPromptTokens) &&
            sessionState.rawSystemPromptTokens > 0
                ? { rawSystemPromptTokens: sessionState.rawSystemPromptTokens }
                : {}),
            ...(sessionState.rawSystemPromptBreakdown
                ? { rawSystemPromptBreakdown: sessionState.rawSystemPromptBreakdown }
                : {}),
            ...(sessionState.rawToolSchemaGroups && sessionState.rawToolSchemaGroups.length > 0
                ? { rawToolSchemaGroups: sessionState.rawToolSchemaGroups }
                : {}),
            prune: {
                pendingToolTokens: sessionState.prune.pendingToolTokens,
                pendingDefaultToolIds: [...sessionState.prune.pendingDefaultToolIds],
                pendingArgumentToolIds: [...sessionState.prune.pendingArgumentToolIds],
                tools: Object.fromEntries(sessionState.prune.tools),
                toolArguments: Object.fromEntries(sessionState.prune.toolArguments),
                netToolIds: Array.from(sessionState.prune.netToolIds),
                reasoning: Object.fromEntries(sessionState.prune.reasoning),
                messages: serializePruneMessagesState(sessionState.prune.messages),
                explicitTools: Array.from(sessionState.prune.explicitTools),
                explicitToolArguments: Array.from(sessionState.prune.explicitToolArguments),
                notifiedToolIds: Array.from(sessionState.prune.notifiedToolIds),
                notifiedArgumentIds: Array.from(sessionState.prune.notifiedArgumentIds),
                batches: sessionState.prune.batches,
                preview: sessionState.prune.preview,
            },
            nudges: {
                contextLimitAnchors: Array.from(sessionState.nudges.contextLimitAnchors),
                turnNudgeAnchors: Array.from(sessionState.nudges.turnNudgeAnchors),
                iterationNudgeAnchors: Array.from(sessionState.nudges.iterationNudgeAnchors),
            },
            stats: sessionState.stats,
            lastUpdated: new Date().toISOString(),
        }

        await writePersistedSessionState(sessionState.sessionId, state, logger)
    } catch (error: any) {
        logger.error("Failed to save session state", {
            sessionId: sessionState.sessionId,
            error: error?.message,
        })
    }
}

/**
 * Load ID-only state, normalizing optional component metadata without granting
 * argument removal from malformed records. Returns null on invalid core state or
 * I/O/JSON errors. Callers serialize initialization of each mutable session.
 */
export async function loadSessionState(
    sessionId: string,
    logger: Logger,
): Promise<PersistedSessionState | null> {
    try {
        const filePath = getSessionFilePath(sessionId)

        if (!existsSync(filePath)) {
            return null
        }

        const content = await fs.readFile(filePath, "utf-8")
        const state = JSON.parse(content) as PersistedSessionState

        const hasPruneTools = state?.prune?.tools && typeof state.prune.tools === "object"
        const hasPruneMessages = state?.prune?.messages && typeof state.prune.messages === "object"
        const hasNudgeFormat = state?.nudges && typeof state.nudges === "object"
        if (
            !state ||
            !state.prune ||
            !hasPruneTools ||
            !hasPruneMessages ||
            !state.stats ||
            !hasNudgeFormat
        ) {
            logger.warn("Invalid session state file, ignoring", {
                sessionId: sessionId,
            })
            return null
        }

        const rawContextLimitAnchors = Array.isArray(state.nudges.contextLimitAnchors)
            ? state.nudges.contextLimitAnchors
            : []
        const validAnchors = rawContextLimitAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedAnchors = [...new Set(validAnchors)]
        if (validAnchors.length !== rawContextLimitAnchors.length) {
            logger.warn("Filtered out malformed contextLimitAnchors entries", {
                sessionId: sessionId,
                original: rawContextLimitAnchors.length,
                valid: validAnchors.length,
            })
        }
        state.nudges.contextLimitAnchors = dedupedAnchors

        const rawTurnNudgeAnchors = Array.isArray(state.nudges.turnNudgeAnchors)
            ? state.nudges.turnNudgeAnchors
            : []
        const validSoftAnchors = rawTurnNudgeAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedSoftAnchors = [...new Set(validSoftAnchors)]
        if (validSoftAnchors.length !== rawTurnNudgeAnchors.length) {
            logger.warn("Filtered out malformed turnNudgeAnchors entries", {
                sessionId: sessionId,
                original: rawTurnNudgeAnchors.length,
                valid: validSoftAnchors.length,
            })
        }
        state.nudges.turnNudgeAnchors = dedupedSoftAnchors

        const rawIterationNudgeAnchors = Array.isArray(state.nudges.iterationNudgeAnchors)
            ? state.nudges.iterationNudgeAnchors
            : []
        const validIterationAnchors = rawIterationNudgeAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedIterationAnchors = [...new Set(validIterationAnchors)]
        if (validIterationAnchors.length !== rawIterationNudgeAnchors.length) {
            logger.warn("Filtered out malformed iterationNudgeAnchors entries", {
                sessionId: sessionId,
                original: rawIterationNudgeAnchors.length,
                valid: validIterationAnchors.length,
            })
        }
        state.nudges.iterationNudgeAnchors = dedupedIterationAnchors

        normalizeComponentState(state)

        logger.info("Loaded session state from disk", {
            sessionId: sessionId,
        })

        return state
    } catch (error: any) {
        logger.warn("Failed to load session state", {
            sessionId: sessionId,
            error: error?.message,
        })
        return null
    }
}

function isFiniteEstimate(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value)
}

function validIds(value: unknown): string[] {
    return Array.isArray(value) && value.every((id) => typeof id === "string")
        ? [...new Set(value)]
        : []
}

// Fail closed for the entire authorization map rather than enabling a valid-looking
// fragment of corrupt optional data. Never log the rejected record's contents.
function validArgumentMap(value: unknown): Record<string, number> {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {}
    const entries = Object.entries(value)
    return entries.every(([, tokens]) => isFiniteEstimate(tokens))
        ? Object.fromEntries(entries)
        : {}
}

function normalizeComponentState(state: PersistedSessionState): void {
    const versioned = state.stats.accountingVersion === 2
    const defaultKnown = versioned && isFiniteEstimate(state.stats.toolDefaultPruneTokens)
    const argumentsKnown = versioned && isFiniteEstimate(state.stats.toolArgumentPruneTokens)
    state.prune.toolArguments = versioned ? validArgumentMap(state.prune.toolArguments) : {}
    state.prune.netToolIds = versioned
        ? validIds(state.prune.netToolIds).filter((id) =>
              Object.hasOwn(state.prune.tools ?? {}, id),
          )
        : []
    state.prune.explicitToolArguments = validIds(state.prune.explicitToolArguments).filter((id) =>
        Object.hasOwn(state.prune.toolArguments!, id),
    )
    state.prune.notifiedArgumentIds = validIds(state.prune.notifiedArgumentIds).filter((id) =>
        Object.hasOwn(state.prune.toolArguments!, id),
    )
    const pendingValid = versioned && isFiniteEstimate(state.prune.pendingToolTokens)
    state.prune.pendingToolTokens = pendingValid ? state.prune.pendingToolTokens : 0
    state.prune.pendingDefaultToolIds = pendingValid
        ? validIds(state.prune.pendingDefaultToolIds).filter((id) =>
              state.prune.netToolIds!.includes(id),
          )
        : []
    state.prune.pendingArgumentToolIds = pendingValid
        ? validIds(state.prune.pendingArgumentToolIds).filter((id) =>
              Object.hasOwn(state.prune.toolArguments!, id),
          )
        : []
    state.prune.batches = Array.isArray(state.prune.batches)
        ? state.prune.batches
              .filter((batch) => batch && typeof batch === "object" && !Array.isArray(batch))
              .map((batch) => {
                  const {
                      argumentToolIds,
                      defaultEstTokens,
                      argumentEstTokens,
                      accountingVersion,
                      ...base
                  } = batch
                  const idsValid =
                      argumentToolIds === undefined ||
                      (Array.isArray(argumentToolIds) &&
                          argumentToolIds.every((id) => typeof id === "string"))
                  if (
                      accountingVersion !== 2 ||
                      !idsValid ||
                      (defaultEstTokens !== undefined && !isFiniteEstimate(defaultEstTokens)) ||
                      (argumentEstTokens !== undefined && !isFiniteEstimate(argumentEstTokens))
                  )
                      return base
                  return {
                      ...base,
                      accountingVersion,
                      ...(argumentToolIds === undefined ? {} : { argumentToolIds }),
                      ...(defaultEstTokens === undefined ? {} : { defaultEstTokens }),
                      ...(argumentEstTokens === undefined ? {} : { argumentEstTokens }),
                  }
              })
        : []
    if (
        state.prune.preview &&
        typeof state.prune.preview === "object" &&
        state.prune.preview.toolArguments !== undefined
    ) {
        state.prune.preview.toolArguments = state.prune.preview.toolArguments === true
    }
    const pruneTokenCounter = isFiniteEstimate(state.stats.pruneTokenCounter)
        ? state.stats.pruneTokenCounter
        : 0
    const totalPruneTokens = isFiniteEstimate(state.stats.totalPruneTokens)
        ? state.stats.totalPruneTokens
        : 0
    const netIds = new Set(state.prune.netToolIds)
    const unknownMarks = Object.keys(state.prune.tools ?? {}).some((id) => !netIds.has(id))
    const unknownBatches = state.prune.batches.some(
        (batch) =>
            batch.accountingVersion !== 2 && (batch.toolIds?.length > 0 || batch.estTokens !== 0),
    )
    state.stats = {
        pruneTokenCounter,
        totalPruneTokens,
        accountingVersion: 2,
        toolDefaultPruneTokens: defaultKnown ? state.stats.toolDefaultPruneTokens : 0,
        toolArgumentPruneTokens: argumentsKnown ? state.stats.toolArgumentPruneTokens : 0,
        hasLegacyEstimates:
            state.stats.hasLegacyEstimates === true ||
            unknownMarks ||
            unknownBatches ||
            ((!defaultKnown || !argumentsKnown) &&
                (pruneTokenCounter !== 0 || totalPruneTokens !== 0)),
    }
}

function emptyPersistedState(manualMode: boolean): PersistedSessionState {
    return {
        manualMode,
        prune: {
            tools: {},
            reasoning: {},
            messages: {
                byMessageId: {},
                blocksById: {},
                activeBlockIds: [],
                activeByAnchorMessageId: {},
                nextBlockId: 1,
                nextRunId: 1,
            },
        },
        nudges: {
            contextLimitAnchors: [],
            turnNudgeAnchors: [],
            iterationNudgeAnchors: [],
        },
        stats: {
            pruneTokenCounter: 0,
            totalPruneTokens: 0,
            accountingVersion: 2,
            toolDefaultPruneTokens: 0,
            toolArgumentPruneTokens: 0,
            hasLegacyEstimates: false,
        },
        lastUpdated: new Date().toISOString(),
    }
}

export async function loadManualModeSetting(
    sessionId: string,
    logger: Logger,
): Promise<boolean | undefined> {
    const state = await loadSessionState(sessionId, logger)
    return typeof state?.manualMode === "boolean" ? state.manualMode : undefined
}

export async function saveManualModeSetting(
    sessionId: string,
    manualMode: boolean,
    logger: Logger,
): Promise<void> {
    const existing = await loadSessionState(sessionId, logger)
    const state = existing ?? emptyPersistedState(manualMode)
    state.manualMode = manualMode
    state.lastUpdated = new Date().toISOString()
    await writePersistedSessionState(sessionId, state, logger)
}

export interface AggregatedStats {
    totalTokens: number
    totalTools: number
    totalMessages: number
    sessionCount: number
    toolDefaultPruneTokens: number
    toolArgumentPruneTokens: number
    hasArgumentPrunes: boolean
    hasLegacyEstimates: boolean
}

/** Aggregate persisted per-session snapshots once, preserving signed known subsets
 * and unverified history. Read-only; invalid records/I/O are logged or skipped.
 * Concurrent writers may produce a later snapshot on a subsequent read.
 */
export async function loadAllSessionStats(logger: Logger): Promise<AggregatedStats> {
    const result: AggregatedStats = {
        totalTokens: 0,
        totalTools: 0,
        totalMessages: 0,
        sessionCount: 0,
        toolDefaultPruneTokens: 0,
        toolArgumentPruneTokens: 0,
        hasArgumentPrunes: false,
        hasLegacyEstimates: false,
    }

    try {
        if (!existsSync(STORAGE_DIR)) {
            return result
        }

        const files = await fs.readdir(STORAGE_DIR)
        const jsonFiles = files.filter((f) => f.endsWith(".json"))

        for (const file of jsonFiles) {
            try {
                const filePath = join(STORAGE_DIR, file)
                const content = await fs.readFile(filePath, "utf-8")
                const state = JSON.parse(content) as PersistedSessionState

                if (isFiniteEstimate(state?.stats?.totalPruneTokens) && state?.prune) {
                    normalizeComponentState(state)
                    const tools = new Set([
                        ...Object.keys(state.prune.tools ?? {}),
                        ...Object.keys(state.prune.toolArguments ?? {}),
                    ])
                    if (
                        state.stats.totalPruneTokens === 0 &&
                        state.stats.toolDefaultPruneTokens === 0 &&
                        state.stats.toolArgumentPruneTokens === 0 &&
                        tools.size === 0 &&
                        !Object.keys(state.prune.messages?.byMessageId ?? {}).length
                    )
                        continue
                    result.totalTokens += state.stats.totalPruneTokens
                    result.totalTools += tools.size
                    result.toolDefaultPruneTokens += state.stats.toolDefaultPruneTokens
                    result.toolArgumentPruneTokens += state.stats.toolArgumentPruneTokens
                    result.hasArgumentPrunes ||=
                        Object.keys(state.prune.toolArguments ?? {}).length > 0 ||
                        state.stats.toolArgumentPruneTokens !== 0
                    result.hasLegacyEstimates ||= state.stats.hasLegacyEstimates
                    result.totalMessages += state.prune.messages?.byMessageId
                        ? Object.keys(state.prune.messages.byMessageId).length
                        : 0
                    result.sessionCount++
                }
            } catch {
                // Skip invalid files
            }
        }

        logger.debug("Loaded all-time stats", result)
    } catch (error: any) {
        logger.warn("Failed to load all-time stats", { error: error?.message })
    }

    return result
}
