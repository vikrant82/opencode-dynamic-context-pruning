import type { WithParts } from "../state"
import { getLastUserMessage } from "./query"

/**
 * Mirrors opencode's differentModel handling by preserving part content while
 * dropping provider metadata on assistant parts that came from a different
 * model/provider than the current turn's user message.
 */
export function stripStaleMetadata(messages: WithParts[]): void {
    const lastUserMessage = getLastUserMessage(messages)
    if (lastUserMessage?.info.role !== "user") {
        return
    }

    const modelID = lastUserMessage.info.model.modelID
    const providerID = lastUserMessage.info.model.providerID

    messages.forEach((message) => {
        if (message.info.role !== "assistant") {
            return
        }

        if (message.info.modelID === modelID && message.info.providerID === providerID) {
            return
        }

        message.parts = message.parts.map((part) => {
            if (part.type !== "text" && part.type !== "tool" && part.type !== "reasoning") {
                return part
            }

            const hasTopMeta = "metadata" in part || "providerMetadata" in part
            const hasToolStateProviderMeta =
                part.type === "tool" &&
                part.state !== undefined &&
                "providerMetadata" in part.state

            if (!hasTopMeta && !hasToolStateProviderMeta) {
                return part
            }

            const {
                metadata: _metadata,
                providerMetadata: _providerMetadata,
                ...rest
            } = part as typeof part & {
                metadata?: unknown
                providerMetadata?: unknown
            }

            if (rest.type === "tool" && hasToolStateProviderMeta) {
                const { providerMetadata: _stateProviderMetadata, ...restState } =
                    rest.state as typeof rest.state & { providerMetadata?: unknown }
                return {
                    ...rest,
                    state: restState,
                }
            }

            return rest
        })
    })
}
