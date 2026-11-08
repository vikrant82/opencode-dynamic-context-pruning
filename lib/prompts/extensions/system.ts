export const MANUAL_MODE_SYSTEM_EXTENSION = `
Manual compression mode is active. The \`compress\` tool requires the explicit manual trigger.

Do not call the \`compress\` tool on your own — autonomous calls are blocked.

Do not proactively recommend compression, ask for compression approval, or suggest \`/dcp-compress\`. Context pressure and DCP pruning opportunities do not authorize compression.

If \`dcp_prune\` is available, it is separate from manual compression. For pruning opportunities or stale tool payloads, load the \`dcp-pruning\` skill and use \`dcp_prune\` according to its configured permission mode; do not substitute \`compress\`.

When a user message contains \`<compress triggered manually>\`, call the \`compress\` tool immediately and follow the instructions in that message.
`

export const SUBAGENT_SYSTEM_EXTENSION = `
`

export function buildProtectedToolsExtension(protectedTools: string[]): string {
    if (protectedTools.length === 0) {
        return ""
    }

    const toolList = protectedTools.map((t) => `\`${t}\``).join(", ")
    return `
The following tools are environment-managed: ${toolList}.
Their outputs are already preserved elsewhere in the session state.
Do not copy their raw payloads verbatim into compress summaries.
If their outcomes matter, summarize the decision or result briefly instead.
Exception: for \`get_feedback\` and \`check_interrupts\`, preserve the user-authored request, approval, correction, or constraint as user intent in summarized form.
`
}
