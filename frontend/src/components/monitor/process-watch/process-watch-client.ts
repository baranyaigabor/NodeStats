import { processWatchListSchema, processWatchSchema, type ProcessWatch } from '@fullstack-starter/shared'
import { monitor } from '../data'

const WATCHES_PATH = '/anomaly/watches'

/**
 * Reads every process the account watches.
 * @param signal Cancels the read when the view goes away.
 */
export async function readProcessWatches(signal?: AbortSignal): Promise<ProcessWatch[]> {
    return processWatchListSchema.parse(await monitor<unknown>(WATCHES_PATH, 'GET', undefined, signal)).watches
}

/**
 * Starts watching the memory of a process name on a node. Watching a name twice returns the same watch.
 * @param nodeId The node.
 * @param processName Name of the process.
 */
export async function addProcessWatch(nodeId: string, processName: string): Promise<ProcessWatch> {
    return processWatchSchema.parse(await monitor<unknown>(WATCHES_PATH, 'POST', { nodeId, processName }))
}

/**
 * Stops a watch.
 * @param watchId The watch.
 */
export async function removeProcessWatch(watchId: string): Promise<void> {
    await monitor<unknown>(`${WATCHES_PATH}/${encodeURIComponent(watchId)}`, 'DELETE')
}
