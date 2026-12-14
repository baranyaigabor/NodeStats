/**
 * Geometry of the comparison chart: scales, axis ticks, line paths and coverage lanes. The functions are pure
 * so the same numbers can be verified without a browser.
 * @module
 */
import type { CompareTrace, SeriesPoint, TraceGap, WindowBounds } from './compare-series'
import { traceSegments } from './compare-series'

const PERCENT_UNIT = '%'
const PERCENT_CEILING = 100
const TARGET_TICKS = 5
const HEADROOM_RATIO = 0.08
const PATH_DECIMALS = 2
const TICK_TOLERANCE = 1e-9
const LONG_WINDOW_DAYS = 5

/** Length of a day in milliseconds. */
export const MS_PER_DAY = 86_400_000

/** Colors assigned to targets in selection order. They come from the existing metric group palette. */
export const TARGET_COLORS = [
    '#ff8248',
    '#8bbbe9',
    '#b8a8ef',
    '#ebc185',
    '#ed9b94',
    '#a0bcdb',
    '#d9c4b6',
    '#cbcad2',
] as const

/**
 * Color of the target at a position of the selection.
 * @param position Index of the target in selection order.
 */
export function targetColor(position: number): string {
    return TARGET_COLORS[Math.max(0, position) % TARGET_COLORS.length]
}

/** Dash patterns that tell apart several traces of one target. */
export const TRACE_DASHES = ['', '7 4', '2 4'] as const

/** Linear mapping from a data interval to a pixel interval. */
export interface Scale {
    (value: number): number
    readonly domain: readonly [number, number]
}

/** Value axis of a unit group. */
export interface ValueAxis {
    readonly min: number
    readonly max: number
    readonly ticks: readonly number[]
}

/** Stroke style of one trace. */
export interface TraceAppearance {
    readonly color: string
    readonly dash: string
}

/** One run of a coverage lane. */
export interface LaneRun {
    readonly from: number
    readonly to: number
    readonly kind: 'data' | 'gap'
}

/**
 * Creates a linear scale. A zero width domain maps everything to the start of the range.
 * @param domain Data interval.
 * @param range Pixel interval.
 */
export function linearScale(domain: readonly [number, number], range: readonly [number, number]): Scale {
    const span = domain[1] - domain[0]
    const scale = (value: number) =>
        span === 0 ? range[0] : range[0] + ((value - domain[0]) / span) * (range[1] - range[0])
    return Object.assign(scale, { domain })
}

function niceStep(rawStep: number): number {
    const magnitude = 10 ** Math.floor(Math.log10(rawStep))
    const fraction = rawStep / magnitude
    const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10
    return nice * magnitude
}

function ticksBetween(min: number, max: number): number[] {
    const step = niceStep((max - min) / (TARGET_TICKS - 1))
    const first = Math.ceil(min / step) * step
    const ticks: number[] = []
    for (let index = 0; first + index * step <= max + step * TICK_TOLERANCE; index++) {
        ticks.push(Number((first + index * step).toPrecision(12)))
    }
    return ticks
}

/**
 * Chooses the value axis of a unit group. Percent axes of values within 0-100 keep the full 0-100 scale so
 * different charts stay comparable; other axes start at zero unless data goes below it.
 * @param unit Unit of the group.
 * @param traces Traces on the axis.
 */
export function valueAxis(unit: string | null, traces: readonly CompareTrace[]): ValueAxis {
    const values = traces.flatMap(({ points }) => points.flatMap(({ min, max }) => [min, max]))
    if (!values.length) return { min: 0, max: unit === PERCENT_UNIT ? PERCENT_CEILING : 1, ticks: [0, 1] }
    const high = Math.max(...values)
    const low = Math.min(...values)
    if (unit === PERCENT_UNIT && low >= 0 && high <= PERCENT_CEILING) {
        return { min: 0, max: PERCENT_CEILING, ticks: [0, 25, 50, 75, 100] }
    }
    const min = Math.min(0, low)
    const ceiling = high === min ? min + 1 : high
    const max = ceiling + (ceiling - min) * HEADROOM_RATIO
    return { min, max, ticks: ticksBetween(min, max) }
}

/**
 * Picks time axis ticks spread evenly over the window.
 * @param window Fixed window.
 * @param count Number of ticks including both ends.
 */
export function timeTicks(window: WindowBounds, count: number): number[] {
    return Array.from(
        { length: count },
        (_, index) => window.start + ((window.end - window.start) * index) / (count - 1),
    )
}

/**
 * Formats an axis label: clock time for short windows, the date added for multi-day windows and only the date
 * for long ones.
 * @param value Epoch milliseconds.
 * @param duration Length of the window in milliseconds.
 */
export function formatTimeTick(value: number, duration: number): string {
    const dateOnly = { month: 'short', day: 'numeric' } as const
    const clock = { hour: '2-digit', minute: '2-digit', hour12: false } as const
    return new Date(value).toLocaleString(
        undefined,
        duration >= LONG_WINDOW_DAYS * MS_PER_DAY
            ? dateOnly
            : { ...(duration >= MS_PER_DAY ? dateOnly : {}), ...clock },
    )
}

function pathPoint(point: SeriesPoint, x: Scale, y: Scale): string {
    return `${x(point.t).toFixed(PATH_DECIMALS)} ${y(point.value).toFixed(PATH_DECIMALS)}`
}

/**
 * Builds the SVG path of a trace. Every connected run starts with its own move command, so the path breaks
 * at each gap. A run of one point becomes a zero length line that renders as a dot with round caps.
 * @param trace Trace to draw.
 * @param x Time scale.
 * @param y Value scale.
 */
export function tracePath(trace: CompareTrace, x: Scale, y: Scale): string {
    return traceSegments(trace)
        .map((segment) => {
            const [first, ...rest] = segment
            const start = `M${pathPoint(first, x, y)}`
            return rest.length
                ? `${start} ${rest.map((point) => `L${pathPoint(point, x, y)}`).join(' ')}`
                : `${start} h0`
        })
        .join(' ')
}

function clipGap(gap: TraceGap, window: WindowBounds): TraceGap | null {
    const from = Math.max(gap.from, window.start)
    const to = Math.min(gap.to, window.end)
    return to > from ? { from, to } : null
}

/**
 * Splits the window into alternating data and gap runs for the coverage lane of a trace. The lane makes the
 * different sampling intervals and holes of every trace visible next to the chart.
 * @param trace Trace to describe.
 * @param window Fixed window.
 */
export function laneRuns(trace: CompareTrace, window: WindowBounds): LaneRun[] {
    const gaps = trace.gaps.flatMap((gap) => clipGap(gap, window) ?? []).sort((left, right) => left.from - right.from)
    const runs: LaneRun[] = []
    let cursor = window.start
    for (const gap of gaps) {
        if (gap.from > cursor) runs.push({ from: cursor, to: gap.from, kind: 'data' })
        const from = Math.max(gap.from, cursor)
        if (gap.to > from) runs.push({ from, to: gap.to, kind: 'gap' })
        cursor = Math.max(cursor, gap.to)
    }
    if (cursor < window.end) runs.push({ from: cursor, to: window.end, kind: 'data' })
    return runs
}

/**
 * Finds the point of a trace closest to a time, when it lies within one resolution step.
 * @param trace Trace to search.
 * @param time Time in epoch milliseconds.
 * @returns The point, or `null` when the time falls into a gap of the trace.
 */
export function pointNear(trace: CompareTrace, time: number): SeriesPoint | null {
    const toleranceMs = trace.resolutionSeconds * 1000
    let best: SeriesPoint | null = null
    for (const point of trace.points) {
        const distance = Math.abs(point.t - time)
        if (distance <= toleranceMs && (!best || distance < Math.abs(best.t - time))) best = point
    }
    return best
}

/**
 * Assigns a stable look to every trace: the color follows the target, so a node keeps its color in every
 * chart, and the dash pattern separates several traces of one target within a chart.
 * @param traces Traces of one chart.
 * @param targetOrder Target ids in selection order.
 * @returns Appearance keyed by trace id.
 */
export function traceAppearances(
    traces: readonly CompareTrace[],
    targetOrder: readonly string[],
): ReadonlyMap<string, TraceAppearance> {
    const seen = new Map<string, number>()
    return new Map(
        traces.map((trace) => {
            const ordinal = seen.get(trace.targetId) ?? 0
            seen.set(trace.targetId, ordinal + 1)
            return [
                trace.id,
                {
                    color: targetColor(targetOrder.indexOf(trace.targetId)),
                    dash: TRACE_DASHES[ordinal % TRACE_DASHES.length],
                },
            ]
        }),
    )
}
