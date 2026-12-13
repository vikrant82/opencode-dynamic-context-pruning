import type { CompressionTimingState } from "../compress/timing"
import { Message, Part } from "@opencode-ai/sdk/v2"

export interface WithParts {
    info: Message
    parts: Part[]
}

export type ToolStatus = "pending" | "running" | "completed" | "error"

export interface ToolParameterEntry {
    tool: string
    parameters: any
    status?: ToolStatus
    error?: string
    turn: number
    tokenCount?: number
}

export interface SessionStats {
    pruneTokenCounter: number
    totalPruneTokens: number
    accountingVersion: 2
    toolDefaultPruneTokens: number
    toolArgumentPruneTokens: number
    hasLegacyEstimates: boolean
}

/** Effective component marks; explicit flags retain existing protection semantics. */
export interface ToolPruneEffects {
    defaultPruned: boolean
    argumentsPruned: boolean
    explicitDefault: boolean
    explicitArguments: boolean
}

/** Signed finite payload estimates; semantic changes can have a zero token delta. */
export interface ToolPruneDelta {
    defaultTokens: number
    argumentTokens: number
    totalTokens: number
    defaultChanged: boolean
    argumentsChanged: boolean
}

export interface PrunedMessageEntry {
    tokenCount: number
    allBlockIds: number[]
    activeBlockIds: number[]
}

export type CompressionMode = "range"

export type ArtifactFileOp = "write" | "edit" | "patch" | "delete" | "move"

export interface ArtifactModifiedFile {
    path: string
    ops: ArtifactFileOp[]
    count: number
}

export interface ArtifactCommandOutcome {
    command: string
    lastStatus: "ok" | "error"
    summaryLine?: string
    failCount: number
    runCount: number
}

export interface ArtifactPinnedConstraint {
    messageRef: string
    messageId?: string
    text: string
}

export interface BlockArtifacts {
    modifiedFiles: ArtifactModifiedFile[]
    inspectedFiles: string[]
    symbols: string[]
    commands: ArtifactCommandOutcome[]
    constraints: ArtifactPinnedConstraint[]
}

export interface CompressionBlock {
    blockId: number
    runId: number
    active: boolean
    deactivatedByUser: boolean
    compressedTokens: number
    summaryTokens: number
    durationMs: number
    mode?: CompressionMode
    topic: string
    batchTopic?: string
    startId: string
    endId: string
    anchorMessageId: string
    compressMessageId: string
    compressCallId?: string
    includedBlockIds: number[]
    consumedBlockIds: number[]
    parentBlockIds: number[]
    directMessageIds: string[]
    directToolIds: string[]
    effectiveMessageIds: string[]
    effectiveToolIds: string[]
    createdAt: number
    deactivatedAt?: number
    deactivatedByBlockId?: number
    summary: string
    artifacts?: BlockArtifacts
}

export interface PruneMessagesState {
    byMessageId: Map<string, PrunedMessageEntry>
    blocksById: Map<number, CompressionBlock>
    activeBlockIds: Set<number>
    activeByAnchorMessageId: Map<string, number>
    nextBlockId: number
    nextRunId: number
}

export interface ManualPruneBatch {
    id: number
    at: string
    selector: string
    toolIds: string[]
    estTokens: number
    argumentToolIds?: string[]
    defaultEstTokens?: number
    argumentEstTokens?: number
    reasoningCount?: number
    reasoningTokens?: number
    accountingVersion?: 2
}

export interface PruneRowsSpec {
    rows: number[]
    includeTail: boolean
    includeUnlisted?: boolean
}

export interface PrunePreviewGroup {
    tool: string
    ids: string[]
}

export interface PrunePreview {
    olderThan: number
    toolGlobs?: string[]
    rowsSpec?: PruneRowsSpec
    listingId?: string
    groups: PrunePreviewGroup[]
    /** Informational only: an apply request must explicitly opt in again. */
    toolArguments?: boolean
}

export interface Prune {
    /** Signed known contribution to the unflushed counter, not cumulative history. */
    pendingToolTokens: number
    pendingDefaultToolIds: Set<string>
    pendingArgumentToolIds: Set<string>
    tools: Map<string, number>
    toolArguments: Map<string, number>
    netToolIds: Set<string>
    reasoning: Map<string, number>
    strippedReminderCallIds: Set<string>
    messages: PruneMessagesState
    explicitTools: Set<string>
    explicitToolArguments: Set<string>
    notifiedToolIds: Set<string>
    notifiedArgumentIds: Set<string>
    batches: ManualPruneBatch[]
    preview: PrunePreview | null
}

export interface MessageIdState {
    byRawId: Map<string, string>
    byRef: Map<string, string>
    nextRef: number
}

export interface BreakdownItem {
    label: string
    tokens: number
}

export interface SystemPromptBreakdown {
    instructions: number
    instructionFiles?: BreakdownItem[]
    skills?: number
    skillCount?: number
    skillItems?: BreakdownItem[]
    agentAndEnv: number
    agentPrompt?: number
    agentName?: string
    agentPromptPath?: string
    codeMode?: number
    codeModeItems?: BreakdownItem[]
    mcpInstructions?: number
    mcpInstructionItems?: BreakdownItem[]
    envAndModel?: number
    other?: number
}

export interface ToolSchemaGroup {
    label: string
    tokens: number
    toolCount: number
    tools?: BreakdownItem[]
}

export interface DelegatedCompressListingRow {
    row: number
    title: string
    summary?: string
    messageIds: string[]
    startMessageId: string
    endMessageId: string
    messageCount: number
    turnCount: number
    remainingTokens: number
    lastActiveTurnsAgo: number
    topTools: Array<[string, number]>
    topFiles: string[]
    fingerprints: Record<string, string>
}

export interface DelegatedCompressListing {
    id: string
    createdAt: number
    compaction: number
    clusteredByLlm?: boolean
    rows: DelegatedCompressListingRow[]
}

export interface SessionState {
    inFlightCompress?: {
        initPromise?: Promise<void>
        messageIds: Set<string>
        toolIds: Set<string>
    }
    pruneEpisode?: {
        baseline?: number
        notifiedReportKey?: string
        notifiedUserMessageId?: string
        awaitingReportAfter?: string
        appliedHistoryIds?: string[]
        pending?: string
        compaction: number
    }
    delegatedCompressEpisode?: {
        baseline?: number
        notifiedReportKey?: string
        notifiedUserMessageId?: string
        awaitingReportAfter?: string
        appliedHistoryIds?: string[]
        pending?: string
        compaction: number
    }
    delegatedCompressListing?: DelegatedCompressListing
    sessionId: string | null
    isSubAgent: boolean
    prune: Prune
    stats: SessionStats
    compressionTiming: CompressionTimingState
    toolParameters: Map<string, ToolParameterEntry>
    messageIds: MessageIdState
    lastCompaction: number
    currentTurn: number
    modelContextLimit: number | undefined
    systemPromptTokens: number | undefined
    rawSystemPromptTokens: number | undefined
    rawSystemPromptBreakdown?: SystemPromptBreakdown
    rawToolSchemaGroups?: ToolSchemaGroup[]
}
