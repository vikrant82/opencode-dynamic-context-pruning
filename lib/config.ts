import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from "fs"
import { join, dirname } from "path"
import { homedir } from "os"
import { parse } from "jsonc-parser/lib/esm/main.js"
import type { PluginInput } from "@opencode-ai/plugin"

type Permission = "ask" | "allow" | "deny"

export interface Commands {
    enabled: boolean
    protectedTools: string[]
}

export interface TurnProtection {
    enabled: boolean
    turns: number
}

export interface DelegatedCompressConfig {
    enabled: boolean
    permission: Permission
    model?: string
    llmTopics: boolean
    showCompression: boolean
    summaryBudget: number
    concurrency: number
    protectRecentTurns: number
    maxRangeTokens: number
    nudge: {
        enabled: boolean
        contextThreshold: number
        staleTurns: number
        minStaleTokens: number
        growthTokens: number
    }
}

export interface PruneSubagentConfig {
    contextBudget: number
    agentContextBudgets: Record<string, number>
    nudge: {
        enabled: boolean
        thresholdRatio: number
        minSavingsRatio: number
        growthRatio: number
        olderThan: number
        tools: string[]
    }
}

export interface ResolvedSubagentPruneConfig {
    budget: number
    nudge: {
        enabled: boolean
        contextThreshold: number
        minSavingsRatio: number
        growthTokens: number
        olderThan: number
        tools: string[]
    }
}

export interface PruneConfig {
    enabled: boolean
    permission: Permission
    protectedSkills: string[]
    subagent?: PruneSubagentConfig
    nudge: {
        enabled: boolean
        contextThreshold: number
        minSavingsRatio: number
        growthTokens: number
        olderThan: number
        tools: string[]
    }
}

export const DEFAULT_SUBAGENT_PRUNE_CONFIG: PruneSubagentConfig = {
    contextBudget: 300000,
    agentContextBudgets: {},
    nudge: {
        enabled: true,
        thresholdRatio: 0.9,
        minSavingsRatio: 0.2,
        growthRatio: 0.15,
        olderThan: 2,
        tools: ["*"],
    },
}

/** Resolve the effective subagent context budget and nudge parameters for an agent. */
export function resolveSubagentPruneConfig(
    config: PluginConfig,
    agentName?: string,
): ResolvedSubagentPruneConfig {
    const prune = config.prune
    const sub = prune?.subagent
    const agentBudgets = sub?.agentContextBudgets
    const hasAgentBudget =
        agentName !== undefined &&
        agentBudgets !== undefined &&
        Object.prototype.hasOwnProperty.call(agentBudgets, agentName)
    const budget = hasAgentBudget
        ? agentBudgets[agentName]!
        : (sub?.contextBudget ?? DEFAULT_SUBAGENT_PRUNE_CONFIG.contextBudget)

    const nudgeCfg = sub?.nudge
    const nudgeEnabled =
        (nudgeCfg?.enabled ?? DEFAULT_SUBAGENT_PRUNE_CONFIG.nudge.enabled) && budget > 0
    const nudgeThresholdRatio =
        nudgeCfg?.thresholdRatio ?? DEFAULT_SUBAGENT_PRUNE_CONFIG.nudge.thresholdRatio
    const nudgeMinSavingsRatio =
        nudgeCfg?.minSavingsRatio ?? DEFAULT_SUBAGENT_PRUNE_CONFIG.nudge.minSavingsRatio
    const nudgeGrowthRatio =
        nudgeCfg?.growthRatio ?? DEFAULT_SUBAGENT_PRUNE_CONFIG.nudge.growthRatio
    const nudgeOlderThan = nudgeCfg?.olderThan ?? DEFAULT_SUBAGENT_PRUNE_CONFIG.nudge.olderThan
    const nudgeTools = nudgeCfg?.tools ?? DEFAULT_SUBAGENT_PRUNE_CONFIG.nudge.tools

    return {
        budget,
        nudge: {
            enabled: nudgeEnabled,
            contextThreshold: budget > 0 ? Math.round(budget * nudgeThresholdRatio) : 0,
            minSavingsRatio: nudgeMinSavingsRatio,
            growthTokens: budget > 0 ? Math.round(budget * nudgeGrowthRatio) : 0,
            olderThan: nudgeOlderThan,
            tools: [...nudgeTools],
        },
    }
}

export interface PluginConfig {
    prune: PruneConfig
    delegatedCompress: DelegatedCompressConfig
    enabled: boolean
    debug: boolean
    pruneNotification: "off" | "minimal" | "detailed"
    pruneNotificationType: "chat" | "toast"
    commands: Commands
    turnProtection: TurnProtection
    protectedFilePatterns: string[]
    ignoreInstructionPatterns: string[]
}

const DEFAULT_PROTECTED_TOOLS = [
    "task",
    "skill",
    "todowrite",
    "todoread",
    "dcp_prune",
    "dcp_compress",
    "batch",
    "plan_enter",
    "plan_exit",
    "write",
    "edit",
    "get_feedback",
]

export const VALID_CONFIG_KEYS = new Set([
    "prune",
    "prune.enabled",
    "prune.permission",
    "prune.protectedSkills",
    "prune.subagent",
    "prune.subagent.contextBudget",
    "prune.subagent.agentContextBudgets",
    "prune.subagent.nudge",
    "prune.subagent.nudge.enabled",
    "prune.subagent.nudge.thresholdRatio",
    "prune.subagent.nudge.minSavingsRatio",
    "prune.subagent.nudge.growthRatio",
    "prune.subagent.nudge.olderThan",
    "prune.subagent.nudge.tools",
    "prune.nudge",
    "prune.nudge.enabled",
    "prune.nudge.contextThreshold",
    "prune.nudge.minSavingsRatio",
    "prune.nudge.growthTokens",
    "prune.nudge.olderThan",
    "prune.nudge.tools",
    "delegatedCompress",
    "delegatedCompress.enabled",
    "delegatedCompress.permission",
    "delegatedCompress.model",
    "delegatedCompress.llmTopics",
    "delegatedCompress.showCompression",
    "delegatedCompress.summaryBudget",
    "delegatedCompress.concurrency",
    "delegatedCompress.protectRecentTurns",
    "delegatedCompress.maxRangeTokens",
    "delegatedCompress.nudge",
    "delegatedCompress.nudge.enabled",
    "delegatedCompress.nudge.contextThreshold",
    "delegatedCompress.nudge.staleTurns",
    "delegatedCompress.nudge.minStaleTokens",
    "delegatedCompress.nudge.growthTokens",
    "$schema",
    "enabled",
    "debug",
    "pruneNotification",
    "pruneNotificationType",
    "turnProtection",
    "turnProtection.enabled",
    "turnProtection.turns",
    "protectedFilePatterns",
    "ignoreInstructionPatterns",
    "commands",
    "commands.enabled",
    "commands.protectedTools",
])

const DYNAMIC_RECORD_CONFIG_KEYS = new Set([
    "prune.subagent.agentContextBudgets",
])

function getConfigKeyPaths(obj: Record<string, any>, prefix = ""): string[] {
    const keys: string[] = []
    for (const key of Object.keys(obj)) {
        const fullKey = prefix ? `${prefix}.${key}` : key
        keys.push(fullKey)

        if (
            !DYNAMIC_RECORD_CONFIG_KEYS.has(fullKey) &&
            obj[key] &&
            typeof obj[key] === "object" &&
            !Array.isArray(obj[key])
        ) {
            keys.push(...getConfigKeyPaths(obj[key], fullKey))
        }
    }
    return keys
}

export function getInvalidConfigKeys(userConfig: Record<string, any>): string[] {
    const userKeys = getConfigKeyPaths(userConfig)
    return userKeys.filter((key) => !VALID_CONFIG_KEYS.has(key))
}

interface ValidationError {
    key: string
    expected: string
    actual: string
}

export function validateConfigTypes(config: Record<string, any>): ValidationError[] {
    const errors: ValidationError[] = []

    if (config.prune !== undefined) {
        const p = config.prune
        if (!p || typeof p !== "object" || Array.isArray(p)) {
            errors.push({ key: "prune", expected: "object", actual: typeof p })
        } else {
            for (const [key, value] of [
                ["prune.enabled", p.enabled],
                ["prune.nudge.enabled", p.nudge?.enabled],
            ] as const) {
                if (value !== undefined && typeof value !== "boolean")
                    errors.push({ key, expected: "boolean", actual: typeof value })
            }
            if (p.permission !== undefined && !["ask", "allow", "deny"].includes(p.permission))
                errors.push({
                    key: "prune.permission",
                    expected: '"ask" | "allow" | "deny"',
                    actual: String(p.permission),
                })
            if (
                p.protectedSkills !== undefined &&
                (!Array.isArray(p.protectedSkills) ||
                    !p.protectedSkills.every((v: unknown) => typeof v === "string"))
            )
                errors.push({
                    key: "prune.protectedSkills",
                    expected: "string[]",
                    actual: Array.isArray(p.protectedSkills)
                        ? "non-string entries"
                        : typeof p.protectedSkills,
                })
            if (p.subagent !== undefined) {
                const sub = p.subagent
                if (!sub || typeof sub !== "object" || Array.isArray(sub)) {
                    errors.push({
                        key: "prune.subagent",
                        expected: "object",
                        actual: Array.isArray(sub) ? "array" : String(sub),
                    })
                } else {
                    if (
                        sub.contextBudget !== undefined &&
                        (typeof sub.contextBudget !== "number" ||
                            !Number.isFinite(sub.contextBudget) ||
                            sub.contextBudget < 0)
                    ) {
                        errors.push({
                            key: "prune.subagent.contextBudget",
                            expected: "non-negative number (>= 0, 0 = disabled)",
                            actual: String(sub.contextBudget),
                        })
                    }
                    if (sub.agentContextBudgets !== undefined) {
                        if (
                            !sub.agentContextBudgets ||
                            typeof sub.agentContextBudgets !== "object" ||
                            Array.isArray(sub.agentContextBudgets)
                        ) {
                            errors.push({
                                key: "prune.subagent.agentContextBudgets",
                                expected: "Record<string, number> (values >= 0, 0 = disabled)",
                                actual: Array.isArray(sub.agentContextBudgets)
                                    ? "array"
                                    : String(sub.agentContextBudgets),
                            })
                        } else {
                            for (const [agentName, budget] of Object.entries(
                                sub.agentContextBudgets,
                            )) {
                                if (
                                    typeof budget !== "number" ||
                                    !Number.isFinite(budget) ||
                                    budget < 0
                                ) {
                                    errors.push({
                                        key: `prune.subagent.agentContextBudgets.${agentName}`,
                                        expected: "non-negative number (>= 0, 0 = disabled)",
                                        actual: String(budget),
                                    })
                                }
                            }
                        }
                    }
                    if (sub.nudge !== undefined) {
                        if (
                            !sub.nudge ||
                            typeof sub.nudge !== "object" ||
                            Array.isArray(sub.nudge)
                        ) {
                            errors.push({
                                key: "prune.subagent.nudge",
                                expected: "object",
                                actual: Array.isArray(sub.nudge) ? "array" : String(sub.nudge),
                            })
                        } else {
                            if (
                                sub.nudge.enabled !== undefined &&
                                typeof sub.nudge.enabled !== "boolean"
                            ) {
                                errors.push({
                                    key: "prune.subagent.nudge.enabled",
                                    expected: "boolean",
                                    actual: typeof sub.nudge.enabled,
                                })
                            }
                            for (const key of [
                                "thresholdRatio",
                                "minSavingsRatio",
                                "growthRatio",
                            ] as const) {
                                const value = sub.nudge[key]
                                if (
                                    value !== undefined &&
                                    (typeof value !== "number" ||
                                        !Number.isFinite(value) ||
                                        value < 0 ||
                                        value > 1)
                                ) {
                                    errors.push({
                                        key: `prune.subagent.nudge.${key}`,
                                        expected: "finite number in [0, 1]",
                                        actual: String(value),
                                    })
                                }
                            }
                            if (
                                sub.nudge.olderThan !== undefined &&
                                (typeof sub.nudge.olderThan !== "number" ||
                                    !Number.isFinite(sub.nudge.olderThan) ||
                                    !Number.isSafeInteger(sub.nudge.olderThan) ||
                                    sub.nudge.olderThan < 0)
                            ) {
                                errors.push({
                                    key: "prune.subagent.nudge.olderThan",
                                    expected: "non-negative integer (>= 0)",
                                    actual: String(sub.nudge.olderThan),
                                })
                            }
                            if (
                                sub.nudge.tools !== undefined &&
                                (!Array.isArray(sub.nudge.tools) ||
                                    !sub.nudge.tools.every((v: unknown) => typeof v === "string"))
                            ) {
                                errors.push({
                                    key: "prune.subagent.nudge.tools",
                                    expected: "string[]",
                                    actual: Array.isArray(sub.nudge.tools)
                                        ? "non-string entries"
                                        : typeof sub.nudge.tools,
                                })
                            }
                        }
                    }
                }
            }
            if (
                p.nudge !== undefined &&
                (!p.nudge || typeof p.nudge !== "object" || Array.isArray(p.nudge))
            )
                errors.push({ key: "prune.nudge", expected: "object", actual: typeof p.nudge })
            for (const key of [
                "contextThreshold",
                "growthTokens",
                "olderThan",
                "minSavingsRatio",
            ]) {
                const value = p.nudge?.[key]
                if (
                    value !== undefined &&
                    (typeof value !== "number" ||
                        !Number.isFinite(value) ||
                        value < (key === "olderThan" ? 1 : 0) ||
                        (key === "olderThan" && !Number.isSafeInteger(value)) ||
                        (key === "minSavingsRatio" && value > 1))
                )
                    errors.push({
                        key: `prune.nudge.${key}`,
                        expected: "finite nonnegative number (ratio <= 1; age positive integer)",
                        actual: String(value),
                    })
            }
            if (
                p.nudge?.tools !== undefined &&
                (!Array.isArray(p.nudge.tools) ||
                    !p.nudge.tools.every((v: unknown) => typeof v === "string"))
            )
                errors.push({
                    key: "prune.nudge.tools",
                    expected: "string[]",
                    actual: typeof p.nudge.tools,
                })
        }
    }

    if (config.delegatedCompress !== undefined) {
        const dc = config.delegatedCompress
        if (!dc || typeof dc !== "object" || Array.isArray(dc)) {
            errors.push({
                key: "delegatedCompress",
                expected: "object",
                actual: typeof dc,
            })
        } else {
            for (const [key, value] of [
                ["delegatedCompress.enabled", dc.enabled],
                ["delegatedCompress.llmTopics", dc.llmTopics],
                ["delegatedCompress.showCompression", dc.showCompression],
                ["delegatedCompress.nudge.enabled", dc.nudge?.enabled],
            ] as const) {
                if (value !== undefined && typeof value !== "boolean")
                    errors.push({ key, expected: "boolean", actual: typeof value })
            }
            if (dc.permission !== undefined && !["ask", "allow", "deny"].includes(dc.permission))
                errors.push({
                    key: "delegatedCompress.permission",
                    expected: '"ask" | "allow" | "deny"',
                    actual: String(dc.permission),
                })
            if (
                dc.model !== undefined &&
                (typeof dc.model !== "string" || dc.model.trim().length === 0)
            ) {
                errors.push({
                    key: "delegatedCompress.model",
                    expected: "non-empty string (e.g. 'provider/model')",
                    actual: JSON.stringify(dc.model),
                })
            }
            if (
                dc.summaryBudget !== undefined &&
                (typeof dc.summaryBudget !== "number" ||
                    !Number.isFinite(dc.summaryBudget) ||
                    dc.summaryBudget < 0)
            ) {
                errors.push({
                    key: "delegatedCompress.summaryBudget",
                    expected: "non-negative number (>= 0, 0 = no limit)",
                    actual: String(dc.summaryBudget),
                })
            }
            for (const key of ["concurrency", "protectRecentTurns", "maxRangeTokens"] as const) {
                const value = dc[key]
                const min = key === "protectRecentTurns" ? 0 : 1
                if (
                    value !== undefined &&
                    (typeof value !== "number" ||
                        !Number.isFinite(value) ||
                        !Number.isSafeInteger(value) ||
                        value < min)
                )
                    errors.push({
                        key: `delegatedCompress.${key}`,
                        expected: `integer (>= ${min})`,
                        actual: String(value),
                    })
            }
            if (
                dc.nudge !== undefined &&
                (!dc.nudge || typeof dc.nudge !== "object" || Array.isArray(dc.nudge))
            )
                errors.push({
                    key: "delegatedCompress.nudge",
                    expected: "object",
                    actual: typeof dc.nudge,
                })
            for (const key of [
                "contextThreshold",
                "staleTurns",
                "minStaleTokens",
                "growthTokens",
            ] as const) {
                const value = dc.nudge?.[key]
                if (
                    value !== undefined &&
                    (typeof value !== "number" ||
                        !Number.isFinite(value) ||
                        value < (key === "staleTurns" ? 1 : 0) ||
                        (key === "staleTurns" && !Number.isSafeInteger(value)))
                )
                    errors.push({
                        key: `delegatedCompress.nudge.${key}`,
                        expected:
                            key === "staleTurns"
                                ? "positive integer (>= 1)"
                                : "finite nonnegative number",
                        actual: String(value),
                    })
            }
        }
    }

    if (config.enabled !== undefined && typeof config.enabled !== "boolean") {
        errors.push({ key: "enabled", expected: "boolean", actual: typeof config.enabled })
    }

    if (config.debug !== undefined && typeof config.debug !== "boolean") {
        errors.push({ key: "debug", expected: "boolean", actual: typeof config.debug })
    }

    if (config.pruneNotification !== undefined) {
        const validValues = ["off", "minimal", "detailed"]
        if (!validValues.includes(config.pruneNotification)) {
            errors.push({
                key: "pruneNotification",
                expected: '"off" | "minimal" | "detailed"',
                actual: JSON.stringify(config.pruneNotification),
            })
        }
    }

    if (config.pruneNotificationType !== undefined) {
        const validValues = ["chat", "toast"]
        if (!validValues.includes(config.pruneNotificationType)) {
            errors.push({
                key: "pruneNotificationType",
                expected: '"chat" | "toast"',
                actual: JSON.stringify(config.pruneNotificationType),
            })
        }
    }

    if (config.protectedFilePatterns !== undefined) {
        if (!Array.isArray(config.protectedFilePatterns)) {
            errors.push({
                key: "protectedFilePatterns",
                expected: "string[]",
                actual: typeof config.protectedFilePatterns,
            })
        } else if (!config.protectedFilePatterns.every((v: unknown) => typeof v === "string")) {
            errors.push({
                key: "protectedFilePatterns",
                expected: "string[]",
                actual: "non-string entries",
            })
        }
    }

    if (config.ignoreInstructionPatterns !== undefined) {
        if (!Array.isArray(config.ignoreInstructionPatterns)) {
            errors.push({
                key: "ignoreInstructionPatterns",
                expected: "string[]",
                actual: typeof config.ignoreInstructionPatterns,
            })
        } else if (!config.ignoreInstructionPatterns.every((v: unknown) => typeof v === "string")) {
            errors.push({
                key: "ignoreInstructionPatterns",
                expected: "string[]",
                actual: "non-string entries",
            })
        }
    }

    if (config.turnProtection) {
        if (
            config.turnProtection.enabled !== undefined &&
            typeof config.turnProtection.enabled !== "boolean"
        ) {
            errors.push({
                key: "turnProtection.enabled",
                expected: "boolean",
                actual: typeof config.turnProtection.enabled,
            })
        }

        if (
            config.turnProtection.turns !== undefined &&
            typeof config.turnProtection.turns !== "number"
        ) {
            errors.push({
                key: "turnProtection.turns",
                expected: "number",
                actual: typeof config.turnProtection.turns,
            })
        }
        if (typeof config.turnProtection.turns === "number" && config.turnProtection.turns < 1) {
            errors.push({
                key: "turnProtection.turns",
                expected: "positive number (>= 1)",
                actual: `${config.turnProtection.turns}`,
            })
        }
    }

    const commands = config.commands
    if (commands !== undefined) {
        if (typeof commands !== "object" || commands === null || Array.isArray(commands)) {
            errors.push({
                key: "commands",
                expected: "object",
                actual: typeof commands,
            })
        } else {
            if (commands.enabled !== undefined && typeof commands.enabled !== "boolean") {
                errors.push({
                    key: "commands.enabled",
                    expected: "boolean",
                    actual: typeof commands.enabled,
                })
            }
            if (commands.protectedTools !== undefined && !Array.isArray(commands.protectedTools)) {
                errors.push({
                    key: "commands.protectedTools",
                    expected: "string[]",
                    actual: typeof commands.protectedTools,
                })
            }
        }
    }

    return errors
}

function showConfigWarnings(
    ctx: PluginInput,
    configPath: string,
    configData: Record<string, any>,
    isProject: boolean,
): void {
    const invalidKeys = getInvalidConfigKeys(configData)
    const typeErrors = validateConfigTypes(configData)

    if (invalidKeys.length === 0 && typeErrors.length === 0) {
        return
    }

    const configType = isProject ? "project config" : "config"
    const messages: string[] = []

    if (invalidKeys.length > 0) {
        const keyList = invalidKeys.slice(0, 3).join(", ")
        const suffix = invalidKeys.length > 3 ? ` (+${invalidKeys.length - 3} more)` : ""
        messages.push(`Unknown keys: ${keyList}${suffix}`)
    }

    if (typeErrors.length > 0) {
        for (const err of typeErrors.slice(0, 2)) {
            messages.push(`${err.key}: expected ${err.expected}, got ${err.actual}`)
        }
        if (typeErrors.length > 2) {
            messages.push(`(+${typeErrors.length - 2} more type errors)`)
        }
    }

    setTimeout(() => {
        try {
            ctx.client.tui.showToast({
                body: {
                    title: `DCP: ${configType} warning`,
                    message: `${configPath}\n${messages.join("\n")}`,
                    variant: "warning",
                    duration: 7000,
                },
            })
        } catch {}
    }, 7000)
}

const defaultConfig: PluginConfig = {
    prune: {
        enabled: false,
        permission: "ask",
        protectedSkills: [],
        subagent: {
            contextBudget: DEFAULT_SUBAGENT_PRUNE_CONFIG.contextBudget,
            agentContextBudgets: {},
            nudge: {
                ...DEFAULT_SUBAGENT_PRUNE_CONFIG.nudge,
                tools: [...DEFAULT_SUBAGENT_PRUNE_CONFIG.nudge.tools],
            },
        },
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
    pruneNotification: "detailed",
    pruneNotificationType: "chat",
    commands: {
        enabled: true,
        protectedTools: [...DEFAULT_PROTECTED_TOOLS],
    },
    turnProtection: {
        enabled: false,
        turns: 4,
    },
    protectedFilePatterns: [],
    ignoreInstructionPatterns: [],
}

const GLOBAL_CONFIG_DIR = process.env.XDG_CONFIG_HOME
    ? join(process.env.XDG_CONFIG_HOME, "opencode")
    : join(homedir(), ".config", "opencode")
const GLOBAL_CONFIG_PATH_JSONC = join(GLOBAL_CONFIG_DIR, "dcp.jsonc")
const GLOBAL_CONFIG_PATH_JSON = join(GLOBAL_CONFIG_DIR, "dcp.json")

function findOpencodeDir(startDir: string): string | null {
    let current = startDir
    while (current !== "/") {
        const candidate = join(current, ".opencode")
        if (existsSync(candidate) && statSync(candidate).isDirectory()) {
            return candidate
        }
        const parent = dirname(current)
        if (parent === current) {
            break
        }
        current = parent
    }
    return null
}

function getConfigPaths(ctx?: PluginInput): {
    global: string | null
    configDir: string | null
    project: string | null
} {
    const global = existsSync(GLOBAL_CONFIG_PATH_JSONC)
        ? GLOBAL_CONFIG_PATH_JSONC
        : existsSync(GLOBAL_CONFIG_PATH_JSON)
          ? GLOBAL_CONFIG_PATH_JSON
          : null

    let configDir: string | null = null
    const opencodeConfigDir = process.env.OPENCODE_CONFIG_DIR
    if (opencodeConfigDir) {
        const configJsonc = join(opencodeConfigDir, "dcp.jsonc")
        const configJson = join(opencodeConfigDir, "dcp.json")
        configDir = existsSync(configJsonc)
            ? configJsonc
            : existsSync(configJson)
              ? configJson
              : null
    }

    let project: string | null = null
    if (ctx?.directory) {
        const opencodeDir = findOpencodeDir(ctx.directory)
        if (opencodeDir) {
            const projectJsonc = join(opencodeDir, "dcp.jsonc")
            const projectJson = join(opencodeDir, "dcp.json")
            project = existsSync(projectJsonc)
                ? projectJsonc
                : existsSync(projectJson)
                  ? projectJson
                  : null
        }
    }

    return { global, configDir, project }
}

function createDefaultConfig(): void {
    if (!existsSync(GLOBAL_CONFIG_DIR)) {
        mkdirSync(GLOBAL_CONFIG_DIR, { recursive: true })
    }

    const configContent = `{
  "$schema": "https://raw.githubusercontent.com/Opencode-DCP/opencode-dynamic-context-pruning/master/dcp.schema.json"
}
`
    writeFileSync(GLOBAL_CONFIG_PATH_JSONC, configContent, "utf-8")
}

interface ConfigLoadResult {
    data: Record<string, any> | null
    parseError?: string
}

function loadConfigFile(configPath: string): ConfigLoadResult {
    let fileContent = ""
    try {
        fileContent = readFileSync(configPath, "utf-8")
    } catch {
        return { data: null }
    }

    try {
        const parsed = parse(fileContent, undefined, { allowTrailingComma: true })
        if (parsed === undefined || parsed === null) {
            return { data: null, parseError: "Config file is empty or invalid" }
        }
        return { data: parsed }
    } catch (error: any) {
        return { data: null, parseError: error.message || "Failed to parse config" }
    }
}

function mergeCommands(
    base: PluginConfig["commands"],
    override?: Partial<PluginConfig["commands"]>,
): PluginConfig["commands"] {
    if (!override) {
        return base
    }

    return {
        enabled: override.enabled ?? base.enabled,
        protectedTools:
            override.protectedTools !== undefined
                ? [...new Set(override.protectedTools)]
                : base.protectedTools,
    }
}

function cloneSubagentConfig(sub?: PruneSubagentConfig): PruneSubagentConfig {
    const base = sub ?? DEFAULT_SUBAGENT_PRUNE_CONFIG
    return {
        contextBudget: base.contextBudget,
        agentContextBudgets: { ...(base.agentContextBudgets ?? {}) },
        nudge: {
            ...DEFAULT_SUBAGENT_PRUNE_CONFIG.nudge,
            ...(base.nudge ?? {}),
            tools: [...(base.nudge?.tools ?? DEFAULT_SUBAGENT_PRUNE_CONFIG.nudge.tools)],
        },
    }
}

function deepCloneConfig(config: PluginConfig): PluginConfig {
    return {
        ...config,
        prune: {
            ...config.prune,
            protectedSkills: [...(config.prune.protectedSkills ?? [])],
            subagent: cloneSubagentConfig(config.prune.subagent),
            nudge: { ...config.prune.nudge, tools: [...config.prune.nudge.tools] },
        },
        delegatedCompress: {
            ...config.delegatedCompress,
            nudge: { ...config.delegatedCompress.nudge },
        },
        commands: {
            enabled: config.commands.enabled,
            protectedTools: [...config.commands.protectedTools],
        },
        turnProtection: { ...config.turnProtection },
        protectedFilePatterns: [...config.protectedFilePatterns],
        ignoreInstructionPatterns: [...(config.ignoreInstructionPatterns ?? [])],
    }
}

function mergeLayer(config: PluginConfig, data: Record<string, any>): PluginConfig {
    const baseSubagent = cloneSubagentConfig(config.prune.subagent)
    const incomingSubagent = data.prune?.subagent
    const mergedSubagent: PruneSubagentConfig = incomingSubagent
        ? {
              contextBudget: incomingSubagent.contextBudget ?? baseSubagent.contextBudget,
              agentContextBudgets: {
                  ...baseSubagent.agentContextBudgets,
                  ...(incomingSubagent.agentContextBudgets ?? {}),
              },
              nudge: {
                  ...baseSubagent.nudge,
                  ...(incomingSubagent.nudge ?? {}),
                  tools:
                      incomingSubagent.nudge?.tools !== undefined
                          ? [...incomingSubagent.nudge.tools]
                          : [...baseSubagent.nudge.tools],
              },
          }
        : baseSubagent
    return {
        prune: validateConfigTypes({ prune: data.prune }).length
            ? config.prune
            : {
                  ...config.prune,
                  ...data.prune,
                  protectedSkills:
                      data.prune?.protectedSkills !== undefined
                          ? [...new Set(data.prune.protectedSkills)]
                          : config.prune.protectedSkills,
                  subagent: mergedSubagent,
                  nudge: { ...config.prune.nudge, ...data.prune?.nudge },
              },
        delegatedCompress: validateConfigTypes({ delegatedCompress: data.delegatedCompress }).length
            ? config.delegatedCompress
            : {
                  ...config.delegatedCompress,
                  ...data.delegatedCompress,
                  model:
                      typeof data.delegatedCompress?.model === "string" &&
                      data.delegatedCompress.model.trim().length > 0
                          ? data.delegatedCompress.model.trim()
                          : config.delegatedCompress.model,
                  nudge: {
                      ...config.delegatedCompress.nudge,
                      ...data.delegatedCompress?.nudge,
                  },
              },
        enabled: data.enabled ?? config.enabled,
        debug: data.debug ?? config.debug,
        pruneNotification: data.pruneNotification ?? config.pruneNotification,
        pruneNotificationType: data.pruneNotificationType ?? config.pruneNotificationType,
        commands: mergeCommands(config.commands, data.commands as any),
        turnProtection: {
            enabled: data.turnProtection?.enabled ?? config.turnProtection.enabled,
            turns: data.turnProtection?.turns ?? config.turnProtection.turns,
        },
        protectedFilePatterns: [
            ...new Set([...config.protectedFilePatterns, ...(data.protectedFilePatterns ?? [])]),
        ],
        ignoreInstructionPatterns:
            validateConfigTypes({ ignoreInstructionPatterns: data.ignoreInstructionPatterns })
                .length === 0 && Array.isArray(data.ignoreInstructionPatterns)
                ? [...(config.ignoreInstructionPatterns ?? []), ...data.ignoreInstructionPatterns]
                : [...(config.ignoreInstructionPatterns ?? [])],
    }
}

function scheduleParseWarning(ctx: PluginInput, title: string, message: string): void {
    setTimeout(() => {
        try {
            ctx.client.tui.showToast({
                body: {
                    title,
                    message,
                    variant: "warning",
                    duration: 7000,
                },
            })
        } catch {}
    }, 7000)
}

export function getConfig(ctx: PluginInput): PluginConfig {
    let config = deepCloneConfig(defaultConfig)
    const configPaths = getConfigPaths(ctx)

    if (!configPaths.global) {
        createDefaultConfig()
    }

    const layers: Array<{ path: string | null; name: string; isProject: boolean }> = [
        { path: configPaths.global, name: "config", isProject: false },
        { path: configPaths.configDir, name: "configDir config", isProject: true },
        { path: configPaths.project, name: "project config", isProject: true },
    ]

    for (const layer of layers) {
        if (!layer.path) {
            continue
        }

        const result = loadConfigFile(layer.path)
        if (result.parseError) {
            scheduleParseWarning(
                ctx,
                `DCP: Invalid ${layer.name}`,
                `${layer.path}\n${result.parseError}\nUsing previous/default values`,
            )
            continue
        }

        if (!result.data) {
            continue
        }

        showConfigWarnings(ctx, layer.path, result.data, layer.isProject)
        config = mergeLayer(config, result.data)
    }

    return config
}
