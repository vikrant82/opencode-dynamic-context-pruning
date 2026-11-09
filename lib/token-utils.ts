import { SessionState, WithParts } from "./state"
import { AssistantMessage, UserMessage } from "@opencode-ai/sdk/v2"
import { Logger } from "./logger"
import * as _anthropicTokenizer from "@anthropic-ai/tokenizer"
const anthropicCountTokens = (_anthropicTokenizer.countTokens ??
    (_anthropicTokenizer as any).default?.countTokens) as typeof _anthropicTokenizer.countTokens
import { getLastUserMessage, isIgnoredUserMessage } from "./messages/query"

export function getCurrentTokenUsage(state: SessionState, messages: WithParts[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.role !== "assistant") {
            continue
        }

        const assistantInfo = msg.info as AssistantMessage
        if ((assistantInfo.tokens?.output || 0) <= 0) {
            continue
        }

        if (
            state.lastCompaction > 0 &&
            (msg.info.time.created < state.lastCompaction ||
                (msg.info.summary === true && msg.info.time.created === state.lastCompaction))
        ) {
            return 0
        }

        const input = assistantInfo.tokens?.input || 0
        const output = assistantInfo.tokens?.output || 0
        const reasoning = assistantInfo.tokens?.reasoning || 0
        const cacheRead = assistantInfo.tokens?.cache?.read || 0
        const cacheWrite = assistantInfo.tokens?.cache?.write || 0
        return input + output + reasoning + cacheRead + cacheWrite
    }

    return 0
}

export function getCurrentParams(
    state: SessionState,
    messages: WithParts[],
    logger: Logger,
): {
    providerId: string | undefined
    modelId: string | undefined
    agent: string | undefined
    variant: string | undefined
} {
    const userMsg = getLastUserMessage(messages)
    if (!userMsg) {
        logger.debug("No user message found when determining current params")
        return {
            providerId: undefined,
            modelId: undefined,
            agent: undefined,
            variant: undefined,
        }
    }
    const userInfo = userMsg.info as UserMessage
    const agent: string = userInfo.agent
    const providerId: string | undefined = userInfo.model?.providerID
    const modelId: string | undefined = userInfo.model?.modelID
    const variant: string | undefined = userInfo.model?.variant

    return { providerId, modelId, agent, variant }
}

export function countTokens(text: string): number {
    if (!text) return 0
    try {
        return anthropicCountTokens(text)
    } catch {
        return Math.round(text.length / 4)
    }
}

export function estimateTokensBatch(texts: string[]): number {
    if (texts.length === 0) return 0
    return countTokens(texts.join(" "))
}

export const COMPACTED_TOOL_OUTPUT_PLACEHOLDER = "[Old tool result content cleared]"

function stringifyToolContent(value: unknown): string {
    return typeof value === "string" ? value : JSON.stringify(value)
}

export function extractCompletedToolOutput(part: any): string | undefined {
    if (
        part?.type !== "tool" ||
        part.state?.status !== "completed" ||
        part.state?.output === undefined
    ) {
        return undefined
    }

    if (part.state?.time?.compacted) {
        return COMPACTED_TOOL_OUTPUT_PLACEHOLDER
    }

    return stringifyToolContent(part.state.output)
}

export function extractToolContent(part: any): string[] {
    const contents: string[] = []

    if (part?.type !== "tool") {
        return contents
    }

    if (part.state?.input !== undefined) {
        contents.push(stringifyToolContent(part.state.input))
    }

    const completedOutput = extractCompletedToolOutput(part)
    if (completedOutput !== undefined) {
        contents.push(completedOutput)
    } else if (part.state?.status === "error" && part.state?.error) {
        contents.push(stringifyToolContent(part.state.error))
    }

    return contents
}

export function scaleTokenCount(tokens: number, scale: number): number {
    if (!Number.isFinite(scale) || scale <= 0 || scale === 1) {
        return tokens
    }
    return Math.round(tokens * scale)
}

export function getModelDefaultTokenScale(modelId?: string): number {
    if (!modelId) return 1
    if (/claude-(?:opus|sonnet|haiku)-[45]|claude-[45]/i.test(modelId)) {
        return 1.5
    }
    if (/gpt-[56]|^o[34]\b/i.test(modelId)) {
        return 0.93
    }
    return 1
}

const PRUNED_PART_PLACEHOLDERS = [
    COMPACTED_TOOL_OUTPUT_PLACEHOLDER,
    "[Output removed to save context - information superseded or no longer needed]",
    "[Input removed to save context - information superseded or no longer needed]",
    "[input removed due to failed tool call]",
    "[questions removed - see output for user's answers]",
    "[Peer message body pruned — use /dcp unprune to restore]",
]

export function isPartMutatedOrCompacted(part: any): boolean {
    if (!part) return false
    if (part.type === "tool") {
        if (part.state?.time?.compacted) return true
        const output = part.state?.output
        if (typeof output === "string" && PRUNED_PART_PLACEHOLDERS.includes(output)) {
            return true
        }
        const input = part.state?.input
        if (typeof input === "string" && PRUNED_PART_PLACEHOLDERS.includes(input)) {
            return true
        }
        if (input && typeof input === "object") {
            const serialized = JSON.stringify(input)
            for (const marker of PRUNED_PART_PLACEHOLDERS) {
                if (serialized.includes(marker)) return true
            }
        }
    } else if (part.type === "text" && typeof part.text === "string") {
        if (
            part.text.includes("[Peer message body pruned — use /dcp unprune to restore]") ||
            part.text.includes("[Output removed to save context - information superseded or no longer needed]")
        ) {
            return true
        }
    }
    return false
}

function isPartMarkedPrunedInState(part: any, msgId: string | undefined, state?: SessionState): boolean {
    if (!state || !part) return false
    if (part.type === "tool" && typeof part.callID === "string") {
        if (state.prune.tools.has(part.callID)) return true
        if (state.prune.toolArguments.has(part.callID)) return true
        if (state.prune.netToolIds.has(part.callID)) return true
    }
    if (part.type === "text" && typeof part.id === "string" && state.prune.tools.has(part.id)) {
        return true
    }
    if (msgId && (state.prune.messages?.byMessageId?.get(msgId)?.activeBlockIds?.length ?? 0) > 0) {
        return true
    }
    return false
}

function messageHasPrunedOrMutatedPart(msg: WithParts | undefined, state?: SessionState): boolean {
    if (!msg) return false
    if (msg.info?.role === "user" && isIgnoredUserMessage(msg)) return false
    const msgId = msg.info?.id
    if (msgId && (state?.prune.messages?.byMessageId?.get(msgId)?.activeBlockIds?.length ?? 0) > 0) {
        return true
    }
    const parts = Array.isArray(msg.parts) ? msg.parts : []
    for (let p = 0; p < parts.length; p++) {
        const part = parts[p]
        if ((part as any)?.ignored === true) continue
        if (isPartMutatedOrCompacted(part)) return true
        if (isPartMarkedPrunedInState(part, msgId, state)) return true
        if (
            part?.type === "reasoning" &&
            typeof (part as any).id === "string" &&
            state?.prune.reasoning?.has((part as any).id)
        ) {
            return true
        }
    }
    return false
}

const lastCalibratedScaleByState = new WeakMap<
    SessionState,
    { scale: number; lastCompaction: number }
>()

function extractLatestModelId(messages: WithParts[]): string | undefined {
    for (let i = messages.length - 1; i >= 0; i--) {
        const info = messages[i]?.info as any
        if (!info) continue
        if (typeof info.modelID === "string" && info.modelID.length > 0) {
            return info.modelID
        }
        if (typeof info.model?.modelID === "string" && info.model.modelID.length > 0) {
            return info.model.modelID
        }
    }
    return undefined
}

export function getTokenCalibrationScale(messages: WithParts[], state?: SessionState): number {
    if (!Array.isArray(messages) || messages.length === 0) {
        return 1
    }

    const lastCompaction = state?.lastCompaction ?? 0
    let startIndex = 0
    for (let i = 0; i < messages.length; i++) {
        const info = messages[i]?.info as any
        if (!info) continue
        if (
            lastCompaction > 0 &&
            typeof info.time?.created === "number" &&
            (info.time.created < lastCompaction ||
                (info.summary === true && info.time.created === lastCompaction))
        ) {
            startIndex = i + 1
            continue
        }
        if (info.summary === true) {
            startIndex = i + 1
        }
    }

    const assistantTurns: Array<{ index: number; promptTokens: number }> = []
    for (let i = startIndex; i < messages.length; i++) {
        const msg = messages[i]
        if (msg?.info?.role !== "assistant") continue
        const info = msg.info as AssistantMessage
        if ((info.tokens?.output || 0) <= 0) continue
        const promptTokens =
            (info.tokens?.input || 0) +
            (info.tokens?.cache?.read || 0) +
            (info.tokens?.cache?.write || 0)
        if (promptTokens > 0) {
            assistantTurns.push({ index: i, promptTokens })
        }
    }

    let strictCleanActualDelta = 0
    let strictCleanRawAdded = 0
    let prePruneActualDelta = 0
    let prePruneRawAdded = 0

    for (let t = 1; t < assistantTurns.length; t++) {
        const prev = assistantTurns[t - 1]
        const curr = assistantTurns[t]
        let actualDelta = curr.promptTokens - prev.promptTokens
        if (actualDelta <= 0) {
            continue
        }

        let hasPrunedBeforePrev = false
        for (let m = startIndex; m < prev.index; m++) {
            if (messageHasPrunedOrMutatedPart(messages[m], state)) {
                hasPrunedBeforePrev = true
                break
            }
        }
        if (!hasPrunedBeforePrev && Array.isArray(state?.prune?.batches)) {
            const prevTime = (messages[prev.index]?.info as any)?.time?.created
            const currTime = (messages[curr.index]?.info as any)?.time?.created
            if (typeof prevTime === "number" && typeof currTime === "number") {
                for (const batch of state.prune.batches) {
                    const batchTime = typeof batch?.at === "string" ? Date.parse(batch.at) : NaN
                    if (Number.isFinite(batchTime) && batchTime >= prevTime && batchTime <= currTime) {
                        hasPrunedBeforePrev = true
                        break
                    }
                }
            }
        }

        let hasUserTurnBetween = false
        for (let k = prev.index + 1; k < curr.index; k++) {
            const m = messages[k]
            if (m?.info?.role === "user" && !isIgnoredUserMessage(m)) {
                hasUserTurnBetween = true
                break
            }
        }

        let intervalMutated = false
        let intervalMarkedPruned = false
        let rawAdded = 0

        for (let k = prev.index; k < curr.index; k++) {
            const msg = messages[k]
            if (!msg) continue
            if (msg.info?.role === "user" && isIgnoredUserMessage(msg)) continue
            const msgId = msg.info?.id
            const parts = Array.isArray(msg.parts) ? msg.parts : []
            let msgReasoningTextTokens = 0
            for (let p = 0; p < parts.length; p++) {
                const part = parts[p]
                if ((part as any)?.ignored === true) continue
                if (isPartMutatedOrCompacted(part)) {
                    intervalMutated = true
                    break
                }
                if (isPartMarkedPrunedInState(part, msgId, state)) {
                    intervalMarkedPruned = true
                }
                if (
                    part?.type === "reasoning" &&
                    typeof (part as any).text === "string" &&
                    (part as any).text.length > 0
                ) {
                    if (typeof (part as any).id === "string" && state?.prune.reasoning?.has((part as any).id)) {
                        intervalMarkedPruned = true
                    } else {
                        const rTokens = countTokens((part as any).text)
                        msgReasoningTextTokens += rTokens
                        rawAdded += rTokens
                    }
                }
            }
            if (intervalMutated) break
            if (!hasUserTurnBetween && msg.info?.role === "assistant") {
                const reportedReasoning = (msg.info as AssistantMessage).tokens?.reasoning || 0
                if (msgReasoningTextTokens === 0 && reportedReasoning > 0) {
                    actualDelta -= reportedReasoning
                }
            }
            rawAdded += countAllMessageTokens(msg)
        }

        if (intervalMutated || rawAdded <= 0 || actualDelta <= 0) {
            continue
        }

        const intervalRatio = actualDelta / rawAdded
        if (intervalRatio < 0.5 || intervalRatio > 2.4) {
            continue
        }

        if (!hasPrunedBeforePrev) {
            prePruneActualDelta += actualDelta
            prePruneRawAdded += rawAdded

            if (!intervalMarkedPruned) {
                strictCleanActualDelta += actualDelta
                strictCleanRawAdded += rawAdded
            }
        }
    }

    if (strictCleanRawAdded >= 200) {
        const scale = Math.min(2.0, Math.max(0.5, strictCleanActualDelta / strictCleanRawAdded))
        if (state) {
            lastCalibratedScaleByState.set(state, { scale, lastCompaction })
        }
        return scale
    }

    if (prePruneRawAdded >= 200) {
        const scale = Math.min(2.0, Math.max(0.5, prePruneActualDelta / prePruneRawAdded))
        if (state) {
            lastCalibratedScaleByState.set(state, { scale, lastCompaction })
        }
        return scale
    }

    if (state) {
        const cached = lastCalibratedScaleByState.get(state)
        if (cached && cached.lastCompaction === lastCompaction) {
            return cached.scale
        }
    }

    if (assistantTurns.length === 0) {
        return 1
    }

    return getModelDefaultTokenScale(extractLatestModelId(messages))
}

export function countToolTokens(part: any, scale: number = 1): number {
    const contents = extractToolContent(part)
    return scaleTokenCount(estimateTokensBatch(contents), scale)
}

export function getTotalToolTokens(state: SessionState, toolIds: string[]): number {
    let total = 0
    for (const id of toolIds) {
        const entry = state.toolParameters.get(id)
        total += entry?.tokenCount ?? 0
    }
    return total
}

export function countMessageTextTokens(msg: WithParts): number {
    const texts: string[] = []
    const parts = Array.isArray(msg.parts) ? msg.parts : []
    for (const part of parts) {
        if ((part as any).ignored === true) continue
        if (part.type === "text") {
            texts.push(part.text)
        }
    }
    if (texts.length === 0) return 0
    return estimateTokensBatch(texts)
}

export function countAllMessageTokens(msg: WithParts): number {
    const parts = Array.isArray(msg.parts) ? msg.parts : []
    const texts: string[] = []
    for (const part of parts) {
        if ((part as any).ignored === true) continue
        if (part.type === "text") {
            texts.push(part.text)
        } else {
            texts.push(...extractToolContent(part))
        }
    }
    if (texts.length === 0) return 0
    return estimateTokensBatch(texts)
}
