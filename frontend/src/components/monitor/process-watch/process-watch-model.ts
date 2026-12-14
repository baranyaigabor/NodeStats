import { MEMORY_PROCESS_WATCH_LIMIT, type MonitorTaskProcess, type ProcessWatch } from '@fullstack-starter/shared'

/** Most process names the selector lists from the latest sample. */
export const SELECTOR_ROW_LIMIT = 15

/** One process name of the latest sample that can be watched. */
export interface ProcessRow {
    readonly name: string
    /** Resident memory of the largest process with this name, in bytes. */
    readonly memoryBytes: number
    /** How many processes of the sample share the name. */
    readonly instances: number
    /** Id of the watch when the name is already watched on this node. */
    readonly watchId?: string
}

/** A watch of this node whose process is not among the processes of the latest sample. */
export interface UnseenWatch {
    readonly id: string
    readonly name: string
}

/** What the selector shows for one node. */
export interface ProcessSelectorView {
    readonly rows: readonly ProcessRow[]
    readonly unseen: readonly UnseenWatch[]
    readonly watchCount: number
    readonly limitReached: boolean
}

/** Why a new watch cannot be added, when it cannot. */
export const WATCH_LIMIT_REASON = `You can watch at most ${MEMORY_PROCESS_WATCH_LIMIT} processes across all hosts. Stop watching one first.`

function watchIdsByName(watches: readonly ProcessWatch[], nodeId: string): Map<string, string> {
    return new Map(watches.filter((watch) => watch.nodeId === nodeId).map((watch) => [watch.processName, watch.id]))
}

/**
 * Folds the processes of the sample into one row per name, because a watch follows a name and the server follows
 * the largest process of it. Rows are ordered by memory, largest first, and bounded.
 * @param processes Processes of the latest sample, which is a partial snapshot.
 * @param watchIds Watches of the node by process name.
 * @param limit Most rows to return.
 */
function foldRows(
    processes: readonly MonitorTaskProcess[],
    watchIds: ReadonlyMap<string, string>,
    limit: number,
): ProcessRow[] {
    const byName = new Map<string, { memoryBytes: number; instances: number }>()
    for (const process of processes) {
        const known = byName.get(process.name)
        byName.set(process.name, {
            memoryBytes: Math.max(known?.memoryBytes ?? 0, process.memory),
            instances: (known?.instances ?? 0) + 1,
        })
    }
    return [...byName]
        .map(([name, entry]) => ({ name, ...entry, watchId: watchIds.get(name) }))
        .sort((left, right) => right.memoryBytes - left.memoryBytes || left.name.localeCompare(right.name))
        .slice(0, limit)
}

/**
 * Builds what the process selector shows. A watched name that is missing from the sample is listed on its own and
 * never treated as an exited process, because the sample is a bounded snapshot of the busiest processes.
 * @param processes Processes of the latest sample.
 * @param watches Every watch of the account.
 * @param nodeId The node the selector belongs to.
 * @param limit Most sample rows to list.
 */
export function buildProcessSelector(
    processes: readonly MonitorTaskProcess[],
    watches: readonly ProcessWatch[],
    nodeId: string,
    limit = SELECTOR_ROW_LIMIT,
): ProcessSelectorView {
    const watchIds = watchIdsByName(watches, nodeId)
    const sampled = new Set(processes.map((process) => process.name))
    const unseen = [...watchIds]
        .filter(([name]) => !sampled.has(name))
        .map(([name, id]) => ({ id, name }))
        .sort((left, right) => left.name.localeCompare(right.name))
    return {
        rows: foldRows(processes, watchIds, limit),
        unseen,
        watchCount: watchIds.size,
        limitReached: watches.length >= MEMORY_PROCESS_WATCH_LIMIT,
    }
}
