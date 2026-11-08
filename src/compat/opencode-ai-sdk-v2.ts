export type PermissionAction = "allow" | "deny" | "ask"

export interface PermissionRule {
    permission: string
    pattern: string
    action: PermissionAction
}

export type PermissionRuleset = PermissionRule[]

export interface FilePartSourceText {
    value: string
    start: number
    end: number
}

export interface FilePartSource {
    text: FilePartSourceText
    type: "file" | "symbol" | "resource"
    path?: string
    uri?: string
    clientName?: string
}

export type ProviderMetadata = Record<string, Record<string, unknown>>

export interface TextPart {
    id: string
    sessionID: string
    messageID: string
    type: "text"
    text: string
    synthetic?: boolean
    ignored?: boolean
    time?: {
        start: number
        end?: number
    }
    metadata?: Record<string, unknown>
    providerMetadata?: ProviderMetadata
}

export interface ReasoningPart {
    id: string
    sessionID: string
    messageID: string
    type: "reasoning"
    text: string
    metadata?: Record<string, unknown>
    providerMetadata?: ProviderMetadata
    time: {
        start: number
        end?: number
    }
}

export interface FilePart {
    id: string
    sessionID: string
    messageID: string
    type: "file"
    mime: string
    filename?: string
    url: string
    source?: FilePartSource
}

export interface ToolStatePending {
    status: "pending"
    input: Record<string, unknown>
    raw: string
}

export interface ToolStateRunning {
    status: "running"
    input: Record<string, unknown>
    title?: string
    metadata?: Record<string, unknown>
    time: {
        start: number
    }
}

export interface ToolStateCompleted {
    status: "completed"
    input: Record<string, unknown>
    output: string
    title: string
    metadata: Record<string, unknown>
    providerMetadata?: ProviderMetadata
    time: {
        start: number
        end: number
        compacted?: number
    }
    attachments?: FilePart[]
}

export interface ToolStateError {
    status: "error"
    input: Record<string, unknown>
    error: string
    metadata?: Record<string, unknown>
    providerMetadata?: ProviderMetadata
    time: {
        start: number
        end: number
    }
}

export type ToolState =
    | ToolStatePending
    | ToolStateRunning
    | ToolStateCompleted
    | ToolStateError

export interface ToolPart {
    id: string
    sessionID: string
    messageID: string
    type: "tool"
    callID: string
    tool: string
    state: ToolState
    metadata?: Record<string, unknown>
    providerMetadata?: ProviderMetadata
}

export interface StepStartPart {
    id: string
    sessionID: string
    messageID: string
    type: "step-start"
    snapshot?: string
}

export interface StepFinishPart {
    id: string
    sessionID: string
    messageID: string
    type: "step-finish"
    reason: string
    snapshot?: string
    cost: number
    tokens: {
        total?: number
        input: number
        output: number
        reasoning: number
        cache: {
            read: number
            write: number
        }
    }
}

export interface SubtaskPart {
    id: string
    sessionID: string
    messageID: string
    type: "subtask"
    prompt: string
    description: string
    agent: string
    model?: {
        providerID: string
        modelID: string
    }
    command?: string
}

export interface AgentPart {
    id: string
    sessionID: string
    messageID: string
    type: "agent"
    name: string
    source?: {
        value: string
        start: number
        end: number
    }
}

export interface CompactionPart {
    id: string
    sessionID: string
    messageID: string
    type: "compaction"
    auto: boolean
    overflow?: boolean
}

export type Part =
    | TextPart
    | ReasoningPart
    | FilePart
    | ToolPart
    | StepStartPart
    | StepFinishPart
    | SubtaskPart
    | AgentPart
    | CompactionPart

export interface UserMessage {
    id: string
    sessionID: string
    role: "user"
    time: {
        created: number
    }
    format?: unknown
    summary?: {
        title?: string
        body?: string
        diffs: unknown[]
    }
    agent: string
    model: {
        providerID: string
        modelID: string
        variant?: string
    }
    system?: string
    tools?: Record<string, boolean>
    variant?: string
}

export interface AssistantMessage {
    id: string
    sessionID: string
    role: "assistant"
    time: {
        created: number
        completed?: number
    }
    error?: unknown
    parentID: string
    modelID: string
    providerID: string
    mode: string
    agent: string
    path: {
        cwd: string
        root: string
    }
    summary?: boolean
    cost: number
    tokens: {
        total?: number
        input: number
        output: number
        reasoning: number
        cache: {
            read: number
            write: number
        }
    }
    structured?: unknown
    variant?: string
    finish?: string
}

export type Message = UserMessage | AssistantMessage
