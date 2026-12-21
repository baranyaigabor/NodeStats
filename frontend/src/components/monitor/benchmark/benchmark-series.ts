import type { MonitorLive, MonitorSeries } from '@fullstack-starter/shared'
import { desktopPlatform } from '@/lib/native/desktop'
import { monitor } from '../data'
import type { SeriesReader } from './benchmark-run-context'
import { liveKeysOf, type LiveKeys } from './load-live'

const MAX_TEMPERATURE_KEYS = 20

/**
 * Reads the metric history of a node between two moments: from the local collector for the local machine, from
 * the server for every other node.
 * @param nodeId The node.
 * @param local Whether the node is the local desktop machine.
 */
export function seriesReaderFor(nodeId: string, local: boolean): SeriesReader {
    return (start, end, keys, signal) => {
        if (local) {
            const platform = desktopPlatform()
            if (!platform) return Promise.reject(new Error('The desktop shell is not available.'))
            return platform.localSeries(start, end, keys, false)
        }
        const query = new URLSearchParams({
            from: new Date(start).toISOString(),
            to: new Date(end).toISOString(),
            keys: keys.join(','),
        })
        return monitor<MonitorSeries>(
            `/nodes/${encodeURIComponent(nodeId)}/history/batch?${query}`,
            'GET',
            undefined,
            signal,
        )
    }
}

/**
 * The temperature keys the host reports right now. Only the local collector's last sample is at hand, so a server
 * node gets none and its slowdown causes go without temperatures.
 * @param local Whether the node is the local desktop machine.
 */
export async function temperatureKeysFor(local: boolean): Promise<string[]> {
    const platform = local ? desktopPlatform() : undefined
    if (!platform) return []
    const { sample } = await platform.localSnapshot()
    return sample.metrics
        .filter(
            (metric) => metric.group === 'temperature' && metric.value !== null && metric.key !== 'temperature.sensor',
        )
        .map(({ key }) => key)
        .slice(0, MAX_TEMPERATURE_KEYS)
}

/**
 * The temperature and fan speed keys the host reports right now, for the live chart of a running load run. The local
 * machine reads them from the last sample of its collector, a server node from its live sample.
 * @param nodeId The node.
 * @param local Whether the node is the local desktop machine.
 * @param signal Cancels the read when the view goes away.
 */
export async function liveKeysFor(nodeId: string, local: boolean, signal?: AbortSignal): Promise<LiveKeys> {
    const metrics = await liveMetricsFor(nodeId, local, signal)
    return liveKeysOf(metrics ?? [])
}

/**
 * The metrics of the live sample of a host: from the last sample of the collector for the local machine, from the
 * live sample of the server for every other node.
 * @param nodeId The node.
 * @param local Whether the node is the local desktop machine.
 * @param signal Cancels the read when the view goes away.
 * @returns The metrics, or `undefined` when the desktop shell is not available.
 */
export async function liveMetricsFor(
    nodeId: string,
    local: boolean,
    signal?: AbortSignal,
): Promise<MonitorLive['metrics'] | undefined> {
    if (local) {
        const platform = desktopPlatform()
        return platform ? (await platform.localSnapshot()).sample.metrics : undefined
    }
    const sample = await monitor<MonitorLive>(`/nodes/${encodeURIComponent(nodeId)}/live`, 'GET', undefined, signal)
    return sample.metrics
}
