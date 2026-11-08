import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { z } from "zod"

export const DcpToastPayloadSchema = z.object({
    id: z.string(),
    sessionID: z.string().optional(),
    title: z.string().optional(),
    message: z.string(),
    variant: z.enum(["info", "success", "warning", "error"]).optional(),
    duration: z.number().optional(),
    timestamp: z.number(),
})

export type DcpToastPayload = z.infer<typeof DcpToastPayloadSchema>

/**
 * Official OpenCode 2.1.4 portable plugin RPC definition for server -> TUI toast events.
 * Server registers via `ctx.rpc.register(DcpToastRpc, {})` and emits `"toast"` (`rpc.opencode-dcp.toast`).
 * TUI subscribes via `ctx.client.rpc(DcpToastRpc).events.on("toast", ...)` or `ctx.data.listen(...)`.
 */
export const DcpToastRpc = {
    id: "opencode-dcp",
    methods: {},
    events: {
        toast: {
            schema: DcpToastPayloadSchema,
        },
    },
} as const

type ToastListener = (toast: DcpToastPayload) => void
type ToastRpcEmitter = (toast: DcpToastPayload) => Promise<void> | void

const MAX_QUEUE_ENTRIES = 50
const MAX_QUEUE_BYTES = 32 * 1024

const listeners = new Set<ToastListener>()
let activeRpcEmitter: ToastRpcEmitter | null = null
let toastSeq = 0

export function setDcpToastRpcEmitter(emitter: ToastRpcEmitter | null): () => void {
    activeRpcEmitter = emitter
    return () => {
        if (activeRpcEmitter === emitter) {
            activeRpcEmitter = null
        }
    }
}

export function getToastQueuePath(customPath?: string): string {
    if (customPath) {
        const parent = dirname(customPath)
        if (!existsSync(parent)) {
            mkdirSync(parent, { recursive: true, mode: 0o700 })
        }
        return customPath
    }
    const envDir = process.env.XDG_STATE_HOME || process.env.XDG_DATA_HOME
    const baseDir = envDir ? join(envDir, "opencode") : join(homedir(), ".local", "state", "opencode")
    const dir = join(baseDir, "plugin", "dcp")
    if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
    }
    return join(dir, "toasts.json")
}

export function subscribeDcpToasts(listener: ToastListener): () => void {
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

export function emitDcpToast(
    input: {
        sessionID?: string
        title?: string
        message: string
        variant?: "info" | "success" | "warning" | "error"
        duration?: number
    },
    options?: { queuePath?: string; persist?: boolean },
): DcpToastPayload {
    toastSeq += 1
    const payload: DcpToastPayload = {
        id: `dcp_toast_${Date.now()}_${toastSeq}`,
        sessionID: input.sessionID,
        title: input.title,
        message: input.message,
        variant: input.variant ?? "info",
        duration: input.duration ?? 5000,
        timestamp: Date.now(),
    }

    // 1. Official 2.1.4 server -> TUI RPC event stream (`rpc.opencode-dcp.toast`)
    if (activeRpcEmitter) {
        try {
            Promise.resolve(activeRpcEmitter(payload)).catch(() => {})
        } catch {
            // Never disrupt server execution on RPC emission failure
        }
    }

    // 2. In-process pub/sub listeners
    for (const listener of listeners) {
        try {
            listener(payload)
        } catch {
            // Ignore listener errors so server execution is never disrupted
        }
    }

    // 3. Opt-in bounded 0600 file queue fallback (only when persist === true or queuePath is specified)
    const shouldPersist =
        options?.persist === true || (options?.persist !== false && Boolean(options?.queuePath))
    if (shouldPersist) {
        try {
            const filePath = getToastQueuePath(options?.queuePath)
            let queue: DcpToastPayload[] = []
            if (existsSync(filePath)) {
                const raw = readFileSync(filePath, "utf-8")
                if (raw.length <= MAX_QUEUE_BYTES * 2) {
                    const parsed = JSON.parse(raw)
                    if (Array.isArray(parsed)) {
                        queue = parsed
                    }
                }
            }
            const cutoff = Date.now() - 60_000
            queue = queue.filter(
                (item) => item && typeof item.timestamp === "number" && item.timestamp >= cutoff,
            )
            queue.push(payload)
            if (queue.length > MAX_QUEUE_ENTRIES) {
                queue = queue.slice(queue.length - MAX_QUEUE_ENTRIES)
            }
            let serialized = JSON.stringify(queue)
            while (Buffer.byteLength(serialized, "utf-8") > MAX_QUEUE_BYTES && queue.length > 1) {
                queue.shift()
                serialized = JSON.stringify(queue)
            }
            writeFileSync(filePath, serialized, { encoding: "utf-8", mode: 0o600 })
            chmodSync(filePath, 0o600)
        } catch {
            // Ignore filesystem errors in constrained environments
        }
    }

    return payload
}

export function consumePersistedDcpToasts(
    seenIds: Set<string>,
    options?: { queuePath?: string; maxAgeMs?: number },
): DcpToastPayload[] {
    try {
        const filePath = getToastQueuePath(options?.queuePath)
        if (!existsSync(filePath)) return []
        const raw = readFileSync(filePath, "utf-8")
        const parsed = JSON.parse(raw)
        if (!Array.isArray(parsed)) return []
        const cutoff = Date.now() - (options?.maxAgeMs ?? 30_000)
        const fresh: DcpToastPayload[] = []
        for (const item of parsed) {
            if (
                item &&
                typeof item.id === "string" &&
                typeof item.message === "string" &&
                typeof item.timestamp === "number" &&
                item.timestamp >= cutoff &&
                !seenIds.has(item.id)
            ) {
                seenIds.add(item.id)
                fresh.push(item)
            }
        }
        return fresh
    } catch {
        return []
    }
}

export function clearPersistedDcpToasts(options?: { queuePath?: string }): void {
    try {
        const filePath = getToastQueuePath(options?.queuePath)
        if (existsSync(filePath)) {
            unlinkSync(filePath)
        }
    } catch {
        // Ignore cleanup errors
    }
}
