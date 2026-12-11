import "./prune-env"
import type { PluginConfig } from "../lib/config"
import type { SessionState, ToolParameterEntry, WithParts } from "../lib/state"
import { createSessionState } from "../lib/state"
import { Logger } from "../lib/logger"

export function buildPruneConfig(overrides?: {
    protectedTools?: string[]
    protectedSkills?: string[]
    protectedFilePatterns?: string[]
    ignoreInstructionPatterns?: string[]
}): PluginConfig {
    return {
        prune: {
            enabled: false,
            permission: "ask",
            protectedSkills: overrides?.protectedSkills ?? [],
            nudge: {
                enabled: true,
                contextThreshold: 200000,
                minSavingsRatio: 0.2,
                growthTokens: 50000,
                olderThan: 1,
                tools: ["*"],
            },
        },
        delegatedCompress: {
            enabled: false,
            permission: "ask",
            llmTopics: true,
            showCompression: false,
            summaryBudget: 0,
            concurrency: 3,
            protectRecentTurns: 2,
            maxRangeTokens: 60000,
            nudge: {
                enabled: true,
                contextThreshold: 100000,
                staleTurns: 6,
                minStaleTokens: 10000,
                growthTokens: 30000,
            },
        },
        enabled: true,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: {
            enabled: true,
            protectedTools: overrides?.protectedTools ?? [],
        },
        turnProtection: {
            enabled: false,
            turns: 4,
        },
        protectedFilePatterns: overrides?.protectedFilePatterns ?? [],
        ignoreInstructionPatterns: overrides?.ignoreInstructionPatterns ?? [],
    }
}

export function buildState(currentTurn: number): SessionState {
    const state = createSessionState()
    state.sessionId = `ses_prune_test_${Math.random().toString(36).slice(2)}`
    state.currentTurn = currentTurn
    return state
}

export function addTool(
    state: SessionState,
    callID: string,
    tool: string,
    opts: {
        turn: number
        status?: ToolParameterEntry["status"]
        tokenCount?: number
        parameters?: unknown
    },
): void {
    state.toolParameters.set(callID, {
        tool,
        parameters: opts.parameters ?? {},
        status: opts.status ?? "completed",
        turn: opts.turn,
        tokenCount: opts.tokenCount ?? 100,
    })
}

export function toolMessage(
    callID: string,
    tool: string,
    output: string,
    status = "completed",
): WithParts {
    return {
        info: {
            id: `msg_${callID}`,
            role: "assistant",
            time: { created: Date.now() },
        } as any,
        parts: [
            {
                type: "tool",
                callID,
                tool,
                state: { status, input: {}, output },
            } as any,
        ],
    } as WithParts
}

export function fakeClient(sent: string[]): any {
    return {
        session: {
            prompt: async (req: any) => {
                for (const part of req?.body?.parts ?? []) {
                    if (part?.type === "text") {
                        sent.push(part.text)
                    }
                }
                return {}
            },
        },
    }
}

export function testLogger(): Logger {
    return new Logger(false)
}
