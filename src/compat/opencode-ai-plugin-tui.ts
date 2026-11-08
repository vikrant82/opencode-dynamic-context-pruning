export interface TuiThemeColors {
    primary: any
    accent: any
    text: any
    textMuted: any
    borderSubtle: any
    background: any
    backgroundElement: any
    selectedListItemText: any
    warning: any
    success: any
    error: any
    thinkingOpacity?: number
    _hasSelectedListItemText?: boolean
}

export interface TuiPluginApi {
    theme: {
        current: TuiThemeColors
    }
    ui: {
        toast: {
            show(input: {
                title?: string
                message: string
                variant?: "info" | "success" | "warning" | "error"
                duration?: number
            }): void
        }
        dialog: {
            setSize(size: string): void
            replace(render: () => any): void
            clear(): void
        }
    }
    command: {
        register(cb: () => any[]): void
    }
    route: {
        current: {
            name: string
            params?: Record<string, any>
        }
    }
    state: {
        path: {
            directory: string
            worktree: string
        }
        session: {
            messages(sessionID: string): any[]
        }
        part(messageID: string): any[]
    }
    event: {
        on(type: string, handler: (event: any) => void): () => void
    }
    client: any
}

export type TuiPlugin = (api: TuiPluginApi, options?: any, meta?: any) => Promise<void>

export interface TuiPluginModule {
    id: string
    tui: TuiPlugin
}
