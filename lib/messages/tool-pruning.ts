import type { ToolPart } from "@opencode-ai/sdk/v2"
import type { ToolPruneDelta, ToolPruneEffects } from "../state/types"
import {
    isPatchToolName,
    isPeerDispatchToolName,
    isSelfProtectedDcpTool,
} from "../protected-patterns"
import { estimateTokensBatch, extractToolContent, scaleTokenCount } from "../token-utils"

export const PRUNED_TOOL_OUTPUT_REPLACEMENT =
    "[Output removed to save context - information superseded or no longer needed]"
export const PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT =
    "[Superseded dcp_opportunity snapshot omitted]"
export const PRUNED_TOOL_ERROR_INPUT_REPLACEMENT = "[input removed due to failed tool call]"
export const PRUNED_QUESTION_INPUT_REPLACEMENT =
    "[questions removed - see output for user's answers]"
export const PEER_ROUTING_INPUT_KEYS = [
    "sessionID",
    "peer",
    "peerID",
    "ownerID",
    "title",
    "task",
    "backend",
    "model",
    "variant",
    "agent",
    "duration",
    "report",
] as const
export const PEER_MESSAGE_ARG_MIN_PRUNE_CHARS = 160
export const PRUNED_PEER_MESSAGE_ARG_RE = /^\[pruned peer message: \d+ chars\]$/
export const FILE_MUTATION_ROUTING_KEYS = ["path", "filePath", "replaceAll"] as const
export const FILE_MUTATION_CONTENT_KEYS = ["content", "oldString", "newString"] as const
export const PRUNED_FILE_CONTENT_ARG_RE = /^\[pruned file content: \d+ chars\]$/
export const PATCH_CONTENT_KEYS = ["patchText", "patch"] as const
export const PRUNED_PATCH_CONTENT_STANDALONE_RE = /^\[pruned patch content: \d+ chars\]$/
export const PRUNED_PATCH_CONTENT_ARG_RE =
    /^(?:\*\*\* (?:(?:Add|Delete|Update) File|Move to): [^\n\r]+\n)*\[pruned patch content: \d+ chars\]$/
const PATCH_HEADER_LINE_RE = /^\*\*\* (?:(?:Add|Delete|Update) File|Move to): [^\n\r]+/gm

/** Format a deterministic placeholder for removed file content. */
export function formatPrunedFileContentArg(charCount: number): string {
    return `[pruned file content: ${charCount} chars]`
}

/** Recognize a previously stubbed file-content argument. */
export function isPrunedFileContentArg(value: unknown): boolean {
    return typeof value === "string" && PRUNED_FILE_CONTENT_ARG_RE.test(value)
}

/** Format a deterministic placeholder suffix for removed patch hunks. */
export function formatPrunedPatchContentArg(charCount: number): string {
    return `[pruned patch content: ${charCount} chars]`
}

/** Recognize a previously stubbed patch argument (standalone or with retained file headers). */
export function isPrunedPatchContentArg(value: unknown): boolean {
    return typeof value === "string" && PRUNED_PATCH_CONTENT_ARG_RE.test(value)
}

/** Stub bulky patch hunks while retaining file-operation headers when shorter than raw input. */
export function stubPatchContent(value: unknown): unknown {
    if (typeof value !== "string" || value.length <= 160 || isPrunedPatchContentArg(value)) {
        return value
    }
    const headers = value.match(PATCH_HEADER_LINE_RE) ?? []
    const suffix = formatPrunedPatchContentArg(value.length)
    const candidate = headers.length > 0 ? `${headers.join("\n")}\n${suffix}` : suffix
    return candidate.length < value.length ? candidate : value
}

/** write/edit/patch/apply_patch use structured file-mutation argument stubbing. */
export function isFileMutationStubToolName(toolName: string | undefined | null): boolean {
    return toolName === "write" || toolName === "edit" || isPatchToolName(toolName)
}

function stubFileContent(value: unknown): unknown {
    return typeof value === "string" && value.length > 160 && !isPrunedFileContentArg(value)
        ? formatPrunedFileContentArg(value.length)
        : value
}

export function formatPrunedPeerMessageArg(charCount: number): string {
    return `[pruned peer message: ${charCount} chars]`
}

export function isPrunedPeerMessageArg(value: unknown): boolean {
    return typeof value === "string" && PRUNED_PEER_MESSAGE_ARG_RE.test(value)
}

function stubPeerMessageValue(value: unknown): unknown {
    return typeof value === "string" &&
        value.length > PEER_MESSAGE_ARG_MIN_PRUNE_CHARS &&
        !isPrunedPeerMessageArg(value)
        ? formatPrunedPeerMessageArg(value.length)
        : value
}

/**
 * Mutate only an outbound historical part's payload, synchronously. Callers own
 * the copy and serialize access. Running/pending and dcp_prune parts are unchanged.
 * Default question/error scrubs retain their legacy protection semantics; whole
 * arguments on protected tools require explicitArguments. No I/O or token errors.
 */
export function applyToolPruneEffects(part: ToolPart, effects: ToolPruneEffects): void {
    if (part.tool === "dcp_opportunity") {
        if (
            effects.defaultPruned &&
            part.state.status === "completed" &&
            part.state.output !== PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT
        ) {
            part.state.output = PRUNED_OPPORTUNITY_OUTPUT_REPLACEMENT
        }
        return
    }
    if (isSelfProtectedDcpTool(part.tool)) return
    const state = part.state
    if (state.status !== "completed" && state.status !== "error") return
    const protectedTool = ["question", "edit", "write"].includes(part.tool)
    if (effects.defaultPruned) {
        if (state.status === "completed") {
            if (isPeerDispatchToolName(part.tool)) {
                state.output = PRUNED_TOOL_OUTPUT_REPLACEMENT
            } else if (!protectedTool || effects.explicitDefault) {
                state.output = PRUNED_TOOL_OUTPUT_REPLACEMENT
            }
            if (part.tool === "question" && state.input?.questions !== undefined) {
                state.input.questions = PRUNED_QUESTION_INPUT_REPLACEMENT
            }
        } else if (
            isFileMutationStubToolName(part.tool) &&
            state.input &&
            typeof state.input === "object" &&
            !Array.isArray(state.input)
        ) {
            const isPatch = isPatchToolName(part.tool)
            const nextInput: Record<string, unknown> = { ...state.input }
            for (const [key, value] of Object.entries(nextInput)) {
                if ((FILE_MUTATION_ROUTING_KEYS as readonly string[]).includes(key)) continue
                if (!isPatch && (FILE_MUTATION_CONTENT_KEYS as readonly string[]).includes(key)) {
                    nextInput[key] = stubFileContent(value)
                } else if (isPatch && (PATCH_CONTENT_KEYS as readonly string[]).includes(key)) {
                    nextInput[key] = stubPatchContent(value)
                } else if (typeof value === "string") {
                    nextInput[key] = PRUNED_TOOL_ERROR_INPUT_REPLACEMENT
                }
            }
            state.input = nextInput
        } else if (
            isPeerDispatchToolName(part.tool) &&
            state.input &&
            typeof state.input === "object" &&
            !Array.isArray(state.input)
        ) {
            const nextInput: Record<string, unknown> = { ...state.input }
            for (const key of Object.keys(nextInput)) {
                if ((PEER_ROUTING_INPUT_KEYS as readonly string[]).includes(key)) continue
                if (key === "message") {
                    nextInput.message = stubPeerMessageValue(nextInput.message)
                } else if (typeof nextInput[key] === "string") {
                    nextInput[key] = PRUNED_TOOL_ERROR_INPUT_REPLACEMENT
                }
            }
            state.input = nextInput
        } else if (
            !isPeerDispatchToolName(part.tool) &&
            !isFileMutationStubToolName(part.tool) &&
            state.input &&
            typeof state.input === "object"
        ) {
            for (const key of Object.keys(state.input)) {
                if (typeof state.input[key] === "string") {
                    state.input[key] = PRUNED_TOOL_ERROR_INPUT_REPLACEMENT
                }
            }
        }
    }
    if (effects.argumentsPruned && (!protectedTool || effects.explicitArguments)) {
        if (isFileMutationStubToolName(part.tool)) {
            const isPatch = isPatchToolName(part.tool)
            const nextInput: Record<string, unknown> = {}
            if (state.input && typeof state.input === "object" && !Array.isArray(state.input)) {
                for (const [key, value] of Object.entries(state.input)) {
                    if ((FILE_MUTATION_ROUTING_KEYS as readonly string[]).includes(key)) {
                        nextInput[key] = value
                    } else if (
                        !isPatch &&
                        (FILE_MUTATION_CONTENT_KEYS as readonly string[]).includes(key) &&
                        typeof value === "string"
                    ) {
                        nextInput[key] = stubFileContent(value)
                    } else if (
                        isPatch &&
                        (PATCH_CONTENT_KEYS as readonly string[]).includes(key) &&
                        typeof value === "string"
                    ) {
                        nextInput[key] = stubPatchContent(value)
                    }
                }
            }
            state.input = nextInput
        } else if (isPeerDispatchToolName(part.tool)) {
            if (state.input && typeof state.input === "object" && !Array.isArray(state.input)) {
                const nextInput: Record<string, unknown> = {}
                for (const [key, value] of Object.entries(state.input)) {
                    if ((PEER_ROUTING_INPUT_KEYS as readonly string[]).includes(key)) {
                        nextInput[key] = value
                    } else if (key === "message") {
                        nextInput.message = stubPeerMessageValue(value)
                    }
                }
                state.input = nextInput
            } else {
                state.input = {}
            }
        } else {
            state.input = {}
        }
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
