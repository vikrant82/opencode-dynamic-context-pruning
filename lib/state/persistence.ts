/**
 * State persistence module for DCP plugin.
 * Persists pruned tool IDs across sessions so they survive OpenCode restarts.
 * Storage location: ~/.local/share/opencode/storage/plugin/dcp/{sessionId}.json
 * Only IDs and estimates are stored, never original tool arguments. Older readers
 * may discard component metadata on save; downgrades do not preserve argument marks.
 */

import { randomUUID } from "node:crypto"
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
    strippedReminderCallIds?: string[]
    batches?: ManualPruneBatch[]
    preview?: PrunePreview | null
}

export interface PersistedSessionState {
    pruneEpisode?: SessionState["pruneEpisode"]
    delegatedCompressEpisode?: SessionState["delegatedCompressEpisode"]
    delegatedCompressListing?: SessionState["delegatedCompressListing"]
    sessionName?: string
    rawSystemPromptTokens?: number
    rawSystemPromptBreakdown?: SystemPromptBreakdown
    rawToolSchemaGroups?: ToolSchemaGroup[]
    prune: PersistedPrune
    stats: SessionStats
    lastUpdated: string
}

/**
 * Resolves `<XDG_DATA_HOME || ~/.local/share>/opencode/storage/plugin/dcp`
 * dynamically on each call so runtime or per-test `XDG_DATA_HOME` overrides
 * are always honored.
 */
function getStorageDir(): string {
    return join(
        process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
        "opencode",
        "storage",
        "plugin",
        "dcp",
    )
}

async function ensureStorageDir(storageDir: string = getStorageDir()): Promise<void> {
    if (!existsSync(storageDir)) {
        await fs.mkdir(storageDir, { recursive: true })
    }
}

function getSessionFilePath(sessionId: string): string {
    return join(getStorageDir(), `${sessionId}.json`)
}

const pendingWritesByFile = new Map<string, Promise<void>>()

async function writePersistedSessionState(
    sessionId: string,
    state: PersistedSessionState,
    logger: Logger,
): Promise<void> {
    const storageDir = getStorageDir()
    const filePath = join(storageDir, `${sessionId}.json`)
    const content = JSON.stringify(state, null, 2)
    const previous = pendingWritesByFile.get(filePath) ?? Promise.resolve()

    const current = previous
        .catch(() => {})
        .then(async () => {
            await ensureStorageDir(storageDir)
            const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`
            try {
                await fs.writeFile(tempPath, content, "utf-8")
                await fs.rename(tempPath, filePath)
            } catch (error) {
                await fs.unlink(tempPath).catch(() => {})
                throw error
            }

            logger.info("Saved session state to disk", {
                sessionId,
                totalTokensSaved: state.stats.totalPruneTokens,
            })
        })

    const tracked = current
        .catch(() => {})
        .finally(() => {
            if (pendingWritesByFile.get(filePath) === tracked) {
                pendingWritesByFile.delete(filePath)
            }
        })
    pendingWritesByFile.set(filePath, tracked)
    await current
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
                strippedReminderCallIds: Array.from(sessionState.prune.strippedReminderCallIds),
                batches: sessionState.prune.batches,
                preview: sessionState.prune.preview,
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
        const pending = pendingWritesByFile.get(filePath)
        if (pending) {
            await pending.catch(() => {})
        }

        if (!existsSync(filePath)) {
            return null
        }

        const content = await fs.readFile(filePath, "utf-8")
        const state = JSON.parse(content) as PersistedSessionState

        const hasPruneTools = state?.prune?.tools && typeof state.prune.tools === "object"
        const hasPruneMessages = state?.prune?.messages && typeof state.prune.messages === "object"
        if (
            !state ||
            !state.prune ||
            !hasPruneTools ||
            !hasPruneMessages ||
            !state.stats
        ) {
            logger.warn("Invalid session state file, ignoring", {
                sessionId: sessionId,
            })
            return null
        }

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
    state.prune.strippedReminderCallIds = validIds(state.prune.strippedReminderCallIds)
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
                      reasoningCount,
                      reasoningTokens,
                      ...base
                  } = batch
                  const sanitizedReasoning = {
                      ...(typeof reasoningCount === "number" &&
                      Number.isInteger(reasoningCount) &&
                      reasoningCount >= 0
                          ? { reasoningCount }
                          : {}),
                      ...(isFiniteEstimate(reasoningTokens) && reasoningTokens >= 0
                          ? { reasoningTokens }
                          : {}),
                  }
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
                      return { ...base, ...sanitizedReasoning }
                  return {
                      ...base,
                      ...sanitizedReasoning,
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
        const storageDir = getStorageDir()
        if (!existsSync(storageDir)) {
            return result
        }

        const files = await fs.readdir(storageDir)
        const jsonFiles = files.filter((f) => f.endsWith(".json"))

        for (const file of jsonFiles) {
            try {
                const filePath = join(storageDir, file)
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
