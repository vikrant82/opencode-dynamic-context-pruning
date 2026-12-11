import {
    Command,
    createKeyed,
    Plugin,
    type Cleanup,
    type OpenCodeClient,
    type SetupContext,
    type ToastOptions,
} from "@opencode/plugin/gui"
import { onCleanup } from "solid-js"

export interface DcpGuiToastPayload {
    readonly id?: string
    readonly sessionID?: string
    readonly title?: string
    readonly message: string
    readonly variant?: "info" | "success" | "warning" | "error"
    readonly duration?: number
    readonly timestamp?: number
}

/**
 * Portable RPC definition matching the server's `rpc.opencode-dcp.toast` event stream.
 * Defined with JSON Schema here so the GUI bundle stays browser-safe and avoids bundling
 * `zod` or Node filesystem utilities from `src/toast-bus.ts`.
 */
export const DcpGuiToastRpc = {
    id: "opencode-dcp",
    methods: {},
    events: {
        toast: {
            schema: {
                type: "object",
                properties: {
                    id: { type: "string" },
                    sessionID: { type: "string" },
                    title: { type: "string" },
                    message: { type: "string" },
                    variant: {
                        type: "string",
                        enum: ["info", "success", "warning", "error"],
                    },
                    duration: { type: "number" },
                    timestamp: { type: "number" },
                },
                required: ["id", "message", "timestamp"],
            },
        },
    },
} as const

const MAX_SEEN_TOAST_IDS = 200

function mapToastVariant(
    variant: DcpGuiToastPayload["variant"],
): NonNullable<ToastOptions["variant"]> {
    if (variant === "success" || variant === "error") {
        return variant
    }
    return "default"
}

function unwrapToastPayload(event: unknown): Partial<DcpGuiToastPayload> | undefined {
    if (!event || typeof event !== "object") {
        return undefined
    }
    const record = event as Record<string, unknown>
    if ("data" in record && !("message" in record) && record.data && typeof record.data === "object") {
        return record.data as Partial<DcpGuiToastPayload>
    }
    return record as Partial<DcpGuiToastPayload>
}

interface DcpPaletteCommandSpec {
    readonly id: string
    readonly title: string
    readonly description: string
    readonly keywords: string
    readonly subcommand: string
}

const DCP_PALETTE_COMMANDS: readonly DcpPaletteCommandSpec[] = [
    {
        id: "context",
        title: "DCP: Context Usage",
        description: "Show token usage breakdown for the current session",
        keywords: "dcp context tokens breakdown",
        subcommand: "context",
    },
    {
        id: "stats",
        title: "DCP: Pruning Stats",
        description: "Show DCP pruning statistics for the current session",
        keywords: "dcp stats pruning savings",
        subcommand: "stats",
    },
    {
        id: "topics",
        title: "DCP: Compressible Topics",
        description: "List compressible topics in the current session",
        keywords: "dcp topics compress",
        subcommand: "topics",
    },
    {
        id: "opportunity",
        title: "DCP: Inspect Opportunities",
        description: "Inspect current compression and pruning opportunities",
        keywords: "dcp opportunity compress prune",
        subcommand: "opportunity",
    },
    {
        id: "unprune",
        title: "DCP: Unprune Last Batch",
        description: "Revert the last manual DCP prune batch",
        keywords: "dcp unprune undo revert",
        subcommand: "unprune",
    },
]

/**
 * Sets up OpenCode Desktop GUI integration for DCP:
 * - Subscribes to `rpc.opencode-dcp.toast` and forwards payloads to `ctx.toast.show`.
 * - Registers `/dcp` (with arguments) and quick DCP palette commands executing
 *   `session.command({ sessionID, name: "dcp", text })` on the active session.
 *
 * Runs synchronously under the plugin's Solid owner and returns a synchronous cleanup.
 */
export function setupDcpGui(ctx: SetupContext): Cleanup {
    const disposers: Array<() => void> = []
    const seenIds = new Set<string>()

    const trackDisposer = (cleanup: Cleanup | undefined) => {
        if (typeof cleanup === "function") {
            disposers.push(() => {
                void cleanup()
            })
        }
    }

    const showToastEvent = (event: unknown) => {
        const payload = unwrapToastPayload(event)
        if (!payload || typeof payload.message !== "string" || payload.message.length === 0) {
            return
        }
        if (typeof payload.id === "string" && payload.id.length > 0) {
            if (seenIds.has(payload.id)) {
                return
            }
            seenIds.add(payload.id)
            if (seenIds.size > MAX_SEEN_TOAST_IDS) {
                const oldest = seenIds.values().next().value
                if (oldest !== undefined) {
                    seenIds.delete(oldest)
                }
            }
        }
        const title =
            typeof payload.title === "string" && payload.title.trim().length > 0
                ? payload.title.trim()
                : "DCP"
        ctx.toast.show({
            title,
            description: payload.message,
            variant: mapToastVariant(payload.variant),
            ...(typeof payload.duration === "number" ? { duration: payload.duration } : {}),
        })
    }

    const subscribeClient = (client: OpenCodeClient | undefined): (() => void) | undefined => {
        if (typeof client?.rpc !== "function") {
            return undefined
        }
        try {
            const rpcClient = client.rpc(DcpGuiToastRpc)
            if (typeof rpcClient?.events?.on !== "function") {
                return undefined
            }
            return rpcClient.events.on("toast", showToastEvent, { signal: ctx.signal })
        } catch {
            return undefined
        }
    }

    // 1. Subscribe to the plugin's host server client for `rpc.opencode-dcp.toast`.
    const initialClient = ctx.client
    trackDisposer(subscribeClient(initialClient))

    // 2. Also follow the routed session's server client when connected to a different/restarted server.
    if (typeof createKeyed === "function") {
        createKeyed(
            () => {
                const session = ctx.sessions?.current?.()
                if (!session?.server?.connected) {
                    return undefined
                }
                const serverClient = session.server.client
                return serverClient && serverClient !== initialClient ? serverClient : undefined
            },
            (serverClient) => {
                const unsub = subscribeClient(serverClient)
                if (unsub) {
                    onCleanup(unsub)
                }
            },
        )
    }

    const runDcpCommand = async (rawText = ""): Promise<void> => {
        const session = ctx.sessions?.current?.()
        if (!session?.id) {
            ctx.toast.show({
                title: "DCP",
                description: "Open a session before running a DCP command.",
                variant: "default",
            })
            return
        }

        const client = session.server?.client ?? ctx.client
        if (typeof client?.session?.command !== "function") {
            ctx.toast.show({
                title: "DCP",
                description: "Session client is unavailable.",
                variant: "error",
            })
            return
        }

        try {
            await client.session.command({
                sessionID: session.id,
                name: "dcp",
                text: rawText.trim(),
            })
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err)
            ctx.toast.show({
                title: "DCP command failed",
                description: message,
                variant: "error",
            })
        }
    }

    // 3. Register `/dcp` slash + palette command (with arguments).
    trackDisposer(
        ctx.add(Command, (): Command => ({
            id: "dcp",
            title: "DCP",
            description:
                "Run a DCP command (context, stats, topics, opportunity, prune, unprune, decompress)",
            keywords: "dcp prune compress context stats topics opportunity decompress unprune",
            group: "DCP",
            section: "session",
            slash: { name: "dcp", arguments: true },
            enabled: Boolean(ctx.sessions?.current?.()?.id),
            run: (input?: string) => runDcpCommand(input ?? ""),
        })),
    )

    // 4. Register quick palette commands for parameterless DCP subcommands.
    for (const spec of DCP_PALETTE_COMMANDS) {
        trackDisposer(
            ctx.add(Command, (): Command => ({
                id: spec.id,
                title: spec.title,
                description: spec.description,
                keywords: spec.keywords,
                group: "DCP",
                section: "session",
                enabled: Boolean(ctx.sessions?.current?.()?.id),
                run: () => runDcpCommand(spec.subcommand),
            })),
        )
    }

    return () => {
        for (const dispose of disposers.splice(0, disposers.length)) {
            try {
                dispose()
            } catch {
                // Ignore cleanup errors during teardown
            }
        }
        seenIds.clear()
    }
}

export default Plugin.define({
    setup(ctx) {
        return setupDcpGui(ctx)
    },
})
