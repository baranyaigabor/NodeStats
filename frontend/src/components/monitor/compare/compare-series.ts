/**
 * Series model of a comparison. Traces keep the resolution, tier and gaps the history API reported: nothing
 * is resampled onto a common grid and a gap is never bridged, so what the chart shows is what was measured.
 * @module
 */
import type { MonitorSeries, MonitorTier } from '@fullstack-starter/shared'
import type { ResolvedTarget } from './compare-selection'

/**
 * Two neighbouring points further apart than this many resolution steps have a gap between them. The value
 * matches the backend (`GAP_STEP_FACTOR`) so detected gaps equal the ones the server would report.
 */
export const GAP_STEP_FACTOR = 1.8

/** The end of the window tolerates one more step, because the newest bucket is still filling. */
export const TRAILING_GAP_STEP_FACTOR = GAP_STEP_FACTOR + 1

const MS_PER_SECOND = 1000

/** One measurement of a trace. `min` and `max` bound the bucket the value summarizes. */
export interface SeriesPoint {
    readonly t: number
    readonly value: number
    readonly min: number
    readonly max: number
}

/** Span of the window in which a trace has no measurements, in epoch milliseconds. */
export interface TraceGap {
    readonly from: number
    readonly to: number
}

/** Who determined the gaps of a trace. */
export type GapOrigin = 'server' | 'detected'

/** Fixed window of a comparison in epoch milliseconds. */
export interface WindowBounds {
    readonly start: number
    readonly end: number
}

/** One plotted series of one target. */
export interface CompareTrace {
    readonly id: string
    readonly targetId: string
    readonly targetName: string
    readonly nodeName: string
    readonly key: string
    readonly label: string
    /** `null` when the unit is unknown. Unknown units never share a group with a known unit. */
    readonly unit: string | null
    readonly tier?: MonitorTier
    readonly resolutionSeconds: number
    readonly points: readonly SeriesPoint[]
    readonly gaps: readonly TraceGap[]
    readonly gapOrigin: GapOrigin
}

/** Traces that share one unit and therefore one value axis. */
export interface UnitGroup {
    readonly id: string
    readonly unit: string | null
    readonly title: string
    readonly traces: readonly CompareTrace[]
}

/** Inputs of {@link buildTrace}. */
export interface TraceInput {
    readonly target: ResolvedTarget
    readonly key: string
    readonly label: string
    readonly unit: string | null
    readonly series: MonitorSeries
    readonly window: WindowBounds
}

const UNIT_TITLES: Readonly<Record<string, string>> = {
    '%': 'Percent',
    B: 'Bytes',
    'B/s': 'Bytes per second',
    cores: 'CPU cores',
}

const UNKNOWN_UNIT_ID = 'unit:unknown'

/**
 * Finds the intervals without measurements of a series. It mirrors the server rule, so a client that talks to
 * a server without gap support, or reads local history, still marks the same holes.
 * @param timesMs Ascending point times.
 * @param resolutionMs Bucket width.
 * @param window Requested window.
 */
export function detectGaps(timesMs: readonly number[], resolutionMs: number, window: WindowBounds): TraceGap[] {
    if (!timesMs.length) {
        return window.end - window.start > resolutionMs * GAP_STEP_FACTOR
            ? [{ from: window.start, to: window.end }]
            : []
    }
    const gaps: TraceGap[] = []
    if (timesMs[0] - window.start > resolutionMs * GAP_STEP_FACTOR) gaps.push({ from: window.start, to: timesMs[0] })
    for (let index = 1; index < timesMs.length; index++) {
        const previous = timesMs[index - 1]
        if (timesMs[index] - previous > resolutionMs * GAP_STEP_FACTOR) {
            gaps.push({ from: previous + resolutionMs, to: timesMs[index] })
        }
    }
    const last = timesMs[timesMs.length - 1]
    if (window.end - last > resolutionMs * TRAILING_GAP_STEP_FACTOR) {
        gaps.push({ from: last + resolutionMs, to: window.end })
    }
    return gaps
}

function toPoints(series: MonitorSeries, key: string): SeriesPoint[] {
    return (series.series[key] ?? []).flatMap((point) => {
        const t = Date.parse(point.at)
        return Number.isFinite(t) && Number.isFinite(point.value)
            ? [{ t, value: point.value, min: point.min, max: point.max }]
            : []
    })
}

function toGaps(series: MonitorSeries, key: string): TraceGap[] | null {
    const reported = series.gaps?.[key]
    if (!reported) return null
    return reported.flatMap(({ from, to }) => {
        const start = Date.parse(from)
        const end = Date.parse(to)
        return Number.isFinite(start) && Number.isFinite(end) && end > start ? [{ from: start, to: end }] : []
    })
}

/**
 * Builds one trace from a history response.
 * @param input Target, key, reading identity, the response and the requested window.
 * @returns The trace, or `null` when the response does not contain the key at all (the key was not requested).
 */
export function buildTrace({ target, key, label, unit, series, window }: TraceInput): CompareTrace | null {
    if (!(key in series.series)) return null
    const points = toPoints(series, key)
    const serverGaps = toGaps(series, key)
    const gaps =
        serverGaps ??
        detectGaps(
            points.map(({ t }) => t),
            series.resolutionSeconds * MS_PER_SECOND,
            window,
        )
    return {
        id: `${target.id}|${key}`,
        targetId: target.id,
        targetName: target.name,
        nodeName: target.nodeName,
        key,
        label,
        unit,
        ...(series.tier ? { tier: series.tier } : {}),
        resolutionSeconds: series.resolutionSeconds,
        points,
        gaps,
        gapOrigin: serverGaps ? 'server' : 'detected',
    }
}

function crossesGap(previous: SeriesPoint, next: SeriesPoint, gaps: readonly TraceGap[]): boolean {
    return gaps.some((gap) => gap.from < next.t && gap.to > previous.t)
}

/**
 * Splits a trace into runs of connected points. A run ends where the server reported a gap, or where two
 * points are further apart than the gap rule allows, so a line is only ever drawn between measurements that
 * belong together.
 * @param trace Trace to split.
 */
export function traceSegments(trace: CompareTrace): SeriesPoint[][] {
    const limitMs = trace.resolutionSeconds * MS_PER_SECOND * GAP_STEP_FACTOR
    const segments: SeriesPoint[][] = []
    let current: SeriesPoint[] = []
    for (const point of trace.points) {
        const previous = current[current.length - 1]
        if (previous && (point.t - previous.t > limitMs || crossesGap(previous, point, trace.gaps))) {
            segments.push(current)
            current = []
        }
        current.push(point)
    }
    if (current.length) segments.push(current)
    return segments
}

/**
 * Names the unit of an axis for people.
 * @param unit Unit of the traces, `null` when unknown.
 */
export function unitTitle(unit: string | null): string {
    if (unit === null) return 'Unknown unit'
    return UNIT_TITLES[unit] ?? (unit === '' ? 'No unit' : unit)
}

/**
 * Groups traces by identical unit. Groups keep the order in which their unit first appears, and the group of
 * unknown units comes last: traces whose unit could not be determined are never mixed with a known unit.
 * @param traces Traces of the comparison.
 */
export function groupTracesByUnit(traces: readonly CompareTrace[]): UnitGroup[] {
    const groups = new Map<string, { unit: string | null; traces: CompareTrace[] }>()
    for (const trace of traces) {
        const id = trace.unit === null ? UNKNOWN_UNIT_ID : `unit:${trace.unit}`
        const group = groups.get(id) ?? { unit: trace.unit, traces: [] }
        group.traces.push(trace)
        groups.set(id, group)
    }
    return [...groups.entries()]
        .sort(([left], [right]) => Number(left === UNKNOWN_UNIT_ID) - Number(right === UNKNOWN_UNIT_ID))
        .map(([id, { unit, traces: members }]) => ({ id, unit, title: unitTitle(unit), traces: members }))
}

/** Headline numbers of one trace. Absent values stay `null`: no data is not zero. */
export interface TraceSummary {
    readonly latest: number | null
    readonly peak: number | null
    readonly low: number | null
    readonly points: number
    readonly gaps: number
}

/**
 * Summarizes a trace.
 * @param trace Trace to summarize.
 */
export function summarizeTrace(trace: CompareTrace): TraceSummary {
    const last = trace.points[trace.points.length - 1]
    return {
        latest: last ? last.value : null,
        peak: trace.points.length ? Math.max(...trace.points.map(({ max }) => max)) : null,
        low: trace.points.length ? Math.min(...trace.points.map(({ min }) => min)) : null,
        points: trace.points.length,
        gaps: trace.gaps.length,
    }
}
