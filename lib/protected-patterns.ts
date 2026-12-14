import type { SessionState, WithParts } from "./state/types"
import { posix } from "node:path"

function normalizePath(input: string): string {
    let normalized = posix.normalize(input.replaceAll("\\", "/"))
    if (normalized.startsWith("./") && normalized !== ".") {
        normalized = normalized.slice(2)
    }
    if (normalized.length > 1 && normalized.endsWith("/")) {
        normalized = normalized.replace(/\/+$/, "")
    }
    return normalized
}

function normalizePattern(pattern: string): string {
    let normalized = pattern.replaceAll("\\", "/")
    if (normalized.startsWith("./") && normalized !== ".") {
        normalized = normalized.slice(2)
    }
    return normalized
}

function escapeRegExpChar(ch: string): string {
    return /[\\.^$+{}()|\[\]]/.test(ch) ? `\\${ch}` : ch
}

export function matchesGlob(inputPath: string, pattern: string): boolean {
    if (!pattern) return false

    const input = normalizePath(inputPath)
    const pat = normalizePattern(pattern)

    let regex = "^"

    for (let i = 0; i < pat.length; i++) {
        const ch = pat[i]

        if (ch === "*") {
            const next = pat[i + 1]
            if (next === "*") {
                const after = pat[i + 2]
                if (after === "/") {
                    // **/  (zero or more directories)
                    regex += "(?:.*/)?"
                    i += 2
                    continue
                }

                // **
                regex += ".*"
                i++
                continue
            }

            // *
            regex += "[^/]*"
            continue
        }

        if (ch === "?") {
            regex += "[^/]"
            continue
        }

        if (ch === "/") {
            regex += "/"
            continue
        }

        regex += escapeRegExpChar(ch)
    }

    regex += "$"

    return new RegExp(regex).test(input)
}

export function isInstructionPathIgnored(
    filePath: string,
    patterns: readonly string[] = [],
): boolean {
    const normalized = typeof filePath === "string" ? filePath.trim() : ""
    if (!normalized || !patterns || patterns.length === 0) return false

    let ignored = false
    for (const rawPattern of patterns) {
        if (typeof rawPattern !== "string") continue
        const trimmed = rawPattern.trim()
        if (!trimmed) continue
        const negated = trimmed.startsWith("!")
        const glob = (negated ? trimmed.slice(1) : trimmed).trim()
        if (!glob) continue
        if (matchesGlob(normalized, glob)) {
            ignored = !negated
        }
    }

    return ignored
}

const TOOL_NAME_ALIAS_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
    ["task", "subagent"],
    ["bash", "shell"],
    ["apply_patch", "patch"],
    ["peer_start", "mcp_opencode-peer_peer_start"],
    ["peer_send", "mcp_opencode-peer_peer_send"],
]

const TOOL_ALIASES_BY_NAME = new Map<string, ReadonlyArray<string>>(
    TOOL_NAME_ALIAS_GROUPS.flatMap((group) => group.map((name) => [name, group] as const)),
)

const EDIT_PERMISSION_TOOLS = new Set(["edit", "write", "patch", "apply_patch", "multiedit"])

export function getToolNameAliases(toolName: string): ReadonlyArray<string> {
    if (!toolName) return []
    return TOOL_ALIASES_BY_NAME.get(toolName) ?? [toolName]
}

export function getToolPermissionNames(toolName: string): ReadonlyArray<string> {
    if (!toolName) return []
    const aliases = getToolNameAliases(toolName)
    if (EDIT_PERMISSION_TOOLS.has(toolName) && !aliases.includes("edit")) {
        return [...aliases, "edit"]
    }
    return aliases
}

export function canonicalizeToolName(toolName: string): string {
    return TOOL_ALIASES_BY_NAME.get(toolName)?.[0] ?? toolName
}

export function isSubagentToolName(toolName: string | undefined | null): boolean {
    return toolName === "task" || toolName === "subagent"
}

export function isPeerDispatchToolName(toolName: string | undefined | null): boolean {
    return (
        toolName === "peer_start" ||
        toolName === "peer_send" ||
        toolName === "mcp_opencode-peer_peer_start" ||
        toolName === "mcp_opencode-peer_peer_send"
    )
}

export function isShellToolName(toolName: string | undefined | null): boolean {
    return toolName === "bash" || toolName === "shell"
}

export function isPatchToolName(toolName: string | undefined | null): boolean {
    return toolName === "apply_patch" || toolName === "patch"
}

export const SELF_PROTECTED_DCP_TOOLS = new Set([
    "dcp_prune",
    "dcp_compress",
    "dcp_opportunity",
])
export const BREADCRUMB_INPUT_TOOLS = new Set([
    "read",
    "grep",
    "glob",
    "bash",
    "shell",
    "serena_find_symbol",
    "serena_get_symbols_overview",
    "serena_find_referencing_symbols",
    "serena_find_incoming_calls",
    "serena_find_outgoing_calls",
    "serena_find_declaration",
    "serena_find_implementations",
    "serena_get_hover_info",
    "serena_search_for_pattern",
    "serena_list_memories",
    "serena_read_memory",
    "skill",
    "todoread",
    "dcp_recall",
])
export const WORKING_SET_OUTPUT_TOOLS = new Set([
    "read",
    "serena_find_symbol",
    "serena_get_symbols_overview",
    "serena_find_referencing_symbols",
    "serena_find_incoming_calls",
    "serena_find_outgoing_calls",
    "serena_find_declaration",
    "serena_find_implementations",
    "serena_get_hover_info",
    "serena_read_memory",
])
export const BUILTIN_PROTECTED_SKILLS = ["dcp-pruning"] as const

export function isWorkingSetOutputTool(toolName: string | undefined | null): boolean {
    return typeof toolName === "string" && WORKING_SET_OUTPUT_TOOLS.has(toolName)
}

export function isSelfProtectedDcpTool(toolName: string | undefined | null): boolean {
    return typeof toolName === "string" && SELF_PROTECTED_DCP_TOOLS.has(toolName)
}

/**
 * Shell, lookup, and skill tools whose inputs act as navigation/breadcrumb context
 * (`command`, `filePath`, `pattern`, symbol `name_path`, skill `name`) and remain
 * preserved across both completed and failed calls—even under `--tool-arguments` or
 * default pruning—while keeping completed outputs 100% prunable.
 */
export function isBreadcrumbInputTool(toolName: string | undefined | null): boolean {
    return typeof toolName === "string" && BREADCRUMB_INPUT_TOOLS.has(toolName)
}

export function getSkillNamesFromParameters(parameters: unknown): string[] {
    if (typeof parameters !== "object" || parameters === null) {
        return []
    }
    const params = parameters as Record<string, unknown>
    const names: string[] = []
    for (const key of ["id", "name"] as const) {
        const value = params[key]
        if (typeof value === "string" && value.trim().length > 0) {
            const trimmed = value.trim()
            if (!names.includes(trimmed)) {
                names.push(trimmed)
            }
        }
    }
    return names
}

export function isSkillNameProtected(
    skillName: string | undefined | null,
    patterns: readonly string[] = [],
): boolean {
    const normalized = typeof skillName === "string" ? skillName.trim() : ""
    if (!normalized) return false
    const effectivePatterns = [...BUILTIN_PROTECTED_SKILLS, ...patterns]
    for (const pattern of effectivePatterns) {
        if (!pattern) continue
        if (GLOB_CHARS.test(pattern)) {
            if (matchesGlob(normalized, pattern)) return true
        } else if (normalized === pattern) {
            return true
        }
    }
    return false
}

export function resolveProtectedSkillName(
    primaryParameters: unknown,
    fallbackParameters: unknown,
    patterns: readonly string[] = [],
): string | undefined {
    for (const candidate of [
        ...getSkillNamesFromParameters(primaryParameters),
        ...getSkillNamesFromParameters(fallbackParameters),
    ]) {
        if (isSkillNameProtected(candidate, patterns)) {
            return candidate
        }
    }
    return undefined
}

const SKILL_CONTENT_BLOCK_REGEX =
    /<skill_content\b[^>]*\bname=["']([^"']+)["'][^>]*>[\s\S]*?<\/skill_content>/gi

export function extractProtectedSkillBlocks(
    text: string,
    patterns: readonly string[] = [],
): Array<{ skillName: string; content: string }> {
    if (!text || !text.includes("<skill_content")) {
        return []
    }
    const found: Array<{ skillName: string; content: string }> = []
    const regex = new RegExp(SKILL_CONTENT_BLOCK_REGEX)
    let match: RegExpExecArray | null
    while ((match = regex.exec(text)) !== null) {
        const skillName = match[1]?.trim()
        if (skillName && isSkillNameProtected(skillName, patterns)) {
            found.push({ skillName, content: match[0] })
        }
    }
    return found
}

export interface ProtectedSkillLoad {
    skillName: string
    skillOutputText: string
    sourceId: string
    messageId: string
    activeBlockIds: number[]
}

export function collectLatestProtectedSkillLoads(
    state: Pick<SessionState, "lastCompaction" | "prune" | "toolParameters">,
    config?: { prune?: { protectedSkills?: readonly string[] } },
    messages: WithParts[] = [],
    prunedOutputPlaceholder = "[Output removed to save context]",
): ProtectedSkillLoad[] {
    const patterns = config?.prune?.protectedSkills ?? []
    const latestBySkill = new Map<string, ProtectedSkillLoad>()
    const indexByMessageId = new Map<string, number>()
    for (let i = 0; i < messages.length; i++) {
        const id = messages[i]?.info?.id
        if (id) indexByMessageId.set(id, i)
    }

    const findOwningActiveBlock = (activeBlockIds: readonly number[]) => {
        for (const candidateBlockId of activeBlockIds) {
            const candidateBlock = state.prune?.messages?.blocksById?.get(candidateBlockId)
            if (
                candidateBlock?.active === true &&
                state.prune?.messages?.activeByAnchorMessageId?.get(
                    candidateBlock.anchorMessageId,
                ) === candidateBlockId
            ) {
                return candidateBlock
            }
        }
        return undefined
    }

    const shouldKeepPinnedCompressedLoad = (
        skillName: string,
        msgIndex: number,
        msgCreatedAt: number | undefined,
        activeBlockIds: readonly number[],
    ): boolean => {
        if (activeBlockIds.length > 0) return false
        const prev = latestBySkill.get(skillName)
        if (!prev || prev.activeBlockIds.length === 0) return false
        const prevBlock = findOwningActiveBlock(prev.activeBlockIds)
        if (!prevBlock) return false
        const compressIdx = prevBlock.compressMessageId
            ? indexByMessageId.get(prevBlock.compressMessageId)
            : undefined
        if (compressIdx !== undefined) {
            return msgIndex > compressIdx
        }
        if (typeof prevBlock.createdAt === "number" && typeof msgCreatedAt === "number") {
            return msgCreatedAt > prevBlock.createdAt
        }
        return false
    }

    for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
        const msg = messages[msgIndex]!
        if (
            msg?.info?.time?.created !== undefined &&
            msg.info.time.created < state.lastCompaction
        ) {
            continue
        }
        const msgId = msg?.info?.id
        const pruneEntry = msgId
            ? state.prune?.messages?.byMessageId?.get(msgId)
            : undefined
        const activeBlockIds = pruneEntry?.activeBlockIds ? [...pruneEntry.activeBlockIds] : []
        const parts = Array.isArray(msg?.parts) ? msg.parts : []

        for (const part of parts) {
            if (!part) continue
            if (
                part.type === "tool" &&
                part.tool === "skill" &&
                typeof part.callID === "string" &&
                part.callID
            ) {
                const cached = state.toolParameters?.get(part.callID)
                const status = part.state?.status ?? cached?.status
                if (status !== "completed") continue
                const rawOutput =
                    part.state && "output" in part.state && typeof part.state.output === "string"
                        ? part.state.output
                        : ""
                if (!rawOutput.trim() || rawOutput === prunedOutputPlaceholder) continue

                let skillName = resolveProtectedSkillName(
                    part.state?.input,
                    cached?.parameters,
                    patterns,
                )
                if (!skillName) {
                    const blocks = extractProtectedSkillBlocks(rawOutput, patterns)
                    skillName = blocks[0]?.skillName
                }
                if (!skillName) continue
                if (
                    shouldKeepPinnedCompressedLoad(
                        skillName,
                        msgIndex,
                        msg?.info?.time?.created,
                        activeBlockIds,
                    )
                ) {
                    continue
                }
                latestBySkill.delete(skillName)
                latestBySkill.set(skillName, {
                    skillName,
                    skillOutputText: rawOutput,
                    sourceId: part.callID,
                    messageId: msgId ?? part.callID,
                    activeBlockIds,
                })
                continue
            }

            if (
                msg.info?.role === "user" &&
                part.type === "text" &&
                typeof part.text === "string" &&
                !(part as any).ignored &&
                ((part as any).synthetic === true || /^\s*<skill_content\b/i.test(part.text))
            ) {
                const blocks = extractProtectedSkillBlocks(part.text, patterns)
                for (const block of blocks) {
                    if (
                        shouldKeepPinnedCompressedLoad(
                            block.skillName,
                            msgIndex,
                            msg?.info?.time?.created,
                            activeBlockIds,
                        )
                    ) {
                        continue
                    }
                    latestBySkill.delete(block.skillName)
                    latestBySkill.set(block.skillName, {
                        skillName: block.skillName,
                        skillOutputText: block.content,
                        sourceId: part.id || msgId || block.skillName,
                        messageId: msgId ?? part.id ?? block.skillName,
                        activeBlockIds,
                    })
                }
            }
        }
    }

    return [...latestBySkill.values()]
}

export function collectProtectedSkillCallIds(
    state: Pick<SessionState, "lastCompaction" | "prune" | "toolParameters">,
    config?: { prune?: { protectedSkills?: readonly string[] } },
    messages: WithParts[] = [],
): Set<string> {
    const patterns = config?.prune?.protectedSkills ?? []
    const latestBySkill = new Map<string, string>()
    const latestCompletedBySkill = new Set<string>()

    if (messages.length > 0) {
        for (const msg of messages) {
            if (
                msg?.info?.time?.created !== undefined &&
                msg.info.time.created < state.lastCompaction
            ) {
                continue
            }
            const parts = Array.isArray(msg?.parts) ? msg.parts : []
            for (const part of parts) {
                if (!part) continue
                if (
                    part.type === "tool" &&
                    typeof part.callID === "string" &&
                    part.callID &&
                    part.tool === "skill"
                ) {
                    const cached = state.toolParameters?.get(part.callID)
                    const status = part.state?.status ?? cached?.status
                    if (status !== "completed" && status !== "error") continue
                    let skillName = resolveProtectedSkillName(
                        part.state?.input,
                        cached?.parameters,
                        patterns,
                    )
                    if (
                        !skillName &&
                        status === "completed" &&
                        part.state &&
                        "output" in part.state &&
                        typeof part.state.output === "string"
                    ) {
                        skillName = extractProtectedSkillBlocks(part.state.output, patterns)[0]
                            ?.skillName
                    }
                    if (!skillName) continue
                    if (status === "completed" || !latestCompletedBySkill.has(skillName)) {
                        latestBySkill.set(skillName, part.callID)
                        if (status === "completed") {
                            latestCompletedBySkill.add(skillName)
                        }
                    }
                    continue
                }

                if (
                    msg.info?.role === "user" &&
                    part.type === "text" &&
                    typeof part.text === "string" &&
                    !(part as any).ignored &&
                    ((part as any).synthetic === true || /^\s*<skill_content\b/i.test(part.text))
                ) {
                    for (const block of extractProtectedSkillBlocks(part.text, patterns)) {
                        latestBySkill.delete(block.skillName)
                        latestCompletedBySkill.add(block.skillName)
                    }
                }
            }
        }
    } else if (state.toolParameters) {
        for (const [id, entry] of state.toolParameters) {
            if (entry.tool !== "skill") continue
            if (entry.status !== "completed" && entry.status !== "error") continue
            const skillName = resolveProtectedSkillName(entry.parameters, undefined, patterns)
            if (!skillName) continue
            if (entry.status === "completed" || !latestCompletedBySkill.has(skillName)) {
                latestBySkill.set(skillName, id)
                if (entry.status === "completed") {
                    latestCompletedBySkill.add(skillName)
                }
            }
        }
    }

    return new Set(latestBySkill.values())
}

export function getFilePathsFromParameters(tool: string, parameters: unknown): string[] {
    if (typeof parameters !== "object" || parameters === null) {
        return []
    }

    const paths: string[] = []
    const params = parameters as Record<string, unknown>

    // Patch tools identify changed files in their patch body, including moved files.
    if (isPatchToolName(tool)) {
        const pathRegex = /\*\*\* (?:(?:Add|Delete|Update) File|Move to): ([^\n\r]+)/g
        for (const patch of [params.patchText, params.patch]) {
            if (typeof patch !== "string") continue
            let match
            while ((match = pathRegex.exec(patch)) !== null) {
                paths.push(match[1].trim())
            }
            pathRegex.lastIndex = 0
        }
    }

    // multiedit accepts paths at both the request and individual edit levels.
    if (tool === "multiedit") {
        if (Array.isArray(params.edits)) {
            for (const edit of params.edits) {
                if (!edit || typeof edit !== "object" || Array.isArray(edit)) continue
                const editParams = edit as Record<string, unknown>
                for (const key of ["filePath", "path"]) {
                    if (typeof editParams[key] === "string") paths.push(editParams[key])
                }
            }
        }
    }

    // OpenCode v2 uses path; v1 and several MCP tools use filePath/relative_path.
    for (const key of ["filePath", "path", "relative_path"]) {
        if (typeof params[key] === "string") {
            paths.push(params[key])
        }
    }

    // Return unique non-empty paths
    return [...new Set(paths.map((path) => path.trim()))].filter((path) => path.length > 0)
}

export function isFilePathProtected(
    filePaths: string[],
    patterns: string[],
    workingDirectory?: string,
): boolean {
    if (!filePaths || filePaths.length === 0) return false
    if (!patterns || patterns.length === 0) return false

    const normalizedPatterns = patterns.map(normalizePattern)
    const normWorkingDir = workingDirectory ? normalizePath(workingDirectory) : undefined
    return filePaths.some((filePath) => {
        const normPath = normalizePath(filePath)
        const candidates = [normPath]
        if (normWorkingDir) {
            const resolvedPath = posix.isAbsolute(normPath)
                ? normPath
                : normalizePath(posix.join(normWorkingDir, normPath))
            candidates.push(resolvedPath)
            const workingPrefix = normWorkingDir === "/" ? "/" : `${normWorkingDir}/`
            if (resolvedPath === normWorkingDir) {
                candidates.push(".")
            } else if (resolvedPath.startsWith(workingPrefix)) {
                candidates.push(resolvedPath.slice(workingPrefix.length))
            }
        }
        return [...new Set(candidates)].some((candidate) =>
            normalizedPatterns.some((pattern) => matchesGlob(candidate, pattern)),
        )
    })
}

const GLOB_CHARS = /[*?]/

export function isToolNameProtected(toolName: string, patterns: string[]): boolean {
    if (!toolName || !patterns || patterns.length === 0) return false

    const candidateNames = getToolNameAliases(toolName)
    const exactPatterns: Set<string> = new Set()
    const globPatterns: string[] = []

    for (const pattern of patterns) {
        if (GLOB_CHARS.test(pattern)) {
            globPatterns.push(pattern)
        } else {
            for (const alias of getToolNameAliases(pattern)) {
                exactPatterns.add(alias)
            }
        }
    }

    if (candidateNames.some((name) => exactPatterns.has(name))) {
        return true
    }

    return candidateNames.some((name) =>
        globPatterns.some((pattern) => matchesGlob(name, pattern)),
    )
}
