import type { MonitorSeries } from '@fullstack-starter/shared'
import { desktopPlatform } from '@/lib/native/desktop'
import { monitor } from '../data'
import type { SeriesReader } from './benchmark-run-context'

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
