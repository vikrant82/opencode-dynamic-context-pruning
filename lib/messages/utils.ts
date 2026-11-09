import { createHash } from "node:crypto"
import type { SessionState, WithParts } from "../state"
import { isMessageCompacted } from "../state/utils"
import { isSelfProtectedDcpTool } from "../protected-patterns"
import { PRUNED_TOOL_OUTPUT_REPLACEMENT } from "./tool-pruning"
import type { UserMessage } from "@opencode-ai/sdk/v2"

const SUMMARY_ID_HASH_LENGTH = 16
const DCP_BLOCK_ID_TAG_REGEX = /(<dcp-message-id(?=[\s>])[^>]*>)b\d+(<\/dcp-message-id>)/g
const DCP_PAIRED_TAG_REGEX = /<dcp[^>]*>[\s\S]*?<\/dcp[^>]*>/gi
const DCP_UNPAIRED_TAG_REGEX = /<\/?dcp[^>]*>/gi
const DCP_PRUNE_REMINDER_BODY =
    String.raw`DCP prune opportunity \(dry-run\)\n# tool \| calls \| estimated net tokens\n[\s\S]*?\nDCP pruning opportunity: load the dcp-pruning skill and use dcp_prune, not compress\.[^\n]*A pruning opportunity does not authorize manual compression\.`
const DCP_DELEGATED_COMPRESS_REMINDER_BODY =
    String.raw`DCP delegated-compress opportunity: \d+ stale topic\(s\) \([^\n]*\)[^\n]*to summarize out-of-band\.`
const DCP_REMINDER_BLOCK_REGEX = new RegExp(
    String.raw`(?:\n\n(?:${DCP_PRUNE_REMINDER_BODY}|${DCP_DELEGATED_COMPRESS_REMINDER_BODY})|(?:^|\n)(?:${DCP_PRUNE_REMINDER_BODY}|${DCP_DELEGATED_COMPRESS_REMINDER_BODY})\n*)`,
    "g",
)

const generateStableId = (prefix: string, seed: string): string => {
    const hash = createHash("sha256").update(seed).digest("hex").slice(0, SUMMARY_ID_HASH_LENGTH)
    return `${prefix}_${hash}`
}

export const createSyntheticUserMessage = (
    baseMessage: WithParts,
    content: string,
    stableSeed?: string,
): WithParts => {
    const userInfo = baseMessage.info as UserMessage
    const now = Date.now()
    const deterministicSeed = stableSeed?.trim() || userInfo.id
    const messageId = generateStableId("msg_dcp_summary", deterministicSeed)
    const partId = generateStableId("prt_dcp_summary", deterministicSeed)

    return {
        info: {
            id: messageId,
            sessionID: userInfo.sessionID,
            role: "user" as const,
            agent: userInfo.agent,
            model: userInfo.model,
            time: { created: now },
        },
        parts: [
            {
                id: partId,
                sessionID: userInfo.sessionID,
                messageID: messageId,
                type: "text" as const,
                text: content,
            },
        ],
    }
}

export const createSyntheticTextPart = (
    baseMessage: WithParts,
    content: string,
    stableSeed?: string,
) => {
    const userInfo = baseMessage.info as UserMessage
    const deterministicSeed = stableSeed?.trim() || userInfo.id
    const partId = generateStableId("prt_dcp_text", deterministicSeed)

    return {
        id: partId,
        sessionID: userInfo.sessionID,
        messageID: userInfo.id,
        type: "text" as const,
        text: content,
    }
}

type MessagePart = WithParts["parts"][number]
type ToolPart = Extract<MessagePart, { type: "tool" }>
type TextPart = Extract<MessagePart, { type: "text" }>

export const appendToLastTextPart = (message: WithParts, injection: string): boolean => {
    const textPart = findLastTextPart(message)
    if (!textPart) {
        return false
    }

    return appendToTextPart(textPart, injection)
}

const findLastTextPart = (message: WithParts): TextPart | null => {
    for (let i = message.parts.length - 1; i >= 0; i--) {
        const part = message.parts[i]
        if (part.type === "text") {
            return part
        }
    }

    return null
}

export const appendToTextPart = (part: TextPart, injection: string): boolean => {
    if (typeof part.text !== "string") {
        return false
    }

    const normalizedInjection = injection.replace(/^\n+/, "")
    if (!normalizedInjection.trim()) {
        return false
    }
    if (part.text.includes(normalizedInjection)) {
        return true
    }

    const baseText = part.text.replace(/\n*$/, "")
    part.text = baseText.length > 0 ? `${baseText}\n\n${normalizedInjection}` : normalizedInjection
    return true
}

export const appendToAllToolParts = (message: WithParts, tag: string): boolean => {
    let injected = false
    for (const part of message.parts) {
        if (part.type === "tool") {
            injected = appendToToolPart(part, tag) || injected
        }
    }
    return injected
}

export const appendToToolPart = (part: ToolPart, tag: string): boolean => {
    if (part.state?.status !== "completed" || typeof part.state.output !== "string") {
        return false
    }
    if (part.state.output.includes(tag)) {
        return true
    }

    part.state.output = `${part.state.output}${tag}`
    return true
}

const isEligibleReminderToolPart = (
    state: SessionState,
    message: WithParts,
    part: MessagePart,
): part is ToolPart => {
    if (isMessageCompacted(state, message)) {
        return false
    }
    if (part?.type !== "tool" || typeof part.callID !== "string" || !part.callID) {
        return false
    }
    if (isSelfProtectedDcpTool(part.tool) || part.tool === "compress") {
        return false
    }
    if (state.prune.tools.has(part.callID)) {
        return false
    }
    if (part.state?.status !== "completed" || typeof part.state.output !== "string") {
        return false
    }
    if (part.state.time?.compacted) {
        return false
    }
    if (part.state.output === PRUNED_TOOL_OUTPUT_REPLACEMENT) {
        return false
    }
    return true
}

export const findAnchorToolPart = (
    state: SessionState,
    messages: WithParts[],
    preferredCallId?: string,
): ToolPart | null => {
    if (preferredCallId !== undefined) {
        if (!preferredCallId) {
            return null
        }
        for (let i = messages.length - 1; i >= 0; i--) {
            const msg = messages[i]
            const parts = Array.isArray(msg?.parts) ? msg.parts : []
            for (let j = parts.length - 1; j >= 0; j--) {
                const part = parts[j]
                if (
                    part?.type === "tool" &&
                    part.callID === preferredCallId &&
                    isEligibleReminderToolPart(state, msg, part)
                ) {
                    return part
                }
            }
        }
        return null
    }

    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        const parts = Array.isArray(msg?.parts) ? msg.parts : []
        for (let j = parts.length - 1; j >= 0; j--) {
            const part = parts[j]
            if (isEligibleReminderToolPart(state, msg, part)) {
                return part
            }
        }
    }

    return null
}

export const appendReminderToToolPart = (part: ToolPart, reminderText: string): boolean => {
    if (part.state?.status !== "completed" || typeof part.state.output !== "string") {
        return false
    }
    const normalized = reminderText.replace(/^\n+/, "").trimEnd()
    if (!normalized.trim()) {
        return false
    }
    if (part.state.output.includes(normalized)) {
        return true
    }
    const baseText = part.state.output.replace(/\n*$/, "")
    part.state.output = baseText.length > 0 ? `${baseText}\n\n${normalized}` : normalized
    return true
}

export const stripDcpToolReminders = (text: string): string => {
    if (
        !text.includes("DCP pruning opportunity:") &&
        !text.includes("DCP delegated-compress opportunity:")
    ) {
        return text
    }
    return text.replace(DCP_REMINDER_BLOCK_REGEX, "")
}

export const hasContent = (message: WithParts): boolean => {
    return message.parts.some(
        (part) =>
            (part.type === "text" &&
                typeof part.text === "string" &&
                part.text.trim().length > 0) ||
            (part.type === "tool" &&
                part.state?.status === "completed" &&
                typeof part.state.output === "string"),
    )
}

export function buildToolIdList(state: SessionState, messages: WithParts[]): string[] {
    const toolIds: string[] = []
    for (const msg of messages) {
        if (isMessageCompacted(state, msg)) {
            continue
        }
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        if (parts.length > 0) {
            for (const part of parts) {
                if (part.type === "tool" && part.callID && part.tool) {
                    toolIds.push(part.callID)
                }
            }
        }
    }
    state.toolIdList = toolIds
    return toolIds
}

export const replaceBlockIdsWithBlocked = (text: string): string => {
    return text.replace(DCP_BLOCK_ID_TAG_REGEX, "$1BLOCKED$2")
}

export const stripHallucinationsFromString = (text: string): string => {
    return text.replace(DCP_PAIRED_TAG_REGEX, "").replace(DCP_UNPAIRED_TAG_REGEX, "")
}

export const stripHallucinations = (messages: WithParts[]): void => {
    for (const message of messages) {
        for (const part of message.parts) {
            if (part.type === "text" && typeof part.text === "string") {
                part.text = stripHallucinationsFromString(part.text)
            }

            if (
                part.type === "tool" &&
                part.state?.status === "completed" &&
                typeof part.state.output === "string"
            ) {
                part.state.output = stripHallucinationsFromString(part.state.output)
            }
        }
    }
}
