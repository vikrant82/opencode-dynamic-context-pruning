/**
 * DCP Context Command
 * Shows a visual breakdown of token usage in the current session.
 *
 * TOKEN CALCULATION STRATEGY
 * ==========================
 * We minimize tokenizer estimation by leveraging API-reported values wherever possible.
 *
 * WHAT WE GET FROM THE API (exact):
 *   - tokens.input    : Input tokens for each assistant response
 *   - tokens.output   : Output tokens generated (includes text + tool calls)
 *   - tokens.reasoning: Reasoning tokens used
 *   - tokens.cache    : Cache read/write tokens
 *
 * HOW WE CALCULATE EACH CATEGORY:
 *
 *   SYSTEM = firstAssistant.input + cache.read + cache.write - tokenizer(firstUserMessage)
 *            The first response's total input (input + cache.read + cache.write)
 *            contains system + first user message. On the first request of a
 *            session, the system prompt appears in cache.write (cache creation),
 *            not cache.read.
 *
 *   TOOLS  = tokenizer(toolInputs + toolOutputs) - prunedTokens
 *            We must tokenize tools anyway for pruning decisions.
 *
 *   USER   = tokenizer(all user messages)
 *            User messages are typically small, so estimation is acceptable.
 *
 *   ASSISTANT = total - system - user - tools
 *               Calculated as residual. This absorbs:
 *               - Assistant text output tokens
 *               - Reasoning tokens (if persisted by the model)
 *               - Any estimation errors
 *
 *   TOTAL  = input + output + reasoning + cache.read + cache.write
 *            Matches opencode's UI display.
 *
 * WHY ASSISTANT IS THE RESIDUAL:
 *   If reasoning tokens persist in context (model-dependent), they semantically
 *   belong with "Assistant" since reasoning IS assistant-generated content.
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from "fs"
import { homedir } from "os"
import { isAbsolute, join, resolve } from "path"
import { pathToFileURL } from "url"
import type { PluginConfig } from "../config"
import { compressPermission } from "../compress-permission"
import {
    isSkillDisabledByPermissions,
    isToolDisabledByPermissions,
    type HostPermissionSnapshot,
} from "../host-permissions"
import type { Logger } from "../logger"
import { renderSystemPrompt, type PromptStore } from "../prompts"
import { buildProtectedToolsExtension } from "../prompts/extensions/system"
import {
    saveSessionState,
    type SessionState,
    type SystemPromptBreakdown,
    type ToolSchemaGroup,
    type WithParts,
} from "../state"
import { sendIgnoredMessage } from "../ui/notification"
import { formatTokenCount, truncate } from "../ui/utils"
import {
    isIgnoredUserMessage,
    isPeerMessageEnvelopePart,
    splitPeerMessageEnvelope,
    isAnsweredPeerMessage,
    PEER_MESSAGE_TOOL_NAME,
} from "../messages/query"
import { PRUNED_TOOL_OUTPUT_REPLACEMENT } from "../messages/prune"
import { isMessageCompacted } from "../state/utils"
import {
    countTokens,
    extractCompletedToolOutput,
    getCurrentParams,
    getTokenCalibrationScale,
    scaleTokenCount,
} from "../token-utils"
import type { AssistantMessage, TextPart, ToolPart } from "@opencode-ai/sdk/v2"
import { applyToolPruneEffects } from "../messages/tool-pruning"

export interface ContextCommandContext {
    client: any
    state: SessionState
    config?: PluginConfig
    logger: Logger
    sessionId: string
    messages: WithParts[]
    prompts?: PromptStore
    workingDirectory?: string
    hostPermissions?: HostPermissionSnapshot
}

export interface ToolTokenSummary {
    tool: string
    count: number
    totalTokens: number
    outputTokens: number
    inputTokens: number
    isPeer?: boolean
}

export interface ActiveCompressionBlockSummary {
    blockId: number
    displayId: string
    topic: string
    summaryTokens: number
    messageCount: number
}

export interface TokenBreakdown {
    system: number
    systemPrompt?: number
    toolSchemas?: number
    promptBreakdown?: SystemPromptBreakdown
    schemaGroups?: ToolSchemaGroup[]
    user: number
    userPrompts: number
    peerMessages: number
    peerMessageCount: number
    assistant: number
    assistantText: number
    assistantReasoning: number
    tools: number
    toolInputs: number
    toolOutputs: number
    compressed: number
    activeBlocks: ActiveCompressionBlockSummary[]
    topTools: ToolTokenSummary[]
    toolCount: number
    toolsInContextCount: number
    prunedTokens: number
    prunedToolCount: number
    prunedMessageCount: number
    total: number
    toolDefaultPruneTokens: number
    toolArgumentPruneTokens: number
    hasArgumentPrunes: boolean
    hasLegacyEstimates: boolean
}

const CORE_AND_PLUGIN_TOOLS = new Set([
    "bash",
    "shell",
    "read",
    "edit",
    "write",
    "glob",
    "grep",
    "task",
    "subagent",
    "skill",
    "todowrite",
    "todoread",
    "question",
    "webfetch",
    "websearch",
    "codesearch",
    "lsp",
    "list",
    "batch",
    "apply_patch",
    "patch",
    "multiedit",
    "invalid",
    "compress",
    "dcp_prune",
    "dcp_compress",
    "plan_enter",
    "plan_exit",
    "peer_send",
    "peer_wait",
    "peer_status",
    "peer_stop",
    "peer_start",
])

const SKILLS_PROMPT_REGEX =
    /(?:^|\n)((?:Skills provide specialized instructions[^\n]*\n(?:Use the skill tool[^\n]*\n)?(?:The user may also invoke[^\n]*\n)?)?<available_skills>\s*\n[\s\S]*?<\/available_skills>)/g

const MCP_INSTRUCTIONS_REGEX = /<mcp_instructions>[\s\S]*?<\/mcp_instructions>/g

export function analyzeRawSystemPrompt(
    preDcpSystemParts: string[],
    dcpPromptText?: string,
): SystemPromptBreakdown {
    const instructionChunks: string[] = []
    const skillChunks: string[] = []
    const agentEnvChunks: string[] = []
    let skillCount = 0

    for (const part of preDcpSystemParts) {
        if (!part) continue
        const withoutSkills = part.replace(SKILLS_PROMPT_REGEX, (_full, block: string) => {
            const trimmedBlock = block.trim()
            if (trimmedBlock) {
                skillChunks.push(trimmedBlock)
                skillCount += (trimmedBlock.match(/<skill>/g) ?? []).length
            }
            return "\n"
        })
        const withoutMcpAndSkills = withoutSkills.replace(
            MCP_INSTRUCTIONS_REGEX,
            (mcpBlock: string) => {
                const trimmedMcp = mcpBlock.trim()
                if (trimmedMcp) {
                    agentEnvChunks.push(trimmedMcp)
                }
                return "\n"
            },
        )
        const segments = withoutMcpAndSkills.split(/(?=^Instructions from: |\nInstructions from: )/m)
        for (const seg of segments) {
            const trimmed = seg.trim()
            if (!trimmed) continue
            if (trimmed.startsWith("Instructions from: ")) {
                instructionChunks.push(trimmed)
            } else {
                agentEnvChunks.push(trimmed)
            }
        }
    }

    return {
        instructions: instructionChunks.length > 0 ? countTokens(instructionChunks.join("\n")) : 0,
        skills: skillChunks.length > 0 ? countTokens(skillChunks.join("\n")) : 0,
        skillCount,
        agentAndEnv: agentEnvChunks.length > 0 ? countTokens(agentEnvChunks.join("\n")) : 0,
        dcpPrompt: dcpPromptText ? countTokens(dcpPromptText) : 0,
    }
}

function formatMcpServerShortName(rawServer: string): string {
    let cleaned = rawServer
        .replace(/^(mcp[-_]|opencode[-_])/i, "")
        .replace(/([-_]mcp|[-_]server)+$/i, "")
    if (cleaned.length > 10 && cleaned.includes("-")) {
        cleaned = cleaned.split("-")[0] || cleaned
    }
    return cleaned || rawServer
}

function resolveMcpGroupLabel(toolId: string, mcpServers?: string[]): string | undefined {
    if (mcpServers && mcpServers.length > 0) {
        const sortedServers = [...mcpServers].sort((a, b) => b.length - a.length)
        for (const server of sortedServers) {
            const sanitized = server.replace(/[^a-zA-Z0-9_-]/g, "_")
            if (toolId.startsWith(`${sanitized}_`) || toolId.startsWith(`${server}_`)) {
                return `MCP: ${formatMcpServerShortName(server)}`
            }
        }
    }
    if (CORE_AND_PLUGIN_TOOLS.has(toolId)) {
        return undefined
    }
    const underscoreIdx = toolId.indexOf("_")
    if (underscoreIdx > 0) {
        const prefix = toolId.slice(0, underscoreIdx)
        if (!CORE_AND_PLUGIN_TOOLS.has(prefix) && prefix !== "dcp" && prefix !== "plan") {
            return `MCP: ${formatMcpServerShortName(prefix)}`
        }
    }
    return undefined
}

export function groupToolSchemas(
    tools: Array<{ id: string; description?: string; parameters?: unknown }>,
    hostPermissions?: HostPermissionSnapshot,
    agentName?: string,
): ToolSchemaGroup[] {
    const mcpGroups = new Map<string, { tokens: number; toolCount: number }>()
    let skillTokens = 0
    let skillCount = 0
    let coreTokens = 0
    let coreCount = 0

    for (const tool of tools) {
        if (!tool?.id || tool.id === "invalid") continue
        if (isToolDisabledByPermissions(tool.id, hostPermissions, agentName)) continue

        const schemaText = `${tool.id}\n${tool.description ?? ""}\n${JSON.stringify(tool.parameters ?? {})}`
        const tokens = countTokens(schemaText)
        if (tokens <= 0) continue

        if (tool.id === "skill" && (tool.description ?? "").includes("<available_skills>")) {
            skillTokens += tokens
            skillCount += 1
            continue
        }

        const mcpLabel = resolveMcpGroupLabel(tool.id, hostPermissions?.mcpServers)
        if (mcpLabel) {
            const existing = mcpGroups.get(mcpLabel) ?? { tokens: 0, toolCount: 0 }
            existing.tokens += tokens
            existing.toolCount += 1
            mcpGroups.set(mcpLabel, existing)
            continue
        }

        coreTokens += tokens
        coreCount += 1
    }

    const groups: ToolSchemaGroup[] = [...mcpGroups.entries()]
        .map(([label, data]) => ({
            label,
            tokens: data.tokens,
            toolCount: data.toolCount,
        }))
        .sort((a, b) => b.tokens - a.tokens || a.label.localeCompare(b.label))

    if (skillTokens > 0) {
        groups.push({
            label: "Skills (skill)",
            tokens: skillTokens,
            toolCount: skillCount,
        })
    }

    if (coreTokens > 0) {
        groups.push({
            label: "Core & plugins",
            tokens: coreTokens,
            toolCount: coreCount,
        })
    }

    return groups
}

export function analyzeContextTokens(state: SessionState, messages: WithParts[]): TokenBreakdown {
    const breakdown: TokenBreakdown = {
        system: 0,
        systemPrompt: undefined,
        toolSchemas: undefined,
        promptBreakdown: undefined,
        schemaGroups: undefined,
        user: 0,
        userPrompts: 0,
        peerMessages: 0,
        peerMessageCount: 0,
        assistant: 0,
        assistantText: 0,
        assistantReasoning: 0,
        tools: 0,
        toolInputs: 0,
        toolOutputs: 0,
        compressed: 0,
        activeBlocks: [],
        topTools: [],
        toolCount: 0,
        toolsInContextCount: 0,
        prunedTokens: state.stats.totalPruneTokens,
        prunedToolCount: 0,
        prunedMessageCount: 0,
        total: 0,
        toolDefaultPruneTokens: state.stats.toolDefaultPruneTokens,
        toolArgumentPruneTokens: state.stats.toolArgumentPruneTokens,
        hasArgumentPrunes:
            state.prune.toolArguments.size > 0 || state.stats.toolArgumentPruneTokens !== 0,
        hasLegacyEstimates:
            state.stats.hasLegacyEstimates ||
            [...state.prune.tools.keys()].some((id) => !state.prune.netToolIds.has(id)),
    }

    let firstAssistant: AssistantMessage | undefined
    for (const msg of messages) {
        if (msg.info.role === "assistant") {
            const assistantInfo = msg.info as AssistantMessage
            if (
                assistantInfo.tokens?.input > 0 ||
                assistantInfo.tokens?.cache?.read > 0 ||
                assistantInfo.tokens?.cache?.write > 0
            ) {
                firstAssistant = assistantInfo
                break
            }
        }
    }

    let lastAssistant: AssistantMessage | undefined
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg.info.role === "assistant") {
            const assistantInfo = msg.info as AssistantMessage
            if (assistantInfo.tokens?.output > 0) {
                lastAssistant = assistantInfo
                break
            }
        }
    }

    const apiInput = lastAssistant?.tokens?.input || 0
    const apiOutput = lastAssistant?.tokens?.output || 0
    const apiReasoning = lastAssistant?.tokens?.reasoning || 0
    const apiCacheRead = lastAssistant?.tokens?.cache?.read || 0
    const apiCacheWrite = lastAssistant?.tokens?.cache?.write || 0
    breakdown.total = apiInput + apiOutput + apiReasoning + apiCacheRead + apiCacheWrite

    const userTextParts: string[] = []
    const peerMessageTextParts: string[] = []
    const assistantTextParts: string[] = []
    const assistantReasoningParts: string[] = []
    const toolInputParts: string[] = []
    const toolOutputParts: string[] = []
    const activeToolAccumulator = new Map<
        string,
        { count: number; inputParts: string[]; outputParts: string[]; isPeer?: boolean }
    >()
    let firstUserText = ""
    let foundFirstUser = false
    let peerMessageCount = 0
    const allToolIds = new Set<string>()
    const activeToolIds = new Set<string>()
    const prunedByMessageToolIds = new Set<string>()
    const allMessageIds = new Set<string>()

    for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
        const msg = messages[msgIndex]
        allMessageIds.add(msg.info.id)
        const parts = Array.isArray(msg.parts) ? msg.parts : []
        const isCompacted = isMessageCompacted(state, msg)
        const pruneEntry = state.prune.messages.byMessageId.get(msg.info.id)
        const isMessagePruned = !!pruneEntry && pruneEntry.activeBlockIds.length > 0
        const isIgnoredUser = isIgnoredUserMessage(msg)
        const isAnsweredPeer =
            msg.info.role === "user" &&
            isAnsweredPeerMessage(messages, msgIndex, {
                isCompacted: (m) => isMessageCompacted(state, m),
            })

        for (const part of parts) {
            if (part.type === "tool") {
                const toolPart = part as ToolPart
                if (toolPart.callID) {
                    allToolIds.add(toolPart.callID)
                    if (!isCompacted) {
                        activeToolIds.add(toolPart.callID)
                    }
                    if (isMessagePruned) {
                        prunedByMessageToolIds.add(toolPart.callID)
                    }
                }

                if (!isCompacted) {
                    const isPruned = Boolean(
                        toolPart.callID &&
                            (state.prune.tools.has(toolPart.callID) ||
                                state.prune.toolArguments.has(toolPart.callID)),
                    )
                    const effective = structuredClone(toolPart)
                    applyToolPruneEffects(effective, {
                        defaultPruned: state.prune.tools.has(toolPart.callID),
                        argumentsPruned: state.prune.toolArguments.has(toolPart.callID),
                        explicitDefault: state.prune.explicitTools.has(toolPart.callID),
                        explicitArguments: state.prune.explicitToolArguments.has(toolPart.callID),
                    })
                    let inputStr: string | undefined
                    if (effective.state?.input) {
                        inputStr =
                            typeof effective.state.input === "string"
                                ? effective.state.input
                                : JSON.stringify(effective.state.input)
                        toolInputParts.push(inputStr)
                    }

                    const outputStr = extractCompletedToolOutput(effective)
                    if (outputStr !== undefined) {
                        toolOutputParts.push(outputStr)
                    }

                    if (!isPruned && toolPart.callID) {
                        const toolName = toolPart.tool || "unknown"
                        let acc = activeToolAccumulator.get(toolName)
                        if (!acc) {
                            acc = { count: 0, inputParts: [], outputParts: [] }
                            activeToolAccumulator.set(toolName, acc)
                        }
                        acc.count++
                        if (inputStr !== undefined) {
                            acc.inputParts.push(inputStr)
                        }
                        if (outputStr !== undefined) {
                            acc.outputParts.push(outputStr)
                        } else if (
                            effective.state?.status === "error" &&
                            (effective.state as any)?.error
                        ) {
                            const errVal = (effective.state as any).error
                            acc.outputParts.push(
                                typeof errVal === "string" ? errVal : JSON.stringify(errVal),
                            )
                        }
                    }
                }
            } else if (part.type === "text" && msg.info.role === "user") {
                const textPart = part as TextPart
                const isPeerPart = isAnsweredPeer && isPeerMessageEnvelopePart(textPart)
                if (isPeerPart) {
                    allToolIds.add(textPart.id)
                    if (!isCompacted) {
                        activeToolIds.add(textPart.id)
                    }
                    if (isMessagePruned) {
                        prunedByMessageToolIds.add(textPart.id)
                    }
                }
                if (!isCompacted && !isIgnoredUser && !(textPart as any).ignored) {
                    let text = textPart.text || ""
                    const isPeerPruned = isPeerPart && state.prune.tools.has(textPart.id)
                    if (isPeerPruned) {
                        const { headerLine } = splitPeerMessageEnvelope(text)
                        text = `${headerLine}\n${PRUNED_TOOL_OUTPUT_REPLACEMENT}`
                    }
                    userTextParts.push(text)
                    if (isPeerPart) {
                        peerMessageTextParts.push(text)
                        if (!isPeerPruned) {
                            peerMessageCount++
                            let acc = activeToolAccumulator.get(PEER_MESSAGE_TOOL_NAME)
                            if (!acc) {
                                acc = { count: 0, inputParts: [], outputParts: [], isPeer: true }
                                activeToolAccumulator.set(PEER_MESSAGE_TOOL_NAME, acc)
                            }
                            acc.count++
                            acc.outputParts.push(text)
                        }
                    }
                    if (!foundFirstUser) {
                        firstUserText += text
                    }
                }
            } else if (msg.info.role === "assistant" && !isCompacted && !(part as any).ignored) {
                if (part.type === "text") {
                    const text = (part as TextPart).text || ""
                    if (text.length > 0) {
                        assistantTextParts.push(text)
                    }
                } else if (part.type === "reasoning") {
                    const rId = (part as any).id
                    const rText = (part as any).text
                    if (
                        typeof rText === "string" &&
                        rText.length > 0 &&
                        !(typeof rId === "string" && state.prune.reasoning.has(rId))
                    ) {
                        assistantReasoningParts.push(rText)
                    }
                }
            }
        }

        if (msg.info.role === "user" && !isIgnoredUser && !foundFirstUser) {
            foundFirstUser = true
        }
    }

    const prunedByToolIds = new Set<string>()
    for (const id of allToolIds) {
        if (state.prune.tools.has(id) || state.prune.toolArguments.has(id)) {
            prunedByToolIds.add(id)
        }
    }

    const prunedToolIds = new Set<string>([...prunedByToolIds, ...prunedByMessageToolIds])
    const toolsInContextCount = [...activeToolIds].filter((id) => !prunedByToolIds.has(id)).length

    let prunedMessageCount = 0
    for (const [id, entry] of state.prune.messages.byMessageId) {
        if (allMessageIds.has(id) && entry.activeBlockIds.length > 0) {
            prunedMessageCount++
        }
    }

    breakdown.toolCount = allToolIds.size
    breakdown.toolsInContextCount = toolsInContextCount
    breakdown.prunedToolCount = prunedToolIds.size
    breakdown.prunedMessageCount = prunedMessageCount
    breakdown.peerMessageCount = peerMessageCount

    const scale = getTokenCalibrationScale(messages, state)
    const firstUserTokens = scaleTokenCount(countTokens(firstUserText), scale)
    breakdown.user = scaleTokenCount(countTokens(userTextParts.join("\n")), scale)
    breakdown.peerMessages =
        peerMessageTextParts.length > 0
            ? Math.min(
                  breakdown.user,
                  scaleTokenCount(countTokens(peerMessageTextParts.join("\n")), scale),
              )
            : 0
    breakdown.userPrompts = Math.max(0, breakdown.user - breakdown.peerMessages)

    const toolInputTokens = scaleTokenCount(countTokens(toolInputParts.join("\n")), scale)
    const toolOutputTokens = scaleTokenCount(countTokens(toolOutputParts.join("\n")), scale)
    breakdown.toolInputs = toolInputTokens
    breakdown.toolOutputs = toolOutputTokens

    if (firstAssistant) {
        const firstInput =
            (firstAssistant.tokens?.input || 0) +
            (firstAssistant.tokens?.cache?.read || 0) +
            (firstAssistant.tokens?.cache?.write || 0)
        breakdown.system = Math.max(0, firstInput - firstUserTokens)
    }

    if (breakdown.system > 0) {
        const rawSchemaSum =
            state.rawToolSchemaGroups && state.rawToolSchemaGroups.length > 0
                ? state.rawToolSchemaGroups.reduce((sum, g) => sum + g.tokens, 0)
                : 0
        const hasRawPrompt =
            typeof state.rawSystemPromptTokens === "number" &&
            Number.isFinite(state.rawSystemPromptTokens) &&
            state.rawSystemPromptTokens > 0

        if (hasRawPrompt) {
            const scaledPrompt = Math.min(
                breakdown.system,
                scaleTokenCount(state.rawSystemPromptTokens!, scale),
            )
            breakdown.systemPrompt = scaledPrompt
            breakdown.toolSchemas = Math.max(0, breakdown.system - scaledPrompt)
        } else if (rawSchemaSum > 0) {
            const scaledSchemas = Math.min(breakdown.system, scaleTokenCount(rawSchemaSum, scale))
            breakdown.toolSchemas = scaledSchemas
            breakdown.systemPrompt = Math.max(0, breakdown.system - scaledSchemas)
        }

        if (breakdown.systemPrompt !== undefined && state.rawSystemPromptBreakdown) {
            const rawB = state.rawSystemPromptBreakdown
            const rawSkills = rawB.skills ?? 0
            const rawBSum = rawB.instructions + rawSkills + rawB.agentAndEnv + rawB.dcpPrompt
            if (rawBSum > 0) {
                const instructions = Math.min(
                    breakdown.systemPrompt,
                    Math.round((rawB.instructions / rawBSum) * breakdown.systemPrompt),
                )
                const skills = Math.min(
                    Math.max(0, breakdown.systemPrompt - instructions),
                    Math.round((rawSkills / rawBSum) * breakdown.systemPrompt),
                )
                const dcpPrompt = Math.min(
                    Math.max(0, breakdown.systemPrompt - instructions - skills),
                    Math.round((rawB.dcpPrompt / rawBSum) * breakdown.systemPrompt),
                )
                const agentAndEnv = Math.max(
                    0,
                    breakdown.systemPrompt - instructions - skills - dcpPrompt,
                )
                breakdown.promptBreakdown = {
                    instructions,
                    ...(rawB.skills !== undefined ? { skills } : {}),
                    ...(rawB.skillCount !== undefined ? { skillCount: rawB.skillCount } : {}),
                    agentAndEnv,
                    dcpPrompt,
                }
            }
        }

        if (
            breakdown.toolSchemas !== undefined &&
            state.rawToolSchemaGroups &&
            state.rawToolSchemaGroups.length > 0 &&
            rawSchemaSum > 0
        ) {
            const scaledGroups: ToolSchemaGroup[] = state.rawToolSchemaGroups.map((g) => ({
                label: g.label,
                tokens: Math.round((g.tokens / rawSchemaSum) * breakdown.toolSchemas!),
                toolCount: g.toolCount,
            }))
            const currentSum = scaledGroups.reduce((sum, g) => sum + g.tokens, 0)
            const diff = breakdown.toolSchemas - currentSum
            if (diff !== 0 && scaledGroups.length > 0) {
                let largestIdx = 0
                for (let i = 1; i < scaledGroups.length; i++) {
                    if (scaledGroups[i].tokens > scaledGroups[largestIdx].tokens) {
                        largestIdx = i
                    }
                }
                scaledGroups[largestIdx].tokens = Math.max(
                    0,
                    scaledGroups[largestIdx].tokens + diff,
                )
            }
            breakdown.schemaGroups = scaledGroups
        }
    }

    breakdown.tools = toolInputTokens + toolOutputTokens

    const activeBlocks: ActiveCompressionBlockSummary[] = []
    let rawCompressedTotal = 0
    const sortedBlockIds = [...state.prune.messages.activeBlockIds].sort((a, b) => a - b)
    for (const blockId of sortedBlockIds) {
        const block = state.prune.messages.blocksById.get(blockId)
        if (!block || !block.active) continue
        if (allMessageIds.size > 0 && block.anchorMessageId && !allMessageIds.has(block.anchorMessageId)) {
            continue
        }
        const rawBlockSummaryTokens =
            block.summaryTokens > 0 ? block.summaryTokens : countTokens(block.summary || "")
        const summaryTokens = scaleTokenCount(rawBlockSummaryTokens, scale)
        const messageCount =
            block.effectiveMessageIds?.length || block.directMessageIds?.length || 0
        activeBlocks.push({
            blockId,
            displayId: `b${blockId}`,
            topic: block.topic || block.batchTopic || "summary",
            summaryTokens,
            messageCount,
        })
        rawCompressedTotal += summaryTokens
    }
    breakdown.activeBlocks = activeBlocks

    if (breakdown.total > 0) {
        const remainingBeforeAssistant = Math.max(
            0,
            breakdown.total - breakdown.system - breakdown.user - breakdown.tools,
        )
        breakdown.compressed = Math.min(remainingBeforeAssistant, rawCompressedTotal)
    } else {
        breakdown.compressed = rawCompressedTotal
    }

    breakdown.assistant = Math.max(
        0,
        breakdown.total -
            breakdown.system -
            breakdown.user -
            breakdown.tools -
            breakdown.compressed,
    )

    const estAssistantText = scaleTokenCount(countTokens(assistantTextParts.join("\n")), scale)
    const estAssistantReasoning = scaleTokenCount(
        countTokens(assistantReasoningParts.join("\n")),
        scale,
    )
    if (estAssistantReasoning > 0 || apiReasoning > 0) {
        breakdown.assistantText = Math.min(breakdown.assistant, estAssistantText)
        breakdown.assistantReasoning = Math.max(0, breakdown.assistant - breakdown.assistantText)
    } else {
        breakdown.assistantText = breakdown.assistant
        breakdown.assistantReasoning = 0
    }

    const topTools: ToolTokenSummary[] = []
    for (const [tool, acc] of activeToolAccumulator) {
        const inputTokens = scaleTokenCount(countTokens(acc.inputParts.join("\n")), scale)
        const outputTokens = scaleTokenCount(countTokens(acc.outputParts.join("\n")), scale)
        topTools.push({
            tool,
            count: acc.count,
            totalTokens: inputTokens + outputTokens,
            outputTokens,
            inputTokens,
            ...(acc.isPeer ? { isPeer: true } : {}),
        })
    }
    topTools.sort(
        (a, b) =>
            b.totalTokens - a.totalTokens ||
            b.count - a.count ||
            a.tool.localeCompare(b.tool),
    )
    breakdown.topTools = topTools

    return breakdown
}

function createBar(value: number, maxValue: number, width: number, char: string = "█"): string {
    if (maxValue === 0) return ""
    const filled = Math.round((value / maxValue) * width)
    const bar = char.repeat(Math.max(0, filled))
    return bar
}

function formatCompactTokens(tokens: number): string {
    if (tokens === 0) return "0 tok"
    return `~${formatTokenCount(tokens, true)} tok`
}

export function formatContextMessage(breakdown: TokenBreakdown): string {
    const lines: string[] = []
    const barWidth = 30

    const toolsLabel = `Tools (${breakdown.toolsInContextCount})`
    const toolsDisplayTotal = breakdown.tools + breakdown.peerMessages
    const hasPeerMessages = breakdown.peerMessages > 0 || breakdown.peerMessageCount > 0
    const hasCompressed = breakdown.activeBlocks.length > 0 || breakdown.compressed > 0

    interface BarRow {
        label: string
        value: number
        char: string
    }

    const rows: BarRow[] = [{ label: "System", value: breakdown.system, char: "█" }]
    if (breakdown.systemPrompt !== undefined && breakdown.toolSchemas !== undefined) {
        rows.push({ label: "  ├─ Prompt", value: breakdown.systemPrompt, char: "▪" })
        if (breakdown.promptBreakdown) {
            const pb = breakdown.promptBreakdown
            rows.push({
                label: "  │   ├─ Instructions",
                value: pb.instructions,
                char: "▫",
            })
            if ((pb.skills ?? 0) > 0 || (pb.skillCount ?? 0) > 0) {
                const skillsLabel =
                    pb.skillCount && pb.skillCount > 0
                        ? `  │   ├─ Skills (${pb.skillCount})`
                        : "  │   ├─ Skills"
                rows.push({
                    label: skillsLabel,
                    value: pb.skills ?? 0,
                    char: "▫",
                })
            }
            rows.push(
                {
                    label: "  │   ├─ Agent & Env",
                    value: pb.agentAndEnv,
                    char: "▫",
                },
                {
                    label: "  │   └─ DCP prompt",
                    value: pb.dcpPrompt,
                    char: "▫",
                },
            )
        }
        rows.push({ label: "  └─ Schemas", value: breakdown.toolSchemas, char: "▫" })
        if (breakdown.schemaGroups && breakdown.schemaGroups.length > 0) {
            breakdown.schemaGroups.forEach((group, idx) => {
                const connector =
                    idx === breakdown.schemaGroups!.length - 1 ? "      └─ " : "      ├─ "
                rows.push({
                    label: `${connector}${group.label}`,
                    value: group.tokens,
                    char: "▫",
                })
            })
        }
    }

    rows.push({ label: "User", value: breakdown.userPrompts, char: "▓" })

    rows.push(
        { label: "Assistant", value: breakdown.assistant, char: "▒" },
        { label: "  ├─ Text", value: breakdown.assistantText, char: "▪" },
        { label: "  └─ Reasoning", value: breakdown.assistantReasoning, char: "▫" },
    )

    rows.push(
        { label: toolsLabel, value: toolsDisplayTotal, char: "░" },
        { label: "  ├─ Outputs", value: breakdown.toolOutputs, char: "▪" },
        {
            label: hasPeerMessages ? "  ├─ Inputs" : "  └─ Inputs",
            value: breakdown.toolInputs,
            char: "▫",
        },
    )
    if (hasPeerMessages) {
        rows.push({ label: "  └─ Peer msg", value: breakdown.peerMessages, char: "▫" })
    }

    if (hasCompressed) {
        rows.push({
            label: `Compressed (${breakdown.activeBlocks.length})`,
            value: breakdown.compressed,
            char: "▤",
        })
    }

    const maxLabelLen = Math.max(...rows.map((r) => r.label.length))

    lines.push("╭───────────────────────────────────────────────────────────╮")
    lines.push("│                  DCP Context Analysis                     │")
    lines.push("╰───────────────────────────────────────────────────────────╯")
    lines.push("")
    lines.push("Session Context Breakdown:")
    lines.push("─".repeat(60))
    lines.push("")

    for (const row of rows) {
        const bar = createBar(row.value, breakdown.total, barWidth, row.char)
        const percentage =
            breakdown.total > 0 ? ((row.value / breakdown.total) * 100).toFixed(1) : "0.0"
        const labelWithPct = `${row.label.padEnd(maxLabelLen)} ${percentage.padStart(5)}% `
        const valueStr = `~${formatTokenCount(row.value)}`.padStart(14)
        lines.push(`${labelWithPct}│${bar.padEnd(barWidth)}│${valueStr}`)
    }

    lines.push("")
    lines.push("─".repeat(60))
    lines.push("")

    if (breakdown.topTools.length > 0) {
        lines.push("Top Active Tools (in context):")
        const displayTools = breakdown.topTools.slice(0, 10)
        const toolNameWidth = 26
        lines.push(
            `  ${"#".padStart(2)}  ${"Tool".padEnd(toolNameWidth)} ${"Calls".padStart(5)} ${"Total".padStart(12)} ${"Outputs".padStart(12)} ${"Inputs".padStart(12)}`,
        )
        displayTools.forEach((item, idx) => {
            const rawName = item.isPeer ? `${item.tool} (user env)` : item.tool
            const name = truncate(rawName, toolNameWidth).padEnd(toolNameWidth)
            const rank = String(idx + 1).padStart(2)
            const calls = String(item.count).padStart(5)
            const totalStr = formatCompactTokens(item.totalTokens).padStart(12)
            const outStr = formatCompactTokens(item.outputTokens).padStart(12)
            const inStr = formatCompactTokens(item.inputTokens).padStart(12)
            lines.push(`  ${rank}  ${name} ${calls} ${totalStr} ${outStr} ${inStr}`)
        })
        if (breakdown.topTools.length > displayTools.length) {
            lines.push(
                `  ... and ${breakdown.topTools.length - displayTools.length} more tool types`,
            )
        }
        lines.push("")
        lines.push("─".repeat(60))
        lines.push("")
    }

    lines.push("Summary:")

    if (breakdown.activeBlocks.length === 1) {
        const b = breakdown.activeBlocks[0]
        lines.push(
            `  Compressed:      1 summary in context (${b.displayId}: ~${formatTokenCount(b.summaryTokens)} replacing ${b.messageCount} messages)`,
        )
    } else if (breakdown.activeBlocks.length > 1) {
        const blockIds = breakdown.activeBlocks.map((b) => b.displayId).join(", ")
        lines.push(
            `  Compressed:      ${breakdown.activeBlocks.length} summaries in context (${blockIds}: ~${formatTokenCount(breakdown.compressed)} replacing ${breakdown.prunedMessageCount} messages)`,
        )
    }

    if (
        breakdown.prunedTokens !== 0 ||
        breakdown.prunedToolCount > 0 ||
        breakdown.prunedMessageCount > 0
    ) {
        const pruned = []
        if (breakdown.prunedToolCount > 0) pruned.push(`${breakdown.prunedToolCount} tools`)
        if (breakdown.prunedMessageCount > 0)
            pruned.push(`${breakdown.prunedMessageCount} messages`)
        lines.push(
            `  Pruned:          ${pruned.join(", ")} (~${formatTokenCount(breakdown.prunedTokens)})`,
        )
        lines.push(`  Current context: ~${formatTokenCount(breakdown.total)}`)
    } else {
        lines.push(`  Current context: ~${formatTokenCount(breakdown.total)}`)
    }
    lines.push(
        `  Known estimated net tool-payload reduction: ~${formatTokenCount((breakdown.toolDefaultPruneTokens ?? 0) + (breakdown.toolArgumentPruneTokens ?? 0))}`,
    )
    if (breakdown.hasArgumentPrunes)
        lines.push(
            `  Explicit argument contribution: ~${formatTokenCount(breakdown.toolArgumentPruneTokens)} (included in total)`,
        )
    if (breakdown.hasLegacyEstimates)
        lines.push("  Includes legacy/unverified estimates; historical totals retained.")
    lines.push(
        "  Reduction totals mix tool estimates and compression; not measured prompt or billing savings.",
    )

    lines.push("")

    return lines.join("\n")
}

function estimateInstructionTokensFromDisk(
    workingDirectory?: string,
    configuredInstructions?: string[],
): number {
    const candidates: string[] = []
    const configDir = process.env.OPENCODE_CONFIG_DIR || join(homedir(), ".config", "opencode")
    const globalAgents = join(configDir, "AGENTS.md")
    const globalClaude = join(configDir, "CLAUDE.md")
    if (existsSync(globalAgents)) {
        candidates.push(globalAgents)
    } else if (existsSync(globalClaude)) {
        candidates.push(globalClaude)
    }

    if (workingDirectory) {
        const localAgents = join(workingDirectory, "AGENTS.md")
        const localClaude = join(workingDirectory, "CLAUDE.md")
        if (existsSync(localAgents)) {
            candidates.push(localAgents)
        } else if (existsSync(localClaude)) {
            candidates.push(localClaude)
        }
    }

    for (const rawPath of configuredInstructions ?? []) {
        if (!rawPath || rawPath.includes("*")) continue
        const expanded = rawPath.startsWith("~/")
            ? join(homedir(), rawPath.slice(2))
            : isAbsolute(rawPath)
              ? rawPath
              : workingDirectory
                ? resolve(workingDirectory, rawPath)
                : undefined
        if (expanded && existsSync(expanded)) {
            candidates.push(expanded)
        }
    }

    const seenRealPaths = new Set<string>()
    const chunks: string[] = []
    for (const filePath of candidates) {
        try {
            const real = realpathSync(filePath)
            if (seenRealPaths.has(real)) continue
            seenRealPaths.add(real)
            const content = readFileSync(real, "utf8").trim()
            if (content) {
                chunks.push(`Instructions from: ${filePath}\n${content}`)
            }
        } catch {
            // Ignore unreadable files
        }
    }

    return chunks.length > 0 ? countTokens(chunks.join("\n")) : 0
}

interface DiscoveredSkill {
    name: string
    description: string
    location: string
}

function parseSkillFrontmatter(
    content: string,
    fallbackName: string,
): { name: string; description: string } {
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/)
    if (!match) return { name: fallbackName, description: "" }
    const lines = match[1].split(/\r?\n/)
    let name = fallbackName
    let description = ""
    for (let i = 0; i < lines.length; i++) {
        const nm = lines[i].match(/^name:\s*(.+)$/)
        if (nm) {
            name = nm[1].trim().replace(/^["']|["']$/g, "")
            continue
        }
        const dm = lines[i].match(/^description:\s*(.*)$/)
        if (dm) {
            const val = dm[1].trim()
            if (val === ">" || val === "|" || val === ">-" || val === "|-") {
                const block: string[] = []
                for (let j = i + 1; j < lines.length; j++) {
                    if (/^\s+/.test(lines[j])) {
                        block.push(lines[j].trim())
                        i = j
                    } else {
                        break
                    }
                }
                description = block.join(val.startsWith(">") ? " " : "\n")
            } else {
                description = val.replace(/^["']|["']$/g, "")
            }
        }
    }
    return { name, description }
}

function discoverSkillsFromDisk(workingDirectory?: string): DiscoveredSkill[] {
    const home = homedir()
    const configDir = process.env.OPENCODE_CONFIG_DIR || join(home, ".config", "opencode")
    const dirs: string[] = [
        join(configDir, "skill"),
        join(configDir, "skills"),
        join(home, ".agents", "skills"),
        join(home, ".claude", "skills"),
    ]
    if (workingDirectory) {
        dirs.push(
            join(workingDirectory, ".opencode", "skill"),
            join(workingDirectory, ".opencode", "skills"),
            join(workingDirectory, ".agents", "skills"),
            join(workingDirectory, ".claude", "skills"),
        )
    }
    const byName = new Map<string, DiscoveredSkill>()
    for (const dir of dirs) {
        if (!existsSync(dir)) continue
        try {
            const entries = readdirSync(dir, { withFileTypes: true })
            for (const entry of entries) {
                if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
                const skillMd = join(dir, entry.name, "SKILL.md")
                if (!existsSync(skillMd)) continue
                try {
                    const content = readFileSync(skillMd, "utf8")
                    const { name, description } = parseSkillFrontmatter(content, entry.name)
                    byName.set(name, { name, description, location: skillMd })
                } catch {
                    // Ignore unreadable skill files
                }
            }
        } catch {
            // Ignore unreadable skill directories
        }
    }
    return [...byName.values()]
}

async function estimateSkillsTokens(
    client: any,
    workingDirectory?: string,
    hostPermissions?: HostPermissionSnapshot,
    agentName?: string,
): Promise<{ tokens: number; count: number }> {
    let rawSkills: DiscoveredSkill[] = []

    if (typeof client?.app?.skills === "function") {
        try {
            const resp = await client.app.skills(
                workingDirectory ? { directory: workingDirectory } : undefined,
            )
            const data = resp?.data ?? resp
            if (Array.isArray(data)) {
                rawSkills = data
            }
        } catch {
            // Fallback to raw HTTP client or disk
        }
    }

    const rawHttpClient = client?.app?._client ?? client?._client ?? client?.client
    if (rawSkills.length === 0 && typeof rawHttpClient?.get === "function") {
        try {
            const resp = await rawHttpClient.get({
                url: "/skill",
                ...(workingDirectory ? { query: { directory: workingDirectory } } : {}),
            })
            const data = resp?.data ?? resp
            if (Array.isArray(data)) {
                rawSkills = data
            }
        } catch {
            // Fallback to disk
        }
    }

    if (rawSkills.length === 0 && (workingDirectory || hostPermissions)) {
        rawSkills = discoverSkillsFromDisk(workingDirectory)
    }

    const enabled = rawSkills.filter(
        (s) => s?.name && !isSkillDisabledByPermissions(s.name, hostPermissions, agentName),
    )
    if (enabled.length === 0) {
        return { tokens: 0, count: 0 }
    }

    const formatted = [
        "Skills provide specialized instructions and workflows for specific tasks.",
        "Use the skill tool to load a skill when a task matches its description.",
        "<available_skills>",
        ...enabled.flatMap((skill) => {
            const loc = skill.location
                ? skill.location.startsWith("file://")
                    ? skill.location
                    : pathToFileURL(skill.location).href
                : ""
            return [
                "  <skill>",
                `    <name>${skill.name}</name>`,
                `    <description>${skill.description ?? ""}</description>`,
                `    <location>${loc}</location>`,
                "  </skill>",
            ]
        }),
        "</available_skills>",
    ].join("\n")

    return { tokens: countTokens(formatted), count: enabled.length }
}

export async function enrichSystemBreakdown(ctx: ContextCommandContext): Promise<void> {
    const { client, state, config, logger, messages, prompts, workingDirectory, hostPermissions } =
        ctx
    const params = getCurrentParams(state, messages, logger)
    let dirty = false

    let rawTools: Array<{ id: string; description?: string; parameters?: unknown }> = []
    if (typeof client?.tool?.list === "function") {
        try {
            const resp = await client.tool.list(
                params.providerId && params.modelId
                    ? { query: { provider: params.providerId, model: params.modelId } }
                    : undefined,
            )
            const listData = resp?.data ?? resp
            if (Array.isArray(listData)) {
                rawTools = listData
            }
        } catch (err: any) {
            logger.debug("Failed to fetch tool list for context breakdown", {
                error: err?.message,
            })
        }
    }

    if (rawTools.length > 0 && hostPermissions?.seenToolDefinitions?.size) {
        rawTools = rawTools.map((t) => {
            const seen = hostPermissions.seenToolDefinitions!.get(t.id)
            return seen
                ? { id: t.id, description: seen.description, parameters: seen.parameters }
                : t
        })
    } else if (rawTools.length === 0 && hostPermissions?.seenToolDefinitions?.size) {
        rawTools = [...hostPermissions.seenToolDefinitions.entries()].map(([id, def]) => ({
            id,
            description: def.description,
            parameters: def.parameters,
        }))
    }

    if (rawTools.length > 0) {
        const groups = groupToolSchemas(rawTools, hostPermissions, params.agent)
        if (groups.length > 0) {
            state.rawToolSchemaGroups = groups
            dirty = true
        }
    }

    const skillsInToolSchema = rawTools.some(
        (t) => t.id === "skill" && (t.description ?? "").includes("<available_skills>"),
    )

    if (
        (!state.rawSystemPromptBreakdown || state.rawSystemPromptBreakdown.skills === undefined) &&
        (prompts || workingDirectory || hostPermissions)
    ) {
        const skillsEst = skillsInToolSchema
            ? { tokens: 0, count: 0 }
            : await estimateSkillsTokens(client, workingDirectory, hostPermissions, params.agent)

        if (state.rawSystemPromptBreakdown && state.rawSystemPromptBreakdown.skills === undefined) {
            const prev = state.rawSystemPromptBreakdown
            const totalRaw =
                state.rawSystemPromptTokens || prev.instructions + prev.agentAndEnv + prev.dcpPrompt
            const diskInstructions = estimateInstructionTokensFromDisk(
                workingDirectory,
                hostPermissions?.instructions,
            )
            const instructions =
                diskInstructions > 0 ? Math.min(diskInstructions, totalRaw) : prev.instructions
            const remaining = Math.max(0, totalRaw - instructions - prev.dcpPrompt)
            const effectiveSkills = Math.min(skillsEst.tokens, Math.max(0, remaining - 200))
            const agentAndEnv = Math.max(0, remaining - effectiveSkills)
            state.rawSystemPromptBreakdown = {
                instructions,
                skills: effectiveSkills,
                skillCount: skillsEst.count,
                agentAndEnv,
                dcpPrompt: prev.dcpPrompt,
            }
            dirty = true
        } else {
            let dcpPrompt = 0
            if (prompts && config) {
                const effectivePerm = compressPermission(state, config)
                if (
                    effectivePerm !== "deny" &&
                    !(state.isSubAgent && !config.experimental.allowSubAgents)
                ) {
                    try {
                        const runtimePrompts = prompts.getRuntimePrompts()
                        const dcpText = renderSystemPrompt(
                            runtimePrompts,
                            buildProtectedToolsExtension(config.compress.protectedTools),
                            !!state.manualMode,
                            state.isSubAgent && config.experimental.allowSubAgents,
                        )
                        dcpPrompt = countTokens(dcpText)
                    } catch {
                        // Ignore prompt render failures
                    }
                }
            }

            const instructions = estimateInstructionTokensFromDisk(
                workingDirectory,
                hostPermissions?.instructions,
            )

            if (
                typeof state.rawSystemPromptTokens === "number" &&
                Number.isFinite(state.rawSystemPromptTokens) &&
                state.rawSystemPromptTokens > 0
            ) {
                const remaining = Math.max(
                    0,
                    state.rawSystemPromptTokens - instructions - dcpPrompt,
                )
                const effectiveSkills = Math.min(skillsEst.tokens, Math.max(0, remaining - 200))
                const agentAndEnv = Math.max(0, remaining - effectiveSkills)
                state.rawSystemPromptBreakdown = {
                    instructions,
                    skills: effectiveSkills,
                    skillCount: skillsEst.count,
                    agentAndEnv,
                    dcpPrompt,
                }
                dirty = true
            } else {
                const rawSchemaSum = (state.rawToolSchemaGroups ?? []).reduce(
                    (sum, g) => sum + g.tokens,
                    0,
                )
                const agentPromptText =
                    hostPermissions?.agentPrompts?.[params.agent || "build"] ?? ""
                const customAgentTokens = agentPromptText ? countTokens(agentPromptText) : 0
                const baseAgentFloor = customAgentTokens > 0 ? customAgentTokens + 200 : 1200

                let inferredRawPrompt: number | undefined
                if (rawSchemaSum > 0) {
                    let firstInput = 0
                    for (const msg of messages) {
                        if (msg.info.role === "assistant") {
                            const a = msg.info as AssistantMessage
                            const inp =
                                (a.tokens?.input || 0) +
                                (a.tokens?.cache?.read || 0) +
                                (a.tokens?.cache?.write || 0)
                            if (inp > 0) {
                                firstInput = inp
                                break
                            }
                        }
                    }
                    if (firstInput > 0) {
                        let firstUserText = ""
                        for (const msg of messages) {
                            if (msg.info.role === "user" && !isIgnoredUserMessage(msg)) {
                                for (const part of msg.parts ?? []) {
                                    if (part.type === "text" && !(part as any).ignored) {
                                        firstUserText += (part as TextPart).text || ""
                                    }
                                }
                                break
                            }
                        }
                        const scale = getTokenCalibrationScale(messages, state) || 1
                        const rawSystemTotal = Math.max(
                            0,
                            Math.round(firstInput / scale) - countTokens(firstUserText),
                        )
                        if (rawSystemTotal > rawSchemaSum) {
                            inferredRawPrompt = rawSystemTotal - rawSchemaSum
                        }
                    }
                }

                if (inferredRawPrompt !== undefined) {
                    const remaining = Math.max(200, inferredRawPrompt - instructions - dcpPrompt)
                    const effectiveSkills = Math.min(
                        skillsEst.tokens,
                        Math.max(0, remaining - 200),
                    )
                    const agentAndEnv = Math.max(200, remaining - effectiveSkills)
                    state.rawSystemPromptBreakdown = {
                        instructions,
                        skills: effectiveSkills,
                        skillCount: skillsEst.count,
                        agentAndEnv,
                        dcpPrompt,
                    }
                    state.rawSystemPromptTokens =
                        instructions + effectiveSkills + agentAndEnv + dcpPrompt
                    dirty = true
                } else if (
                    instructions > 0 ||
                    skillsEst.tokens > 0 ||
                    dcpPrompt > 0 ||
                    customAgentTokens > 0
                ) {
                    const agentAndEnv = baseAgentFloor
                    state.rawSystemPromptBreakdown = {
                        instructions,
                        skills: skillsEst.tokens,
                        skillCount: skillsEst.count,
                        agentAndEnv,
                        dcpPrompt,
                    }
                    state.rawSystemPromptTokens =
                        instructions + skillsEst.tokens + agentAndEnv + dcpPrompt
                    dirty = true
                }
            }
        }
    }

    if (dirty && state.sessionId) {
        saveSessionState(state, logger).catch(() => {})
    }
}

export async function handleContextCommand(ctx: ContextCommandContext): Promise<void> {
    const { client, state, logger, sessionId, messages } = ctx

    await enrichSystemBreakdown(ctx)

    const breakdown = analyzeContextTokens(state, messages)

    const message = formatContextMessage(breakdown)

    const params = getCurrentParams(state, messages, logger)
    await sendIgnoredMessage(client, sessionId, message, params, logger)
}
