import type { PluginConfig } from "../config"
import type { WithParts } from "../state"
import { isMessageWithInfo } from "./shape"

export const getLastUserMessage = (
    messages: WithParts[],
    startIndex?: number,
): WithParts | null => {
    const start = startIndex ?? messages.length - 1
    for (let i = start; i >= 0; i--) {
        const msg = messages[i]
        if (!isMessageWithInfo(msg)) {
            continue
        }
        if (msg.info.role === "user" && !isIgnoredUserMessage(msg)) {
            return msg
        }
    }
    return null
}

/**
 * Return the index of the latest model-visible user message; DCP notifications contain only
 * ignored text, which OpenCode drops. Return -1 when none exists so callers protect all reasoning.
 */
export function getLastRealUserMessageIndex(messages: WithParts[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (isMessageWithInfo(msg) && msg.info.role === "user" && !isIgnoredUserMessage(msg)) {
            return i
        }
    }
    return -1
}

export const messageHasCompress = (message: WithParts): boolean => {
    if (!isMessageWithInfo(message)) {
        return false
    }

    if (message.info.role !== "assistant") {
        return false
    }

    const parts = Array.isArray(message.parts) ? message.parts : []
    return parts.some(
        (part) =>
            part.type === "tool" && part.tool === "compress" && part.state?.status === "completed",
    )
}

export const isIgnoredUserMessage = (message: WithParts): boolean => {
    if (!isMessageWithInfo(message)) {
        return false
    }

    if (message.info.role !== "user") {
        return false
    }

    const parts = Array.isArray(message.parts) ? message.parts : []
    if (parts.length === 0) {
        return true
    }

    for (const part of parts) {
        if (!(part as any).ignored) {
            return false
        }
    }

    return true
}

export function isProtectedUserMessage(config: PluginConfig, message: WithParts): boolean {
    if (!isMessageWithInfo(message)) {
        return false
    }

    return (
        config.compress.mode === "message" &&
        config.compress.protectUserMessages &&
        message.info.role === "user" &&
        !isIgnoredUserMessage(message)
    )
}

export const PEER_MESSAGE_TOOL_NAME = "peer_message"

const PEER_MESSAGE_ENVELOPE_RE = /^\[(?:Peer message · pair |Dedicated pair )[^\n]*\]\n/

export interface PeerMessageEnvelopePart {
    id: string
    type: "text"
    text: string
    ignored?: boolean
    synthetic?: boolean
}

export function isPeerMessageEnvelopePart(part: any): part is PeerMessageEnvelopePart {
    return (
        part?.type === "text" &&
        !part.ignored &&
        typeof part.id === "string" &&
        part.id.length > 0 &&
        typeof part.text === "string" &&
        PEER_MESSAGE_ENVELOPE_RE.test(part.text)
    )
}

export function splitPeerMessageEnvelope(text: string): { headerLine: string; body: string } {
    const newlineIndex = text.indexOf("\n")
    if (newlineIndex === -1) {
        return { headerLine: text, body: "" }
    }
    return {
        headerLine: text.slice(0, newlineIndex),
        body: text.slice(newlineIndex + 1),
    }
}

export function isAnsweredPeerMessage(
    messages: WithParts[],
    messageIndex: number,
    options?: {
        isCompacted?: (msg: WithParts) => boolean
        excludeActiveTurn?: boolean
    },
): boolean {
    if (messageIndex < 0 || messageIndex >= messages.length) {
        return false
    }
    const lastUserIndex = getLastRealUserMessageIndex(messages)
    if (lastUserIndex < 0) {
        return false
    }
    if (messageIndex < lastUserIndex) {
        return true
    }
    if (options?.excludeActiveTurn) {
        return false
    }
    for (let i = messageIndex + 1; i < messages.length; i++) {
        const msg = messages[i]
        if (!isMessageWithInfo(msg)) {
            continue
        }
        if (options?.isCompacted?.(msg)) {
            continue
        }
        if (msg.info.role !== "assistant") {
            continue
        }
        if ((msg.info as any)?.time?.completed) {
            return true
        }
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        for (const part of parts) {
            if (part.type === "step-finish") {
                return true
            }
            if (
                part.type === "text" &&
                typeof part.text === "string" &&
                part.text.trim().length > 0
            ) {
                return true
            }
            if (
                part.type === "tool" &&
                part.tool !== "dcp_prune" &&
                (part.state?.status === "completed" || part.state?.status === "error")
            ) {
                return true
            }
        }
    }
    return false
}
