'use client'

import { useEffect, useState } from 'react'
import type { MonitorHistoryRange, MonitorSeries } from '@fullstack-starter/shared'
import { monitor } from '../data'
import { timeRangeBounds } from '../timeRange'
import { latestPercentile, type PercentileReading } from './io-model'

/** Milliseconds between reads of the percentile while the range moves with the clock. */
const REFRESH_MS = 30_000

/** Percentile of the interval averages of the latency series of one disk, by series key. */
export type LatencyPercentiles = Readonly<Record<string, PercentileReading>>

const NO_PERCENTILES: LatencyPercentiles = {}

function queryOf(range: MonitorHistoryRange, keys: readonly string[]): URLSearchParams {
    const window: Record<string, string> =
        typeof range === 'string'
            ? { range }
            : {
                  from: new Date(timeRangeBounds(range).start).toISOString(),
                  to: new Date(timeRangeBounds(range).end).toISOString(),
              }
    return new URLSearchParams({ ...window, keys: keys.join(','), percentiles: 'true' })
}

/**
 * Reads the percentile of the interval averages of latency series from the history of a node. The server
 * computes it from the distribution of the stored averages, so the result is a percentile of averages and the
 * caller must label it that way. A failed read leaves the percentile out instead of showing a stale or empty one.
 * @param nodeId Node to read.
 * @param keys Latency series keys.
 * @param range Time range of the chart.
 * @param enabled Whether to read at all. The local machine has no percentile source.
 */
export function useLatencyPercentiles(
    nodeId: string,
    keys: readonly string[],
    range: MonitorHistoryRange,
    enabled: boolean,
): LatencyPercentiles {
    const [percentiles, setPercentiles] = useState<LatencyPercentiles>(NO_PERCENTILES)
    const keyList = keys.join(',')
    useEffect(() => {
        if (!enabled) return
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        async function read() {
            try {
                const batch = await monitor<MonitorSeries>(
                    `/nodes/${encodeURIComponent(nodeId)}/history/batch?${queryOf(range, keyList.split(','))}`,
                    'GET',
                    undefined,
                    controller.signal,
                )
                if (controller.signal.aborted) return
                setPercentiles(
                    Object.fromEntries(keyList.split(',').map((key) => [key, latestPercentile(batch.series[key])])),
                )
            } catch {
                if (!controller.signal.aborted) setPercentiles(NO_PERCENTILES)
            }
            if (!controller.signal.aborted && typeof range === 'string') timer = setTimeout(read, REFRESH_MS)
        }
        void read()
        return () => {
            controller.abort()
            clearTimeout(timer)
        }
    }, [enabled, nodeId, keyList, range])
    return enabled ? percentiles : NO_PERCENTILES
}
