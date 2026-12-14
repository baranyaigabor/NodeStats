import type { Pool } from 'pg'
import { monitorRangeLimit, type MonitorTier } from '@fullstack-starter/shared'
import type { RetentionPolicy } from '../rollup/retention-policy.js'
import { findGaps, type TimeGap } from './history-gaps.js'
import { planHistory, sourceCadenceSeconds } from './history-plan.js'
import { readSeriesPoints, type SeriesPoint } from './history-query.js'

const WORKLOAD_KEY_PREFIX = 'workload.'

/** A request for the binned series of several metrics of one node over a window. */
export interface SeriesRequest {
    nodeId: string
    keys: string[]
    startMs: number
    endMs: number
    nowMs: number
    relativeSeconds: number | null
    refreshIntervalMs: number | null
    percentiles: boolean
    policy: RetentionPolicy
}

/** Binned series together with the tier and resolution that served them and the gaps of each series. Keys without gaps are omitted. */
export interface SeriesResult {
    from: Date
    to: Date
    resolutionSeconds: number
    tier: MonitorTier
    series: Record<string, SeriesPoint[]>
    gaps: Record<string, TimeGap[]>
}

function describeGaps(
    series: Record<string, SeriesPoint[]>,
    request: SeriesRequest,
    resolutionSeconds: number,
): Record<string, TimeGap[]> {
    return Object.fromEntries(
        Object.entries(series)
            .map(([key, points]) => [
                key,
                findGaps({
                    pointTimesMs: points.map((point) => point.at.getTime()),
                    resolutionMs: resolutionSeconds * 1000,
                    windowStartMs: request.startMs,
                    windowEndMs: request.endMs,
                }),
            ])
            .filter(([, gaps]) => gaps.length > 0),
    )
}

/**
 * Reads a series from whichever tiers hold the window and reports how it was served.
 * A window that ends before the longest retained history is answered with empty series.
 */
export async function readSeries(pool: Pool, request: SeriesRequest): Promise<SeriesResult> {
    const workloadOnly = request.keys.every((key) => key.startsWith(WORKLOAD_KEY_PREFIX))
    const { tier, resolutionSeconds } = planHistory({
        startMs: request.startMs,
        endMs: request.endMs,
        nowMs: request.nowMs,
        relativeSeconds: request.relativeSeconds,
        cadenceSeconds: sourceCadenceSeconds(request.refreshIntervalMs, workloadOnly),
        policy: request.policy,
    })
    const from = new Date(request.startMs)
    const to = new Date(request.endMs)
    const expired = request.endMs < request.nowMs - monitorRangeLimit * 1000
    const series = expired
        ? Object.fromEntries(request.keys.map((key) => [key, [] as SeriesPoint[]]))
        : await readSeriesPoints(pool, {
              nodeId: request.nodeId,
              keys: request.keys,
              from,
              to,
              resolutionSeconds,
              percentiles: request.percentiles,
          })
    return { from, to, resolutionSeconds, tier, series, gaps: describeGaps(series, request, resolutionSeconds) }
}
