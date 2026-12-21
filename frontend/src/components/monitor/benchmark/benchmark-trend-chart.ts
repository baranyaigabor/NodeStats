import type { MetricTrend } from './benchmark-trend'

/** The pixel box a trend chart is drawn in, with the room its axes need. */
export type ChartBox = { width: number; height: number; left: number; right: number; top: number; bottom: number }

/** A point of the trend line in chart pixels. */
export type ChartPoint = { runId: string; x: number; y: number; value: number; at: string }

/** The shapes of one trend chart in chart pixels. */
export type TrendGeometry = {
    points: ChartPoint[]
    path: string
    band: { y: number; height: number } | null
    medianY: number | null
    floor: number
    ceiling: number
}

/**
 * The value range a chart shows. It always holds the points, the noise band and the median, with a little room
 * above and below so a flat line is not drawn on the frame.
 * @param trend The metric.
 * @returns The lowest and highest value the vertical axis covers.
 */
export function valueRange(trend: MetricTrend): { floor: number; ceiling: number } {
    const values = [
        ...trend.points.map(({ value }) => value),
        ...(trend.noise ? [trend.noise.low, trend.noise.high] : []),
        ...(trend.median === null ? [] : [trend.median]),
    ]
    const low = Math.min(...values)
    const high = Math.max(...values)
    const pad = (high - low) * 0.12 || Math.abs(high) * 0.05 || 1
    return { floor: low - pad, ceiling: high + pad }
}

/**
 * Lays a metric trend out in a box: runs spread over time from the oldest to the newest, values over the vertical
 * axis, the noise band of the first runs as one band and the median of the earlier runs as one line.
 * @param trend The metric.
 * @param box The pixel box to draw in.
 */
export function trendGeometry(trend: MetricTrend, box: ChartBox): TrendGeometry {
    const { floor, ceiling } = valueRange(trend)
    const innerWidth = box.width - box.left - box.right
    const innerHeight = box.height - box.top - box.bottom
    const times = trend.points.map(({ at }) => Date.parse(at))
    const first = Math.min(...times)
    const span = Math.max(...times) - first
    const x = (time: number) => box.left + (span === 0 ? innerWidth / 2 : ((time - first) / span) * innerWidth)
    const y = (value: number) => box.top + (1 - (value - floor) / (ceiling - floor)) * innerHeight
    const points = trend.points.map((point, index) => ({
        runId: point.runId,
        value: point.value,
        at: point.at,
        x: x(times[index]!),
        y: y(point.value),
    }))
    return {
        points,
        path: points
            .map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(1)} ${point.y.toFixed(1)}`)
            .join(' '),
        band: trend.noise ? { y: y(trend.noise.high), height: y(trend.noise.low) - y(trend.noise.high) } : null,
        medianY: trend.median === null ? null : y(trend.median),
        floor,
        ceiling,
    }
}
