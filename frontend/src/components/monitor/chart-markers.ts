export type MarkerSource = { key: string; label: string; color: string }

export type MarkerInterval = MarkerSource & { from: number; to: number }

export type MarkerPoint = { t: number; value: number | null | undefined }

export type MarkerBounds = {
    gapMs: number
    end: number
    minSpanMs: number
}

type HistoryPoint = { at: string; value: number }

type LivePoint = { t: number; values: Record<string, number> }

/**
 * Throttling readings of the local node that Timeline can draw as bands on its time axis.
 */
export const throttleMarkers: readonly MarkerSource[] = [
    { key: 'throttle.thermal', label: 'Thermal throttling', color: '#ed9b94' },
    { key: 'throttle.power', label: 'Power limit', color: '#ebc185' },
]

/**
 * Turns a series of readings into the intervals during which the reading was above zero.
 *
 * An interval ends at the first zero reading, or at the last active reading when the data
 * stops for longer than `gapMs`. An interval that is still active at the newest reading
 * reaches the chart's live edge when that edge is fresh. Very short intervals are widened
 * to `minSpanMs` so a single active sample stays visible.
 *
 * @param points Readings sorted by time.
 * @param source The marker the readings belong to.
 * @param bounds Gap tolerance, live edge and minimum visible width in milliseconds.
 * @returns The active intervals in time order.
 */
export function activeIntervals(
    points: readonly MarkerPoint[],
    source: MarkerSource,
    { gapMs, end, minSpanMs }: MarkerBounds,
): MarkerInterval[] {
    const intervals: MarkerInterval[] = []
    let from: number | null = null
    let previous: number | null = null
    const close = (to: number) => {
        if (from !== null) intervals.push({ ...source, from, to: Math.max(to, from + minSpanMs) })
        from = null
    }
    for (const { t, value } of points) {
        if (!Number.isFinite(t) || value == null || !Number.isFinite(value)) continue
        if (previous !== null && t - previous > gapMs) close(previous)
        if (value > 0) from ??= t
        else close(t)
        previous = t
    }
    if (from !== null && previous !== null) close(end - previous <= gapMs ? Math.max(end, previous) : previous)
    return intervals
}

/**
 * Joins fetched history with the live buffer into one ordered series for a single key.
 *
 * Live points are only used after the newest history point, matching how the chart draws its line.
 *
 * @param history Points of one key as returned by the history query.
 * @param live Buffered live samples.
 * @param key Reading to extract from the live samples.
 * @param start Left edge of the visible range; earlier points are dropped.
 * @returns The merged points in time order.
 */
export function mergeMarkerPoints(
    history: readonly HistoryPoint[] | undefined,
    live: readonly LivePoint[],
    key: string,
    start: number,
): MarkerPoint[] {
    const merged: MarkerPoint[] = []
    let lastHistory = -Infinity
    for (const point of history ?? []) {
        const t = Date.parse(point.at)
        if (!Number.isFinite(t)) continue
        lastHistory = Math.max(lastHistory, t)
        if (t >= start) merged.push({ t, value: point.value })
    }
    for (const point of live) {
        const value = point.values[key]
        if (point.t > lastHistory && point.t >= start && value != null) merged.push({ t: point.t, value })
    }
    return merged
}
