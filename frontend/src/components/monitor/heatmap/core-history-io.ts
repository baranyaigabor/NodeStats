/**
 * Binds the heatmap history loader to the monitor API or, for the local desktop node, to the local collector.
 * @module
 */
import type { MonitorHistoryRange, MonitorSeries } from '@fullstack-starter/shared'
import { desktopPlatform } from '@/lib/native/desktop'
import { monitor } from '../data'
import { timeRangeBounds } from '../timeRange'
import type { CoreHistoryIo } from './core-history'

/** Inputs that decide which window a load covers. */
export interface CoreHistorySource {
    readonly nodeId: string
    readonly local: boolean
    readonly range: MonitorHistoryRange
}

/** Error text for a window that ends before it starts. */
export const EMPTY_WINDOW_MESSAGE = 'The selected time window is empty.'

/**
 * Creates the history source of one load. Every batch of the load reads the same window, which is fixed when
 * the source is created.
 * @param source Node, locality and range.
 * @throws When the window is empty.
 */
export function coreHistoryIo({ nodeId, local, range }: CoreHistorySource): CoreHistoryIo {
    const { start, end } = timeRangeBounds(range)
    if (!(end > start)) throw new Error(EMPTY_WINDOW_MESSAGE)
    const relative = typeof range === 'string'
    return {
        batch(keys, signal): Promise<MonitorSeries> {
            if (local) return desktopPlatform()!.localSeries(start, end, [...keys], relative)
            const query = new URLSearchParams(
                relative
                    ? { range, keys: keys.join(',') }
                    : { from: new Date(start).toISOString(), to: new Date(end).toISOString(), keys: keys.join(',') },
            )
            return monitor<MonitorSeries>(`/nodes/${nodeId}/history/batch?${query}`, 'GET', undefined, signal)
        },
    }
}
