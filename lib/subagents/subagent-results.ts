import type { WithParts } from "../state"

const SUB_AGENT_RESULT_BLOCK_REGEX = /(<task_result>\s*)([\s\S]*?)(\s*<\/task_result>)/i
const COMPLETED_SUBAGENT_BLOCK_REGEX =
    /(<subagent\b[^>]*\bstate=["']completed["'][^>]*>\s*)([\s\S]*?)(\s*<\/subagent>)/i
const COMPLETED_SUBAGENT_SESSION_ID_REGEX =
    /<subagent\b(?=[^>]*\bstate=["']completed["'])[^>]*\bsessionID=["']([^"']+)["'][^>]*>/i
const NON_COMPLETED_TAG_STATE_REGEX =
    /<(?:task|subagent)\b[^>]*\bstate=["'](?!completed["'])[^"']*["']/i
const BACKGROUND_SUBAGENT_PLACEHOLDER_REGEX = /^\s*The subagent is working in the background\b/i

function isNonCompletedSubagentOutput(output: unknown): boolean {
    if (typeof output !== "string") return false
    return (
        NON_COMPLETED_TAG_STATE_REGEX.test(output) ||
        BACKGROUND_SUBAGENT_PLACEHOLDER_REGEX.test(output)
    )
}

function hasCompletedSubagentBlock(output: unknown): boolean {
    if (typeof output !== "string") return false
    if (isNonCompletedSubagentOutput(output)) return false
    return COMPLETED_SUBAGENT_BLOCK_REGEX.test(output) || SUB_AGENT_RESULT_BLOCK_REGEX.test(output)
}

export function getSubAgentId(part: any): string | null {
    const metaStatus = part?.state?.metadata?.status ?? part?.metadata?.status
    if (typeof metaStatus === "string" && metaStatus !== "completed") {
        return null
    }
    const output = part?.state?.output
    if (isNonCompletedSubagentOutput(output)) {
        return null
    }

    const metaSessionId =
        part?.state?.metadata?.sessionId ??
        part?.state?.metadata?.sessionID ??
        part?.metadata?.sessionId ??
        part?.metadata?.sessionID
    if (typeof metaSessionId === "string" && metaSessionId.trim().length > 0) {
        return metaSessionId.trim()
    }

    if (typeof output === "string") {
        const attrMatch = COMPLETED_SUBAGENT_SESSION_ID_REGEX.exec(output)
        if (attrMatch?.[1]?.trim()) {
            return attrMatch[1].trim()
        }
    }

    if (hasCompletedSubagentBlock(output)) {
        const inputSessionId =
            part?.state?.input?.sessionID ??
            part?.state?.input?.sessionId ??
            part?.state?.input?.task_id
        if (typeof inputSessionId === "string" && inputSessionId.trim().length > 0) {
            return inputSessionId.trim()
        }
    }

    return null
}

export function buildSubagentResultText(messages: WithParts[]): string {
    const assistantMessages = messages.filter((message) => message.info.role === "assistant")
    if (assistantMessages.length === 0) {
        return ""
    }

    const lastAssistant = assistantMessages[assistantMessages.length - 1]
    const lastText = getLastTextPart(lastAssistant)

    if (assistantMessages.length < 2) {
        return lastText
    }

    const secondToLastAssistant = assistantMessages[assistantMessages.length - 2]
    if (!assistantMessageHasCompressTool(secondToLastAssistant)) {
        return lastText
    }

    const secondToLastText = getLastTextPart(secondToLastAssistant)
    return [secondToLastText, lastText].filter((text) => text.length > 0).join("\n\n")
}

export function mergeSubagentResult(output: string, subAgentResultText: string): string {
    if (!subAgentResultText || typeof output !== "string") {
        return output
    }
    if (isNonCompletedSubagentOutput(output)) {
        return output
    }
    if (COMPLETED_SUBAGENT_BLOCK_REGEX.test(output)) {
        return output.replace(
            COMPLETED_SUBAGENT_BLOCK_REGEX,
            (_match, openTag: string, _body: string, closeTag: string) =>
                `${openTag}${subAgentResultText}${closeTag}`,
        )
    }

    return output.replace(
        SUB_AGENT_RESULT_BLOCK_REGEX,
        (_match, openTag: string, _body: string, closeTag: string) =>
            `${openTag}${subAgentResultText}${closeTag}`,
    )
}

function getLastTextPart(message: WithParts): string {
    const parts = Array.isArray(message.parts) ? message.parts : []
    for (let index = parts.length - 1; index >= 0; index--) {
        const part = parts[index]
        if (part.type !== "text" || typeof part.text !== "string") {
            continue
        }

        const text = part.text.trim()
        if (!text) {
            continue
        }

        return text
    }

    return ""
}

function assistantMessageHasCompressTool(message: WithParts): boolean {
    const parts = Array.isArray(message.parts) ? message.parts : []
    return parts.some(
        (part) =>
            part.type === "tool" && part.tool === "compress" && part.state?.status === "completed",
    )
}
