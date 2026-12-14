import type { OverlayStatus } from '@/lib/native/desktop'
import { throttleMarkers } from '../monitor/chart-markers'

export type FrameAxis = 'time' | 'fps'

export type FrameTrace = {
    key: string
    label: string
    axis: FrameAxis
    color: string
}

export type FrameRow = { t: number } & Record<string, number | undefined>

type HistoryPoint = { at: string; value: number }

type LivePoint = { t: number; values: Record<string, number> }

/**
 * The traces of the frame time chart: frame time percentiles on the millisecond axis and
 * the 1 percent and 0.1 percent low frame rates on the FPS axis.
 */
export const frameTraces: readonly FrameTrace[] = [
    { key: 'frame.time.avg', label: 'Average frame time', axis: 'time', color: '#b8a8ef' },
    { key: 'frame.time.p99', label: '99th percentile frame time', axis: 'time', color: '#ed9b94' },
    { key: 'frame.fps.low1', label: '1% low', axis: 'fps', color: '#8bbbe9' },
    { key: 'frame.fps.low01', label: '0.1% low', axis: 'fps', color: '#ebc185' },
]

/**
 * Every local history key the chart reads, including the throttling bands.
 */
export const frameChartKeys: readonly string[] = [
    ...frameTraces.map(({ key }) => key),
    ...throttleMarkers.map(({ key }) => key),
]

/**
 * Builds the chart rows from fetched history and the live buffer.
 *
 * Rows exist only where at least one frame trace has a value, so a node without frame
 * statistics yields no rows. Gaps longer than `gapMs` break the lines instead of bridging them.
 *
 * @param series History points by key.
 * @param live Buffered live samples, used only after the newest history point.
 * @param start Left edge of the visible range.
 * @param gapMs Longest distance between rows that is still drawn as one line.
 * @returns Rows in time order.
 */
export function frameChartRows(
    series: Readonly<Record<string, readonly HistoryPoint[]>>,
    live: readonly LivePoint[],
    start: number,
    gapMs: number,
): FrameRow[] {
    const byTime = new Map<number, FrameRow>()
    let lastHistory = -Infinity
    const put = (t: number, key: string, value: number) => {
        const row = byTime.get(t) ?? { t }
        row[key] = value
        byTime.set(t, row)
    }
    for (const { key } of frameTraces) {
        for (const point of series[key] ?? []) {
            const t = Date.parse(point.at)
            if (!Number.isFinite(t) || !Number.isFinite(point.value)) continue
            lastHistory = Math.max(lastHistory, t)
            if (t >= start) put(t, key, point.value)
        }
    }
    for (const point of live) {
        if (!(point.t > lastHistory && point.t >= start)) continue
        for (const { key } of frameTraces) {
            const value = point.values[key]
            if (value != null && Number.isFinite(value)) put(point.t, key, value)
        }
    }
    const ordered = [...byTime.values()].sort((a, b) => a.t - b.t)
    const rows: FrameRow[] = []
    for (const row of ordered) {
        const previous = rows.at(-1)
        if (previous && row.t - previous.t > gapMs) rows.push({ t: (previous.t + row.t) / 2 })
        rows.push(row)
    }
    return rows
}

/**
 * Formats a chart value for the tooltip and axis ticks.
 *
 * @param axis The axis the trace is drawn on.
 * @param value The reading, if any.
 * @returns Text with a unit, or a dash for a missing value.
 */
export function formatFrameValue(axis: FrameAxis, value: number | undefined): string {
    if (value == null || !Number.isFinite(value)) return '—'
    return axis === 'time' ? `${value.toFixed(1)} ms` : `${Math.round(value)} FPS`
}

const captureMetrics: readonly string[] = ['fps', 'frametime', 'low1', 'low01']
const unmeasurablePlatform = 'darwin'

/** What the frame capture of the Performance Monitor needs to know to explain an empty frame time chart. */
export type FrameCaptureContext = {
    /** Operating system of the desktop app. */
    platform: string | undefined
    /** State of the HUD process, or nothing while it is not known yet. */
    overlay: OverlayStatus | undefined
    /** Metrics selected for the HUD. */
    metrics: readonly string[]
}

/**
 * Explains why no frame times are recorded, so an empty chart is a clear state instead of a missing feature.
 *
 * Frames are captured only while the HUD runs and shows FPS or one of the frame time lines. macOS delivers no frame
 * intervals at all, so nothing is said there because nothing can be changed.
 *
 * @param context The platform, HUD state and HUD metrics.
 * @returns The sentence to show, or `null` when nothing should be shown.
 */
export function frameCaptureHint({ platform, overlay, metrics }: FrameCaptureContext): string | null {
    if (!platform || platform === unmeasurablePlatform || !overlay) return null
    if (!overlay.supported)
        return 'The Performance Monitor is not available in this build, so frame times are not recorded.'
    if (!overlay.running) return 'Enable the HUD to record frame times.'
    if (!metrics.some((metric) => captureMetrics.includes(metric))) {
        return 'Add FPS or Frame time to the HUD to record frame times.'
    }
    return 'Waiting for frames from the foreground application.'
}
