import { MS_PER_HOUR, MS_PER_SECOND, floorToHour } from './zoned-time.js'

/** Seconds in one hour, the divisor that turns watt seconds into watt hours. */
export const SECONDS_PER_HOUR = 3600

/** Readings above this many watts are treated as sensor faults and ignored. */
export const MAX_PLAUSIBLE_WATTS = 100_000

/** Gaps are never shorter than this many milliseconds, whatever the sampling interval is. */
export const MIN_GAP_MS = 8000

/** How many sampling intervals of silence turn a pause into a gap. */
export const GAP_INTERVAL_FACTOR = 2

/** Extra tolerance on top of the sampling intervals before a pause counts as a gap, in milliseconds. */
export const GAP_JITTER_MS = 4000

/**
 * How a source reports energy. A `power` source reports instantaneous watts that are integrated with the trapezoid
 * rule. A `counter` source reports cumulative watt hours that are differenced.
 */
export type SourceKind = 'power' | 'counter'

/** One stored reading of the source metric. */
export interface EnergyPoint {
    atMs: number
    value: number
}

/** Energy accounted to one UTC hour. */
export interface EnergySlice {
    bucketStartMs: number
    energyWh: number
    coveredSeconds: number
}

/** The last accepted reading, from which the next interval is measured. `null` before the first reading. */
export type IntegrationBaseline = EnergyPoint | null

/** What an integration pass produced and the baseline to continue from. */
export interface IntegrationResult {
    slices: EnergySlice[]
    baseline: IntegrationBaseline
}

/**
 * Longest silence between two readings that still counts as continuous measurement.
 * @param refreshIntervalMs Sampling interval of the node, or `null` for the default.
 * @param defaultIntervalMs Interval assumed when the node has none configured.
 */
export function maxGapMs(refreshIntervalMs: number | null, defaultIntervalMs: number): number {
    const interval = refreshIntervalMs ?? defaultIntervalMs
    return Math.max(MIN_GAP_MS, interval * GAP_INTERVAL_FACTOR + GAP_JITTER_MS)
}

class SliceBook {
    private readonly wattSeconds = new Map<number, number>()
    private readonly covered = new Map<number, number>()

    add(bucketStartMs: number, wattSeconds: number, coveredSeconds: number): void {
        this.wattSeconds.set(bucketStartMs, (this.wattSeconds.get(bucketStartMs) ?? 0) + wattSeconds)
        this.covered.set(bucketStartMs, (this.covered.get(bucketStartMs) ?? 0) + coveredSeconds)
    }

    slices(): EnergySlice[] {
        return [...this.covered.keys()]
            .sort((a, b) => a - b)
            .map((bucketStartMs) => ({
                bucketStartMs,
                energyWh: (this.wattSeconds.get(bucketStartMs) ?? 0) / SECONDS_PER_HOUR,
                coveredSeconds: this.covered.get(bucketStartMs) ?? 0,
            }))
    }
}

function isUsable(kind: SourceKind, value: number): boolean {
    if (!Number.isFinite(value) || value < 0) return false
    return kind === 'counter' || value <= MAX_PLAUSIBLE_WATTS
}

function addTrapezoid(book: SliceBook, from: EnergyPoint, to: EnergyPoint): void {
    const spanMs = to.atMs - from.atMs
    const slope = (to.value - from.value) / spanMs
    let cursor = from.atMs
    while (cursor < to.atMs) {
        const bucketStartMs = floorToHour(cursor)
        const end = Math.min(to.atMs, bucketStartMs + MS_PER_HOUR)
        const startWatts = from.value + slope * (cursor - from.atMs)
        const endWatts = end === to.atMs ? to.value : from.value + slope * (end - from.atMs)
        const seconds = (end - cursor) / MS_PER_SECOND
        book.add(bucketStartMs, ((startWatts + endWatts) / 2) * seconds, seconds)
        cursor = end
    }
}

function addCounterDelta(book: SliceBook, from: EnergyPoint, to: EnergyPoint): void {
    const deltaWh = to.value - from.value
    if (deltaWh < 0) return
    const spanSeconds = (to.atMs - from.atMs) / MS_PER_SECOND
    if ((deltaWh * SECONDS_PER_HOUR) / spanSeconds > MAX_PLAUSIBLE_WATTS) return
    let cursor = from.atMs
    while (cursor < to.atMs) {
        const bucketStartMs = floorToHour(cursor)
        const end = Math.min(to.atMs, bucketStartMs + MS_PER_HOUR)
        const seconds = (end - cursor) / MS_PER_SECOND
        book.add(bucketStartMs, (deltaWh * SECONDS_PER_HOUR * seconds) / spanSeconds, seconds)
        cursor = end
    }
}

/**
 * Turns an ordered run of readings into energy per UTC hour.
 *
 * Power readings are integrated with the trapezoid rule, and an interval that crosses an hour boundary is split with
 * linearly interpolated power so that a constant load is attributed exactly. Counter readings are differenced. An
 * interval longer than `gapMs` is skipped and counts as uncovered, so an outage never adds energy. A counter that moves
 * backwards (agent restart or hardware reset) contributes nothing for that interval and the new value becomes the
 * baseline, so energy is never negative and never counted twice. Readings at or before the baseline, and unusable
 * readings, are ignored.
 * @param kind How the source reports energy.
 * @param baseline Last accepted reading from a previous pass, or `null`.
 * @param points Readings in ascending time order.
 * @param gapMs Longest silence that still counts as continuous.
 */
export function integrateEnergy(
    kind: SourceKind,
    baseline: IntegrationBaseline,
    points: readonly EnergyPoint[],
    gapMs: number,
): IntegrationResult {
    const book = new SliceBook()
    let previous = baseline
    for (const point of points) {
        if (!isUsable(kind, point.value)) continue
        if (previous && point.atMs <= previous.atMs) continue
        const continuous = previous !== null && point.atMs - previous.atMs <= gapMs
        if (previous && continuous) {
            if (kind === 'power') addTrapezoid(book, previous, point)
            else addCounterDelta(book, previous, point)
        }
        previous = point
    }
    return { slices: book.slices(), baseline: previous }
}
