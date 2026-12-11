import { createHash } from "node:crypto"
import type { SessionState, WithParts } from "../state"
import { isMessageCompacted } from "../state/utils"
import { isSelfProtectedDcpTool } from "../protected-patterns"
import { PRUNED_TOOL_OUTPUT_REPLACEMENT } from "./tool-pruning"
import type { UserMessage } from "@opencode-ai/sdk/v2"

const SUMMARY_ID_HASH_LENGTH = 16
export const DCP_REMINDER_MARKER = "\u200b\u2063DCP_REMINDER\u2063\u200b"

/** Identify Claude-family assistant messages so signed thinking blocks remain protected. */
export function isAnthropicAssistantMessage(msg: WithParts): boolean {
    if (msg.info.role !== "assistant") return false
    const info = msg.info as any
    const model = info.model ?? (msg as any).model
    return [info.providerID, info.modelID, model?.providerID, model?.modelID].some(
        (value) => typeof value === "string" && /anthropic|claude/i.test(value),
    )
}
const DCP_PRUNE_REMINDER_BODY =
    String.raw`DCP prune opportunity \(dry-run\)\n# tool \| calls \| estimated net tokens\n[\s\S]*?\nDCP pruning opportunity: load the dcp-pruning skill and use dcp_prune[^\n]*Preserve content still needed for the active work\.[^\n]*`
const DCP_DELEGATED_COMPRESS_REMINDER_BODY =
    String.raw`DCP delegated-compress opportunity: \d+ stale topic\(s\) \([^\n]*\)[^\n]*to summarize out-of-band\.`
const DCP_UNIFIED_REMINDER_BODY =
    String.raw`DCP context opportunity \(prompt: \d+ tokens(?:; session: [^)\s]+)?\):\n[\s\S]*?\n(?:Autonomous execution is allowed[^\n]*|Subagent context is near budget[^\n]*|Native approval is required where permission is ask; this opportunity does not grant approval\.)`
const DCP_REMINDER_BLOCK_REGEX = new RegExp(
    String.raw`(?:\n\n(?:${DCP_PRUNE_REMINDER_BODY}|${DCP_DELEGATED_COMPRESS_REMINDER_BODY}|${DCP_UNIFIED_REMINDER_BODY})|(?:^|\n)(?:${DCP_PRUNE_REMINDER_BODY}|${DCP_DELEGATED_COMPRESS_REMINDER_BODY}|${DCP_UNIFIED_REMINDER_BODY})\n*)`,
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

type MessagePart = WithParts["parts"][number]
type ToolPart = Extract<MessagePart, { type: "tool" }>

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
    if (isSelfProtectedDcpTool(part.tool)) {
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
    part.state.output =
        baseText.length > 0
            ? `${baseText}\n\n${DCP_REMINDER_MARKER}${normalized}`
            : `${DCP_REMINDER_MARKER}${normalized}`
    return true
}

export const stripDcpToolReminders = (text: string): string => {
    if (
        !text.includes("DCP pruning opportunity:") &&
        !text.includes("DCP delegated-compress opportunity:") &&
        !text.includes("DCP context opportunity (prompt:")
    ) {
        return text
    }
    const markerIndex = text.lastIndexOf(DCP_REMINDER_MARKER)
    if (markerIndex >= 0) {
        const appended = text.slice(markerIndex + DCP_REMINDER_MARKER.length)
        const runtimeReminder =
            /^<dcp-runtime-reminder(?:\s+session="[^"]*")?>\nDCP context opportunity \(prompt: \d+ tokens(?:; session: [^)\s]+)?\):\n[\s\S]*\n(?:Autonomous execution is allowed[^\n]*|Subagent context is near budget[^\n]*|Native approval is required where permission is ask; this opportunity does not grant approval\.)\n<\/dcp-runtime-reminder>\s*$/
        if (runtimeReminder.test(appended)) {
            // A wrapped reminder is appended by DCP; leave any identical-looking
            // opportunity text in the host tool's original stdout untouched.
            return text.slice(0, markerIndex).replace(/\n*$/, "")
        }
    }
    return text.replaceAll(DCP_REMINDER_MARKER, "").replace(DCP_REMINDER_BLOCK_REGEX, "")
}
