function normalizePath(input: string): string {
    return input.replaceAll("\\\\", "/")
}

function escapeRegExpChar(ch: string): string {
    return /[\\.^$+{}()|\[\]]/.test(ch) ? `\\${ch}` : ch
}

export function matchesGlob(inputPath: string, pattern: string): boolean {
    if (!pattern) return false

    const input = normalizePath(inputPath)
    const pat = normalizePath(pattern)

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

const TOOL_NAME_ALIAS_GROUPS: ReadonlyArray<ReadonlyArray<string>> = [
    ["task", "subagent"],
    ["bash", "shell"],
    ["apply_patch", "patch"],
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

export function isShellToolName(toolName: string | undefined | null): boolean {
    return toolName === "bash" || toolName === "shell"
}

export function isPatchToolName(toolName: string | undefined | null): boolean {
    return toolName === "apply_patch" || toolName === "patch"
}

export const SELF_PROTECTED_DCP_TOOLS = new Set(["dcp_prune", "dcp_compress"])

export function isSelfProtectedDcpTool(toolName: string | undefined | null): boolean {
    return typeof toolName === "string" && SELF_PROTECTED_DCP_TOOLS.has(toolName)
}

export function getFilePathsFromParameters(tool: string, parameters: unknown): string[] {
    if (typeof parameters !== "object" || parameters === null) {
        return []
    }

    const paths: string[] = []
    const params = parameters as Record<string, any>

    // 1. apply_patch / patch uses patchText with embedded paths
    if (isPatchToolName(tool) && typeof params.patchText === "string") {
        const pathRegex = /\*\*\* (?:Add|Delete|Update) File: ([^\n\r]+)/g
        let match
        while ((match = pathRegex.exec(params.patchText)) !== null) {
            paths.push(match[1].trim())
        }
    }

    // 2. multiedit uses top-level filePath and nested edits array
    if (tool === "multiedit") {
        if (typeof params.filePath === "string") {
            paths.push(params.filePath)
        }
        if (Array.isArray(params.edits)) {
            for (const edit of params.edits) {
                if (edit && typeof edit.filePath === "string") {
                    paths.push(edit.filePath)
                }
            }
        }
    }

    // 3. Default check for common filePath parameter (read, write, edit, etc)
    if (typeof params.filePath === "string") {
        paths.push(params.filePath)
    }

    // Return unique non-empty paths
    return [...new Set(paths)].filter((p) => p.length > 0)
}

export function isFilePathProtected(filePaths: string[], patterns: string[]): boolean {
    if (!filePaths || filePaths.length === 0) return false
    if (!patterns || patterns.length === 0) return false

    return filePaths.some((path) => patterns.some((pattern) => matchesGlob(path, pattern)))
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
