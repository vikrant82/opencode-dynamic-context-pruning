import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { countTokens } from "../token-utils"

export const SIDE_CALL_LEDGER_FILE = "side-calls-v1.jsonl"
export const SIDE_CALL_LEDGER_MAX_BYTES = 5 * 1024 * 1024

export type SideCallPurpose = "topics" | "compress" | "side"

/**
 * Sanitized single-line JSONL record persisted for completed DCP side-LLM calls.
 * Never contains prompt, transcript, or summary text.
 */
export interface SideCallLedgerEntry {
    v: 1
    id: string
    at: number
    completedAt: number
    latencyMs: number
    sessionID: string
    agent: string
    purpose: SideCallPurpose
    label: string
    providerID: string
    modelID: string
    variant?: string
    inputTokens: number
    outputTokens: number
    reasoningTokens: number
    cacheRead: number
    cacheWrite: number
    cost?: number
    estimated: boolean
}

export interface SideCallLedgerInput {
    at: number
    completedAt?: number
    sessionID: string
    agent?: string
    title?: string
    providerID?: string
    modelID?: string
    variant?: string
    inputTokens: number
    outputTokens: number
    reasoningTokens?: number
    cacheRead?: number
    cacheWrite?: number
    cost?: number
    estimated: boolean
}

export interface ExtractedSideCallUsage {
    inputTokens: number
    outputTokens: number
    reasoningTokens: number
    cacheRead: number
    cacheWrite: number
    cost?: number
    estimated: boolean
}

let sideCallSeq = 0

/**
 * Resolves `<XDG_DATA_HOME || ~/.local/share>/opencode/storage/plugin/dcp` dynamically
 * at call time so runtime or per-test `XDG_DATA_HOME` overrides are always honored.
 * Pure calculation; never throws on valid OS environments.
 */
export function resolveSideCallLedgerDir(): string {
    const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
    return path.join(dataHome, "opencode", "storage", "plugin", "dcp")
}

/**
 * Resolves the active `side-calls-v1.jsonl` file path inside `dir`
 * (defaults to {@link resolveSideCallLedgerDir}).
 */
export function resolveSideCallLedgerPath(dir = resolveSideCallLedgerDir()): string {
    return path.join(dir, SIDE_CALL_LEDGER_FILE)
}

/**
 * Maps an ephemeral side-session title to a bounded telemetry purpose category.
 */
export function classifySideCallPurpose(title?: string): SideCallPurpose {
    const raw = title ?? ""
    if (/topic/i.test(raw)) return "topics"
    if (/compress/i.test(raw)) return "compress"
    return "side"
}

/**
 * Produces a short single-line label from an ephemeral session title with any
 * trailing `(ephemeral)` marker removed. Falls back to `"DCP Side Call"`.
 */
export function sanitizeSideCallLabel(title?: string): string {
    if (typeof title !== "string") return "DCP Side Call"
    const cleaned = title
        .replace(/[\r\n\t]+/g, " ")
        .trim()
        .replace(/\s*\(ephemeral\)\s*$/i, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120)
    return cleaned || "DCP Side Call"
}

/**
 * Strips any leading `<providerID>/` prefix and `#<variant>` suffix from a model ID,
 * returning a bare model identifier (or `"unknown"` when empty).
 */
export function normalizeBareModelId(modelID?: string, providerID?: string): string {
    if (typeof modelID !== "string") return "unknown"
    let cleaned = modelID.trim()
    if (!cleaned) return "unknown"
    const trimmedProvider = typeof providerID === "string" ? providerID.trim() : ""
    if (
        trimmedProvider &&
        trimmedProvider !== "unknown" &&
        cleaned.startsWith(`${trimmedProvider}/`)
    ) {
        cleaned = cleaned.slice(trimmedProvider.length + 1).trim()
    }
    const hashIdx = cleaned.indexOf("#")
    if (hashIdx > 0) {
        cleaned = cleaned.slice(0, hashIdx).trim()
    }
    return cleaned || "unknown"
}

function toOptionalNonNegativeInt(value: unknown): number | undefined {
    if (typeof value !== "number" || !Number.isFinite(value)) return undefined
    return Math.max(0, Math.round(value))
}

function toNonNegativeInt(value: unknown): number {
    return toOptionalNonNegativeInt(value) ?? 0
}

/**
 * Extracts provider token/cache/cost telemetry from an OpenCode `session.generate`
 * or `generate.text` response, falling back to `countTokens` estimates (`estimated: true`)
 * when real provider usage is absent (e.g., stateless generate or unit-test mocks).
 * Safe on arbitrary/malformed response values; never throws.
 */
export function extractSideCallUsage(
    genRes: unknown,
    fallbackInputText: string,
    fallbackOutputText: string,
): ExtractedSideCallUsage {
    const root =
        genRes && typeof genRes === "object" ? (genRes as Record<string, unknown>) : undefined
    const dataObj =
        root?.data && typeof root.data === "object"
            ? (root.data as Record<string, unknown>)
            : undefined

    const rawTokens =
        (root?.tokens && typeof root.tokens === "object" ? root.tokens : undefined) ??
        (dataObj?.tokens && typeof dataObj.tokens === "object" ? dataObj.tokens : undefined) ??
        (root?.usage && typeof root.usage === "object" ? root.usage : undefined) ??
        (dataObj?.usage && typeof dataObj.usage === "object" ? dataObj.usage : undefined)

    const rawCost = root?.cost ?? dataObj?.cost
    const validCost =
        typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost >= 0
            ? rawCost
            : undefined

    if (rawTokens && typeof rawTokens === "object") {
        const t = rawTokens as Record<string, unknown>
        const cacheObj =
            t.cache && typeof t.cache === "object"
                ? (t.cache as Record<string, unknown>)
                : undefined

        const inTok = toOptionalNonNegativeInt(t.input ?? t.inputTokens ?? t.promptTokens)
        const outTok = toOptionalNonNegativeInt(t.output ?? t.outputTokens ?? t.completionTokens)
        const reasTok = toOptionalNonNegativeInt(t.reasoning ?? t.reasoningTokens)
        const cRead = toOptionalNonNegativeInt(
            cacheObj?.read ?? t.cacheRead ?? t.cacheReadTokens ?? t.cachedInputTokens,
        )
        const cWrite = toOptionalNonNegativeInt(
            cacheObj?.write ?? t.cacheWrite ?? t.cacheWriteTokens,
        )

        if (
            inTok !== undefined ||
            outTok !== undefined ||
            reasTok !== undefined ||
            cRead !== undefined ||
            cWrite !== undefined
        ) {
            return {
                inputTokens: inTok ?? 0,
                outputTokens: outTok ?? 0,
                reasoningTokens: reasTok ?? 0,
                cacheRead: cRead ?? 0,
                cacheWrite: cWrite ?? 0,
                ...(validCost !== undefined ? { cost: validCost } : {}),
                estimated: false,
            }
        }
    }

    return {
        inputTokens: toNonNegativeInt(countTokens(fallbackInputText)),
        outputTokens: toNonNegativeInt(countTokens(fallbackOutputText)),
        reasoningTokens: 0,
        cacheRead: 0,
        cacheWrite: 0,
        ...(validCost !== undefined ? { cost: validCost } : {}),
        estimated: true,
    }
}

/**
 * Appends a sanitized side-LLM call telemetry record to `side-calls-v1.jsonl` with
 * 5 MiB `.1` rotation (`0o700` directory, `0o600` file). Skips zero-token calls,
 * synchronous per write in a single Node.js thread, and never throws on I/O errors.
 */
export function appendSideCallLedger(
    input: SideCallLedgerInput,
    dir = resolveSideCallLedgerDir(),
): SideCallLedgerEntry | null {
    const sessionID = typeof input.sessionID === "string" ? input.sessionID.trim() : ""
    if (!sessionID) return null

    const inputTokens = toNonNegativeInt(input.inputTokens)
    const outputTokens = toNonNegativeInt(input.outputTokens)
    const reasoningTokens = toNonNegativeInt(input.reasoningTokens)
    const cacheRead = toNonNegativeInt(input.cacheRead)
    const cacheWrite = toNonNegativeInt(input.cacheWrite)

    if (inputTokens + outputTokens + reasoningTokens + cacheRead + cacheWrite <= 0) {
        return null
    }

    const now = Date.now()
    const at = Math.trunc(
        typeof input.at === "number" && Number.isFinite(input.at) ? input.at : now,
    )
    const rawCompletedAt =
        typeof input.completedAt === "number" && Number.isFinite(input.completedAt)
            ? Math.trunc(input.completedAt)
            : Math.trunc(now)
    const completedAt = Math.max(at, rawCompletedAt)
    const latencyMs = completedAt - at

    sideCallSeq += 1
    const id = `dcp_side_${completedAt}_${sideCallSeq}`

    const agent =
        typeof input.agent === "string" && input.agent.trim() ? input.agent.trim() : "main"
    const purpose = classifySideCallPurpose(input.title)
    const label = sanitizeSideCallLabel(input.title)
    const providerID =
        typeof input.providerID === "string" && input.providerID.trim()
            ? input.providerID.trim()
            : "unknown"
    const modelID = normalizeBareModelId(input.modelID, providerID)
    const variant =
        typeof input.variant === "string" && input.variant.trim()
            ? input.variant.trim()
            : undefined
    const validCost =
        typeof input.cost === "number" && Number.isFinite(input.cost) && input.cost >= 0
            ? input.cost
            : undefined

    const entry: SideCallLedgerEntry = {
        v: 1,
        id,
        at,
        completedAt,
        latencyMs,
        sessionID,
        agent,
        purpose,
        label,
        providerID,
        modelID,
        ...(variant !== undefined ? { variant } : {}),
        inputTokens,
        outputTokens,
        reasoningTokens,
        cacheRead,
        cacheWrite,
        ...(validCost !== undefined ? { cost: validCost } : {}),
        estimated: Boolean(input.estimated),
    }

    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        try {
            chmodSync(dir, 0o700)
        } catch {}
        const file = path.join(dir, SIDE_CALL_LEDGER_FILE)
        const line = `${JSON.stringify(entry)}\n`
        try {
            if (
                statSync(file).size + Buffer.byteLength(line, "utf8") >
                SIDE_CALL_LEDGER_MAX_BYTES
            ) {
                renameSync(file, path.join(dir, `${SIDE_CALL_LEDGER_FILE}.1`))
            }
        } catch {}
        appendFileSync(file, line, { encoding: "utf8", mode: 0o600 })
        try {
            chmodSync(file, 0o600)
        } catch {}
    } catch {}

    return entry
}
