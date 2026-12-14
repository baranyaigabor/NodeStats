/** A span of the requested window in which a series has no points. */
export interface TimeGap {
    from: Date
    to: Date
}

/** Most gaps reported for one series. Later gaps are dropped so a very sparse series stays small. */
export const MAX_GAPS_PER_SERIES = 100

/**
 * Two neighbouring points further apart than this many resolution steps have a gap between them. It matches
 * the chart, which breaks the line at the same distance. The start of the window uses the same distance.
 */
export const GAP_STEP_FACTOR = 1.8

/**
 * The newest point may lag behind the end of the window by about one step because the bucket that holds
 * "now" is still filling, so the end of the window tolerates one step more.
 */
export const TRAILING_GAP_STEP_FACTOR = GAP_STEP_FACTOR + 1

/** Description of a series and the window it was requested for. */
export interface GapQuery {
    pointTimesMs: readonly number[]
    resolutionMs: number
    windowStartMs: number
    windowEndMs: number
}

function wholeWindowGap(query: GapQuery): TimeGap[] {
    const { resolutionMs, windowStartMs, windowEndMs } = query
    if (windowEndMs - windowStartMs <= resolutionMs * GAP_STEP_FACTOR) return []
    return [{ from: new Date(windowStartMs), to: new Date(windowEndMs) }]
}

function interiorGaps(pointTimesMs: readonly number[], resolutionMs: number): TimeGap[] {
    const gaps: TimeGap[] = []
    for (let index = 1; index < pointTimesMs.length; index++) {
        const previous = pointTimesMs[index - 1]
        const next = pointTimesMs[index]
        if (next - previous > resolutionMs * GAP_STEP_FACTOR)
            gaps.push({ from: new Date(previous + resolutionMs), to: new Date(next) })
    }
    return gaps
}

function leadingGap(query: GapQuery): TimeGap[] {
    const first = query.pointTimesMs[0]
    if (first - query.windowStartMs <= query.resolutionMs * GAP_STEP_FACTOR) return []
    return [{ from: new Date(query.windowStartMs), to: new Date(first) }]
}

function trailingGap(query: GapQuery): TimeGap[] {
    const last = query.pointTimesMs[query.pointTimesMs.length - 1]
    if (query.windowEndMs - last <= query.resolutionMs * TRAILING_GAP_STEP_FACTOR) return []
    return [{ from: new Date(last + query.resolutionMs), to: new Date(query.windowEndMs) }]
}

/**
 * Finds the missing intervals of a series. Each point covers one resolution step from its own time, so a
 * gap starts where the previous point stops covering and ends at the next point. A window without points is
 * one gap, and a series that starts late or ends early reports the uncovered edge.
 * @param query Ascending point times, the resolution and the requested window.
 * @returns At most {@link MAX_GAPS_PER_SERIES} gaps in ascending order.
 */
export function findGaps(query: GapQuery): TimeGap[] {
    if (query.pointTimesMs.length === 0) return wholeWindowGap(query)
    return [...leadingGap(query), ...interiorGaps(query.pointTimesMs, query.resolutionMs), ...trailingGap(query)].slice(
        0,
        MAX_GAPS_PER_SERIES,
    )
}
