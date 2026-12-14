/**
 * Binds the comparison loaders to the monitor API. Every call goes through the signed-in session, so the
 * server decides which nodes the account may read.
 * @module
 */
import type { MonitorSeries, WorkloadActions } from '@fullstack-starter/shared'
import { monitor } from '../data'
import type { CompareIo, ReadingInfo } from './compare-data'
import type { LogCacheIo } from './snapshot-logs'

interface LiveReadings {
    readonly metrics: readonly ReadingInfo[]
}

/** History and readings of the monitor API for {@link CompareIo}. */
export const monitorCompareIo: CompareIo = {
    async readings(nodeId, signal) {
        const live = await monitor<LiveReadings>(`/nodes/${nodeId}/live`, 'GET', undefined, signal)
        return live.metrics.map(({ key, label, unit }) => ({ key, label, unit }))
    },
    history(nodeId, window, keys, signal) {
        const query = new URLSearchParams({ from: window.from, to: window.to, keys: keys.join(',') })
        return monitor<MonitorSeries>(`/nodes/${nodeId}/history/batch?${query}`, 'GET', undefined, signal)
    },
}

/** Read-only access to the live workload log cache for the snapshot export. */
export const monitorLogCacheIo: LogCacheIo = {
    actions(nodeId, workloadId, signal) {
        const query = new URLSearchParams({ target: workloadId })
        return monitor<WorkloadActions>(`/nodes/${nodeId}/workload-actions?${query}`, 'GET', undefined, signal)
    },
}
