import { getToolPermissionNames } from "./protected-patterns"

export type PermissionAction = "ask" | "allow" | "deny"

export type PermissionValue = PermissionAction | Record<string, PermissionAction>

export type PermissionRule = {
    permission: string
    pattern: string
    action: PermissionAction
}

export type PermissionConfig =
    | Record<string, PermissionValue>
    | PermissionRule[]
    | PermissionAction
    | undefined

export interface HostPermissionSnapshot {
    global: PermissionConfig
    agents: Record<string, PermissionConfig>
    mcpServers?: string[]
    instructions?: string[]
    agentPrompts?: Record<string, string>
    seenToolDefinitions?: Map<string, { description: string; parameters: unknown }>
}

const findLastMatchingRule = (
    rules: PermissionRule[],
    predicate: (rule: PermissionRule) => boolean,
): PermissionRule | undefined => {
    for (let index = rules.length - 1; index >= 0; index -= 1) {
        const rule = rules[index]
        if (rule && predicate(rule)) {
            return rule
        }
    }

    return undefined
}

const wildcardMatch = (value: string, pattern: string): boolean => {
    if (typeof value !== "string" || typeof pattern !== "string") return false
    const normalizedValue = value.replaceAll("\\", "/")
    let escaped = pattern
        .replaceAll("\\", "/")
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*")
        .replace(/\?/g, ".")

    if (escaped.endsWith(" .*")) {
        escaped = escaped.slice(0, -3) + "( .*)?"
    }

    const flags = process.platform === "win32" ? "si" : "s"
    return new RegExp(`^${escaped}$`, flags).test(normalizedValue)
}

export const getPermissionRules = (permissionConfigs: PermissionConfig[]): PermissionRule[] => {
    const rules: PermissionRule[] = []
    for (const permissionConfig of permissionConfigs) {
        if (!permissionConfig) {
            continue
        }
        if (typeof permissionConfig === "string") {
            rules.push({ permission: "*", pattern: "*", action: permissionConfig })
            continue
        }
        if (Array.isArray(permissionConfig)) {
            for (const rule of permissionConfig) {
                if (!rule || typeof rule !== "object") continue
                const raw = rule as Record<string, unknown>
                const isV2Rule =
                    typeof raw.effect === "string" || typeof raw.resource === "string"
                const permission = isV2Rule ? raw.action : raw.permission
                const pattern = isV2Rule ? (raw.resource ?? "*") : (raw.pattern ?? "*")
                const action = isV2Rule ? raw.effect : raw.action
                if (
                    typeof permission === "string" &&
                    typeof pattern === "string" &&
                    (action === "ask" || action === "allow" || action === "deny")
                ) {
                    rules.push({ permission, pattern, action })
                }
            }
            continue
        }

        for (const [permission, value] of Object.entries(permissionConfig)) {
            if (value === "ask" || value === "allow" || value === "deny") {
                rules.push({ permission, pattern: "*", action: value })
                continue
            }

            for (const [pattern, action] of Object.entries(value)) {
                if (action === "ask" || action === "allow" || action === "deny") {
                    rules.push({ permission, pattern, action })
                }
            }
        }
    }
    return rules
}

export const hasExplicitToolPermission = (
    permissionConfig: PermissionConfig,
    tool: string,
): boolean => {
    if (!permissionConfig || typeof permissionConfig !== "object") return false
    if (Array.isArray(permissionConfig)) {
        return permissionConfig.some((rule) =>
            getToolPermissionNames(tool).includes(rule.permission),
        )
    }
    return getToolPermissionNames(tool).some((alias) =>
        Object.prototype.hasOwnProperty.call(permissionConfig, alias),
    )
}

export const isToolDisabledByPermissions = (
    toolId: string,
    snapshot?: HostPermissionSnapshot,
    agentName?: string,
): boolean => {
    if (!snapshot) return false
    if (toolId === "dcp_opportunity") {
        const explicitOpportunityRule = findLastMatchingRule(
            getPermissionRules([
                snapshot.global,
                agentName ? snapshot.agents[agentName] : undefined,
            ]),
            (rule) => rule.permission === "dcp_opportunity" && rule.pattern === "*",
        )
        if (explicitOpportunityRule) return explicitOpportunityRule.action === "deny"
        return (
            isToolDisabledByPermissions("dcp_prune", snapshot, agentName) &&
            isToolDisabledByPermissions("dcp_compress", snapshot, agentName)
        )
    }
    if (toolId === "dcp_recall") {
        const explicitRecallRule = findLastMatchingRule(
            getPermissionRules([
                snapshot.global,
                agentName ? snapshot.agents[agentName] : undefined,
            ]),
            (rule) => rule.permission === "dcp_recall" && rule.pattern === "*",
        )
        if (explicitRecallRule) return explicitRecallRule.action === "deny"
        return (
            isToolDisabledByPermissions("dcp_prune", snapshot, agentName) &&
            isToolDisabledByPermissions("dcp_compress", snapshot, agentName)
        )
    }
    const permissionNames = getToolPermissionNames(toolId)
    const match = findLastMatchingRule(
        getPermissionRules([
            snapshot.global,
            agentName ? snapshot.agents[agentName] : undefined,
        ]),
        (rule) => permissionNames.some((name) => wildcardMatch(name, rule.permission)),
    )
    return match?.pattern === "*" && match.action === "deny"
}

export const isSkillDisabledByPermissions = (
    skillName: string,
    snapshot?: HostPermissionSnapshot,
    agentName?: string,
): boolean => {
    if (!snapshot) return false
    const match = findLastMatchingRule(
        getPermissionRules([
            snapshot.global,
            agentName ? snapshot.agents[agentName] : undefined,
        ]),
        (rule) =>
            wildcardMatch("skill", rule.permission) && wildcardMatch(skillName, rule.pattern),
    )
    return match?.action === "deny"
}

/** Resolve the last matching host rule for a frozen batch; no permission is mutated. */
export function resolvePruneHostPermission(
    snapshot: HostPermissionSnapshot,
    agent?: string,
    pattern = "*",
    sessionRules: PermissionRule[] = [],
): PermissionAction | undefined {
    return findLastMatchingRule(
        getPermissionRules([
            snapshot.global,
            agent ? snapshot.agents[agent] : undefined,
            sessionRules,
        ]),
        (rule) =>
            wildcardMatch("dcp_prune", rule.permission) && wildcardMatch(pattern, rule.pattern),
    )?.action
}

/** Resolve the last matching host rule for a delegated compress batch; no permission is mutated. */
export function resolveDelegatedCompressHostPermission(
    snapshot: HostPermissionSnapshot,
    agent?: string,
    pattern = "*",
    sessionRules: PermissionRule[] = [],
): PermissionAction | undefined {
    return findLastMatchingRule(
        getPermissionRules([
            snapshot.global,
            agent ? snapshot.agents[agent] : undefined,
            sessionRules,
        ]),
        (rule) =>
            wildcardMatch("dcp_compress", rule.permission) && wildcardMatch(pattern, rule.pattern),
    )?.action
}

/** Resolve explicit dcp_opportunity host/session rules when configured; no permission is mutated. */
export function resolveExplicitOpportunityPermission(
    snapshot: HostPermissionSnapshot,
    agent?: string,
    sessionRules: PermissionRule[] = [],
): PermissionAction | undefined {
    return findLastMatchingRule(
        getPermissionRules([
            snapshot.global,
            agent ? snapshot.agents[agent] : undefined,
            sessionRules,
        ]),
        (rule) => rule.permission === "dcp_opportunity" && wildcardMatch("*", rule.pattern),
    )?.action
}

/** Resolve explicit dcp_recall host/session rules when configured; no permission is mutated. */
export function resolveExplicitRecallPermission(
    snapshot: HostPermissionSnapshot,
    agent?: string,
    sessionRules: PermissionRule[] = [],
): PermissionAction | undefined {
    return findLastMatchingRule(
        getPermissionRules([
            snapshot.global,
            agent ? snapshot.agents[agent] : undefined,
            sessionRules,
        ]),
        (rule) => rule.permission === "dcp_recall" && wildcardMatch("*", rule.pattern),
    )?.action
}
