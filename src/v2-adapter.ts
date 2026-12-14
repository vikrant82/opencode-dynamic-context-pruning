import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import type { Plugin as ServerPlugin } from "@opencode/plugin"
import type {
    Part,
    ProviderMetadata,
    ToolPart,
    TextPart,
    ReasoningPart,
} from "@opencode-ai/sdk/v2"
import type { WithParts } from "../lib/state/types"
import {
    isIgnoredUserMessage,
    isPeerMessageEnvelopePart,
    resolveSessionAgent,
} from "../lib/messages/query"
import {
    appendSideCallLedger,
    extractSideCallUsage,
} from "../lib/state/side-call-ledger"
import {
    getPermissionRules,
    isSkillDisabledByPermissions,
    isToolDisabledByPermissions,
    type HostPermissionSnapshot,
    type PermissionAction,
    type PermissionConfig,
    type PermissionRule,
} from "../lib/host-permissions"
import { isInstructionPathIgnored } from "../lib/protected-patterns"
import { emitDcpToast } from "./toast-bus"

export const DCP_SYNTHETIC_MARKER = "\u200B\u2063DCP_IGNORED\u2063\u200B"
export const MAX_PERSISTED_IGNORED_MESSAGE_IDS = 500

function getIgnoredMessagesFilePath(): string {
    const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
    return path.join(dataHome, "opencode", "storage", "plugin", "dcp", "ignored-messages.json")
}

function trimIgnoredSetToCap(
    targetSet: Set<string>,
    maxEntries = MAX_PERSISTED_IGNORED_MESSAGE_IDS,
): void {
    while (targetSet.size > maxEntries) {
        const oldest = targetSet.values().next().value
        if (oldest === undefined) break
        targetSet.delete(oldest)
    }
}

export function loadPersistedIgnoredMessageIds(
    targetSet: Set<string>,
    runtime?: V2AdapterRuntime,
): void {
    try {
        const filePath = getIgnoredMessagesFilePath()
        const stat = fs.statSync(filePath, { throwIfNoEntry: false })
        if (!stat) {
            if (runtime) {
                runtime.persistedIgnoredFilePath = filePath
                runtime.persistedIgnoredMtimeMs = undefined
            }
            return
        }
        const mtimeMs = stat.mtime.getTime()
        if (
            runtime &&
            runtime.persistedIgnoredFilePath === filePath &&
            runtime.persistedIgnoredMtimeMs === mtimeMs
        ) {
            return
        }
        const raw = fs.readFileSync(filePath, "utf8")
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) {
            for (const id of parsed) {
                if (typeof id === "string" && id) {
                    if (targetSet.has(id)) {
                        targetSet.delete(id)
                    }
                    targetSet.add(id)
                }
            }
            trimIgnoredSetToCap(targetSet)
        }
        if (runtime) {
            runtime.persistedIgnoredFilePath = filePath
            runtime.persistedIgnoredMtimeMs = mtimeMs
        }
    } catch {
        // Ignore corrupt or unreadable persisted ID file
    }
}

export function persistIgnoredMessageIds(
    sourceSet: Set<string>,
    runtime?: V2AdapterRuntime,
): void {
    try {
        trimIgnoredSetToCap(sourceSet)
        const filePath = getIgnoredMessagesFilePath()
        fs.mkdirSync(path.dirname(filePath), { recursive: true })
        const cappedIds = [...sourceSet].slice(-MAX_PERSISTED_IGNORED_MESSAGE_IDS)
        fs.writeFileSync(filePath, JSON.stringify(cappedIds), {
            encoding: "utf8",
            mode: 0o600,
        })
        fs.chmodSync(filePath, 0o600)
        if (runtime) {
            const stat = fs.statSync(filePath, { throwIfNoEntry: false })
            runtime.persistedIgnoredFilePath = filePath
            runtime.persistedIgnoredMtimeMs =
                stat !== undefined ? stat.mtime.getTime() : undefined
        }
    } catch {
        // Best-effort persistence
    }
}

export function isWorkProfileEnv(): boolean {
    const profile = process.env.OPENCODE_PROFILE?.trim().toLowerCase()
    if (profile === "personal") {
        return false
    }
    return true
}

export interface SideGenerateTag {
    sessionID: string
    promptText: string
    systemPrompt?: string
    requestedModel?: {
        providerID: string
        modelID: string
    }
    skipHttpModelRewrite?: boolean
    createdAt: number
    handled?: boolean
    httpHandled?: boolean
}

export interface StepTrackingEntry {
    sessionID: string
    messageID: string
    step: number
    timestamp: number
}

export interface V2AdapterRuntime {
    dcpIgnoredMessageIds: Set<string>
    dcpIgnoredTexts: Set<string>
    persistedIgnoredFilePath?: string
    persistedIgnoredMtimeMs?: number
    sessionActiveProvider: Map<string, string>
    sessionActiveAgent: Map<string, string>
    activeSideGenerateBySession: Map<string, Set<SideGenerateTag>>
    ephemeralSessions: Map<
        string,
        {
            parentSessionID: string
            title?: string
        }
    >
    latestStepBySession: Map<string, StepTrackingEntry>
    activeCommandSessionID: string | null
    crossProviderSkips: Array<{
        sessionID: string
        requestedProviderID: string
        requestedModelID: string
        activeProviderID: string
        timestamp: number
    }>
    ignoreInstructionPatterns?: readonly string[]
}

export function createV2AdapterRuntime(): V2AdapterRuntime {
    const runtime: V2AdapterRuntime = {
        dcpIgnoredMessageIds: new Set<string>(),
        dcpIgnoredTexts: new Set<string>(),
        sessionActiveProvider: new Map<string, string>(),
        sessionActiveAgent: new Map<string, string>(),
        activeSideGenerateBySession: new Map<string, Set<SideGenerateTag>>(),
        ephemeralSessions: new Map(),
        latestStepBySession: new Map(),
        activeCommandSessionID: null,
        crossProviderSkips: [],
    }
    loadPersistedIgnoredMessageIds(runtime.dcpIgnoredMessageIds, runtime)
    return runtime
}

let msgSeq = 0
function nextSyntheticId(prefix = "msg_dcp"): string {
    msgSeq += 1
    return `${prefix}_${Date.now()}_${msgSeq}`
}

function toEpochMs(value: unknown): number {
    if (typeof value === "number" && Number.isFinite(value)) return value
    if (value instanceof Date) return value.getTime()
    if (value && typeof value === "object") {
        const epochMs =
            typeof (value as { epochMilliseconds?: unknown }).epochMilliseconds === "number"
                ? (value as { epochMilliseconds: number }).epochMilliseconds
                : typeof (value as { epochMillis?: unknown }).epochMillis === "number"
                  ? (value as { epochMillis: number }).epochMillis
                  : undefined
        if (typeof epochMs === "number" && Number.isFinite(epochMs)) {
            return epochMs
        }
    }
    if (typeof value === "string") {
        const parsed = Date.parse(value)
        if (!Number.isNaN(parsed)) return parsed
    }
    return Date.now()
}

export function parseHostModelRef(
    raw: unknown,
): { providerID: string; modelID: string; variant?: string } | undefined {
    if (!raw) return undefined
    if (typeof raw === "string") {
        const trimmed = raw.trim()
        const slashIdx = trimmed.indexOf("/")
        if (slashIdx <= 0 || slashIdx === trimmed.length - 1) return undefined
        const providerID = trimmed.slice(0, slashIdx)
        const rest = trimmed.slice(slashIdx + 1)
        const hashIdx = rest.indexOf("#")
        if (hashIdx > 0) {
            return {
                providerID,
                modelID: rest.slice(0, hashIdx),
                variant: rest.slice(hashIdx + 1) || undefined,
            }
        }
        return { providerID, modelID: rest }
    }
    if (typeof raw === "object") {
        const obj = raw as Record<string, unknown>
        const providerID = typeof obj.providerID === "string" ? obj.providerID : undefined
        const modelID =
            typeof obj.modelID === "string"
                ? obj.modelID
                : typeof obj.model === "string"
                  ? obj.model
                  : typeof obj.id === "string"
                    ? obj.id
                    : undefined
        const variant = typeof obj.variant === "string" ? obj.variant : undefined
        if (providerID && modelID) {
            return { providerID, modelID, ...(variant ? { variant } : {}) }
        }
    }
    return undefined
}

export function adaptV2EventForServer(
    event: any,
):
    | { kind: "step"; sessionID: string; messageID: string }
    | { kind: "part"; adaptedEvent: any }
    | { kind: "compaction"; sessionID: string; time: number }
    | null {
    if (!event || typeof event !== "object") return null
    const type = event.type
    const data = event.data ?? event.properties ?? event

    if (type === "session.step.started") {
        const sessionID = event.sessionID ?? data?.sessionID
        const messageID = data?.assistantMessageID ?? data?.messageID
        if (typeof sessionID === "string" && typeof messageID === "string") {
            return { kind: "step", sessionID, messageID }
        }
        return null
    }

    if (type === "message.part.updated") {
        return { kind: "part", adaptedEvent: event }
    }

    if (
        type === "session.tool.called" ||
        type === "session.tool.running" ||
        type === "session.tool.success" ||
        type === "session.tool.failed"
    ) {
        const sessionID = event.sessionID ?? data?.sessionID
        const messageID = data?.assistantMessageID ?? data?.messageID
        const callID = data?.id ?? data?.callID
        const tool = data?.name ?? data?.tool
        const time =
            typeof event.created === "number"
                ? event.created
                : typeof event.time === "number"
                  ? event.time
                  : typeof data?.time === "number"
                    ? data.time
                    : Date.now()
        const status =
            type === "session.tool.called"
                ? "pending"
                : type === "session.tool.running"
                  ? "running"
                  : type === "session.tool.success"
                    ? "completed"
                    : "error"
        const state = data?.state
            ? {
                  ...data.state,
                  status: data.state.status ?? status,
                  time:
                      status === "completed" || status === "error"
                          ? undefined
                          : data.state.time,
              }
            : { status }
        if (typeof sessionID === "string" && typeof tool === "string") {
            return {
                kind: "part",
                adaptedEvent: {
                    type: "message.part.updated",
                    time,
                    properties: {
                        sessionID,
                        time,
                        part: {
                            type: "tool",
                            tool,
                            sessionID,
                            messageID,
                            callID,
                            state,
                        },
                    },
                },
            }
        }
        return null
    }

    if (
        type === "session.compaction.ended" ||
        type === "session.compacted" ||
        type === "session.compaction.completed"
    ) {
        const sessionID = event.sessionID ?? data?.sessionID ?? data?.info?.sessionID
        if (typeof sessionID === "string" && sessionID) {
            const time =
                typeof event.created === "number" && Number.isFinite(event.created)
                    ? event.created
                    : typeof data?.time === "number" && Number.isFinite(data.time)
                      ? data.time
                      : Date.now()
            return { kind: "compaction", sessionID, time }
        }
        return null
    }

    return null
}

function isStandaloneDcpNoticeText(text: string, runtime: V2AdapterRuntime): boolean {
    if (!text) return false
    if (text.includes("<conversation-checkpoint>")) return false
    const trimmed = text.trimStart()
    if (trimmed.startsWith(DCP_SYNTHETIC_MARKER)) return true
    if (runtime.dcpIgnoredTexts.has(text)) return true
    return false
}

const EMBEDDED_SYNTHETIC_DCP_BLOCK_RE = new RegExp(
    `\\n?\\[Synthetic context\\]:\\s*${DCP_SYNTHETIC_MARKER}[\\s\\S]*?(?=\\n(?:\\[(?:User|Assistant|Assistant tool call|Tool result|Tool error|Synthetic context|Shell)\\]\\s*:|\\[(?:Skill activated|Attached\\s)[^\\]]*\\]|(?:User|Assistant)\\s*:)|$)`,
    "g",
)

export function stripEmbeddedDcpNoticesFromText(text: string): string {
    if (!text || !text.includes(DCP_SYNTHETIC_MARKER)) return text
    if (text.trimStart().startsWith(DCP_SYNTHETIC_MARKER)) {
        return text.replaceAll(DCP_SYNTHETIC_MARKER, "")
    }
    let updated = text.replace(
        /(<recent-context>)([\s\S]*?)(<\/recent-context>)/g,
        (_full, openTag: string, inner: string, closeTag: string) => {
            const cleanedInner = inner
                .replace(EMBEDDED_SYNTHETIC_DCP_BLOCK_RE, "")
                .replace(/\n{3,}/g, "\n\n")
                .trim()
            return `${openTag}\n${cleanedInner}\n${closeTag}`
        },
    )
    if (updated.includes(DCP_SYNTHETIC_MARKER)) {
        updated = updated
            .replace(EMBEDDED_SYNTHETIC_DCP_BLOCK_RE, "")
            .replaceAll(DCP_SYNTHETIC_MARKER, "")
    }
    return updated
}

export function stripEmbeddedDcpNoticesFromMessageInPlace(msg: any): void {
    if (!msg || typeof msg !== "object") return
    if (typeof msg.text === "string" && msg.text.includes(DCP_SYNTHETIC_MARKER)) {
        msg.text = stripEmbeddedDcpNoticesFromText(msg.text)
    }
    if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
            if (
                item?.type === "text" &&
                typeof item.text === "string" &&
                item.text.includes(DCP_SYNTHETIC_MARKER)
            ) {
                item.text = stripEmbeddedDcpNoticesFromText(item.text)
            }
        }
    }
}

function recordStandaloneIgnoredMessageId(msg: any, runtime: V2AdapterRuntime): void {
    if (typeof msg?.id === "string" && msg.id && !runtime.dcpIgnoredMessageIds.has(msg.id)) {
        runtime.dcpIgnoredMessageIds.add(msg.id)
        persistIgnoredMessageIds(runtime.dcpIgnoredMessageIds, runtime)
    }
}

export function isDcpSyntheticNotice(
    msg: any,
    runtime: V2AdapterRuntime,
): boolean {
    if (!msg || typeof msg !== "object") return false
    if (typeof msg.id === "string" && runtime.dcpIgnoredMessageIds.has(msg.id)) {
        return true
    }
    if (msg.metadata?.dcpIgnored === true) {
        recordStandaloneIgnoredMessageId(msg, runtime)
        return true
    }
    if (typeof msg.text === "string") {
        if (isStandaloneDcpNoticeText(msg.text, runtime)) {
            recordStandaloneIgnoredMessageId(msg, runtime)
            return true
        }
    }
    if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
            if (item?.type === "text" && typeof item.text === "string") {
                if (isStandaloneDcpNoticeText(item.text, runtime)) {
                    recordStandaloneIgnoredMessageId(msg, runtime)
                    return true
                }
            }
        }
    }
    return false
}

function isDcpIgnoredMetadataNotice(msg: any, runtime: V2AdapterRuntime): boolean {
    return isDcpSyntheticNotice(msg, runtime) && msg?.metadata?.dcpIgnored === true
}

function isPeerEnvelopeUserMessage(msg: any): boolean {
    if (msg?.type !== "user" && msg?.role !== "user") return false
    const text =
        typeof msg.text === "string"
            ? msg.text
            : Array.isArray(msg.content)
              ? msg.content
                    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
                    .map((part: any) => part.text)
                    .join("\n")
              : ""
    const newlineIndex = text.indexOf("\n")
    if (newlineIndex < 0) return false
    const header = text.slice(0, newlineIndex).trimStart()
    return (
        (header.startsWith("[Peer message · pair ") || header.startsWith("[Dedicated pair ")) &&
        header.endsWith("]")
    )
}

function canUseSessionUserMetadata(msg: any, runtime: V2AdapterRuntime): boolean {
    return isDcpIgnoredMetadataNotice(msg, runtime) || !isPeerEnvelopeUserMessage(msg)
}

function stampV2SessionState(
    info: Record<string, any>,
    agent: string,
    model: { providerID: string; modelID: string },
    variant: string | undefined,
): void {
    info.v2SessionAgent = agent
    info.v2SessionModel = { ...model }
    info.v2SessionVariant = variant
}

function isInjectedSubagentUserMessage(msg: any, runtime: V2AdapterRuntime): boolean {
    if (msg?.role !== "user" || isDcpIgnoredMetadataNotice(msg, runtime)) return false
    const parts = Array.isArray(msg.content)
        ? [...msg.content]
        : []
    if (parts.length === 0 && typeof msg.text === "string") {
        parts.push({ text: msg.text, synthetic: msg.synthetic })
    }
    const subagentStart = /^\s*<subagent\b/i
    const hasSubagentMetadata =
        typeof msg.metadata?.sessionID === "string" ||
        typeof msg.metadata?.state === "string" ||
        typeof msg.metadata?.subagent === "string"
    return (
        msg.synthetic === true ||
        (parts.length > 0 && parts.every((part: any) => part.synthetic === true)) ||
        (parts.some((part: any) => subagentStart.test(String(part.text ?? ""))) &&
            hasSubagentMetadata)
    )
}

function hasPeerSenderProvenance(msg: any): boolean {
    const parts = Array.isArray(msg?.content) ? msg.content : []
    const metadata = msg?.metadata
    return (
        msg?.synthetic === true ||
        parts.some((part: any) => part?.synthetic === true) ||
        metadata?.peerDisplay !== undefined ||
        metadata?.pairID !== undefined ||
        metadata?.senderAgent !== undefined
    )
}

function canUseLlmUserMetadata(msg: any, runtime: V2AdapterRuntime): boolean {
    if (isDcpIgnoredMetadataNotice(msg, runtime)) return true
    return !(
        isInjectedSubagentUserMessage(msg, runtime) ||
        (isPeerEnvelopeUserMessage(msg) && hasPeerSenderProvenance(msg))
    )
}

export async function discoverServiceSessionMessages(
    directory: string,
    sessionID: string,
): Promise<ReadonlyArray<any> | null> {
    try {
        const endpoint = await Service.discover()
        if (!endpoint?.url) {
            return null
        }
        const client = OpenCode.make({
            baseUrl: endpoint.url,
            headers: {
                ...Service.headers(endpoint),
                ...(directory ? { "x-opencode-directory": directory } : {}),
            },
        })
        const data = await client.session.context({ sessionID })
        return Array.isArray(data) ? data : null
    } catch {
        return null
    }
}

export async function discoverServiceSessionInfo(
    directory: string,
    sessionID: string,
): Promise<any | null> {
    try {
        const endpoint = await Service.discover()
        if (!endpoint?.url) {
            return null
        }
        const client = OpenCode.make({
            baseUrl: endpoint.url,
            headers: {
                ...Service.headers(endpoint),
                ...(directory ? { "x-opencode-directory": directory } : {}),
            },
        })
        return await client.session.get({ sessionID })
    } catch {
        return null
    }
}

/**
 * Converts OpenCode 2.1.4 `SessionMessage.Info[]` (from `ctx.session.context`)
 * or `@opencode/ai` `Message[]` (from `context.messages`) into 1.x `WithParts[]`.
 */
const INSTRUCTION_HEADER_REGEX = /^Instructions from:[ \t]*([^\r\n]+)/gm
const SYSTEM_SECTION_BOUNDARY_REGEX =
    /^(?:Instructions from:[ \t]*|<available_skills>\b|Skills provide specialized instructions\b|<mcp_instructions>\b|<env>\b|Here is some useful information about the environment\b|Today's date:|<available_references>\b|Project references provide additional directories\b|# Code Mode\b|No Code Mode tools are currently available\.|# Your Model\b|You are powered by the model named |When you create a worktree outside the current working directory\b)/m

export function applyIgnoreInstructionPatternsToSyntheticText(
    text: string,
    patterns: readonly string[] = [],
    explicitPaths?: readonly string[],
): { text: string; ignoredAll: boolean; modified: boolean } {
    if (!patterns || patterns.length === 0) {
        return { text, ignoredAll: false, modified: false }
    }

    const cleanExplicitPaths = Array.isArray(explicitPaths)
        ? explicitPaths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
        : []

    const headerMatches = [...text.matchAll(new RegExp(INSTRUCTION_HEADER_REGEX))]

    if (cleanExplicitPaths.length > 0 && cleanExplicitPaths.every((p) => isInstructionPathIgnored(p, patterns))) {
        return { text: "", ignoredAll: true, modified: true }
    }

    if (headerMatches.length === 0) {
        return { text, ignoredAll: false, modified: false }
    }

    const prefix = text.slice(0, headerMatches[0]!.index).trimEnd()
    const keptSections: string[] = []
    let removedAny = false

    for (let i = 0; i < headerMatches.length; i++) {
        const match = headerMatches[i]!
        const start = match.index!
        const end = i + 1 < headerMatches.length ? headerMatches[i + 1]!.index! : text.length
        const instrPath = match[1]!.trim()
        if (isInstructionPathIgnored(instrPath, patterns)) {
            removedAny = true
            continue
        }
        const sectionBody = text.slice(start, end).trim()
        if (sectionBody) {
            keptSections.push(sectionBody)
        }
    }

    if (!removedAny) {
        return { text, ignoredAll: false, modified: false }
    }

    if (keptSections.length === 0 && !prefix) {
        return { text: "", ignoredAll: true, modified: true }
    }

    const combined = [prefix, ...keptSections].filter(Boolean).join("\n\n")
    return { text: combined, ignoredAll: false, modified: true }
}

export function stripIgnoredInstructionsFromSystemText(
    text: string,
    patterns: readonly string[] = [],
): string {
    if (!text || !patterns || patterns.length === 0 || !text.includes("Instructions from:")) {
        return text
    }

    const headerMatches = [...text.matchAll(new RegExp(INSTRUCTION_HEADER_REGEX))]
    if (headerMatches.length === 0) {
        return text
    }

    const rangesToRemove: Array<{ start: number; end: number }> = []
    for (let i = 0; i < headerMatches.length; i++) {
        const match = headerMatches[i]!
        const instrPath = match[1]!.trim()
        if (!isInstructionPathIgnored(instrPath, patterns)) {
            continue
        }
        const start = match.index!
        const afterHeader = start + match[0].length
        const tail = text.slice(afterHeader)
        const nextMatch = tail.match(SYSTEM_SECTION_BOUNDARY_REGEX)
        const end =
            nextMatch && nextMatch.index !== undefined
                ? afterHeader + nextMatch.index
                : text.length
        rangesToRemove.push({ start, end })
    }

    if (rangesToRemove.length === 0) {
        return text
    }

    let rebuilt = ""
    let cursor = 0
    for (const range of rangesToRemove) {
        if (range.start > cursor) {
            rebuilt += text.slice(cursor, range.start)
        }
        cursor = Math.max(cursor, range.end)
    }
    if (cursor < text.length) {
        rebuilt += text.slice(cursor)
    }

    return rebuilt.replace(/\n{3,}/g, "\n\n").trim()
}

export function stripIgnoredInstructionsFromContextSystem<T>(
    system: T,
    patterns: readonly string[] = [],
): T {
    if (!patterns || patterns.length === 0 || system === undefined || system === null) {
        return system
    }

    if (typeof system === "string") {
        return stripIgnoredInstructionsFromSystemText(system, patterns) as T
    }

    if (Array.isArray(system)) {
        const kept: any[] = []
        for (const item of system) {
            if (typeof item === "string") {
                const stripped = stripIgnoredInstructionsFromSystemText(item, patterns)
                if (stripped.trim().length > 0) {
                    kept.push(stripped)
                }
            } else if (item && typeof item === "object" && typeof item.text === "string") {
                const stripped = stripIgnoredInstructionsFromSystemText(item.text, patterns)
                if (stripped.trim().length > 0) {
                    item.text = stripped
                    kept.push(item)
                }
            } else if (item !== undefined && item !== null) {
                kept.push(item)
            }
        }
        system.splice(0, system.length, ...kept)
        return system
    }

    return system
}

export function convertV2MessagesToWithParts(
    sessionID: string,
    rawMessages: ReadonlyArray<any>,
    runtime: V2AdapterRuntime,
    defaults?: {
        agent?: string
        providerID?: string
        modelID?: string
        variant?: string
        directory?: string
        ignoreInstructionPatterns?: readonly string[]
    },
): WithParts[] {
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
        return []
    }

    loadPersistedIgnoredMessageIds(runtime.dcpIgnoredMessageIds, runtime)

    if (rawMessages[0]?.info && Array.isArray(rawMessages[0]?.parts)) {
        return rawMessages as WithParts[]
    }

    const firstType = rawMessages[0]?.type
    if (
        typeof firstType === "string" &&
        [
            "user",
            "assistant",
            "synthetic",
            "skill",
            "shell",
            "compaction",
            "agent-switched",
            "model-switched",
        ].includes(firstType)
    ) {
        return convertSessionMessageInfoToWithParts(sessionID, rawMessages, runtime, defaults)
    }

    return convertLlmMessagesToWithParts(sessionID, rawMessages, runtime, defaults)
}

function extractToolStateFromSessionItem(
    item: any,
    createdMs: number,
): ToolPart["state"] {
    const rawState = item.state && typeof item.state === "object" ? item.state : item
    const status = rawState.status ?? item.status
    const startMs = toEpochMs(
        rawState.time?.created ??
            rawState.time?.start ??
            item.time?.created ??
            item.time?.start ??
            createdMs,
    )
    const endMs = toEpochMs(
        rawState.time?.completed ??
            rawState.time?.end ??
            rawState.time?.updated ??
            item.time?.completed ??
            item.time?.end ??
            item.time?.updated ??
            startMs,
    )
    const input = ((rawState.input ?? item.input) as Record<string, unknown>) ?? {}
    const metadata = ((rawState.metadata ?? item.metadata) as Record<string, unknown>) ?? {}
    const title = rawState.title ?? item.title ?? item.name

    let outputText = ""
    if (typeof rawState.output === "string") {
        outputText = rawState.output
    } else if (typeof item.output === "string") {
        outputText = item.output
    } else if (Array.isArray(rawState.content)) {
        outputText = rawState.content
            .map((c: any) =>
                c?.type === "text" && typeof c.text === "string"
                    ? c.text
                    : typeof c === "string"
                      ? c
                      : JSON.stringify(c ?? ""),
            )
            .join("\n")
    } else if (rawState.output !== undefined || item.output !== undefined) {
        outputText = JSON.stringify(rawState.output ?? item.output ?? "")
    }

    if (status === "completed") {
        return {
            status: "completed",
            input,
            output: outputText,
            title,
            metadata,
            time: { start: startMs, end: endMs },
        }
    }
    if (status === "error" || status === "aborted") {
        return {
            status: "error",
            input,
            error:
                rawState.error ??
                item.error ??
                (status === "aborted" ? "Aborted" : "Tool error"),
            metadata,
            time: { start: startMs, end: endMs },
        }
    }
    if (status === "running") {
        return {
            status: "running",
            input,
            title,
            metadata,
            time: { start: startMs },
        }
    }
    return {
        status: "pending",
        input,
        raw: JSON.stringify(input),
    }
}

function convertSessionMessageInfoToWithParts(
    sessionID: string,
    sessionMessages: ReadonlyArray<any>,
    runtime: V2AdapterRuntime,
    defaults?: {
        agent?: string
        providerID?: string
        modelID?: string
        variant?: string
        directory?: string
        ignoreInstructionPatterns?: readonly string[]
    },
): WithParts[] {
    const result: WithParts[] = []
    let currentAgent = defaults?.agent ?? "build"
    let currentModel = {
        providerID: defaults?.providerID ?? "github-copilot",
        modelID: defaults?.modelID ?? "claude-sonnet-4",
    }
    let currentVariant = defaults?.variant

    if (!defaults?.providerID || !defaults?.modelID) {
        for (const m of sessionMessages) {
            const dcpIgnoredNotice = isDcpIgnoredMetadataNotice(m, runtime)
            const metadataModel =
                (m?.type !== "synthetic" || dcpIgnoredNotice) &&
                canUseSessionUserMetadata(m, runtime)
                    ? m?.metadata?.model
                    : undefined
            const candidateModel = m?.model ?? metadataModel
            if (candidateModel?.providerID && (candidateModel?.id || candidateModel?.modelID)) {
                currentModel = {
                    providerID: String(candidateModel.providerID),
                    modelID: String(candidateModel.id ?? candidateModel.modelID),
                }
                if (candidateModel.variant !== undefined && currentVariant === undefined) {
                    currentVariant = candidateModel.variant
                }
                break
            }
        }
    }
    if (!defaults?.agent) {
        for (const m of sessionMessages) {
            const dcpIgnoredNotice = isDcpIgnoredMetadataNotice(m, runtime)
            const metadataAgent =
                (m?.type !== "synthetic" || dcpIgnoredNotice) &&
                canUseSessionUserMetadata(m, runtime)
                    ? m?.metadata?.agent
                    : undefined
            const candidateAgent = m?.agent ?? metadataAgent
            if (typeof candidateAgent === "string" && candidateAgent) {
                currentAgent = candidateAgent
                break
            }
        }
    }
    if (currentModel.providerID) {
        runtime.sessionActiveProvider.set(sessionID, currentModel.providerID)
    }

    let lastUserId = ""

    for (const msg of sessionMessages) {
        if (!msg || typeof msg !== "object") continue

        if (msg.type === "agent-switched") {
            if (typeof msg.agent === "string" && msg.agent) {
                currentAgent = msg.agent
            }
            continue
        }

        if (msg.type === "model-switched") {
            if (msg.model && typeof msg.model === "object") {
                currentModel = {
                    providerID: msg.model.providerID ?? currentModel.providerID,
                    modelID: msg.model.id ?? msg.model.modelID ?? currentModel.modelID,
                }
                if (msg.model.variant !== undefined) {
                    currentVariant = msg.model.variant
                }
                if (currentModel.providerID) {
                    runtime.sessionActiveProvider.set(sessionID, String(currentModel.providerID))
                }
            }
            continue
        }

        const createdMs = toEpochMs(msg.time?.created)

        if (msg.type === "user") {
            lastUserId = msg.id
            const ignored = isDcpSyntheticNotice(msg, runtime)
            const useMetadata = canUseSessionUserMetadata(msg, runtime)
            const modelCandidate =
                msg.model ?? (useMetadata ? msg.metadata?.model : undefined)
            const agent = msg.agent ?? (useMetadata ? msg.metadata?.agent : undefined) ?? currentAgent
            const model = {
                providerID: modelCandidate?.providerID ?? currentModel.providerID,
                modelID:
                    modelCandidate?.id ?? modelCandidate?.modelID ?? currentModel.modelID,
            }
            const variant =
                msg.variant ??
                (useMetadata ? msg.metadata?.variant : undefined) ??
                modelCandidate?.variant ??
                currentVariant
            const parts: Part[] = []

            if (Array.isArray(msg.skills)) {
                for (let idx = 0; idx < msg.skills.length; idx++) {
                    const s = msg.skills[idx]
                    parts.push({
                        id: `${msg.id}_skill_${idx}`,
                        sessionID,
                        messageID: msg.id,
                        type: "text",
                        text: `<skill_Reference name="${s.name}">\n${s.text ?? ""}\n</skill_Reference>`,
                        synthetic: true,
                    })
                }
            }

            if (typeof msg.text === "string") {
                const cleanText = stripEmbeddedDcpNoticesFromText(msg.text).replaceAll(
                    DCP_SYNTHETIC_MARKER,
                    "",
                )
                parts.push({
                    id: msg.id,
                    sessionID,
                    messageID: msg.id,
                    type: "text",
                    text: cleanText,
                    ...(ignored ? { ignored: true, synthetic: true } : {}),
                })
            }

            if (Array.isArray(msg.media)) {
                for (let idx = 0; idx < msg.media.length; idx++) {
                    const m = msg.media[idx]
                    parts.push({
                        id: m.id ?? `${msg.id}_media_${idx}`,
                        sessionID,
                        messageID: msg.id,
                        type: "file",
                        mime: m.mime ?? "application/octet-stream",
                        filename: m.filename,
                        url: m.url ?? "",
                    })
                }
            }

            const info: Record<string, any> = {
                id: msg.id,
                sessionID,
                role: "user",
                time: { created: createdMs },
                agent,
                model,
                variant,
            }
            if (!ignored) {
                currentAgent = agent
                currentModel = { ...model }
                currentVariant = variant
                if (currentModel.providerID) {
                    runtime.sessionActiveProvider.set(sessionID, String(currentModel.providerID))
                }
                stampV2SessionState(info, currentAgent, currentModel, currentVariant)
            }
            result.push({ info: info as any, parts })
            continue
        }

        if (msg.type === "synthetic") {
            let ignored = isDcpSyntheticNotice(msg, runtime)
            const useIgnoredMetadata = ignored && msg.metadata?.dcpIgnored === true
            let cleanText =
                typeof msg.text === "string"
                    ? stripEmbeddedDcpNoticesFromText(msg.text).replaceAll(
                          DCP_SYNTHETIC_MARKER,
                          "",
                      )
                    : ""
            const ignorePatterns =
                defaults?.ignoreInstructionPatterns ?? runtime.ignoreInstructionPatterns ?? []
            if (
                !ignored &&
                ignorePatterns.length > 0 &&
                (Array.isArray(msg.metadata?.instruction?.paths) ||
                    /^Instructions from:/m.test(cleanText))
            ) {
                const instructionResult = applyIgnoreInstructionPatternsToSyntheticText(
                    cleanText,
                    ignorePatterns,
                    msg.metadata?.instruction?.paths,
                )
                if (instructionResult.ignoredAll) {
                    ignored = true
                    cleanText = ""
                } else if (instructionResult.modified) {
                    cleanText = instructionResult.text
                }
            }
            const info: Record<string, any> = {
                id: msg.id,
                sessionID,
                role: "user",
                time: { created: createdMs },
                agent: useIgnoredMetadata ? msg.metadata?.agent ?? currentAgent : currentAgent,
                model: useIgnoredMetadata
                    ? msg.metadata?.model ?? { ...currentModel }
                    : { ...currentModel },
                variant: useIgnoredMetadata
                    ? msg.metadata?.variant ?? currentVariant
                    : currentVariant,
            }
            if (!ignored) stampV2SessionState(info, currentAgent, currentModel, currentVariant)
            result.push({
                info: info as any,
                parts: [
                    {
                        id: msg.id,
                        sessionID,
                        messageID: msg.id,
                        type: "text",
                        text: cleanText,
                        synthetic: true,
                        ...(ignored ? { ignored: true } : {}),
                    },
                ],
            })
            continue
        }

        if (msg.type === "skill") {
            const info: Record<string, any> = {
                id: msg.id,
                sessionID,
                role: "user",
                time: { created: createdMs },
                agent: currentAgent,
                model: { ...currentModel },
                variant: currentVariant,
            }
            stampV2SessionState(info, currentAgent, currentModel, currentVariant)
            result.push({
                info: info as any,
                parts: [
                    {
                        id: msg.id,
                        sessionID,
                        messageID: msg.id,
                        type: "text",
                        text: msg.text ?? "",
                        synthetic: true,
                    },
                ],
            })
            continue
        }

        if (msg.type === "shell") {
            if (msg.metadata?.background === true) continue
            const shellText =
                msg.status === "completed"
                    ? `<shell command="${msg.command}">\n${msg.output ?? ""}\n</shell>`
                    : `<shell command="${msg.command}" status="${msg.status}">\n${msg.output ?? ""}\n</shell>`
            const info: Record<string, any> = {
                id: msg.id,
                sessionID,
                role: "user",
                time: { created: createdMs },
                agent: currentAgent,
                model: { ...currentModel },
                variant: currentVariant,
            }
            stampV2SessionState(info, currentAgent, currentModel, currentVariant)
            result.push({
                info: info as any,
                parts: [
                    {
                        id: msg.id,
                        sessionID,
                        messageID: msg.id,
                        type: "text",
                        text: shellText,
                        synthetic: true,
                    },
                ],
            })
            continue
        }

        if (msg.type === "compaction") {
            if (msg.status !== "completed") continue
            const info: Record<string, any> = {
                id: msg.id,
                sessionID,
                role: "assistant",
                time: {
                    created: createdMs,
                    completed: toEpochMs(
                        msg.time?.completed ?? msg.time?.updated ?? msg.time?.created,
                    ),
                },
                parentID: lastUserId,
                modelID: currentModel.modelID,
                providerID: currentModel.providerID,
                mode: currentAgent,
                agent: currentAgent,
                path: {
                    cwd: defaults?.directory ?? "",
                    root: defaults?.directory ?? "",
                },
                summary: true,
                cost: 0,
                tokens: {
                    input: 0,
                    output: 0,
                    reasoning: 0,
                    cache: { read: 0, write: 0 },
                },
            }
            stampV2SessionState(info, currentAgent, currentModel, currentVariant)
            result.push({
                info: info as any,
                parts: [
                    {
                        id: `${msg.id}_compaction`,
                        sessionID,
                        messageID: msg.id,
                        type: "compaction",
                        auto: true,
                    },
                    {
                        id: `${msg.id}_summary`,
                        sessionID,
                        messageID: msg.id,
                        type: "text",
                        text: msg.summary ?? "",
                    },
                ],
            })
            continue
        }

        if (msg.type === "assistant") {
            const providerID = msg.model?.providerID ?? currentModel.providerID
            const modelID = msg.model?.id ?? msg.model?.modelID ?? currentModel.modelID
            const variant = msg.model?.variant ?? currentVariant
            const agent = msg.agent ?? currentAgent
            currentModel = { providerID, modelID }
            currentVariant = variant
            currentAgent = agent
            if (providerID) {
                runtime.sessionActiveProvider.set(sessionID, String(providerID))
            }
            const parts: Part[] = [
                {
                    id: `${msg.id}_step_start`,
                    sessionID,
                    messageID: msg.id,
                    type: "step-start",
                },
            ]

            if (Array.isArray(msg.content)) {
                for (let idx = 0; idx < msg.content.length; idx++) {
                    const item = msg.content[idx]
                    if (!item || typeof item !== "object") continue

                    if (item.type === "reasoning") {
                        parts.push({
                            id: `${msg.id}_reasoning_${idx}`,
                            sessionID,
                            messageID: msg.id,
                            type: "reasoning",
                            text: item.text ?? "",
                            ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
                            ...(item.providerMetadata !== undefined
                                ? { providerMetadata: item.providerMetadata }
                                : {}),
                            time: { start: createdMs, end: createdMs },
                        })
                    } else if (item.type === "text") {
                        parts.push({
                            id: `${msg.id}_text_${idx}`,
                            sessionID,
                            messageID: msg.id,
                            type: "text",
                            text: item.text ?? "",
                            ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
                            ...(item.providerMetadata !== undefined
                                ? { providerMetadata: item.providerMetadata }
                                : {}),
                        })
                    } else if (item.type === "tool") {
                        const toolState = extractToolStateFromSessionItem(item, createdMs)
                        parts.push({
                            id: `${msg.id}_tool_${item.id ?? idx}`,
                            sessionID,
                            messageID: msg.id,
                            type: "tool",
                            callID: item.id ?? `call_${idx}`,
                            tool: item.name ?? item.tool,
                            state: toolState,
                            ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
                            ...(item.providerMetadata !== undefined
                                ? { providerMetadata: item.providerMetadata }
                                : {}),
                        })
                    }
                }
            }

            const tokens = {
                total: msg.tokens?.total,
                input: msg.tokens?.input ?? 0,
                output: msg.tokens?.output ?? 0,
                reasoning: msg.tokens?.reasoning ?? 0,
                cache: {
                    read: msg.tokens?.cache?.read ?? 0,
                    write: msg.tokens?.cache?.write ?? 0,
                },
            }

            parts.push({
                id: `${msg.id}_step_finish`,
                sessionID,
                messageID: msg.id,
                type: "step-finish",
                reason: msg.finishReason ?? "stop",
                cost: msg.cost ?? 0,
                tokens,
            })

            const info: Record<string, any> = {
                id: msg.id,
                sessionID,
                role: "assistant",
                time: {
                    created: createdMs,
                    completed: toEpochMs(
                        msg.time?.completed ?? msg.time?.updated ?? createdMs,
                    ),
                },
                parentID: lastUserId,
                modelID,
                providerID,
                mode: agent,
                agent,
                path: {
                    cwd: defaults?.directory ?? "",
                    root: defaults?.directory ?? "",
                },
                cost: msg.cost ?? 0,
                tokens,
                variant,
                finish: msg.finishReason ?? "stop",
            }
            stampV2SessionState(info, agent, currentModel, variant)
            result.push({
                info: info as any,
                parts,
            })
        }
    }

    for (let i = result.length - 1; i >= 0; i--) {
        const message = result[i]!
        if (isIgnoredUserMessage(message)) continue
        stampV2SessionState(message.info as any, currentAgent, currentModel, currentVariant)
        break
    }

    return result
}

function convertLlmMessagesToWithParts(
    sessionID: string,
    llmMessages: ReadonlyArray<any>,
    runtime: V2AdapterRuntime,
    defaults?: {
        agent?: string
        providerID?: string
        modelID?: string
        variant?: string
        directory?: string
        ignoreInstructionPatterns?: readonly string[]
    },
): WithParts[] {
    const result: WithParts[] = []
    let currentAgent = defaults?.agent ?? "build"
    let currentModel = {
        providerID: defaults?.providerID ?? "github-copilot",
        modelID: defaults?.modelID ?? "claude-sonnet-4",
    }
    let currentVariant = defaults?.variant

    if (!defaults?.providerID || !defaults?.modelID) {
        for (const m of llmMessages) {
            const metadataModel = canUseLlmUserMetadata(m, runtime)
                ? m?.metadata?.model
                : undefined
            const pId = m?.model?.providerID ?? m?.providerID ?? metadataModel?.providerID
            const mId =
                m?.model?.id ??
                m?.model?.modelID ??
                m?.modelID ??
                metadataModel?.id ??
                metadataModel?.modelID
            if (pId && mId) {
                currentModel = { providerID: String(pId), modelID: String(mId) }
                break
            }
        }
    }
    if (!defaults?.agent) {
        for (const m of llmMessages) {
            const a =
                m?.agent ??
                (canUseLlmUserMetadata(m, runtime) ? m?.metadata?.agent : undefined)
            if (typeof a === "string" && a) {
                currentAgent = a
                break
            }
        }
    }
    if (currentModel.providerID) {
        runtime.sessionActiveProvider.set(sessionID, currentModel.providerID)
    }

    const toolResultsByCallId = new Map<
        string,
        {
            status: "completed" | "error"
            output: string
            metadata?: Record<string, unknown>
            providerMetadata?: ProviderMetadata
        }
    >()
    for (const msg of llmMessages) {
        if (!msg || !Array.isArray(msg.content)) continue
        for (const part of msg.content) {
            if (part?.type === "tool-result" && typeof part.id === "string") {
                const res = part.result
                if (
                    res?.type === "error" ||
                    res?.type === "error-text" ||
                    res?.type === "error-json"
                ) {
                    toolResultsByCallId.set(part.id, {
                        status: "error",
                        output:
                            typeof res.value === "string"
                                ? res.value
                                : JSON.stringify(res.value ?? ""),
                        metadata: part.metadata,
                        providerMetadata: part.providerMetadata,
                    })
                } else {
                    const val =
                        typeof res?.value === "string"
                            ? res.value
                            : typeof res === "string"
                              ? res
                              : JSON.stringify(res?.value ?? res ?? "")
                    toolResultsByCallId.set(part.id, {
                        status: "completed",
                        output: val,
                        metadata: part.metadata,
                        providerMetadata: part.providerMetadata,
                    })
                }
            }
        }
    }

    let lastUserId = ""
    const baseTime = Date.now() - llmMessages.length * 1000

    for (let i = 0; i < llmMessages.length; i++) {
        const msg = llmMessages[i]
        if (!msg || typeof msg !== "object") continue
        if (msg.role === "tool") {
            continue
        }

        const msgId = typeof msg.id === "string" && msg.id ? msg.id : `msg_${i + 1}`
        const createdMs = toEpochMs(msg.time?.created ?? baseTime + i * 1000)

        if (msg.role === "user") {
            lastUserId = msgId
            let ignored = isDcpSyntheticNotice(msg, runtime)
            const injectedSubagent = isInjectedSubagentUserMessage(msg, runtime)
            const useMetadata = canUseLlmUserMetadata(msg, runtime)
            const ignorePatterns =
                defaults?.ignoreInstructionPatterns ?? runtime.ignoreInstructionPatterns ?? []
            const instructionPaths = Array.isArray(msg.metadata?.instruction?.paths)
                ? msg.metadata.instruction.paths
                : undefined
            const canStripInstructionMsg =
                !ignored &&
                ignorePatterns.length > 0 &&
                (msg.synthetic === true ||
                    instructionPaths !== undefined ||
                    (Array.isArray(msg.content) &&
                        msg.content.some((c: any) => c?.synthetic === true)))
            const parts: Part[] = []
            const content = Array.isArray(msg.content) ? msg.content : []

            for (let idx = 0; idx < content.length; idx++) {
                const item = content[idx]
                if (item?.type === "text") {
                    let cleanText = stripEmbeddedDcpNoticesFromText(
                        String(item.text ?? ""),
                    ).replaceAll(DCP_SYNTHETIC_MARKER, "")
                    let itemIgnored = Boolean(ignored || item.ignored)
                    if (
                        !itemIgnored &&
                        canStripInstructionMsg &&
                        (instructionPaths !== undefined ||
                            msg.synthetic === true ||
                            item.synthetic === true) &&
                        (instructionPaths !== undefined || /^Instructions from:/m.test(cleanText))
                    ) {
                        const res = applyIgnoreInstructionPatternsToSyntheticText(
                            cleanText,
                            ignorePatterns,
                            idx === 0 ? instructionPaths : undefined,
                        )
                        if (res.ignoredAll) {
                            itemIgnored = true
                            cleanText = ""
                        } else if (res.modified) {
                            cleanText = res.text
                        }
                    }
                    parts.push({
                        id: idx === 0 ? msgId : `${msgId}_text_${idx}`,
                        sessionID,
                        messageID: msgId,
                        type: "text",
                        text: cleanText,
                        ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
                        ...(item.providerMetadata !== undefined
                            ? { providerMetadata: item.providerMetadata }
                            : {}),
                        ...(itemIgnored ? { ignored: true } : {}),
                        ...(itemIgnored ||
                        item.synthetic === true ||
                        msg.synthetic === true ||
                        injectedSubagent
                            ? { synthetic: true }
                            : {}),
                    })
                } else if (item?.type === "media") {
                    parts.push({
                        id: `${msgId}_media_${idx}`,
                        sessionID,
                        messageID: msgId,
                        type: "file",
                        mime: item.mediaType ?? "application/octet-stream",
                        filename: item.filename,
                        url: item.data ?? "",
                    })
                }
            }

            if (parts.length === 0 && typeof msg.text === "string") {
                let cleanText = stripEmbeddedDcpNoticesFromText(msg.text).replaceAll(
                    DCP_SYNTHETIC_MARKER,
                    "",
                )
                if (
                    !ignored &&
                    canStripInstructionMsg &&
                    (instructionPaths !== undefined || /^Instructions from:/m.test(cleanText))
                ) {
                    const res = applyIgnoreInstructionPatternsToSyntheticText(
                        cleanText,
                        ignorePatterns,
                        instructionPaths,
                    )
                    if (res.ignoredAll) {
                        ignored = true
                        cleanText = ""
                    } else if (res.modified) {
                        cleanText = res.text
                    }
                }
                parts.push({
                    id: msgId,
                    sessionID,
                    messageID: msgId,
                    type: "text",
                    text: cleanText,
                    ...(ignored ? { ignored: true } : {}),
                    ...(ignored || msg.synthetic === true || injectedSubagent
                        ? { synthetic: true }
                        : {}),
                })
            }

            if (
                !ignored &&
                parts.length > 0 &&
                parts.every((p) => p.type === "text" && (p as TextPart).ignored === true)
            ) {
                ignored = true
            }

            const userModel = msg.model ?? (useMetadata ? msg.metadata?.model : undefined)
            const resolvedAgent =
                msg.agent ?? (useMetadata ? msg.metadata?.agent : undefined) ?? currentAgent
            const resolvedModel = userModel
                ? {
                      providerID: userModel.providerID ?? currentModel.providerID,
                      modelID: userModel.id ?? userModel.modelID ?? currentModel.modelID,
                  }
                : { ...currentModel }
            const resolvedVariant =
                msg.variant ??
                (useMetadata ? msg.metadata?.variant : undefined) ??
                userModel?.variant ??
                currentVariant
            if (!ignored) {
                currentAgent = resolvedAgent
                currentModel = { ...resolvedModel }
                currentVariant = resolvedVariant
                if (currentModel.providerID) {
                    runtime.sessionActiveProvider.set(sessionID, String(currentModel.providerID))
                }
            }
            const info: Record<string, any> = {
                id: msgId,
                sessionID,
                role: "user",
                time: { created: createdMs },
                agent: resolvedAgent,
                model: resolvedModel,
                variant: resolvedVariant,
            }
            if (!ignored) stampV2SessionState(info, currentAgent, currentModel, currentVariant)
            result.push({ info: info as any, parts })
            continue
        }

        if (msg.role === "assistant") {
            const msgProviderID = msg.model?.providerID ?? msg.providerID ?? currentModel.providerID
            const msgModelID =
                msg.model?.id ?? msg.model?.modelID ?? msg.modelID ?? currentModel.modelID
            const msgVariant = msg.model?.variant ?? msg.variant ?? currentVariant
            const msgAgent = msg.agent ?? currentAgent
            currentModel = { providerID: msgProviderID, modelID: msgModelID }
            currentVariant = msgVariant
            currentAgent = msgAgent
            if (msgProviderID) {
                runtime.sessionActiveProvider.set(sessionID, String(msgProviderID))
            }

            const parts: Part[] = [
                {
                    id: `${msgId}_step_start`,
                    sessionID,
                    messageID: msgId,
                    type: "step-start",
                },
            ]
            const content = Array.isArray(msg.content) ? msg.content : []
            for (let idx = 0; idx < content.length; idx++) {
                const item = content[idx]
                if (!item || typeof item !== "object") continue
                if (item.type === "reasoning") {
                    parts.push({
                        id: `${msgId}_reasoning_${idx}`,
                        sessionID,
                        messageID: msgId,
                        type: "reasoning",
                        text: item.text ?? "",
                        ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
                        ...(item.providerMetadata !== undefined
                            ? { providerMetadata: item.providerMetadata }
                            : {}),
                        time: { start: createdMs, end: createdMs },
                    })
                } else if (item.type === "text") {
                    parts.push({
                        id: `${msgId}_text_${idx}`,
                        sessionID,
                        messageID: msgId,
                        type: "text",
                        text: item.text ?? "",
                        ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
                        ...(item.providerMetadata !== undefined
                            ? { providerMetadata: item.providerMetadata }
                            : {}),
                    })
                } else if (item.type === "tool-call") {
                    const callId = item.id ?? `call_${idx}`
                    const toolRes = toolResultsByCallId.get(callId)
                    const toolState: ToolPart["state"] =
                        toolRes?.status === "error"
                            ? {
                                  status: "error",
                                  input: (item.input as Record<string, unknown>) ?? {},
                                  error: toolRes.output,
                                  metadata: toolRes.metadata ?? {},
                                  ...(toolRes.providerMetadata !== undefined
                                      ? { providerMetadata: toolRes.providerMetadata }
                                      : {}),
                                  time: { start: createdMs, end: createdMs },
                              }
                            : {
                                  status: "completed",
                                  input: (item.input as Record<string, unknown>) ?? {},
                                  output: toolRes?.output ?? "",
                                  title: item.name,
                                  metadata: toolRes?.metadata ?? {},
                                  ...(toolRes?.providerMetadata !== undefined
                                      ? { providerMetadata: toolRes.providerMetadata }
                                      : {}),
                                  time: { start: createdMs, end: createdMs },
                              }

                    parts.push({
                        id: `${msgId}_tool_${callId}`,
                        sessionID,
                        messageID: msgId,
                        type: "tool",
                        callID: callId,
                        tool: item.name,
                        state: toolState,
                        ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
                        ...(item.providerMetadata !== undefined
                            ? { providerMetadata: item.providerMetadata }
                            : {}),
                    })
                } else if (item.type === "tool") {
                    const callId = item.id ?? item.callID ?? `call_${idx}`
                    const toolState = extractToolStateFromSessionItem(item, createdMs)
                    parts.push({
                        id: `${msgId}_tool_${callId}`,
                        sessionID,
                        messageID: msgId,
                        type: "tool",
                        callID: callId,
                        tool: item.name ?? item.tool,
                        state: toolState,
                        ...(item.metadata !== undefined ? { metadata: item.metadata } : {}),
                        ...(item.providerMetadata !== undefined
                            ? { providerMetadata: item.providerMetadata }
                            : {}),
                    })
                }
            }

            const tokens = {
                total: msg.tokens?.total,
                input: msg.tokens?.input ?? 0,
                output: msg.tokens?.output ?? 0,
                reasoning: msg.tokens?.reasoning ?? 0,
                cache: {
                    read: msg.tokens?.cache?.read ?? 0,
                    write: msg.tokens?.cache?.write ?? 0,
                },
            }

            parts.push({
                id: `${msgId}_step_finish`,
                sessionID,
                messageID: msgId,
                type: "step-finish",
                reason: msg.finishReason ?? "stop",
                cost: msg.cost ?? 0,
                tokens,
            })

            const info: Record<string, any> = {
                id: msgId,
                sessionID,
                role: "assistant",
                time: {
                    created: createdMs,
                    completed: toEpochMs(
                        msg.time?.completed ?? msg.time?.updated ?? createdMs,
                    ),
                },
                parentID: lastUserId,
                modelID: msgModelID,
                providerID: msgProviderID,
                mode: msgAgent,
                agent: msgAgent,
                path: {
                    cwd: defaults?.directory ?? "",
                    root: defaults?.directory ?? "",
                },
                cost: msg.cost ?? 0,
                tokens,
                variant: msgVariant,
                finish: msg.finishReason ?? "stop",
            }
            stampV2SessionState(info, currentAgent, currentModel, currentVariant)
            result.push({
                info: info as any,
                parts,
            })
        }
    }

    return result
}

/**
 * Applies mutations made by 1.x `onChatMessageTransform` on `WithParts[]` back onto
 * OpenCode 2.1.4 `context.messages` (`@opencode/ai` `Message[]`) in-place, while stripping
 * any synthetic DCP notices.
 */
export function applyWithPartsToV2Messages(
    targetMessages: Array<any>,
    mutatedWithParts: WithParts[],
    runtime: V2AdapterRuntime,
): void {
    const origById = new Map<string, any>()
    const origToolMessagesByAssistantId = new Map<string, any[]>()
    const origToolResultByCallId = new Map<string, any>()

    let currentAssistantId: string | null = null
    for (let i = 0; i < targetMessages.length; i++) {
        const msg = targetMessages[i]
        if (!msg || typeof msg !== "object") continue
        const msgId = typeof msg.id === "string" && msg.id ? msg.id : `msg_${i + 1}`
        if (msg.role === "user" || msg.role === "assistant") {
            origById.set(msgId, msg)
            currentAssistantId = msg.role === "assistant" ? msgId : null
        } else if (msg.role === "tool" && currentAssistantId) {
            const list = origToolMessagesByAssistantId.get(currentAssistantId) ?? []
            list.push(msg)
            origToolMessagesByAssistantId.set(currentAssistantId, list)
        }

        if (Array.isArray(msg.content)) {
            for (const part of msg.content) {
                if (part?.type === "tool-result" && typeof part.id === "string") {
                    origToolResultByCallId.set(part.id, part)
                }
            }
        }
    }

    const updatedMessages: any[] = []

    for (const wp of mutatedWithParts) {
        if (!wp?.info) continue
        if (isDcpSyntheticNotice(wp.info, runtime)) continue

        const parts = Array.isArray(wp.parts) ? wp.parts : []
        const nonIgnoredTextParts = parts.filter(
            (p): p is TextPart =>
                p?.type === "text" &&
                !p.ignored &&
                !isStandaloneDcpNoticeText(String(p.text ?? ""), runtime),
        )

        if (
            parts.length > 0 &&
            parts.every(
                (p) =>
                    p?.type === "text" &&
                    (p.ignored || isStandaloneDcpNoticeText(String(p.text ?? ""), runtime)),
            )
        ) {
            continue
        }

        const orig = origById.get(wp.info.id)

        if (wp.info.role === "user") {
            const newContent: any[] = []
            for (const tp of nonIgnoredTextParts) {
                newContent.push({
                    type: "text",
                    text: tp.text,
                    ...(tp.metadata ? { metadata: tp.metadata } : {}),
                    ...(tp.providerMetadata ? { providerMetadata: tp.providerMetadata } : {}),
                })
            }

            if (orig && Array.isArray(orig.content)) {
                for (const c of orig.content) {
                    if (c?.type === "media") {
                        newContent.push(c)
                    }
                }
            }

            if (newContent.length === 0) continue

            const combinedText = nonIgnoredTextParts.map((tp) => tp.text).join("\n")
            updatedMessages.push({
                ...(orig ?? { id: wp.info.id, role: "user" }),
                id: wp.info.id,
                role: "user",
                ...(typeof orig?.text === "string" ? { text: combinedText } : {}),
                content: newContent,
            })
            continue
        }

        if (wp.info.role === "assistant") {
            if ((wp.info as any).summary === true && orig?.role === "user") {
                const newContent = nonIgnoredTextParts.map((tp) => ({
                    type: "text",
                    text: tp.text,
                    ...(tp.metadata ? { metadata: tp.metadata } : {}),
                    ...(tp.providerMetadata ? { providerMetadata: tp.providerMetadata } : {}),
                }))
                updatedMessages.push({
                    ...orig,
                    content: newContent.length > 0 ? newContent : orig.content,
                })
                continue
            }

            const newAssistantContent: any[] = []
            const activeToolParts = new Map<string, ToolPart>()

            for (const p of parts) {
                if (!p) continue
                if (p.type === "reasoning") {
                    const rp = p as ReasoningPart
                    if (!rp.text && !rp.metadata && !rp.providerMetadata) {
                        continue
                    }
                    newAssistantContent.push({
                        type: "reasoning",
                        text: rp.text,
                        ...(rp.metadata ? { metadata: rp.metadata } : {}),
                        ...(rp.providerMetadata ? { providerMetadata: rp.providerMetadata } : {}),
                    })
                } else if (p.type === "text") {
                    const tp = p as TextPart
                    if (tp.ignored) continue
                    newAssistantContent.push({
                        type: "text",
                        text: tp.text,
                        ...(tp.metadata ? { metadata: tp.metadata } : {}),
                        ...(tp.providerMetadata ? { providerMetadata: tp.providerMetadata } : {}),
                    })
                } else if (p.type === "tool") {
                    const toolPart = p as ToolPart
                    activeToolParts.set(toolPart.callID, toolPart)
                    newAssistantContent.push({
                        type: "tool-call",
                        id: toolPart.callID,
                        name: toolPart.tool,
                        input: toolPart.state?.input ?? {},
                        ...(toolPart.metadata ? { metadata: toolPart.metadata } : {}),
                        ...(toolPart.providerMetadata
                            ? { providerMetadata: toolPart.providerMetadata }
                            : {}),
                    })

                    const origResultPart = origToolResultByCallId.get(toolPart.callID)
                    if (origResultPart) {
                        if (toolPart.state.status === "completed") {
                            origResultPart.result = {
                                type: "text",
                                value: toolPart.state.output,
                            }
                        } else if (toolPart.state.status === "error") {
                            const prevErrType = origResultPart.result?.type
                            origResultPart.result = {
                                type:
                                    prevErrType === "error-text" || prevErrType === "error-json"
                                        ? prevErrType
                                        : "error",
                                value: toolPart.state.error,
                            }
                        }
                        const nextResultProviderMeta = (
                            toolPart.state as { providerMetadata?: ProviderMetadata }
                        )?.providerMetadata
                        if (nextResultProviderMeta !== undefined) {
                            origResultPart.providerMetadata = nextResultProviderMeta
                        } else {
                            delete origResultPart.providerMetadata
                        }
                    }
                }
            }

            if (newAssistantContent.length > 0) {
                updatedMessages.push({
                    ...(orig ?? { id: wp.info.id, role: "assistant" }),
                    id: wp.info.id,
                    role: "assistant",
                    content: newAssistantContent,
                })
            }

            const trailingToolMessages = origToolMessagesByAssistantId.get(wp.info.id) ?? []
            if (trailingToolMessages.length > 0) {
                for (const toolMsg of trailingToolMessages) {
                    const filteredToolContent = Array.isArray(toolMsg.content)
                        ? toolMsg.content.filter(
                              (c: any) =>
                                  c?.type !== "tool-result" || activeToolParts.has(c.id),
                          )
                        : []
                    if (filteredToolContent.length > 0) {
                        updatedMessages.push({
                            ...toolMsg,
                            content: filteredToolContent,
                        })
                    }
                }
            } else if (activeToolParts.size > 0 && !orig) {
                const synthToolResults: any[] = []
                for (const [callId, toolPart] of activeToolParts.entries()) {
                    if (
                        toolPart.state.status === "completed" ||
                        toolPart.state.status === "error"
                    ) {
                        const stateMeta = (toolPart.state as any)?.metadata
                        const hasStateMeta =
                            stateMeta &&
                            typeof stateMeta === "object" &&
                            Object.keys(stateMeta).length > 0
                        const stateProviderMeta = (
                            toolPart.state as { providerMetadata?: ProviderMetadata }
                        )?.providerMetadata
                        const hasStateProviderMeta =
                            stateProviderMeta &&
                            typeof stateProviderMeta === "object" &&
                            Object.keys(stateProviderMeta).length > 0
                        synthToolResults.push({
                            type: "tool-result",
                            id: callId,
                            name: toolPart.tool,
                            result:
                                toolPart.state.status === "error"
                                    ? { type: "error", value: toolPart.state.error }
                                    : { type: "text", value: toolPart.state.output },
                            ...(hasStateMeta ? { metadata: stateMeta } : {}),
                            ...(hasStateProviderMeta
                                ? { providerMetadata: stateProviderMeta }
                                : {}),
                        })
                    }
                }
                if (synthToolResults.length > 0) {
                    updatedMessages.push({
                        id: `${wp.info.id}_tool_results`,
                        role: "tool",
                        content: synthToolResults,
                    })
                }
            }
        }
    }

    targetMessages.splice(0, targetMessages.length, ...updatedMessages)
}

export function normalizeToPermissionConfig(raw: unknown): PermissionConfig {
    if (!raw) return undefined
    if (raw === "allow" || raw === "deny" || raw === "ask") {
        return raw
    }
    if (Array.isArray(raw)) {
        const result: PermissionRule[] = []
        for (const item of raw) {
            if (!item || typeof item !== "object") continue
            const isV2Rule =
                typeof (item as any).effect === "string" ||
                typeof (item as any).resource === "string"
            const perm = isV2Rule ? (item as any).action : (item as any).permission
            const pattern = isV2Rule
                ? ((item as any).resource ?? "*")
                : ((item as any).pattern ?? "*")
            const action = (
                isV2Rule ? (item as any).effect : (item as any).action
            ) as PermissionAction
            if (
                typeof perm === "string" &&
                typeof pattern === "string" &&
                (action === "ask" || action === "allow" || action === "deny")
            ) {
                result.push({ permission: perm, pattern, action })
            }
        }
        return result
    }
    if (typeof raw === "object") {
        return raw as PermissionConfig
    }
    return undefined
}

const DCP_MANAGED_CONTEXT_TOOLS = new Set([
    "dcp_prune",
    "dcp_compress",
    "dcp_opportunity",
    "dcp_recall",
    "compress",
])

/**
 * Applies host permissions only to DCP-managed context tools; OpenCode Core has already
 * filtered host/MCP tools and `<available_skills>` from its authoritative ordered ruleset.
 * All schemas are still recorded before DCP-only filtering so `/dcp context` can calibrate tokens.
 */
export function filterContextToolsAndSkillsInPlugin(
    context: {
        agent?:
            | string
            | {
                  name?: string
                  permission?: any
                  permissions?: any
                  prompt?: string
              }
        tools?:
            | Record<string, { description: string; input: any }>
            | Array<{
                  type?: "function"
                  name: string
                  description?: string
                  parameters?: Record<string, unknown>
                  input?: Record<string, unknown>
              }>
    },
    hostPermissions: HostPermissionSnapshot,
): void {
    const agentObj =
        context.agent && typeof context.agent === "object" ? context.agent : undefined
    const agentName =
        typeof context.agent === "string" ? context.agent : agentObj?.name

    const rawAgentPerm = agentObj?.permission ?? agentObj?.permissions
    if (agentName && rawAgentPerm !== undefined) {
        const normalized = normalizeToPermissionConfig(rawAgentPerm)
        if (normalized !== undefined) {
            const existing = hostPermissions.agents[agentName]
            if (
                existing &&
                (Array.isArray(existing) ||
                    Array.isArray(normalized) ||
                    (typeof existing === "object" && existing !== null) ||
                    (typeof normalized === "object" && normalized !== null))
            ) {
                hostPermissions.agents[agentName] = [
                    ...getPermissionRules([existing]),
                    ...getPermissionRules([normalized]),
                ]
            } else {
                hostPermissions.agents[agentName] = normalized
            }
        }
    }

    if (agentName && typeof agentObj?.prompt === "string") {
        hostPermissions.agentPrompts ??= {}
        hostPermissions.agentPrompts[agentName] = agentObj.prompt
    }

    if (!context.tools) {
        return
    }

    hostPermissions.seenToolDefinitions ??= new Map()

    if (Array.isArray(context.tools)) {
        for (const tool of context.tools) {
            if (tool && typeof tool.name === "string") {
                hostPermissions.seenToolDefinitions.set(tool.name, {
                    description: tool.description ?? "",
                    parameters: tool.parameters ?? tool.input ?? {},
                })
            }
        }

        const keptTools = context.tools.filter((tool) => {
            if (!tool || typeof tool.name !== "string") return true
            return (
                !DCP_MANAGED_CONTEXT_TOOLS.has(tool.name) ||
                !isToolDisabledByPermissions(tool.name, hostPermissions, agentName)
            )
        })

        context.tools.splice(0, context.tools.length, ...keptTools)
        return
    }

    // OpenCode 2.1.4 SessionContext["tools"]: Record<string, { description: string; input: JsonSchema }>
    for (const [toolName, toolDef] of Object.entries(context.tools)) {
        if (!toolDef || typeof toolDef !== "object") continue
        hostPermissions.seenToolDefinitions.set(toolName, {
            description: toolDef.description ?? "",
            parameters: (toolDef.input as Record<string, unknown>) ?? {},
        })
        if (
            DCP_MANAGED_CONTEXT_TOOLS.has(toolName) &&
            isToolDisabledByPermissions(toolName, hostPermissions, agentName)
        ) {
            delete context.tools[toolName]
        }
    }
}

export function filterDeniedSkillsFromDescription(
    description: string,
    hostPermissions: HostPermissionSnapshot,
    agentName?: string,
): string {
    if (!description) return description
    return description.replace(
        /<skill>\s*<name>([^<]+)<\/name>[\s\S]*?<\/skill>\s*/g,
        (fullBlock, rawName: string) => {
            const skillName = rawName.trim()
            if (!skillName) return fullBlock
            return isSkillDisabledByPermissions(skillName, hostPermissions, agentName)
                ? ""
                : fullBlock
        },
    )
}

function extractMessagePromptText(msg: any): string | undefined {
    if (!msg || typeof msg !== "object") return undefined
    if (typeof msg.content === "string") return msg.content
    if (Array.isArray(msg.content)) {
        const textParts = msg.content
            .filter(
                (p: any) =>
                    (p?.type === "text" ||
                        p?.type === "input_text" ||
                        p?.type === undefined) &&
                    typeof p?.text === "string",
            )
            .map((p: any) => p.text)
        if (textParts.length > 0) return textParts.join("\n")
    }
    if (typeof msg.text === "string") return msg.text
    if (Array.isArray(msg.parts)) {
        const textParts = msg.parts
            .filter(
                (p: any) =>
                    (p?.type === "text" ||
                        p?.type === "input_text" ||
                        p?.type === undefined) &&
                    typeof p?.text === "string",
            )
            .map((p: any) => p.text)
        if (textParts.length > 0) return textParts.join("\n")
    }
    return undefined
}

function extractTrailingUserPromptText(
    messages: ReadonlyArray<any> | undefined,
): string | undefined {
    if (!Array.isArray(messages) || messages.length === 0) return undefined
    const last = messages[messages.length - 1]
    if (!last || typeof last !== "object") return undefined
    const role = last.role ?? last.info?.role ?? last.type
    if (role !== "user") return undefined
    return extractMessagePromptText(last)
}

function extractStrictTextContent(content: unknown): string | undefined {
    if (typeof content === "string") return content
    if (!Array.isArray(content) || content.length === 0) return undefined
    const textParts: string[] = []
    for (const part of content) {
        if (!part || typeof part !== "object") return undefined
        const p = part as Record<string, unknown>
        if (
            (p.type === "text" || p.type === "input_text" || p.type === undefined) &&
            p.thought !== true &&
            typeof p.text === "string"
        ) {
            textParts.push(p.text)
        } else {
            return undefined
        }
    }
    return textParts.length > 0 ? textParts.join("\n") : undefined
}

function extractIsolatedUserMessageText(msg: any): string | undefined {
    if (!msg || typeof msg !== "object") return undefined
    if ("content" in msg) {
        return extractStrictTextContent(msg.content)
    }
    if ("parts" in msg) {
        return extractStrictTextContent(msg.parts)
    }
    if (typeof msg.text === "string") {
        return msg.text
    }
    return undefined
}

/**
 * Extracts the isolated side-LLM user prompt from an HTTP request JSON body
 * across supported OpenCode 2.1.4 protocol shapes:
 * - Chat Completions / Mistral / Cohere / Anthropic Messages / Bedrock Converse:
 *   `messages` containing only a single `role: "user"` message (optionally preceded
 *   only by `role: "system" | "developer"` messages), with `content` string or
 *   `{ type: "text", text }[]` or `{ text }[]`.
 * - OpenAI Responses / Open Responses / Google Interactions:
 *   `input` containing only a single user item (`role: "user"` with `input_text`/`text`
 *   content, optionally preceded only by `role: "system" | "developer"` items, or a
 *   single `type: "user_input"` item).
 * - Google Gemini:
 *   `contents` of length 1 with `role: "user"` (or omitted) and `parts: [{ text }]`.
 *
 * Returns `undefined` for multi-turn conversation bodies or unknown shapes.
 */
function extractIsolatedSidePromptFromHttpBody(parsedBody: any): string | undefined {
    if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
        return undefined
    }

    if (parsedBody.messages !== undefined) {
        if (!Array.isArray(parsedBody.messages) || parsedBody.messages.length === 0) {
            return undefined
        }
        for (let i = 0; i < parsedBody.messages.length - 1; i++) {
            const item = parsedBody.messages[i]
            const role = item?.role ?? item?.info?.role
            if (role !== "system" && role !== "developer") {
                return undefined
            }
        }
        const last = parsedBody.messages[parsedBody.messages.length - 1]
        const lastRole = last?.role ?? last?.info?.role
        if (lastRole !== "user") return undefined
        return extractIsolatedUserMessageText(last)
    }

    if (parsedBody.input !== undefined) {
        if (!Array.isArray(parsedBody.input) || parsedBody.input.length === 0) {
            return undefined
        }
        for (let i = 0; i < parsedBody.input.length - 1; i++) {
            const item = parsedBody.input[i]
            if (!item || typeof item !== "object") return undefined
            const isSystemItem =
                (item.type === "message" || item.type === undefined) &&
                (item.role === "system" || item.role === "developer")
            if (!isSystemItem) return undefined
        }
        const last = parsedBody.input[parsedBody.input.length - 1]
        if (!last || typeof last !== "object") return undefined
        if ((last.type === "message" || last.type === undefined) && last.role === "user") {
            return extractIsolatedUserMessageText(last)
        }
        if (last.type === "user_input" && parsedBody.input.length === 1) {
            return extractIsolatedUserMessageText(last)
        }
        return undefined
    }

    if (parsedBody.contents !== undefined) {
        if (!Array.isArray(parsedBody.contents) || parsedBody.contents.length !== 1) {
            return undefined
        }
        const only = parsedBody.contents[0]
        if (!only || typeof only !== "object") return undefined
        if (only.role !== "user" && only.role !== undefined && only.role !== null) {
            return undefined
        }
        if (!Array.isArray(only.parts)) return undefined
        return extractStrictTextContent(only.parts)
    }

    return undefined
}

type SideGenerateEndpointFamily =
    | "anthropic-messages"
    | "openai-responses"
    | "openai-chat"
    | "google-generate-content"
    | "bedrock-converse"
    | "unknown"

function inferRequestEndpointFamily(
    requestUrl: string,
    parsedBody: any,
): SideGenerateEndpointFamily {
    let pathname = ""
    try {
        pathname = new URL(requestUrl).pathname
    } catch {
        return "unknown"
    }
    if (!pathname || !parsedBody || typeof parsedBody !== "object") {
        return "unknown"
    }
    if (pathname.endsWith("/messages") && Array.isArray(parsedBody.messages)) {
        return "anthropic-messages"
    }
    if (pathname.endsWith("/responses") && Array.isArray(parsedBody.input)) {
        return "openai-responses"
    }
    if (pathname.endsWith("/chat/completions") && Array.isArray(parsedBody.messages)) {
        return "openai-chat"
    }
    if (
        (pathname.includes(":generateContent") || pathname.includes(":streamGenerateContent")) &&
        Array.isArray(parsedBody.contents)
    ) {
        return "google-generate-content"
    }
    if (
        (pathname.endsWith("/converse") || pathname.endsWith("/converse-stream")) &&
        Array.isArray(parsedBody.messages)
    ) {
        return "bedrock-converse"
    }
    return "unknown"
}

function inferCopilotModelEndpoint(cleanModelId: string): SideGenerateEndpointFamily {
    if (cleanModelId.startsWith("claude-")) {
        return "anthropic-messages"
    }
    const gpt = /^gpt-(\d+)/.exec(cleanModelId)
    if (
        (gpt !== null && Number(gpt[1]) >= 5 && !cleanModelId.startsWith("gpt-5-mini")) ||
        cleanModelId.startsWith("grok-") ||
        cleanModelId.startsWith("mai-code-")
    ) {
        return "openai-responses"
    }
    if (
        cleanModelId.startsWith("gpt-4") ||
        cleanModelId.startsWith("gpt-3.5") ||
        cleanModelId.startsWith("gpt-5-mini") ||
        cleanModelId.startsWith("gemini-") ||
        /^o[134](-|$)/.test(cleanModelId)
    ) {
        return "openai-chat"
    }
    return "unknown"
}

function isTargetModelEndpointCompatible(
    providerID: string,
    currentModelID: string,
    targetModelID: string,
    requestUrl: string,
    parsedBody: any,
): boolean {
    const requestEndpoint = inferRequestEndpointFamily(requestUrl, parsedBody)
    if (requestEndpoint === "unknown") return false

    const cleanTarget = targetModelID.split("#")[0].trim().toLowerCase()
    const cleanCurrent = currentModelID.split("#")[0].trim().toLowerCase()
    if (!cleanTarget) return false

    if (providerID === "github-copilot") {
        const targetEndpoint = inferCopilotModelEndpoint(cleanTarget)
        return targetEndpoint !== "unknown" && targetEndpoint === requestEndpoint
    }

    switch (requestEndpoint) {
        case "anthropic-messages":
            return cleanTarget.startsWith("claude-") || cleanTarget.includes("/claude-")
        case "openai-responses":
            return (
                cleanTarget.startsWith("gpt-") ||
                /^o[134](-|$)/.test(cleanTarget) ||
                cleanTarget.startsWith("codex-")
            )
        case "openai-chat":
            if (providerID === "openai") {
                return cleanTarget.startsWith("gpt-") || /^o[134](-|$)/.test(cleanTarget)
            }
            if (cleanTarget.startsWith("claude-") && !cleanCurrent.startsWith("claude-")) {
                return false
            }
            if (cleanTarget.startsWith("gemini-") && !cleanCurrent.startsWith("gemini-")) {
                return false
            }
            return true
        case "google-generate-content":
            return cleanTarget.startsWith("gemini-") && cleanCurrent.startsWith("gemini-")
        case "bedrock-converse": {
            const currentDot = cleanCurrent.indexOf(".")
            const targetDot = cleanTarget.indexOf(".")
            if (currentDot > 0 && targetDot > 0) {
                return cleanCurrent.slice(0, currentDot) === cleanTarget.slice(0, targetDot)
            }
            return false
        }
        default:
            return false
    }
}

/**
 * Rewrites `input.request` model for tagged same-provider `generate` requests when
 * `delegatedCompress.model` (`config.delegatedCompress.model`) specifies a different model on the same provider.
 * Matches `@opencode/plugin@2.1.4` `SessionHttpRequest` single-object hook signature.
 */
export async function handleSideGenerateHttpRequest(
    input: {
        readonly sessionID: string
        readonly agent?: string
        readonly model: { readonly id: string; readonly providerID: string }
        readonly kind: "primary" | "compaction" | "title" | "generate" | string
        request: Request
    },
    runtime: V2AdapterRuntime,
    configuredCompressModel?: string,
    logger?: { info: (...args: any[]) => void; warn: (...args: any[]) => void },
): Promise<void> {
    if (input.kind !== "generate") return
    const sessionTags = runtime.activeSideGenerateBySession.get(input.sessionID)
    if (!sessionTags || sessionTags.size === 0) return
    if ([...sessionTags].every((candidate) => candidate.skipHttpModelRewrite)) return

    let parsedBody: any = null
    try {
        const rawBody = await input.request.clone().text()
        if (rawBody) {
            parsedBody = JSON.parse(rawBody)
        }
    } catch {
        parsedBody = null
    }

    const bodyPrompt = extractIsolatedSidePromptFromHttpBody(parsedBody)
    if (typeof bodyPrompt !== "string") return

    let tag: SideGenerateTag | undefined
    for (const candidate of sessionTags) {
        if (
            candidate.handled &&
            !candidate.httpHandled &&
            candidate.promptText === bodyPrompt
        ) {
            tag = candidate
            break
        }
    }
    if (!tag) return
    tag.httpHandled = true
    if (tag.skipHttpModelRewrite) return

    let targetProviderID = tag.requestedModel?.providerID
    let targetModelID = tag.requestedModel?.modelID

    if ((!targetProviderID || !targetModelID) && configuredCompressModel) {
        const trimmed = configuredCompressModel.trim()
        const slashIdx = trimmed.indexOf("/")
        if (slashIdx > 0 && slashIdx < trimmed.length - 1) {
            targetProviderID = trimmed.slice(0, slashIdx)
            targetModelID = trimmed.slice(slashIdx + 1)
        }
    }

    if (!targetProviderID || !targetModelID) return

    const cleanTargetModelID = targetModelID.split("#")[0].trim()
    if (!cleanTargetModelID) return

    if (targetProviderID !== input.model.providerID) {
        runtime.crossProviderSkips.push({
            sessionID: input.sessionID,
            requestedProviderID: targetProviderID,
            requestedModelID: cleanTargetModelID,
            activeProviderID: input.model.providerID,
            timestamp: Date.now(),
        })
        logger?.warn(
            "Cross-provider delegatedCompress.model is unsupported in v2 plugin without host credentials; keeping active provider model",
            {
                requested: `${targetProviderID}/${cleanTargetModelID}`,
                active: `${input.model.providerID}/${input.model.id}`,
            },
        )
        return
    }

    if (cleanTargetModelID === input.model.id) return

    if (
        !isTargetModelEndpointCompatible(
            targetProviderID,
            input.model.id,
            cleanTargetModelID,
            input.request.url,
            parsedBody,
        )
    ) {
        logger?.warn(
            "Skipping generate http.request model rewrite due to incompatible endpoint/package",
            {
                sessionID: input.sessionID,
                providerID: targetProviderID,
                fromModel: input.model.id,
                toModel: cleanTargetModelID,
                url: input.request.url,
            },
        )
        return
    }

    if (parsedBody && typeof parsedBody === "object") {
        parsedBody.model = cleanTargetModelID
        if ("modelId" in parsedBody) {
            parsedBody.modelId = cleanTargetModelID
        }
        input.request = new Request(input.request, {
            body: JSON.stringify(parsedBody),
        })
        logger?.info("Rewrote same-provider delegatedCompress.model on generate http.request", {
            sessionID: input.sessionID,
            providerID: targetProviderID,
            fromModel: input.model.id,
            toModel: cleanTargetModelID,
        })
    }
}

/**
 * Isolates side-LLM `ctx.session.generate` calls via `ctx.session.hook("generate")`
 * and strips synthetic DCP notices from all `generate` calls.
 * Matches `@opencode/plugin@2.1.4` `SessionGenerate` single-object hook signature.
 */
export function handleGenerateHook(
    input: {
        readonly sessionID: string
        system: Array<{
            type: "text"
            text: string
            metadata?: Record<string, unknown>
            providerMetadata?: ProviderMetadata
        }>
        messages: Array<any>
        tools: Record<string, any> | Array<any>
    },
    runtime: V2AdapterRuntime,
): void {
    loadPersistedIgnoredMessageIds(runtime.dcpIgnoredMessageIds, runtime)
    const cleaned = input.messages.filter((m) => !isDcpSyntheticNotice(m, runtime))
    for (const m of cleaned) {
        stripEmbeddedDcpNoticesFromMessageInPlace(m)
    }
    if (cleaned.length !== input.messages.length) {
        input.messages.splice(0, input.messages.length, ...cleaned)
    }

    const sessionTags = runtime.activeSideGenerateBySession.get(input.sessionID)
    if (!sessionTags || sessionTags.size === 0) return

    const trailingPrompt = extractTrailingUserPromptText(input.messages)
    if (typeof trailingPrompt !== "string") return

    let tag: SideGenerateTag | undefined
    for (const candidate of sessionTags) {
        if (!candidate.handled && candidate.promptText === trailingPrompt) {
            tag = candidate
            break
        }
    }
    if (!tag) return
    tag.handled = true

    if (Array.isArray(input.tools)) {
        input.tools.splice(0, input.tools.length)
    } else if (input.tools && typeof input.tools === "object") {
        for (const key of Object.keys(input.tools)) {
            delete input.tools[key]
        }
    }

    if (typeof tag.systemPrompt === "string") {
        input.system.splice(
            0,
            input.system.length,
            ...(tag.systemPrompt
                ? [{ type: "text" as const, text: tag.systemPrompt }]
                : []),
        )
    } else {
        input.system.splice(0, input.system.length)
    }

    input.messages.splice(0, input.messages.length, {
        role: "user",
        content: [{ type: "text", text: tag.promptText }],
    })
}

type V2HostSessionApi = ServerPlugin.Context["session"]
type V2HostPromptOptions = Parameters<V2HostSessionApi["prompt"]>[0]
type V2HostGenerateApi = ServerPlugin.Context["generate"]

function unwrapApiData<T = any>(res: T): any {
    return res && typeof res === "object" && "data" in res && (res as any).data !== undefined
        ? (res as any).data
        : res
}

function racePromiseWithAbortSignal<T>(
    work: Promise<T>,
    signal?: AbortSignal,
    onAbortSideEffect?: () => void,
): Promise<T> {
    if (!signal) return work
    work.catch(() => {})
    if (signal.aborted) {
        onAbortSideEffect?.()
        return Promise.reject(new Error("Aborted"))
    }
    let onAbort: (() => void) | undefined
    const abortPromise = new Promise<never>((_, reject) => {
        onAbort = () => {
            onAbortSideEffect?.()
            reject(new Error("Aborted"))
        }
        signal.addEventListener("abort", onAbort, { once: true })
    })
    return Promise.race([work, abortPromise]).finally(() => {
        if (onAbort) {
            signal.removeEventListener("abort", onAbort)
        }
    })
}

function extractInboxMessageId(
    res: { readonly messageID?: string; readonly id?: string; readonly data?: any } | null | undefined,
): string | undefined {
    const unwrapped = unwrapApiData(res)
    const id = unwrapped?.messageID ?? unwrapped?.id
    return typeof id === "string" && id ? id : undefined
}

/**
 * Creates a 1.x-compatible `client` object backed by OpenCode 2.1.4 `ctx.session`,
 * `@opencode/client/service` (`Service.discover`), and the companion TUI toast bus.
 */
export function createV2CompatClient(
    ctx: {
        location?: {
            readonly directory: string
            readonly project?: {
                readonly directory: string
            }
        }
        directory?: string
        generate?: Partial<V2HostGenerateApi>
        session: Pick<V2HostSessionApi, "get" | "context" | "synthetic" | "generate"> &
            Partial<
                Pick<
                    V2HostSessionApi,
                    | "prompt"
                    | "switchAgent"
                    | "switchModel"
                    | "create"
                    | "remove"
                    | "interrupt"
                >
            >
    },
    runtime: V2AdapterRuntime,
    options?: {
        toastQueuePath?: string
        getLatestContextMessages?: (sessionID: string) => WithParts[] | undefined
        getSessionActiveProvider?: (sessionID: string) => string | undefined
        getSessionActiveAgent?: (sessionID: string) => string | undefined
        logger?: { info: (...args: any[]) => void; warn: (...args: any[]) => void }
    },
) {
    let ephemeralSeq = 0
    const directory = ctx.location?.directory ?? ctx.directory ?? ""

    async function resolveParentSideCallMeta(parentSessionID: string): Promise<{
        agent: string
        providerID?: string
        modelID?: string
        variant?: string
    }> {
        const nonEmpty = (val: unknown): string | undefined =>
            typeof val === "string" && val.trim() ? val.trim() : undefined

        let parentInfo: any = null
        if (parentSessionID && typeof ctx.session?.get === "function") {
            try {
                const rawInfo = await ctx.session.get({ sessionID: parentSessionID })
                parentInfo =
                    rawInfo &&
                    typeof rawInfo === "object" &&
                    "data" in rawInfo &&
                    rawInfo.data &&
                    typeof rawInfo.data === "object"
                        ? rawInfo.data
                        : rawInfo
            } catch {
                parentInfo = null
            }
        }

        const infoAgent = nonEmpty(
            typeof parentInfo?.agent === "string"
                ? parentInfo.agent
                : parentInfo?.agent?.name,
        )
        const infoProviderID = nonEmpty(
            parentInfo?.model?.providerID ?? parentInfo?.providerID,
        )
        const infoModelID = nonEmpty(
            parentInfo?.model?.id ??
                parentInfo?.model?.modelID ??
                parentInfo?.modelID,
        )
        const infoVariant = nonEmpty(
            parentInfo?.model?.variant ?? parentInfo?.variant,
        )

        const cached = parentSessionID
            ? options?.getLatestContextMessages?.(parentSessionID)
            : undefined
        let cachedLastAssistantAgent: string | undefined
        let cachedProviderID: string | undefined
        let cachedModelID: string | undefined
        let cachedVariant: string | undefined
        if (Array.isArray(cached) && cached.length > 0) {
            for (let i = cached.length - 1; i >= 0; i--) {
                const info = cached[i]?.info as any
                if (!info) continue
                if (!cachedVariant) {
                    cachedVariant = nonEmpty(info.variant)
                }
                if (info.role === "assistant" && info.summary !== true) {
                    if (!cachedLastAssistantAgent) {
                        cachedLastAssistantAgent = nonEmpty(info.agent ?? info.mode)
                    }
                    if (!cachedProviderID) {
                        cachedProviderID = nonEmpty(
                            info.providerID ?? info.model?.providerID,
                        )
                    }
                    if (!cachedModelID) {
                        cachedModelID = nonEmpty(
                            info.modelID ?? info.model?.modelID ?? info.model?.id,
                        )
                    }
                }
            }
        }
        const resolvedCachedAgent =
            cachedLastAssistantAgent ??
            (Array.isArray(cached) && cached.length > 0
                ? resolveSessionAgent(cached)
                : undefined)

        let rawMessagesAgent: string | undefined
        let rawMessagesProviderID: string | undefined
        let rawMessagesModelID: string | undefined
        let rawMessagesVariant: string | undefined
        if (Array.isArray(parentInfo?.messages)) {
            for (let i = parentInfo.messages.length - 1; i >= 0; i--) {
                const m = parentInfo.messages[i]
                if (!m || typeof m !== "object") continue
                if (!rawMessagesAgent && m.type === "agent-switched") {
                    rawMessagesAgent = nonEmpty(m.agent)
                }
                if (
                    m.type === "model-switched" &&
                    m.model &&
                    typeof m.model === "object"
                ) {
                    if (!rawMessagesProviderID) {
                        rawMessagesProviderID = nonEmpty(m.model.providerID)
                    }
                    if (!rawMessagesModelID) {
                        rawMessagesModelID = nonEmpty(m.model.id ?? m.model.modelID)
                    }
                    if (!rawMessagesVariant) {
                        rawMessagesVariant = nonEmpty(m.model.variant)
                    }
                }
                if (m.role === "assistant" || m.type === "assistant") {
                    if (!rawMessagesAgent) {
                        rawMessagesAgent = nonEmpty(m.agent)
                    }
                    if (!rawMessagesProviderID) {
                        rawMessagesProviderID = nonEmpty(
                            m.model?.providerID ?? m.providerID,
                        )
                    }
                    if (!rawMessagesModelID) {
                        rawMessagesModelID = nonEmpty(
                            m.model?.id ?? m.model?.modelID ?? m.modelID,
                        )
                    }
                    if (!rawMessagesVariant) {
                        rawMessagesVariant = nonEmpty(m.model?.variant ?? m.variant)
                    }
                }
            }
        }

        const runtimeAgent = parentSessionID
            ? nonEmpty(
                  options?.getSessionActiveAgent?.(parentSessionID) ??
                      runtime.sessionActiveAgent?.get(parentSessionID),
              )
            : undefined
        const runtimeProviderID = parentSessionID
            ? nonEmpty(
                  options?.getSessionActiveProvider?.(parentSessionID) ??
                      runtime.sessionActiveProvider.get(parentSessionID),
              )
            : undefined

        return {
            agent:
                infoAgent ??
                resolvedCachedAgent ??
                runtimeAgent ??
                rawMessagesAgent ??
                "main",
            providerID:
                infoProviderID ??
                cachedProviderID ??
                rawMessagesProviderID ??
                runtimeProviderID,
            modelID: infoModelID ?? cachedModelID ?? rawMessagesModelID,
            variant: infoVariant ?? cachedVariant ?? rawMessagesVariant,
        }
    }

    return {
        session: {
            async messages({ path }: { path: { id: string } }): Promise<{ data: WithParts[] }> {
                const sessionID = path.id
                let raw: ReadonlyArray<any> | null = null
                let usedServiceFallback = false
                if (typeof ctx.session?.context === "function") {
                    try {
                        const ctxRes = await ctx.session.context({ sessionID })
                        const unwrappedCtx = unwrapApiData(ctxRes)
                        raw = Array.isArray(unwrappedCtx) ? unwrappedCtx : null
                    } catch {
                        raw = null
                    }
                }
                if ((!raw || raw.length === 0) && directory) {
                    raw = await discoverServiceSessionMessages(directory, sessionID)
                    usedServiceFallback = Boolean(raw && raw.length > 0)
                }
                if (raw && raw.length > 0) {
                    let sessionInfo: any = null
                    if (typeof ctx.session?.get === "function") {
                        try {
                            sessionInfo = unwrapApiData(
                                await ctx.session.get({ sessionID }),
                            )
                        } catch {
                            sessionInfo = null
                        }
                    }
                    if (!sessionInfo && usedServiceFallback && directory) {
                        sessionInfo = await discoverServiceSessionInfo(directory, sessionID)
                    }
                    const nonEmptyString = (value: unknown): string | undefined =>
                        typeof value === "string" && value.trim() ? value.trim() : undefined
                    const agent = nonEmptyString(sessionInfo?.agent)
                    const providerID = nonEmptyString(
                            sessionInfo?.model?.providerID ?? sessionInfo?.providerID,
                        )
                    const modelID = nonEmptyString(
                            sessionInfo?.model?.id ??
                                sessionInfo?.model?.modelID ??
                                sessionInfo?.modelID,
                        )
                    const variant = nonEmptyString(
                            sessionInfo?.model?.variant ?? sessionInfo?.variant,
                        )
                    const converted = convertV2MessagesToWithParts(sessionID, raw, runtime, {
                        ...(agent ? { agent } : {}),
                        ...(providerID ? { providerID } : {}),
                        ...(modelID ? { modelID } : {}),
                        ...(variant ? { variant } : {}),
                        directory,
                    })
                    const cached = options?.getLatestContextMessages?.(sessionID)
                    if (cached) {
                        const cachedById = new Map(
                            cached
                                .filter((message) => message.info?.role === "user")
                                .map((message) => [message.info.id, message]),
                        )
                        for (const message of converted) {
                            if (message.info?.role !== "user") continue
                            const cachedMessage = cachedById.get(message.info.id)
                            if (!cachedMessage) continue
                            for (const part of message.parts as any[]) {
                                if (
                                    part?.type !== "text" ||
                                    typeof part.text !== "string" ||
                                    isPeerMessageEnvelopePart(part as any) ||
                                    !/^\[(?:Peer message · pair |Dedicated pair )[^\n]*\]$/.test(
                                        part.text.trim(),
                                    )
                                )
                                    continue
                                const cachedPart = (cachedMessage.parts as any[]).find(
                                    (candidate: any) =>
                                        candidate?.id === part.id &&
                                        isPeerMessageEnvelopePart(candidate),
                                )
                                const cachedText = cachedPart?.text
                                if (typeof cachedText === "string") part.text = cachedText
                            }
                        }
                    }
                    return { data: converted }
                }
                const cached = options?.getLatestContextMessages?.(sessionID)
                return { data: cached ? structuredClone(cached) : [] }
            },

            async get({ path }: { path: { id: string } }): Promise<{ data: any }> {
                const sessionID = path.id
                let info: any = null
                if (typeof ctx.session?.get === "function") {
                    try {
                        info = unwrapApiData(await ctx.session.get({ sessionID }))
                    } catch {
                        info = null
                    }
                }
                if (!info && directory) {
                    info = await discoverServiceSessionInfo(directory, sessionID)
                }
                if (info && typeof info === "object") {
                    const rawPermission = Array.isArray(info.permission)
                        ? info.permission
                        : Array.isArray((info as any).permissions)
                          ? (info as any).permissions
                          : []
                    const normalizedPermission = normalizeToPermissionConfig(rawPermission)
                    return {
                        data: {
                            id: info.id ?? sessionID,
                            parentID: info.parentID ?? null,
                            ...info,
                            permission: Array.isArray(normalizedPermission)
                                ? normalizedPermission
                                : [],
                        },
                    }
                }
                return {
                    data: {
                        id: sessionID,
                        parentID: null,
                        permission: [],
                    },
                }
            },

            async create({
                body,
            }: {
                body?: { parentID?: string; title?: string }
            }): Promise<{ data: { id: string } }> {
                ephemeralSeq += 1
                const tempId = `dcp_ephemeral_${Date.now()}_${ephemeralSeq}`
                const parentSessionID =
                    body?.parentID ?? runtime.activeCommandSessionID ?? "default"
                runtime.ephemeralSessions.set(tempId, {
                    parentSessionID,
                    title: body?.title,
                })
                return { data: { id: tempId } }
            },

            async delete({ path }: { path: { id: string } }): Promise<{ data: boolean }> {
                runtime.ephemeralSessions.delete(path.id)
                return { data: true }
            },

            async prompt({
                path,
                body,
                signal,
            }: {
                path: { id: string }
                signal?: AbortSignal
                body: {
                    noReply?: boolean
                    agent?: string
                    model?: { providerID: string; modelID: string }
                    variant?: string
                    system?: string
                    tools?: Record<string, boolean>
                    parts?: Array<{ type: string; text?: string; ignored?: boolean }>
                    files?: V2HostPromptOptions["files"]
                    agents?: V2HostPromptOptions["agents"]
                    skills?: V2HostPromptOptions["skills"]
                    delivery?: "steer" | "queue"
                }
            }): Promise<{ data: any }> {
                const targetId = path.id
                const ephemeral = runtime.ephemeralSessions.get(targetId)

                if (ephemeral) {
                    const parentSessionID = ephemeral.parentSessionID
                    const promptText = (body.parts ?? [])
                        .filter((p) => p?.type === "text" && typeof p.text === "string")
                        .map((p) => p.text!)
                        .join("\n")
                    const fullPrompt =
                        typeof body.system === "string" && body.system.trim().length > 0
                            ? `${body.system}\n\n${promptText}`
                            : promptText

                    let modelRef:
                        | { providerID: string; id: string; variant?: string }
                        | undefined
                    if (body.model?.providerID && body.model?.modelID) {
                        const rawModelId = body.model.modelID.trim()
                        const hashIdx = rawModelId.indexOf("#")
                        const cleanId =
                            hashIdx > 0 ? rawModelId.slice(0, hashIdx) : rawModelId
                        const inlineVariant =
                            hashIdx > 0 && hashIdx < rawModelId.length - 1
                                ? rawModelId.slice(hashIdx + 1)
                                : undefined
                        const variant = body.variant ?? inlineVariant
                        if (cleanId) {
                            modelRef = {
                                providerID: body.model.providerID,
                                id: cleanId,
                                ...(variant ? { variant } : {}),
                            }
                        }
                    }

                    const extractGeneratedText = (genRes: any): string => {
                        const unwrapped = unwrapApiData(genRes)
                        return typeof unwrapped?.text === "string"
                            ? unwrapped.text
                            : typeof genRes?.text === "string"
                              ? genRes.text
                              : ""
                    }

                    const recordSideCall = async (
                        sentAt: number,
                        completedAt: number,
                        usageSource: unknown,
                        text: string,
                    ): Promise<void> => {
                        if (signal?.aborted) return
                        const usage = extractSideCallUsage(usageSource, fullPrompt, text)
                        const parentMeta = await resolveParentSideCallMeta(parentSessionID)
                        appendSideCallLedger({
                            at: sentAt,
                            completedAt,
                            sessionID: parentSessionID,
                            agent: parentMeta.agent,
                            title: ephemeral.title,
                            providerID:
                                modelRef?.providerID ?? parentMeta.providerID ?? "unknown",
                            modelID: modelRef?.id ?? parentMeta.modelID ?? "unknown",
                            variant: modelRef
                                ? modelRef.variant
                                : (body.variant ?? parentMeta.variant),
                            inputTokens: usage.inputTokens,
                            outputTokens: usage.outputTokens,
                            reasoningTokens: usage.reasoningTokens,
                            cacheRead: usage.cacheRead,
                            cacheWrite: usage.cacheWrite,
                            cost: usage.cost,
                            estimated: usage.estimated,
                        })
                    }

                    if (
                        typeof ctx.session?.create === "function" &&
                        typeof ctx.session?.remove === "function" &&
                        typeof ctx.session?.generate === "function"
                    ) {
                        if (signal?.aborted) throw new Error("Aborted")
                        const createTitle =
                            ephemeral.title ?? "DCP Side Call (ephemeral)"
                        const baseCreateOpts = {
                            title: createTitle,
                            ...(modelRef ? { model: modelRef as any } : {}),
                        }
                        let scratchSession: any = null
                        let createErr: unknown
                        if (parentSessionID) {
                            try {
                                scratchSession = await racePromiseWithAbortSignal(
                                    Promise.resolve(
                                        (ctx.session.create as any)({
                                            parentID: parentSessionID,
                                            ...baseCreateOpts,
                                        }),
                                    ),
                                    signal,
                                )
                            } catch (firstCreateErr) {
                                if (signal?.aborted) throw firstCreateErr
                                try {
                                    scratchSession = await racePromiseWithAbortSignal(
                                        Promise.resolve(
                                            (ctx.session.create as any)(baseCreateOpts),
                                        ),
                                        signal,
                                    )
                                } catch (retryErr) {
                                    if (signal?.aborted) throw retryErr
                                    createErr = retryErr
                                }
                            }
                        } else {
                            try {
                                scratchSession = await racePromiseWithAbortSignal(
                                    Promise.resolve(
                                        (ctx.session.create as any)(baseCreateOpts),
                                    ),
                                    signal,
                                )
                            } catch (err) {
                                if (signal?.aborted) throw err
                                createErr = err
                            }
                        }

                        if (createErr && typeof ctx.generate?.text !== "function") {
                            throw createErr
                        }

                        const rawScratchId =
                            scratchSession?.data?.id ?? scratchSession?.id
                        const scratchId =
                            typeof rawScratchId === "string" && rawScratchId.trim()
                                ? rawScratchId.trim()
                                : undefined

                        if (scratchId) {
                            const tag: SideGenerateTag = {
                                sessionID: scratchId,
                                promptText,
                                systemPrompt: body.system,
                                requestedModel: body.model,
                                skipHttpModelRewrite: true,
                                createdAt: Date.now(),
                                handled: false,
                                httpHandled: false,
                            }
                            let scratchTags =
                                runtime.activeSideGenerateBySession.get(scratchId)
                            if (!scratchTags) {
                                scratchTags = new Set<SideGenerateTag>()
                                runtime.activeSideGenerateBySession.set(
                                    scratchId,
                                    scratchTags,
                                )
                            }
                            scratchTags.add(tag)
                            const removeScratchTag = () => {
                                const currentTags =
                                    runtime.activeSideGenerateBySession.get(scratchId)
                                if (currentTags) {
                                    currentTags.delete(tag)
                                    if (currentTags.size === 0) {
                                        runtime.activeSideGenerateBySession.delete(
                                            scratchId,
                                        )
                                    }
                                }
                            }
                            let scratchRemovePromise: Promise<void> | undefined
                            const removeScratchOnce = (): Promise<void> => {
                                if (!scratchRemovePromise) {
                                    scratchRemovePromise = (async () => {
                                        try {
                                            await (ctx.session.remove as any)({
                                                sessionID: scratchId,
                                            })
                                        } catch {
                                            // Best-effort scratch session cleanup
                                        }
                                    })()
                                }
                                return scratchRemovePromise
                            }
                            const fireAbortScratchCleanup = () => {
                                removeScratchTag()
                                if (typeof ctx.session?.interrupt === "function") {
                                    try {
                                        void Promise.resolve(
                                            (ctx.session.interrupt as any)({
                                                sessionID: scratchId,
                                            }),
                                        ).catch(() => {})
                                    } catch {
                                        // Ignore synchronous interrupt errors
                                    }
                                }
                                void removeScratchOnce()
                            }

                            let genRes: any
                            let scratchUsageSource: any
                            const sentAt = Date.now()
                            let completedAt = sentAt
                            try {
                                genRes = await racePromiseWithAbortSignal(
                                    Promise.resolve(
                                        (ctx.session.generate as any)(
                                            {
                                                sessionID: scratchId,
                                                prompt: promptText,
                                            },
                                            signal ? { signal } : undefined,
                                        ),
                                    ),
                                    signal,
                                    fireAbortScratchCleanup,
                                )
                                completedAt = Date.now()
                                scratchUsageSource = genRes

                                if (
                                    !signal?.aborted &&
                                    typeof ctx.session?.get === "function"
                                ) {
                                    try {
                                        const rawScratchInfo =
                                            await racePromiseWithAbortSignal(
                                                Promise.resolve(
                                                    ctx.session.get({
                                                        sessionID: scratchId,
                                                    }),
                                                ),
                                                signal,
                                                fireAbortScratchCleanup,
                                            )
                                        const scratchInfo = unwrapApiData(rawScratchInfo)
                                        if (
                                            scratchInfo &&
                                            typeof scratchInfo === "object"
                                        ) {
                                            const genData = unwrapApiData(genRes)
                                            const genHasTokens = Boolean(
                                                genData &&
                                                    typeof genData === "object" &&
                                                    (genData.tokens || genData.usage),
                                            )
                                            const st = scratchInfo.tokens
                                            const scratchTokenSum =
                                                st && typeof st === "object"
                                                    ? (Number(st.input) || 0) +
                                                      (Number(st.output) || 0) +
                                                      (Number(st.reasoning) || 0) +
                                                      (Number(st.cache?.read) || 0) +
                                                      (Number(st.cache?.write) || 0)
                                                    : 0
                                            if (
                                                !genHasTokens &&
                                                st &&
                                                typeof st === "object" &&
                                                scratchTokenSum > 0
                                            ) {
                                                scratchUsageSource = {
                                                    ...(genData &&
                                                    typeof genData === "object"
                                                        ? genData
                                                        : {}),
                                                    tokens: st,
                                                    ...(scratchInfo.cost !== undefined
                                                        ? { cost: scratchInfo.cost }
                                                        : {}),
                                                }
                                            } else if (
                                                genHasTokens &&
                                                genData?.cost === undefined &&
                                                scratchInfo.cost !== undefined
                                            ) {
                                                scratchUsageSource = {
                                                    ...genData,
                                                    cost: scratchInfo.cost,
                                                }
                                            }
                                        }
                                    } catch (getErr) {
                                        if (signal?.aborted) throw getErr
                                        // Fall back to genRes / token estimation if scratch lookup fails
                                    }
                                }
                            } finally {
                                removeScratchTag()
                                if (signal?.aborted) {
                                    void removeScratchOnce()
                                } else {
                                    await removeScratchOnce()
                                }
                            }
                            if (signal?.aborted) throw new Error("Aborted")
                            const text = extractGeneratedText(genRes)
                            await recordSideCall(
                                sentAt,
                                completedAt,
                                scratchUsageSource,
                                text,
                            )
                            return {
                                data: {
                                    parts: [{ type: "text", text }],
                                },
                            }
                        }
                    }

                    if (typeof ctx.generate?.text === "function") {
                        if (signal?.aborted) throw new Error("Aborted")
                        const sentAt = Date.now()
                        const genRes = await racePromiseWithAbortSignal(
                            Promise.resolve(
                                (ctx.generate.text as any)(
                                    {
                                        prompt: fullPrompt,
                                        ...(modelRef ? { model: modelRef as any } : {}),
                                    },
                                    signal ? { signal } : undefined,
                                ),
                            ),
                            signal,
                        )
                        const completedAt = Date.now()
                        if (signal?.aborted) throw new Error("Aborted")
                        const text = extractGeneratedText(genRes)
                        await recordSideCall(sentAt, completedAt, genRes, text)
                        return {
                            data: {
                                parts: [{ type: "text", text }],
                            },
                        }
                    }

                    const activeProvider =
                        options?.getSessionActiveProvider?.(parentSessionID) ??
                        runtime.sessionActiveProvider.get(parentSessionID) ??
                        "github-copilot"

                    if (
                        body.model?.providerID &&
                        body.model.providerID !== activeProvider
                    ) {
                        runtime.crossProviderSkips.push({
                            sessionID: parentSessionID,
                            requestedProviderID: body.model.providerID,
                            requestedModelID: body.model.modelID,
                            activeProviderID: activeProvider,
                            timestamp: Date.now(),
                        })
                        throw new Error(
                            `Cross-provider delegatedCompress.model (${body.model.providerID}/${body.model.modelID}) is not supported in v2 without host provider credentials (active provider: ${activeProvider})`,
                        )
                    }

                    const tag: SideGenerateTag = {
                        sessionID: parentSessionID,
                        promptText,
                        systemPrompt: body.system,
                        requestedModel: body.model,
                        createdAt: Date.now(),
                        handled: false,
                        httpHandled: false,
                    }
                    let sessionTags = runtime.activeSideGenerateBySession.get(parentSessionID)
                    if (!sessionTags) {
                        sessionTags = new Set<SideGenerateTag>()
                        runtime.activeSideGenerateBySession.set(parentSessionID, sessionTags)
                    }
                    sessionTags.add(tag)
                    const removeTag = () => {
                        const currentTags = runtime.activeSideGenerateBySession.get(parentSessionID)
                        if (currentTags) {
                            currentTags.delete(tag)
                            if (currentTags.size === 0) {
                                runtime.activeSideGenerateBySession.delete(parentSessionID)
                            }
                        }
                    }
                    try {
                        if (signal?.aborted) throw new Error("Aborted")
                        const sentAt = Date.now()
                        const genRes = await (ctx.session.generate as any)(
                            { sessionID: parentSessionID, prompt: promptText },
                            signal ? { signal } : undefined,
                        )
                        const completedAt = Date.now()
                        if (signal?.aborted) throw new Error("Aborted")
                        const text = extractGeneratedText(genRes)
                        await recordSideCall(sentAt, completedAt, genRes, text)
                        return {
                            data: {
                                parts: [{ type: "text", text }],
                            },
                        }
                    } finally {
                        removeTag()
                    }
                }

                const parts = Array.isArray(body.parts) ? body.parts : []
                const isIgnoredNotice =
                    body.noReply === true ||
                    (parts.length > 0 && parts.every((p) => p.ignored === true))

                const textContent = parts
                    .filter((p) => p?.type === "text" && typeof p.text === "string")
                    .map((p) => p.text!)
                    .join("\n")

                if (isIgnoredNotice) {
                    const syntheticId = nextSyntheticId("msg_dcp_notice")
                    const cleanDescription = textContent.replaceAll(DCP_SYNTHETIC_MARKER, "")
                    const markedText = textContent.includes(DCP_SYNTHETIC_MARKER)
                        ? textContent
                        : `${DCP_SYNTHETIC_MARKER}\n${textContent}`
                    runtime.dcpIgnoredMessageIds.add(syntheticId)
                    if (textContent) {
                        runtime.dcpIgnoredTexts.add(textContent)
                        runtime.dcpIgnoredTexts.add(markedText)
                    }
                    const res = await ctx.session.synthetic({
                        id: syntheticId,
                        sessionID: targetId,
                        description: cleanDescription,
                        text: markedText,
                        metadata: {
                            dcpIgnored: true,
                            ...(body.agent ? { agent: body.agent } : {}),
                            ...(body.model ? { model: body.model } : {}),
                            ...(body.variant ? { variant: body.variant } : {}),
                        },
                        resume: false,
                    })
                    const syntheticMsgId = extractInboxMessageId(res)
                    if (syntheticMsgId) {
                        runtime.dcpIgnoredMessageIds.add(syntheticMsgId)
                    }
                    persistIgnoredMessageIds(runtime.dcpIgnoredMessageIds, runtime)
                    return { data: { id: syntheticMsgId ?? syntheticId } }
                }

                if (body.agent && typeof ctx.session.switchAgent === "function") {
                    let currentAgent: string | undefined
                    try {
                        const currentSession = await ctx.session.get({
                            sessionID: targetId,
                        })
                        currentAgent = currentSession?.agent
                    } catch {
                        // Ignore session lookup errors before switching agent
                    }
                    if (currentAgent !== body.agent) {
                        await ctx.session.switchAgent({
                            sessionID: targetId,
                            agent: body.agent,
                        })
                    }
                }

                if (body.model && typeof ctx.session.switchModel === "function") {
                    await ctx.session.switchModel({
                        sessionID: targetId,
                        model: {
                            providerID: body.model.providerID,
                            id: body.model.modelID,
                            ...(body.variant ? { variant: body.variant } : {}),
                        },
                    })
                }

                if (typeof ctx.session.prompt === "function") {
                    const res = await ctx.session.prompt({
                        sessionID: targetId,
                        text: textContent,
                        ...(body.files !== undefined ? { files: body.files } : {}),
                        ...(body.agents !== undefined ? { agents: body.agents } : {}),
                        ...(body.skills !== undefined ? { skills: body.skills } : {}),
                        ...(body.delivery !== undefined ? { delivery: body.delivery } : {}),
                    })
                    return { data: { id: extractInboxMessageId(res) } }
                }

                const res = await ctx.session.synthetic({
                    sessionID: targetId,
                    text: textContent,
                    resume: true,
                    delivery: body.delivery,
                })
                return { data: { id: extractInboxMessageId(res) } }
            },
        },

        tui: {
            async showToast({
                body,
            }: {
                body: {
                    title?: string
                    message: string
                    variant?: "info" | "success" | "warning" | "error"
                    duration?: number
                }
            }): Promise<boolean> {
                emitDcpToast(
                    {
                        title: body.title,
                        message: body.message,
                        variant: body.variant ?? "info",
                        duration: body.duration ?? 5000,
                    },
                    { queuePath: options?.toastQueuePath },
                )
                return true
            },
        },
    }
}

export function extractToolResultText(result: unknown): string {
    if (typeof result === "string") return result
    if (result && typeof result === "object") {
        const res = result as Record<string, unknown>
        if (typeof res.output === "string") return res.output
        if (Array.isArray(res.content)) {
            const parts: string[] = []
            for (const item of res.content) {
                if (item && typeof item === "object" && (item as Record<string, unknown>).type === "text") {
                    const t = (item as Record<string, unknown>).text
                    if (typeof t === "string") parts.push(t)
                }
            }
            if (parts.length > 0) return parts.join("\n")
        }
        if (typeof res.text === "string") return res.text
    }
    return ""
}

export function applyModifiedToolResultText(result: unknown, newText: string): void {
    if (!result || typeof result !== "object") return
    const res = result as Record<string, unknown>
    if (typeof res.output === "string" || "output" in res) {
        res.output = newText
    }
    if (Array.isArray(res.content)) {
        const textItems = res.content.filter(
            (c): c is Record<string, unknown> =>
                c !== null && typeof c === "object" && (c as Record<string, unknown>).type === "text",
        )
        if (textItems.length > 0) {
            textItems[textItems.length - 1].text = newText
            for (let i = 0; i < textItems.length - 1; i++) {
                textItems[i].text = ""
            }
        } else {
            res.content.push({ type: "text", text: newText })
        }
    } else if (!("output" in res)) {
        res.output = newText
    }
}
