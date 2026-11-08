import { z } from "zod"

export interface ToolContext {
    sessionID: string
    messageID: string
    agent: string
    directory: string
    worktree: string
    abort: AbortSignal
    metadata(input: { title?: string; metadata?: Record<string, any> }): void
    ask(input: {
        permission: string
        patterns: string[]
        always: string[]
        metadata: Record<string, any>
    }): Promise<void>
}

export interface ToolDefinition<Args extends z.ZodRawShape = z.ZodRawShape> {
    description: string
    args: Args
    execute(args: z.infer<z.ZodObject<Args>>, context: ToolContext): Promise<string>
}

export function tool<Args extends z.ZodRawShape>(input: ToolDefinition<Args>): ToolDefinition<Args> {
    return input
}

tool.schema = z

export interface PluginInput {
    client: any
    project: any
    directory: string
    worktree: string
    serverUrl: URL
    $: any
}

export interface PluginHooks {
    "experimental.chat.system.transform"?: (input: any, output: any) => Promise<void> | void
    "experimental.chat.messages.transform"?: (input: any, output: any) => Promise<void> | void
    "experimental.text.complete"?: (input: any, output: any) => Promise<void> | void
    "command.execute.before"?: (input: any, output: any) => Promise<void> | void
    "tool.definition"?: (input: any, output: any) => Promise<void> | void
    event?: (input: any) => Promise<void> | void
    tool?: Record<string, any>
    config?: (opencodeConfig: {
        permission?: any
        command?: Record<string, any>
        experimental?: Record<string, any>
        agent?: Record<string, any>
        mcp?: Record<string, any>
        instructions?: string[]
        [key: string]: any
    }) => Promise<void> | void
    [key: string]: any
}

export type Plugin = (input: PluginInput) => Promise<PluginHooks>
