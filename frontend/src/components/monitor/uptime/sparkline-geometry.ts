/**
 * Geometry of the history of a check: a latency line that breaks wherever a probe measured no latency, and a strip
 * that colors every stretch of time by the state of the probe before it. Pure functions of the points, so the
 * drawing component has nothing left to decide.
 * @module
 */
import type { HistoryPoint } from './uptime-model'

/** A horizontal stretch of the state strip. */
export interface StateSegment {
    readonly x: number
    readonly width: number
    readonly state: HistoryPoint['state']
}

/** Extent of the drawing in its own coordinates. */
export interface SparklineBox {
    readonly width: number
    readonly height: number
}

const PADDING_RATIO = 0.1
const DOT_SEGMENT = 'h0.01'

function xOf(atMs: number, fromMs: number, toMs: number, width: number): number {
    const span = Math.max(1, toMs - fromMs)
    return Math.min(width, Math.max(0, ((atMs - fromMs) / span) * width))
}

/**
 * Colors the time between two probes with the state of the earlier one, and the time after the last probe up to
 * the end of the window with the state of that probe. Time before the first probe is not drawn, because nothing is
 * known about it.
 * @param points Probes, oldest first.
 * @param fromMs Start of the window.
 * @param toMs End of the window.
 * @param box Extent of the drawing.
 */
export function buildStateStrip(
    points: readonly HistoryPoint[],
    fromMs: number,
    toMs: number,
    box: SparklineBox,
): StateSegment[] {
    return points.map((point, index) => {
        const start = xOf(point.atMs, fromMs, toMs, box.width)
        const next = points[index + 1]
        const end = next === undefined ? box.width : xOf(next.atMs, fromMs, toMs, box.width)
        return { x: start, width: Math.max(0, end - start), state: point.state }
    })
}

/**
 * Builds the path data of the latency line. A probe without a measured latency ends the current line, so a failed
 * probe leaves a gap and is never drawn as zero.
 * @param points Probes, oldest first.
 * @param fromMs Start of the window.
 * @param toMs End of the window.
 * @param box Extent of the drawing.
 * @returns Path data, empty when no probe measured a latency.
 */
export function buildLatencyPath(
    points: readonly HistoryPoint[],
    fromMs: number,
    toMs: number,
    box: SparklineBox,
): string {
    const measured = points.flatMap((point) => (point.latencyMs === undefined ? [] : [point.latencyMs]))
    if (measured.length === 0) return ''
    const peak = Math.max(1, ...measured)
    const padding = box.height * PADDING_RATIO
    const drawable = box.height - 2 * padding
    let path = ''
    let drawing = false
    for (const point of points) {
        if (point.latencyMs === undefined) {
            drawing = false
            continue
        }
        const x = xOf(point.atMs, fromMs, toMs, box.width).toFixed(1)
        const y = (box.height - padding - (point.latencyMs / peak) * drawable).toFixed(1)
        path += drawing ? `L${x} ${y} ` : `M${x} ${y} ${DOT_SEGMENT} `
        drawing = true
    }
    return path.trim()
}

/**
 * Highest measured latency of the points.
 * @param points Probes.
 * @returns The latency, or `undefined` when no probe measured one.
 */
export function peakLatency(points: readonly HistoryPoint[]): number | undefined {
    const measured = points.flatMap((point) => (point.latencyMs === undefined ? [] : [point.latencyMs]))
    return measured.length === 0 ? undefined : Math.max(...measured)
}
