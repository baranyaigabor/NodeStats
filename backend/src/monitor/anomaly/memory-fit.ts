/** One known memory reading of a series. Unknown readings are never stored, so a point is always a measurement. */
export type MemoryPoint = {
    at: number
    bytes: number
    epoch: string
    limitBytes: number | null
    replicas: number | null
}

/** Regression settings of one evaluation. */
export type FitParameters = {
    windowMs: number
    minRSquared: number
    minGrowthBytesPerHour: number
    minSamples: number
    minCoverage: number
    sampleIntervalMs: number
}

/** Why a series was cut: a new process instance, a scaling event, a restart like drop or missing data. */
export type SeriesBoundary = 'epoch' | 'scale' | 'reset' | 'gap'

/** Least squares line through the newest unbroken part of a series. */
export type GrowthFit = {
    growthBytesPerHour: number
    rSquared: number
    samples: number
    coverage: number
    windowMs: number
    fromMs: number
    toMs: number
    latestBytes: number
}

export type InsufficientReason = 'no-data' | 'stale' | 'gap' | 'samples' | 'coverage'

/**
 * Verdict of one series.
 * `growing` and `steady` carry a fit over enough data, `restarted` means a restart or scaling event hides the
 * evidence of the previous instance, `insufficient` means the data cannot prove either state.
 */
export type MemoryAssessment =
    | { status: 'growing'; fit: GrowthFit }
    | { status: 'steady'; fit: GrowthFit }
    | { status: 'restarted'; boundary: Exclude<SeriesBoundary, 'gap'>; at: number }
    | { status: 'insufficient'; reason: InsufficientReason }

/** Longest silence inside a series, in sample intervals, before it is cut into separate series. */
export const MAX_GAP_INTERVALS = 5

/** Share of the previous reading that a drop must remove before it counts as a restart. */
export const RESET_DROP_RATIO = 0.5

const MS_PER_HOUR = 3_600_000
const CLOCK_SKEW_MS = 60_000

type Segment = { points: readonly MemoryPoint[]; boundary: { kind: SeriesBoundary; at: number } | null }

function boundaryBetween(older: MemoryPoint, newer: MemoryPoint, maxGapMs: number): SeriesBoundary | null {
    if (older.epoch !== newer.epoch) return 'epoch'
    if (newer.at - older.at > maxGapMs) return 'gap'
    const scaled =
        (older.replicas !== null && newer.replicas !== null && older.replicas !== newer.replicas) ||
        (older.limitBytes !== null && newer.limitBytes !== null && older.limitBytes !== newer.limitBytes)
    if (scaled) return 'scale'
    return older.bytes > 0 && (older.bytes - newer.bytes) / older.bytes >= RESET_DROP_RATIO ? 'reset' : null
}

/**
 * Takes the newest part of a series that has no restart, scaling event or silence inside.
 * @param points Points in ascending time order.
 * @param maxGapMs Longest silence that still belongs to one series.
 */
export function latestSegment(points: readonly MemoryPoint[], maxGapMs: number): Segment {
    for (let index = points.length - 1; index > 0; index--) {
        const kind = boundaryBetween(points[index - 1], points[index], maxGapMs)
        if (kind) return { points: points.slice(index), boundary: { kind, at: points[index].at } }
    }
    return { points, boundary: null }
}

/**
 * Share of the window's sample slots that hold at least one point.
 * @param points Points inside the window.
 * @param windowMs Length of the window.
 * @param sampleIntervalMs Spacing of the sample slots.
 */
export function windowCoverage(points: readonly MemoryPoint[], windowMs: number, sampleIntervalMs: number): number {
    const slots = Math.max(1, Math.floor(windowMs / sampleIntervalMs))
    const filled = new Set(points.map(({ at }) => Math.floor(at / sampleIntervalMs)))
    return Math.min(1, filled.size / slots)
}

/**
 * Ordinary least squares of bytes over time.
 * @param points At least two points in ascending time order.
 * @returns The slope in bytes per hour and the coefficient of determination, zero for a constant series.
 */
export function leastSquares(points: readonly MemoryPoint[]): { slopePerHour: number; rSquared: number } {
    const origin = points[0].at
    const hours = points.map(({ at }) => (at - origin) / MS_PER_HOUR)
    const meanX = hours.reduce((sum, value) => sum + value, 0) / points.length
    const meanY = points.reduce((sum, { bytes }) => sum + bytes, 0) / points.length
    let covariance = 0
    let varianceX = 0
    let varianceY = 0
    points.forEach(({ bytes }, index) => {
        const dx = hours[index] - meanX
        const dy = bytes - meanY
        covariance += dx * dy
        varianceX += dx * dx
        varianceY += dy * dy
    })
    if (varianceX === 0 || varianceY === 0) return { slopePerHour: 0, rSquared: 0 }
    return {
        slopePerHour: covariance / varianceX,
        rSquared: Math.min(1, (covariance * covariance) / (varianceX * varianceY)),
    }
}

function usable(points: readonly MemoryPoint[], from: number, to: number): MemoryPoint[] {
    const seen = new Set<number>()
    return points
        .filter(({ at, bytes }) => at >= from && at <= to && Number.isFinite(bytes) && bytes >= 0)
        .sort((a, b) => a.at - b.at)
        .filter(({ at }) => !seen.has(at) && seen.add(at))
}

function insufficient(reason: InsufficientReason): MemoryAssessment {
    return { status: 'insufficient', reason }
}

function shortSegment(segment: Segment, reason: InsufficientReason): MemoryAssessment {
    const boundary = segment.boundary
    if (boundary && boundary.kind !== 'gap') return { status: 'restarted', boundary: boundary.kind, at: boundary.at }
    return insufficient(boundary ? 'gap' : reason)
}

/**
 * Judges whether a series shows sustained memory growth.
 *
 * Only the newest unbroken part of the series is used, so a restart, a scaling event or a silence never mixes two
 * different levels into one fit. The part must hold the minimum number of samples and cover enough of the window,
 * otherwise the verdict is `restarted` (a boundary hides the evidence) or `insufficient` (the data cannot decide).
 * Growth needs both the minimum slope and the minimum coefficient of determination, so flat, noisy and single step
 * series are `steady`.
 * @param points Stored points of one series, in any order.
 * @param parameters Regression settings.
 * @param now Epoch milliseconds of the evaluation.
 */
export function assessMemoryGrowth(
    points: readonly MemoryPoint[],
    parameters: FitParameters,
    now: number,
): MemoryAssessment {
    const windowStart = now - parameters.windowMs
    const window = usable(points, windowStart, now + CLOCK_SKEW_MS)
    if (!window.length) return insufficient('no-data')
    const maxGapMs = MAX_GAP_INTERVALS * parameters.sampleIntervalMs
    const latest = window[window.length - 1]
    if (now - latest.at > maxGapMs) return insufficient('stale')
    const segment = latestSegment(window, maxGapMs)
    const coverage = windowCoverage(segment.points, parameters.windowMs, parameters.sampleIntervalMs)
    if (segment.points.length < parameters.minSamples) return shortSegment(segment, 'samples')
    if (coverage < parameters.minCoverage) return shortSegment(segment, 'coverage')
    const { slopePerHour, rSquared } = leastSquares(segment.points)
    const fit: GrowthFit = {
        growthBytesPerHour: slopePerHour,
        rSquared,
        samples: segment.points.length,
        coverage,
        windowMs: parameters.windowMs,
        fromMs: segment.points[0].at,
        toMs: latest.at,
        latestBytes: latest.bytes,
    }
    const growing = slopePerHour >= parameters.minGrowthBytesPerHour && rSquared >= parameters.minRSquared
    return { status: growing ? 'growing' : 'steady', fit }
}
