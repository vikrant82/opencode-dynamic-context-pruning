import type { CompressionBlock, PruneMessagesState } from "../state"

export interface CompressionTarget {
    displayId: number
    runId: number
    topic: string
    compressedTokens: number
    durationMs: number
    blocks: CompressionBlock[]
}

function buildTarget(block: CompressionBlock): CompressionTarget {
    return {
        displayId: block.blockId,
        runId: block.runId,
        topic: block.topic,
        compressedTokens: block.compressedTokens,
        durationMs: block.durationMs,
        blocks: [block],
    }
}

export function getActiveCompressionTargets(
    messagesState: PruneMessagesState,
): CompressionTarget[] {
    return Array.from(messagesState.activeBlockIds)
        .map((blockId) => messagesState.blocksById.get(blockId))
        .filter((block): block is CompressionBlock => !!block && block.active)
        .map(buildTarget)
        .sort((a, b) => a.displayId - b.displayId)
}

export function resolveCompressionTarget(
    messagesState: PruneMessagesState,
    blockId: number,
): CompressionTarget | null {
    const block = messagesState.blocksById.get(blockId)
    if (!block) {
        return null
    }

    return buildTarget(block)
}
