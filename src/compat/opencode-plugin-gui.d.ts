declare module "@opencode/plugin/gui" {
    export type Cleanup = () => void | Promise<void>

    export interface Registry<T> {
        readonly kind: "registry"
        readonly id: string
    }

    export interface Command {
        readonly id: string
        readonly title: string
        readonly description?: string
        readonly keywords?: string
        readonly group?: string
        readonly section?: "general" | "session" | "navigation" | "model" | "terminal" | "prompt"
        readonly bind?: string
        readonly slash?: {
            readonly name: string
            readonly arguments?: true
            readonly after?: string
        }
        readonly hidden?: true
        readonly suggested?: boolean
        readonly featured?: true
        readonly enabled?: boolean
        readonly scope?: string
        readonly editable?: true
        run(input?: string): void | false | Promise<void>
    }

    export const Command: Registry<Command>

    export interface ToastOptions {
        readonly title: string
        readonly description?: string
        readonly variant?: "default" | "success" | "error" | "loading"
        readonly duration?: number
        readonly persistent?: boolean
    }

    export interface ToastHandle {
        dismiss(): void
    }

    export interface Toasts {
        show(options: ToastOptions): ToastHandle
    }

    export interface RpcEventSubscription {
        on(
            name: string,
            handler: (event: unknown) => Promise<void> | void,
            options?: { readonly signal?: AbortSignal },
        ): () => void
    }

    export interface OpenCodeClient {
        rpc(definition: {
            readonly id: string
            readonly methods: Readonly<Record<string, unknown>>
            readonly events: Readonly<Record<string, unknown>>
        }): {
            readonly events: RpcEventSubscription
        }
        readonly session: {
            command(
                input: {
                    readonly sessionID: string
                    readonly name: string
                    readonly text: string
                },
                options?: { readonly signal?: AbortSignal },
            ): Promise<unknown>
        }
    }

    export interface ServerRef {
        readonly id: string
        readonly name: string
        readonly url: string
        readonly client: OpenCodeClient
        readonly connected: boolean
    }

    export interface MountedSession {
        readonly key: string
        readonly id: string
        readonly server: ServerRef
        readonly directory: string
    }

    export interface Sessions {
        list(): readonly MountedSession[]
        current(): MountedSession | undefined
    }

    export interface Servers {
        list(): readonly string[]
        get(id: string): ServerRef | undefined
    }

    export interface Context {
        readonly client: OpenCodeClient
        readonly id: string
        readonly signal: AbortSignal
        readonly sessions: Sessions
        readonly servers: Servers
        readonly toast: Toasts
        add<T>(registry: Registry<T>, item: () => T | undefined): Cleanup
        add<T>(registry: Registry<T>, item: T): Cleanup
    }

    export type SetupContext = Context

    export namespace Plugin {
        export type Setup = (ctx: SetupContext) => Cleanup | void

        export interface Definition {
            readonly setup?: Setup
        }

        export function define(plugin: Definition): Definition
    }

    export function createKeyed<T>(
        source: () => T | undefined | null | false,
        fn: (value: T) => void,
        options?: {
            readonly otherwise?: () => void
            readonly equals?: (previous: T, next: T) => boolean
        },
    ): void
}
