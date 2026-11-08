import { Plugin } from "@opencode/plugin/tui"
import { isWorkProfileEnv } from "./v2-adapter"
import {
    clearPersistedDcpToasts,
    consumePersistedDcpToasts,
    DcpToastRpc,
    subscribeDcpToasts,
    type DcpToastPayload,
} from "./toast-bus"

export interface DcpTuiCompanionOptions {
    queuePath?: string
    pollIntervalMs?: number
}

export function setupDcpTuiCompanion(
    ctx: Plugin.Context,
    options?: DcpTuiCompanionOptions,
): {
    enabled: boolean
    pollNow: () => DcpToastPayload[]
    dispose: () => void
} {
    if (!isWorkProfileEnv()) {
        return {
            enabled: false,
            pollNow: () => [],
            dispose: () => {},
        }
    }

    const seenIds = new Set<string>()
    const disposers: Array<() => void> = []

    const showPayload = (payload: Partial<DcpToastPayload> | undefined) => {
        if (!payload?.message) return
        if (payload.id) {
            if (seenIds.has(payload.id)) return
            seenIds.add(payload.id)
        }
        ctx.ui.toast.show({
            title: payload.title,
            message: payload.message,
            variant: payload.variant ?? "info",
            duration: payload.duration ?? 5000,
        })
    }

    let hasLiveEventSubscription = false

    // 1. Official OpenCode 2.1.4 TUI data store event stream (`ctx.data.listen`).
    // Preferred when present so the plugin shares the TUI's active event stream
    // instead of opening a second SSE connection via `client.rpc(...).events.on`.
    if (typeof ctx.data?.listen === "function") {
        const unsubData = ctx.data.listen((event: any) => {
            const details = event?.details ?? event
            if (!details || typeof details !== "object") return
            if (details.type === "rpc.opencode-dcp.toast") {
                const data = ((details as any).data ?? details) as DcpToastPayload | undefined
                showPayload(data)
            }
        })
        if (typeof unsubData === "function") {
            disposers.push(unsubData)
        }
        hasLiveEventSubscription = true
    }

    // 2. Fallback: Official OpenCode 2.1.4 server -> TUI RPC event subscription (`rpc.opencode-dcp.toast`).
    // In 2.1.4 `makeRpc`, `events.on("toast", handler)` receives the full `RpcEventPayload`
    // envelope `{ id, created, type: "rpc.opencode-dcp.toast", data }`, so unwrap `event.data`.
    if (!hasLiveEventSubscription && typeof ctx.client?.rpc === "function") {
        try {
            const rpcClient = ctx.client.rpc(DcpToastRpc)
            if (typeof rpcClient?.events?.on === "function") {
                const unsubRpc = rpcClient.events.on("toast", (event: any) => {
                    const payload = (
                        event &&
                        typeof event === "object" &&
                        "data" in event &&
                        !("message" in event)
                            ? event.data
                            : event
                    ) as DcpToastPayload | undefined
                    showPayload(payload)
                })
                if (typeof unsubRpc === "function") {
                    disposers.push(unsubRpc)
                }
            }
        } catch {
            // Ignore in partial test mocks
        }
    }

    // 3. In-process pub/sub listener (same-process server + TUI or unit tests)
    const unsubscribeBus = subscribeDcpToasts((payload) => {
        showPayload(payload)
    })
    disposers.push(unsubscribeBus)

    // 4. Opt-in bounded 0600 file-queue polling fallback (only when queuePath or pollIntervalMs > 0 is explicitly set)
    const pollNow = (): DcpToastPayload[] => {
        const fresh = consumePersistedDcpToasts(seenIds, {
            queuePath: options?.queuePath,
        })
        for (const item of fresh) {
            ctx.ui.toast.show({
                title: item.title,
                message: item.message,
                variant: item.variant ?? "info",
                duration: item.duration ?? 5000,
            })
        }
        return fresh
    }

    const intervalMs = options?.pollIntervalMs ?? (options?.queuePath ? 750 : 0)
    const timer =
        intervalMs > 0
            ? setInterval(() => {
                  pollNow()
              }, intervalMs)
            : undefined
    if (timer && typeof (timer as any).unref === "function") {
        ;(timer as any).unref()
    }

    const dispose = () => {
        for (const fn of disposers.splice(0, disposers.length)) {
            try {
                fn()
            } catch {
                // Ignore dispose errors
            }
        }
        if (timer) clearInterval(timer)
        if (options?.queuePath) {
            clearPersistedDcpToasts({ queuePath: options.queuePath })
        }
    }

    return {
        enabled: true,
        pollNow,
        dispose,
    }
}

export default Plugin.define({
    id: "opencode-dcp",
    setup(ctx) {
        const companion = setupDcpTuiCompanion(ctx)
        return () => {
            companion.dispose()
        }
    },
})
