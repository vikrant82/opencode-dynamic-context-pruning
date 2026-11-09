import type { ToolPart } from "@opencode-ai/sdk/v2"
import type { ToolPruneDelta, ToolPruneEffects } from "../state/types"
import { isSelfProtectedDcpTool } from "../protected-patterns"
import { estimateTokensBatch, extractToolContent, scaleTokenCount } from "../token-utils"

export const PRUNED_TOOL_OUTPUT_REPLACEMENT =
    "[Output removed to save context - information superseded or no longer needed]"
export const PRUNED_TOOL_ERROR_INPUT_REPLACEMENT = "[input removed due to failed tool call]"
export const PRUNED_QUESTION_INPUT_REPLACEMENT =
    "[questions removed - see output for user's answers]"

/**
 * Mutate only an outbound historical part's payload, synchronously. Callers own
 * the copy and serialize access. Running/pending and dcp_prune parts are unchanged.
 * Default question/error scrubs retain their legacy protection semantics; whole
 * arguments on protected tools require explicitArguments. No I/O or token errors.
 */
export function applyToolPruneEffects(part: ToolPart, effects: ToolPruneEffects): void {
    if (isSelfProtectedDcpTool(part.tool)) return
    const state = part.state
    if (state.status !== "completed" && state.status !== "error") return
    const protectedTool = ["question", "edit", "write"].includes(part.tool)
    if (effects.defaultPruned) {
        if (state.status === "completed") {
            if (!protectedTool || effects.explicitDefault) {
                state.output = PRUNED_TOOL_OUTPUT_REPLACEMENT
            }
            if (part.tool === "question" && state.input?.questions !== undefined) {
                state.input.questions = PRUNED_QUESTION_INPUT_REPLACEMENT
            }
        } else if (state.input && typeof state.input === "object") {
            for (const key of Object.keys(state.input)) {
                if (typeof state.input[key] === "string") {
                    state.input[key] = PRUNED_TOOL_ERROR_INPUT_REPLACEMENT
                }
            }
        }
    }
    if (effects.argumentsPruned && (!protectedTool || effects.explicitArguments)) {
        state.input = {}
    }
}

function payload(part: ToolPart): string {
    return JSON.stringify(part.state)
}

/**
 * Estimate signed net payload deltas on deep copies, never mutating source history.
 * Targets are additive: existing components cannot be undone by this estimator.
 * Default effects are measured before additional arguments, avoiding overlap.
 * Synchronous; non-cloneable/non-serializable SDK payloads throw before any mutation.
 */
export function estimateToolPruneDelta(
    part: ToolPart,
    current: ToolPruneEffects,
    target: ToolPruneEffects,
    scale: number = 1,
): ToolPruneDelta {
    const effective = structuredClone(part)
    applyToolPruneEffects(effective, current)
    const before = payload(effective)
    const beforeContents = extractToolContent(effective)
    const defaults = {
        ...current,
        defaultPruned: current.defaultPruned || target.defaultPruned,
        explicitDefault: current.explicitDefault || target.explicitDefault,
    }
    applyToolPruneEffects(effective, defaults)
    const afterDefault = payload(effective)
    const afterDefaultContents = extractToolContent(effective)
    const defaultChanged = before !== afterDefault
    applyToolPruneEffects(effective, {
        ...defaults,
        argumentsPruned: current.argumentsPruned || target.argumentsPruned,
        explicitArguments: current.explicitArguments || target.explicitArguments,
    })
    const afterArgumentsContents = extractToolContent(effective)
    const afterArguments = payload(effective)
    const argumentsChanged = afterDefault !== afterArguments

    if (!defaultChanged && !argumentsChanged) {
        return {
            defaultTokens: 0,
            argumentTokens: 0,
            totalTokens: 0,
            defaultChanged,
            argumentsChanged,
        }
    }

    // countToolTokens counts the joined input/output contents as one string; retain that
    // exact boundary and reuse only stages with identical tokenizer input.
    const countsByContent = new Map<string, number>()
    const countContents = (contents: string[]): number => {
        const joined = contents.join(" ")
        const cached = countsByContent.get(joined)
        if (cached !== undefined) return cached
        const count = scaleTokenCount(estimateTokensBatch(contents), scale)
        countsByContent.set(joined, count)
        return count
    }

    const beforeTokens = countContents(beforeContents)
    const defaultCount = defaultChanged ? countContents(afterDefaultContents) : beforeTokens
    const afterArgumentsCount = argumentsChanged
        ? countContents(afterArgumentsContents)
        : defaultCount
    const defaultTokens = beforeTokens - defaultCount
    const argumentTokens = defaultCount - afterArgumentsCount
    return {
        defaultTokens,
        argumentTokens,
        totalTokens: defaultTokens + argumentTokens,
        defaultChanged,
        argumentsChanged,
    }
}
