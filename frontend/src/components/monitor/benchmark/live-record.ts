import {
    BenchmarkSectionSchema,
    type BenchmarkLive,
    type BenchmarkMode,
    type BenchmarkSeries,
} from '@fullstack-starter/shared'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import type { NodeSection } from '@/lib/monitor/sections/section-model'
import { formatMetric } from './benchmark-model'
import { formatDuration } from '../operation-format'
import { seriesToChartRows, sourceLabel, type ChartMarker, type StressChartRow } from './stress-report-model'

/** How long a live record may stay unchanged before the view says the agent stopped refreshing it. */
export const LIVE_STALE_MS = 45_000

/** The cool-down marker label of the chart. */
export const COOL_DOWN_MARKER = 'Cool-down'

/** What the live chart draws, from the live record of the agent. */
export type LiveChart = {
    rows: StressChartRow[]
    markers: ChartMarker[]
    workloads: { case: string; unit: string; burst: number }[]
    temperatureGroups: string[]
    fan: boolean
    firstSecond: number
}

/**
 * Reads the live record out of the `benchmark` section. A section that carries no live record, a payload this client
 * cannot read and a section without data all read as no record.
 * @param section The section of the node, or `undefined` while it loads.
 */
export function liveRecordOf(section: NodeSection | undefined): BenchmarkLive | undefined {
    return parseSectionPayload(section, BenchmarkSectionSchema)?.live
}

/**
 * The live record of one run. A record of another run, for example the one that just ended, is not the view of this one.
 * @param record The record the section carries.
 * @param runId The run that is active.
 * @param mode The kind of the active run: only a stress test publishes a series.
 */
export function liveRecordForRun(
    record: BenchmarkLive | undefined,
    runId: string | undefined,
    mode: BenchmarkMode,
): BenchmarkLive | undefined {
    return record && runId !== undefined && mode === 'stress' && record.runId === runId ? record : undefined
}

/**
 * Whether the agent stopped refreshing the record: it did not change for {@link LIVE_STALE_MS}. The age is counted on
 * this clock from the moment the record last changed, so a clock that differs from the agent's does not matter.
 * @param changedAtMs When the record last changed, on this clock.
 * @param nowMs The current time.
 */
export function liveRecordStale(changedAtMs: number, nowMs: number): boolean {
    return nowMs - changedAtMs > LIVE_STALE_MS
}

function hasValues(series: BenchmarkSeries): boolean {
    return series.fanRpm.some((value) => value !== null)
}

function coolDownMarker(live: BenchmarkLive): ChartMarker[] {
    const { series } = live
    if (series.loadPoints >= series.points) return []
    return [
        {
            second: live.windowStartSeconds + series.loadPoints * series.intervalSeconds,
            label: COOL_DOWN_MARKER,
        },
    ]
}

/**
 * The throttle point and the cool-down start of a running test as markers of the chart. The throttle point is only
 * known after a rolling median of ten seconds, and it moves while the speed recovers, so it is drawn only while it is
 * known.
 * @param live The live record.
 */
export function liveMarkers(live: BenchmarkLive): ChartMarker[] {
    const throttles = live.workloads.flatMap((workload) =>
        workload.timeToThrottleSeconds === undefined
            ? []
            : [{ second: workload.timeToThrottleSeconds, label: `${sourceLabel(workload.case)} throttles` }],
    )
    return [...throttles, ...coolDownMarker(live)].sort((left, right) => left.second - right.second)
}

/**
 * Lays the window of a running test out for the chart: throughput as a share of the burst, temperature and fan on
 * their own axes, in seconds since the load started.
 * @param live The live record.
 */
export function liveChart(live: BenchmarkLive): LiveChart {
    const rows = seriesToChartRows(live.series, live, live.windowStartSeconds)
    return {
        rows,
        markers: liveMarkers(live),
        workloads: live.workloads,
        temperatureGroups: live.series.temperatureCelsius
            .filter((entry) => entry.values.some((value) => value !== null))
            .map((entry) => entry.group),
        fan: hasValues(live.series),
        firstSecond: live.windowStartSeconds,
    }
}

/**
 * What a running test knows about its speed so far, one sentence per workload: the burst once ten seconds were
 * measured and whether the speed fell under 90% of it for good.
 * @param live The live record.
 */
export function liveFindings(live: BenchmarkLive): string[] {
    if (live.workloads.length === 0) return ['The burst speed is known after the first ten seconds of load.']
    return live.workloads.map((workload) => {
        const burst = `${sourceLabel(workload.case)} burst ${formatMetric(workload.burst, workload.unit)}`
        return workload.timeToThrottleSeconds === undefined
            ? `${burst}, no throttling so far`
            : `${burst}, throttling since ${formatDuration(workload.timeToThrottleSeconds * 1000)}`
    })
}

/**
 * Whether the window shows only part of the run, which the view says so the left edge is not read as the start.
 * @param live The live record.
 */
export function liveWindowCutsTheStart(live: BenchmarkLive): boolean {
    return live.windowStartSeconds > 0
}
