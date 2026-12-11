/**
 * DCP Compress Topics Command
 * Lists high-level compressible conversation topics with message ranges,
 * remaining uncompressed token counts, and ready-to-run dcp_compress commands.
 *
 * Usage:
 *   /dcp topics          - Use the configured side model when enabled
 *   /dcp topics --local  - Instant local topic breakdown
 */

import { basename } from "path"
import type { Logger } from "../logger"
import type { PluginConfig } from "../config"
import type { CompressionBlock, SessionState, WithParts } from "../state"
import { saveSessionState } from "../state"
import { buildListingFromTopics } from "../delegated-compress"
import { assignMessageRefs, formatBlockRef, parseMessageRef } from "../message-ids"
import { isPeerDispatchToolName, isSubagentToolName } from "../protected-patterns"
import { syncCompressionBlocks } from "../messages"
import { syncToolCache } from "../state/tool-cache"
import {
    getLastRealUserMessageIndex,
    isIgnoredUserMessage,
    isPeerMessageEnvelopePart,
    splitPeerMessageEnvelope,
} from "../messages/query"
import { isMessageCompacted } from "../state/utils"
import { countRemainingMessageTokens } from "../compress/search"
import {
    countAllMessageTokens,
    getCurrentParams,
    getTokenCalibrationScale,
    scaleTokenCount,
} from "../token-utils"
import { sendIgnoredMessage } from "../ui/notification"
import { formatTokenCount } from "../ui/utils"

export interface TopicsCommandContext {
    client: any
    state: SessionState
    config: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
    args?: string[]
    timeoutMs?: number
}

export interface CompressibleTopicSegment {
    startRef: string
    endRef: string
    startMessageId: string
    endMessageId: string
    messageIds: string[]
    messageCount: number
    turnCount: number
    lastActiveTurnsAgo: number
    remainingTokens: number
    prunedTokens: number
    title: string
    summary?: string
    topTools: Array<[string, number]>
    topFiles: string[]
    normalizedFiles?: string[]
}

export interface TurnEntry {
    islandId: number
    turnIndex: number
    turnsAgo: number
    startRef: string
    endRef: string
    messageIds: string[]
    refs: string[]
    remainingTokens: number
    rawTokens: number
    userPromptLine: string
    turnSummary?: string
    assistantSummary?: string
    peerTask?: string
    subagentTask?: string
    skillName?: string
    isPeerContinuation: boolean
    toolCounts: Map<string, number>
    files: Set<string>
    normalizedFiles: Set<string>
}

const MIN_STANDALONE_TURN_TOKENS = 400
const MAX_LOCAL_TOPICS_PER_ISLAND = 8
const SEARCH_SCOPE_TOOLS = new Set([
    "grep",
    "glob",
    "serena_search_for_pattern",
    "codebase-memory-mcp_search_code",
])

/** Compare full normalized paths; only absolute/relative pairs permit suffix matches. */
export function topicPathsOverlap(a: string, b: string): boolean {
    if (a === b) return true
    const absolute = (path: string) => path.startsWith("/") || /^[A-Za-z]:\//.test(path)
    if (absolute(a) === absolute(b)) return false
    const [full, relative] = absolute(a) ? [a, b] : [b, a]
    return full.endsWith(`/${relative}`)
}

/**
 * Return `true` when `msg` is a non-ignored `user` continuation message (such as a synthetic
 * skill/system injection or a non-synthetic `<skill_content>` payload) rather than a turn-starting
 * human, `[Peer message]`, `[Dedicated pair]`, or `<subagent>` message.
 */
export function isContinuationUserMessage(msg: WithParts): boolean {
    if (!msg?.info?.id || msg.info.id.startsWith("msg_dcp_summary_")) {
        return false
    }
    if (msg.info.role !== "user" || isIgnoredUserMessage(msg)) {
        return false
    }
    const visibleParts = (Array.isArray(msg.parts) ? msg.parts : []).filter(
        (part) => !(part as { ignored?: boolean }).ignored,
    )
    if (visibleParts.length === 0) {
        return false
    }
    return visibleParts.every((part) => {
        if (part.type === "text") {
            const text = part.text
            if (
                isPeerMessageEnvelopePart(part) ||
                /^\s*(?:<subagent\b|\[(?:Peer message|Dedicated pair)\b)/i.test(text)
            ) {
                return false
            }
            if ((part as { synthetic?: boolean }).synthetic === true) {
                return true
            }
            return /^\s*<skill_content\b/i.test(text)
        }
        return (part as { synthetic?: boolean }).synthetic === true
    })
}

function isRealHumanUserMessage(message: WithParts): boolean {
    if (!message?.info?.id || message.info.id.startsWith("msg_dcp_summary_")) {
        return false
    }
    if (message.info.role !== "user" || isIgnoredUserMessage(message)) {
        return false
    }
    return (message.parts ?? []).some((part) => {
        const flags = part as { type: string; synthetic?: boolean; ignored?: boolean }
        if (flags.synthetic || flags.ignored) return false
        if (flags.type === "file" || flags.type === "image") return true
        if (part.type !== "text") return false
        const text = part.text
        return (
            !isPeerMessageEnvelopePart(part) &&
            !/^\s*(?:<(?:subagent|skill_content)\b|\[(?:Peer message|Dedicated pair)\b)/i.test(
                text,
            )
        )
    })
}

/**
 * Locate the inclusive `[startIndex .. endIndex]` index range in `messages` for the latest real
 * human turn (the human prompt plus Main's immediate assistant reply and any synthetic or
 * `<skill_content>` continuations before the next turn-starting user message such as a peer or
 * subagent envelope).
 *
 * Returns `null` when `messages` contains no real human user message. Pure read-only scan.
 */
export function findLastRealHumanTurnRange(
    messages: WithParts[],
): { startIndex: number; endIndex: number } | null {
    let startIndex = -1
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index]
        if (message && isRealHumanUserMessage(message)) {
            startIndex = index
            break
        }
    }
    if (startIndex < 0) {
        return null
    }

    let endIndex = messages.length - 1
    for (let index = startIndex + 1; index < messages.length; index++) {
        const message = messages[index]
        if (!message?.info?.id || message.info.id.startsWith("msg_dcp_summary_")) {
            continue
        }
        if (message.info.role !== "user" || isIgnoredUserMessage(message)) {
            continue
        }
        if (!isContinuationUserMessage(message)) {
            endIndex = index - 1
            break
        }
    }

    return { startIndex, endIndex }
}

/**
 * Locate the raw index in `messages` of the turn-starting `user` message for the currently active
 * turn (`turnsAgo === 0`), walking backwards from `getLastRealUserMessageIndex` across any
 * continuation user messages, assistant replies, summary blocks, and ignored user messages.
 *
 * Returns `-1` when `messages` contains no model-visible user message. Pure read-only scan.
 */
export function findActiveTurnStartIndex(messages: WithParts[]): number {
    let cursor = getLastRealUserMessageIndex(messages)
    if (cursor < 0) {
        return -1
    }
    while (cursor >= 0) {
        const message = messages[cursor]
        if (
            message?.info?.id &&
            !message.info.id.startsWith("msg_dcp_summary_") &&
            message.info.role === "user" &&
            !isIgnoredUserMessage(message) &&
            !isContinuationUserMessage(message)
        ) {
            return cursor
        }
        cursor--
    }
    for (let index = 0; index < messages.length; index++) {
        const message = messages[index]
        if (
            message?.info?.id &&
            !message.info.id.startsWith("msg_dcp_summary_") &&
            message.info.role === "user" &&
            !isIgnoredUserMessage(message)
        ) {
            return index
        }
    }
    return -1
}

function cleanPromptLine(text: string, maxLen = 110): string {
    const stripped = text
        .replace(/<[^>]+>/g, " ")
        .replace(/^\[Peer message[^\]]*\]\s*/i, "")
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    if (!stripped) return ""
    return stripped.length > maxLen ? `${stripped.slice(0, maxLen - 3).trimEnd()}...` : stripped
}

function cleanTopicSummary(text: string, maxLen = 280): string {
    return cleanPromptLine(text, maxLen)
}

function isTrivialPrompt(text: string): boolean {
    const normalized = text.trim().toLowerCase()
    if (normalized.length <= 12) {
        return /^(yes|y|no|n|ok|okay|sure|continue|proceed|go|go ahead|done|thanks|thank you|direct|build|fix it)$/i.test(
            normalized,
        )
    }
    return false
}

function extractFileCandidate(input: Record<string, any> | undefined): string | null {
    if (!input || typeof input !== "object") return null
    const rawPath =
        input.filePath ??
        input.path ??
        input.relative_path ??
        input.file ??
        input.targetFile ??
        input.filename
    if (typeof rawPath === "string" && rawPath.trim().length > 0) {
        return rawPath.trim().replaceAll("\\", "/").replace(/^\.\//, "")
    }
    return null
}

function extractUserTurnSummary(msg: WithParts, state: SessionState): {
    promptLine: string
    turnSummary?: string
    isPeerContinuation: boolean
} {
    const parts = Array.isArray(msg.parts) ? msg.parts : []
    for (const part of parts) {
        if (!part || part.type !== "text" || typeof part.text !== "string") continue
        const rawText = part.text
        if (isPeerMessageEnvelopePart(part) && state.prune.tools.has(part.id)) {
            const headerLine = rawText.slice(0, rawText.indexOf("\n"))
            return {
                promptLine: cleanPromptLine(headerLine) || "Peer message",
                isPeerContinuation: true,
            }
        }
        const subagent = rawText.match(/<subagent\b[^>]*\bdescription="([^"]+)"/i)
        if (subagent) {
            const promptLine = cleanPromptLine(`Subagent: ${subagent[1]}`)
            const turnSummary = cleanTopicSummary(rawText)
            return {
                promptLine,
                ...(turnSummary && turnSummary !== promptLine ? { turnSummary } : {}),
                isPeerContinuation: false,
            }
        }
        if (isPeerMessageEnvelopePart(part)) {
            const { headerLine, body } = splitPeerMessageEnvelope(rawText)
            const bodyPreview = cleanPromptLine(body)
            const turnSummary = cleanTopicSummary(body)
            const promptLine = bodyPreview || cleanPromptLine(headerLine) || "Peer message"
            return {
                promptLine,
                ...(turnSummary && turnSummary !== promptLine ? { turnSummary } : {}),
                isPeerContinuation: true,
            }
        }
        const cleaned = cleanPromptLine(rawText)
        if (cleaned) {
            const turnSummary = cleanTopicSummary(rawText)
            return {
                promptLine: cleaned,
                ...(turnSummary && turnSummary !== cleaned ? { turnSummary } : {}),
                isPeerContinuation: false,
            }
        }
    }
    return { promptLine: "", isPeerContinuation: false }
}

function inspectAssistantParts(
    msg: WithParts,
    turn: TurnEntry,
): void {
    const parts = Array.isArray(msg.parts) ? msg.parts : []
    for (const part of parts) {
        if (part?.type === "text" && typeof part.text === "string") {
            const summary = cleanTopicSummary(part.text, 220)
            if (summary) turn.assistantSummary = summary
        }
        if (!part || part.type !== "tool") continue
        const toolName = String(part.tool || "tool")
        turn.toolCounts.set(toolName, (turn.toolCounts.get(toolName) ?? 0) + 1)

        const input = (part as any).state?.input as Record<string, any> | undefined
        if (!input || typeof input !== "object") continue

        if (
            (isPeerDispatchToolName(toolName) || toolName.endsWith("peer_send")) &&
            typeof input.task === "string" &&
            input.task.trim().length > 0 &&
            !turn.peerTask
        ) {
            turn.peerTask = cleanPromptLine(input.task)
        }

        if (
            isSubagentToolName(toolName) &&
            typeof input.description === "string" &&
            input.description.trim().length > 0 &&
            !turn.subagentTask
        ) {
            turn.subagentTask = cleanPromptLine(input.description)
        }

        if (
            toolName === "skill" &&
            typeof input.name === "string" &&
            input.name.trim().length > 0 &&
            !turn.skillName
        ) {
            turn.skillName = input.name.trim()
        }

        const fileCandidate = extractFileCandidate(input)
        if (
            fileCandidate &&
            !SEARCH_SCOPE_TOOLS.has(toolName) &&
            !fileCandidate.endsWith("/") &&
            fileCandidate !== "."
        ) {
            turn.normalizedFiles.add(fileCandidate)
            if (turn.files.size < 6) turn.files.add(basename(fileCandidate))
        }
    }
}

function deriveTurnTitle(turns: TurnEntry[]): string {
    for (const turn of turns) {
        if (turn.userPromptLine.startsWith("Subagent: ")) return turn.userPromptLine
    }
    for (const turn of turns) {
        if (turn.peerTask) return turn.peerTask
    }
    for (const turn of turns) {
        if (turn.subagentTask) return turn.subagentTask
    }
    for (const turn of turns) {
        if (turn.userPromptLine && !turn.isPeerContinuation && !isTrivialPrompt(turn.userPromptLine)) {
            if (turn.skillName) {
                return `${turn.userPromptLine} (${turn.skillName})`
            }
            return turn.userPromptLine
        }
    }
    for (const turn of turns) {
        if (turn.skillName) return `Skill: ${turn.skillName}`
    }
    for (const turn of turns) {
        if (turn.userPromptLine) return turn.userPromptLine
    }
    return "Conversation segment"
}

export function mergeTurnGroup(turns: TurnEntry[]): CompressibleTopicSegment {
    const first = turns[0]!
    const last = turns[turns.length - 1]!
    const toolCounts = new Map<string, number>()
    const files = new Set<string>()
    const normalizedFiles = new Set<string>()
    const messageIds: string[] = []
    let messageCount = 0
    let remainingTokens = 0
    let rawTokens = 0
    let lastActiveTurnsAgo = Number.POSITIVE_INFINITY

    for (const turn of turns) {
        messageIds.push(...turn.messageIds)
        messageCount += turn.messageIds.length
        remainingTokens += turn.remainingTokens
        rawTokens += turn.rawTokens
        if (turn.turnsAgo < lastActiveTurnsAgo) {
            lastActiveTurnsAgo = turn.turnsAgo
        }
        for (const [tool, count] of turn.toolCounts) {
            toolCounts.set(tool, (toolCounts.get(tool) ?? 0) + count)
        }
        for (const file of turn.files) {
            if (files.size < 4) files.add(file)
        }
        for (const file of turn.normalizedFiles) normalizedFiles.add(file)
    }

    const topTools = Array.from(toolCounts.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
    const title = deriveTurnTitle(turns)
    const details = [...new Set(turns.flatMap((turn) => [turn.turnSummary, turn.assistantSummary]))]
        .filter((text): text is string => Boolean(text && text !== title))
    const summary = cleanTopicSummary(details.join(" "))

    return {
        startRef: first.startRef,
        endRef: last.endRef,
        startMessageId: first.messageIds[0] ?? "",
        endMessageId: last.messageIds[last.messageIds.length - 1] ?? "",
        messageIds,
        messageCount,
        turnCount: turns.length,
        lastActiveTurnsAgo: Number.isFinite(lastActiveTurnsAgo) ? lastActiveTurnsAgo : 0,
        remainingTokens,
        prunedTokens: Math.max(0, rawTokens - remainingTokens),
        title,
        ...(summary && summary !== title ? { summary } : {}),
        topTools,
        topFiles: Array.from(files).slice(0, 3),
        normalizedFiles: Array.from(normalizedFiles),
    }
}

export function groupIslandTurnsIntoTopics(turns: TurnEntry[]): CompressibleTopicSegment[] {
    if (turns.length === 0) return []

    const groups: TurnEntry[][] = []
    for (const turn of turns) {
        const currentGroup = groups[groups.length - 1]
        if (!currentGroup) {
            groups.push([turn])
            continue
        }

        const currentGroupTokens = currentGroup.reduce((sum, item) => sum + item.remainingTokens, 0)
        const prevTurn = currentGroup[currentGroup.length - 1]!
        const samePeerTask =
            Boolean(turn.peerTask && prevTurn.peerTask && turn.peerTask === prevTurn.peerTask) ||
            turn.isPeerContinuation

        if (
            samePeerTask ||
            isTrivialPrompt(turn.userPromptLine) ||
            turn.remainingTokens < MIN_STANDALONE_TURN_TOKENS ||
            currentGroupTokens < MIN_STANDALONE_TURN_TOKENS
        ) {
            currentGroup.push(turn)
        } else {
            groups.push([turn])
        }
    }

    while (groups.length > MAX_LOCAL_TOPICS_PER_ISLAND) {
        let minIndex = 0
        let minCombinedTokens = Number.POSITIVE_INFINITY
        for (let i = 0; i < groups.length - 1; i++) {
            const combined =
                groups[i]!.reduce((s, t) => s + t.remainingTokens, 0) +
                groups[i + 1]!.reduce((s, t) => s + t.remainingTokens, 0)
            if (combined < minCombinedTokens) {
                minCombinedTokens = combined
                minIndex = i
            }
        }
        groups.splice(minIndex, 2, [...groups[minIndex]!, ...groups[minIndex + 1]!])
    }

    return groups.map(mergeTurnGroup)
}

export function buildLocalTopics(
    state: SessionState,
    messages: WithParts[],
    options?: {
        excludeRecentTurns?: number
        unscaledTokens?: boolean
        exemptLastHumanTurn?: boolean
    },
): {
    activeBlocks: Array<{
        block: CompressionBlock
        startRef: string
        endRef: string
    }>
    topics: CompressibleTopicSegment[]
    allTurns: TurnEntry[]
    allUncompressedTurns: TurnEntry[]
    totalTurns: number
} {
    const scale = options?.unscaledTokens ? 1 : getTokenCalibrationScale(messages, state)
    const minTurnsAgo =
        typeof options?.excludeRecentTurns === "number" && options.excludeRecentTurns > 0
            ? options.excludeRecentTurns
            : 0
    const exemptLastHumanTurn = options?.exemptLastHumanTurn ?? minTurnsAgo > 0
    const compressedMessageIds = new Set<string>()
    const activeBlocks: Array<{
        block: CompressionBlock
        startRef: string
        endRef: string
    }> = []

    const sortedBlocks = Array.from(state.prune.messages.blocksById.values())
        .filter((b) => b.active)
        .sort((a, b) => a.blockId - b.blockId)

    for (const block of sortedBlocks) {
        for (const msgId of block.effectiveMessageIds) {
            compressedMessageIds.add(msgId)
        }
        const startRef = state.messageIds.byRawId.get(block.startId) ?? block.startId
        const endRef = state.messageIds.byRawId.get(block.endId) ?? block.endId
        activeBlocks.push({ block, startRef, endRef })
    }

    const humanTurn = findLastRealHumanTurnRange(messages)
    const islands: TurnEntry[][] = []
    const allUncompressedTurns: TurnEntry[] = []
    let currentIsland: TurnEntry[] = []
    let currentTurn: TurnEntry | null = null
    let currentTurnExempt = false
    let nextIslandId = 0
    let nextTurnIndex = 0
    let activeTurnIndex = -1

    const flushTurn = () => {
        if (currentTurn && currentTurn.messageIds.length > 0) {
            allUncompressedTurns.push(currentTurn)
            if (!currentTurnExempt) {
                currentIsland.push(currentTurn)
            }
        }
        currentTurn = null
        currentTurnExempt = false
    }

    const flushIsland = () => {
        flushTurn()
        if (currentIsland.length > 0) {
            islands.push(currentIsland)
            currentIsland = []
            nextIslandId++
        }
    }

    for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
        if (humanTurn !== null && msgIndex === humanTurn.startIndex) {
            flushIsland()
        }
        if (humanTurn !== null && msgIndex === humanTurn.endIndex + 1) {
            flushTurn()
            if (currentIsland.length > 0) {
                flushIsland()
            } else {
                nextIslandId++
            }
        }
        const inHumanTurn =
            humanTurn !== null &&
            msgIndex >= humanTurn.startIndex &&
            msgIndex <= humanTurn.endIndex

        const msg = messages[msgIndex]
        if (!msg?.info?.id) continue
        if (msg.info.id.startsWith("msg_dcp_summary_")) {
            const firstText = Array.isArray(msg.parts)
                ? (msg.parts.find((p: any) => p?.type === "text") as any)?.text
                : undefined
            if (
                typeof firstText === "string" &&
                firstText.startsWith("[Compressed conversation section]")
            ) {
                flushIsland()
            }
            continue
        }
        if (msg.info.time.created < state.lastCompaction || isIgnoredUserMessage(msg)) {
            continue
        }

        // Skills and system injections continue a turn; peer and subagent envelopes start one.
        const syntheticContinuation = isContinuationUserMessage(msg)

        if ((msg.info.role === "user" && !syntheticContinuation) || activeTurnIndex < 0) {
            activeTurnIndex = nextTurnIndex++
        }

        if (compressedMessageIds.has(msg.info.id) || isMessageCompacted(state, msg)) {
            flushIsland()
            continue
        }

        const ref = state.messageIds.byRawId.get(msg.info.id)
        if (!ref) continue

        const remainingTokens = scaleTokenCount(countRemainingMessageTokens(msg, state), scale)
        const rawTokens = scaleTokenCount(countAllMessageTokens(msg), scale)

        if (msg.info.role === "user" && !syntheticContinuation) {
            flushTurn()
            const { promptLine, turnSummary, isPeerContinuation } = extractUserTurnSummary(msg, state)
            currentTurnExempt = inHumanTurn && exemptLastHumanTurn
            currentTurn = {
                islandId: nextIslandId,
                turnIndex: activeTurnIndex,
                turnsAgo: 0,
                startRef: ref,
                endRef: ref,
                messageIds: [msg.info.id],
                refs: [ref],
                remainingTokens,
                rawTokens,
                userPromptLine: promptLine,
                turnSummary,
                isPeerContinuation,
                toolCounts: new Map(),
                files: new Set(),
                normalizedFiles: new Set(),
            }
        } else {
            if (!currentTurn) {
                currentTurnExempt = inHumanTurn && exemptLastHumanTurn
                currentTurn = {
                    islandId: nextIslandId,
                    turnIndex: activeTurnIndex,
                    turnsAgo: 0,
                    startRef: ref,
                    endRef: ref,
                    messageIds: [msg.info.id],
                    refs: [ref],
                    remainingTokens,
                    rawTokens,
                    userPromptLine: "",
                    isPeerContinuation: false,
                    toolCounts: new Map(),
                    files: new Set(),
                    normalizedFiles: new Set(),
                }
            } else {
                currentTurn.endRef = ref
                currentTurn.messageIds.push(msg.info.id)
                currentTurn.refs.push(ref)
                currentTurn.remainingTokens += remainingTokens
                currentTurn.rawTokens += rawTokens
            }
            if (msg.info.role === "assistant") inspectAssistantParts(msg, currentTurn)
        }
    }
    flushIsland()

    const totalTurns = nextTurnIndex
    for (const turn of allUncompressedTurns) {
        turn.turnsAgo = Math.max(0, totalTurns - 1 - turn.turnIndex)
    }

    const topics: CompressibleTopicSegment[] = []
    const allTurns: TurnEntry[] = []
    for (const island of islands) {
        const eligibleIsland =
            minTurnsAgo > 0 ? island.filter((turn) => turn.turnsAgo >= minTurnsAgo) : island
        if (eligibleIsland.length === 0) continue
        allTurns.push(...eligibleIsland)
        topics.push(...groupIslandTurnsIntoTopics(eligibleIsland))
    }

    return { activeBlocks, topics, allTurns, allUncompressedTurns, totalTurns }
}

export function parseConfiguredModel(
    modelSpec: string | undefined,
    fallback: { providerId?: string; modelId?: string },
): { providerID: string; modelID: string } | null {
    if (typeof modelSpec === "string" && modelSpec.trim().length > 0) {
        const trimmed = modelSpec.trim()
        const slashIdx = trimmed.indexOf("/")
        if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
            return {
                providerID: trimmed.slice(0, slashIdx),
                modelID: trimmed.slice(slashIdx + 1),
            }
        }
    }
    if (fallback.providerId && fallback.modelId) {
        return {
            providerID: fallback.providerId,
            modelID: fallback.modelId,
        }
    }
    return null
}

export async function generateLlmTopics(
    ctx: TopicsCommandContext,
    allTurns: TurnEntry[],
    fallbackTopics: CompressibleTopicSegment[],
): Promise<{
    topics: CompressibleTopicSegment[]
    modelLabel?: string
    fallbackReason?: string
}> {
    if (allTurns.length === 0) {
        return { topics: [] }
    }

    const params = getCurrentParams(ctx.state, ctx.messages, ctx.logger)
    const resolvedModel = parseConfiguredModel(ctx.config.delegatedCompress.model, params)
    if (!resolvedModel) {
        return {
            topics: fallbackTopics,
            fallbackReason: "No model configured or detected for --llm; showing local topics.",
        }
    }

    if (
        typeof ctx.client?.session?.create !== "function" ||
        typeof ctx.client?.session?.prompt !== "function"
    ) {
        return {
            topics: fallbackTopics,
            fallbackReason: "Session client unavailable for --llm; showing local topics.",
        }
    }

    const slicedTurns = allTurns.slice(0, 80)
    const skeletonLines: string[] = []
    for (let idx = 0; idx < slicedTurns.length; idx++) {
        const turn = slicedTurns[idx]!
        if (idx > 0 && turn.islandId !== slicedTurns[idx - 1]!.islandId) {
            skeletonLines.push(
                "--- [Island boundary: preserved turn(s) or compressed block in between — do NOT group turns across this boundary] ---",
            )
        }
        const tools = Array.from(turn.toolCounts.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([name, count]) => (count > 1 ? `${name}x${count}` : name))
            .join(",")
        const files = Array.from(turn.files).slice(0, 3).join(",")
        const taskTag = turn.peerTask || turn.subagentTask || ""
        const promptPreview = turn.userPromptLine || taskTag || "(assistant continuation)"
        skeletonLines.push(
            `${turn.startRef}..${turn.endRef} (${formatTokenCount(turn.remainingTokens)}) | prompt: ${JSON.stringify(promptPreview)}${taskTag ? ` | task: ${JSON.stringify(taskTag)}` : ""}${tools ? ` | tools: ${tools}` : ""}${files ? ` | files: ${files}` : ""}${turn.assistantSummary ? ` | outcome: ${JSON.stringify(cleanPromptLine(turn.assistantSummary, 140))}` : ""}`,
        )
    }

    const promptText = [
        "Group the following chronological uncompressed conversation turns into 2 to 6 high-level compressible topics.",
        "Rules:",
        "- Each topic MUST cover a contiguous range of turns using the exact startRef and endRef from those turns.",
        "- Do not overlap ranges, skip turns within a contiguous island, or group turns across an island boundary.",
        "- Keep titles concise (3 to 7 words) and technical.",
        '- Base "summary" strictly on the supplied prompt, task, tools, files, and outcome fields; never invent outcomes, decisions, or pass/fail status not present in the input.',
        "- Return ONLY a JSON array: [{\"startRef\":\"m0001\",\"endRef\":\"m0024\",\"title\":\"...\",\"summary\":\"1-2 technical sentences (up to 260 chars): what was investigated/changed, key files/decisions, and outcome/status\"}]",
        "",
        "Turns:",
        ...skeletonLines,
    ].join("\n")

    let tempSessionId: string | undefined
    try {
        const created = await ctx.client.session.create({
            body: {
                parentID: ctx.sessionId,
                title: "DCP Topic Analysis (ephemeral)",
            },
        })
        tempSessionId = created?.data?.id ?? created?.id
        if (!tempSessionId) {
            throw new Error("Failed to create temporary session")
        }

        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        const prompt = ctx.client.session.prompt({
            path: { id: tempSessionId },
            signal: controller.signal,
            body: {
                model: resolvedModel,
                tools: {},
                parts: [{ type: "text", text: promptText }],
            },
        })
        let promptResponse: any
        try {
            promptResponse =
                ctx.timeoutMs === undefined
                    ? await prompt
                    : await Promise.race([
                          prompt,
                          new Promise<never>((_, reject) => {
                              timer = setTimeout(() => {
                                  controller.abort()
                                  reject(new Error("topic analysis timed out"))
                              }, ctx.timeoutMs)
                          }),
                      ])
        } finally {
            if (timer !== undefined) clearTimeout(timer)
        }

        const responseData = promptResponse?.data ?? promptResponse
        const parts = Array.isArray(responseData?.parts) ? responseData.parts : []
        const textOutput = parts
            .filter((p: any) => p?.type === "text" && typeof p.text === "string")
            .map((p: any) => p.text)
            .join("\n")
            .trim()

        const jsonMatch =
            textOutput.match(/\[\s*\{[\s\S]*\}\s*\]/) ?? textOutput.match(/\[[\s\S]*\]/)
        if (!jsonMatch) {
            throw new Error("LLM response did not contain a JSON array")
        }

        const parsed = JSON.parse(jsonMatch[0]) as Array<{
            startRef?: string
            endRef?: string
            title?: string
            summary?: string
        }>
        if (!Array.isArray(parsed) || parsed.length === 0) {
            throw new Error("Empty LLM topic array")
        }

        const llmTopics: CompressibleTopicSegment[] = []
        let prevEndIdx = -1
        for (const item of parsed) {
            const startIdx = typeof item.startRef === "string" ? parseMessageRef(item.startRef) : null
            const endIdx = typeof item.endRef === "string" ? parseMessageRef(item.endRef) : null
            if (startIdx === null || endIdx === null || startIdx > endIdx) continue

            const matchingTurns = allTurns.filter((turn) => {
                const tStart = parseMessageRef(turn.startRef)
                const tEnd = parseMessageRef(turn.endRef)
                return tStart !== null && tEnd !== null && tStart >= startIdx && tEnd <= endIdx
            })
            if (matchingTurns.length === 0) continue
            const firstTurnIdx = allTurns.indexOf(matchingTurns[0]!)
            const lastTurnIdx = allTurns.indexOf(matchingTurns[matchingTurns.length - 1]!)
            if (firstTurnIdx <= prevEndIdx) {
                return {
                    topics: fallbackTopics,
                    fallbackReason: "LLM returned overlapping topic ranges; showing local topics.",
                }
            }
            prevEndIdx = lastTurnIdx

            const slices: TurnEntry[][] = []
            for (const turn of matchingTurns) {
                const last = slices.at(-1)
                if (!last || last[0]!.islandId !== turn.islandId) slices.push([turn])
                else last.push(turn)
            }
            for (const slice of slices) {
                const merged = mergeTurnGroup(slice)
                if (typeof item.title === "string" && item.title.trim().length > 0) {
                    merged.title = cleanPromptLine(item.title)
                }
                if (typeof item.summary === "string" && item.summary.trim().length > 0) {
                    merged.summary = cleanTopicSummary(item.summary)
                }
                llmTopics.push(merged)
            }
        }

        if (llmTopics.length === 0) {
            throw new Error("No valid message ranges in LLM topic output")
        }

        return {
            topics: llmTopics,
            modelLabel: `${resolvedModel.providerID}/${resolvedModel.modelID}`,
        }
    } catch (error: any) {
        ctx.logger.warn("Failed to run LLM topic analysis; falling back to local topics", {
            error: error?.message ?? String(error),
        })
        return {
            topics: fallbackTopics,
            fallbackReason: `LLM topic analysis unavailable (${error?.message ?? "error"}); showing local topics.`,
        }
    } finally {
        if (tempSessionId && typeof ctx.client?.session?.delete === "function") {
            await ctx.client.session.delete({ path: { id: tempSessionId } }).catch(() => {})
        }
    }
}

export function formatTopicsReport(options: {
    activeBlocks: Array<{
        block: CompressionBlock
        startRef: string
        endRef: string
    }>
    topics: CompressibleTopicSegment[]
    config: PluginConfig
    modelLabel?: string
    fallbackReason?: string
}): string {
    const { activeBlocks, topics, config, modelLabel, fallbackReason } = options
    const lines: string[] = []

    const modeBadge = modelLabel ? `LLM (${modelLabel})` : "Local (instant)"
    lines.push("╭─────────────────────────────────────────────────────────────────────────╮")
    lines.push("│                         DCP Compressible Topics                         │")
    lines.push("╰─────────────────────────────────────────────────────────────────────────╯")
    lines.push("")
    lines.push(`  Mode: ${modeBadge}`)
    if (config.delegatedCompress.model) {
        lines.push(`  Configured delegatedCompress.model: ${config.delegatedCompress.model}`)
    }
    if (fallbackReason) {
        lines.push(`  Note: ${fallbackReason}`)
    }

    if (activeBlocks.length > 0) {
        lines.push("")
        lines.push("  Active Compressed Blocks:")
        for (const { block } of activeBlocks) {
            const ref = formatBlockRef(block.blockId)
            lines.push(
                `    [${ref}] "${block.topic}" (saved ${formatTokenCount(block.compressedTokens)}, summary ${formatTokenCount(block.summaryTokens)})`,
            )
        }
    }

    if (topics.length === 0) {
        lines.push("")
        lines.push("  No uncompressed conversation topics available to compress.")
        return lines.join("\n")
    }

    const totalRemaining = topics.reduce((sum, t) => sum + t.remainingTokens, 0)
    lines.push("")
    lines.push(
        `  Uncompressed Topics (${topics.length} segment${topics.length === 1 ? "" : "s"}, ~${formatTokenCount(totalRemaining)} remaining):`,
    )
    lines.push("")

    topics.forEach((topic, idx) => {
        const prunedNote =
            topic.prunedTokens > 0 ? `, ${formatTokenCount(topic.prunedTokens)} already pruned` : ""
        lines.push(
            `  #${idx + 1}  (~${formatTokenCount(topic.remainingTokens)} remaining, ${topic.messageCount} msgs / ${topic.turnCount} turn${topic.turnCount === 1 ? "" : "s"}${prunedNote})`,
        )
        lines.push(`      Topic: ${topic.title}`)
        if (topic.summary) {
            lines.push(`      Summary: ${topic.summary}`)
        }
        const details: string[] = []
        if (topic.topTools.length > 0) {
            details.push(
                `tools: ${topic.topTools.map(([name, count]) => `${name}×${count}`).join(", ")}`,
            )
        }
        if (topic.topFiles.length > 0) {
            details.push(`files: ${topic.topFiles.join(", ")}`)
        }
        if (details.length > 0) {
            lines.push(`      Activity: ${details.join(" · ")}`)
        }
        const shortTopic = topic.title.replace(/"/g, "").slice(0, 48).trim()
        lines.push(`      Run: dcp_compress({ args: "--rows ${idx + 1} --keep \\"${shortTopic}\\"" })`)
        lines.push("")
    })

    if (!modelLabel) {
        lines.push("  Tip: Use /dcp topics --llm for LLM-clustered topic titles.")
    }

    return lines.join("\n")
}

export async function handleCompressTopicsCommand(ctx: TopicsCommandContext): Promise<void> {
    const { client, state, config, logger, sessionId, messages, args = [] } = ctx

    assignMessageRefs(state, messages)
    syncCompressionBlocks(state, logger, messages)
    syncToolCache(state, config, logger, messages)

    let override: boolean | undefined
    for (const arg of args) {
        const normalized = arg.trim().toLowerCase()
        if (normalized === "--llm" || normalized === "-l" || normalized === "llm") override = true
        else if (normalized === "--local" || normalized === "--no-llm") override = false
    }
    const useLlm =
        override ??
        (Boolean(config.delegatedCompress.model) &&
            Boolean(config.delegatedCompress.llmTopics ?? true))

    const { activeBlocks, topics: localTopics, allTurns } = buildLocalTopics(state, messages)

    let topics = localTopics
    let modelLabel: string | undefined
    let fallbackReason: string | undefined

    if (useLlm) {
        const llmResult = await generateLlmTopics(ctx, allTurns, localTopics)
        topics = llmResult.topics
        modelLabel = llmResult.modelLabel
        fallbackReason = llmResult.fallbackReason
    }

    if (!state.isSubAgent) {
        state.delegatedCompressListing = topics.length
            ? buildListingFromTopics(state, messages, topics, {
                  clusteredByLlm: useLlm && !fallbackReason,
              })
            : undefined
        await saveSessionState(state, logger)
    }

    const report = formatTopicsReport({
        activeBlocks,
        topics,
        config,
        modelLabel,
        fallbackReason,
    })

    const params = getCurrentParams(state, messages, logger)
    await sendIgnoredMessage(client, sessionId, report, params, logger)

    logger.info("Handled compress topics command", {
        useLlm,
        topicCount: topics.length,
        activeBlockCount: activeBlocks.length,
    })
}
