import {
    MAX_PLAUSIBLE_WATTS,
    SECONDS_PER_HOUR,
    integrateEnergy,
    type EnergyPoint,
    type EnergySlice,
    type IntegrationBaseline,
    type SourceKind,
} from './energy-integrator.js'
import { MS_PER_HOUR, MS_PER_SECOND, floorToHour } from './zoned-time.js'

/** Where a stored reading came from: a raw sample or a bucket of the minute or hour tier. */
export type StreamTier = 'hour' | 'minute' | 'raw'

/** One stored reading of the source metric. A bucket row carries the sum and the count of its samples. */
export interface StreamRow {
    tier: StreamTier
    atMs: number
    total: number
    samples: number
}

/** Duration of one minute tier bucket in milliseconds. */
export const MINUTE_MS = 60_000

/** Silence after which the expected time is extended even though no reading arrived, in milliseconds. */
export const IDLE_ADVANCE_MS = 300_000

const BUCKET_WIDTH_MS: Record<Exclude<StreamTier, 'raw'>, number> = { hour: MS_PER_HOUR, minute: MINUTE_MS }

/**
 * Tells how much of the first stored reading's bucket lies before the node started to report. A tier bucket that
 * opens a node's history only holds the samples of the part of the bucket in which the node reported, and the
 * reporting is assumed to have started that late, so the missing start is not counted as lost coverage.
 * @param row First stored reading of a node.
 * @param cadenceMs Sampling cadence of the node.
 * @returns Milliseconds to skip from the start of the bucket, `0` for a raw sample.
 */
export function leadingGapMs(row: StreamRow | undefined, cadenceMs: number): number {
    if (!row || row.tier === 'raw' || !(row.samples > 0)) return 0
    const width = BUCKET_WIDTH_MS[row.tier]
    return width - Math.min(width, row.samples * cadenceMs)
}

/** What replaying a stretch of stored readings produced. */
export interface Replay {
    slices: EnergySlice[]
    baseline: IntegrationBaseline
    tierEndMs: number | null
}

/** Inputs of {@link replayStream}. */
export interface ReplayInput {
    kind: SourceKind
    baseline: IntegrationBaseline
    rows: readonly StreamRow[]
    cadenceMs: number
    gapMs: number
}

function bucketSlice(row: StreamRow & { tier: Exclude<StreamTier, 'raw'> }, cadenceMs: number): EnergySlice | null {
    const meanWatts = row.total / row.samples
    if (!(row.samples > 0) || !Number.isFinite(meanWatts) || meanWatts < 0 || meanWatts > MAX_PLAUSIBLE_WATTS)
        return null
    const coveredSeconds = Math.min(BUCKET_WIDTH_MS[row.tier], row.samples * cadenceMs) / MS_PER_SECOND
    return {
        bucketStartMs: floorToHour(row.atMs),
        energyWh: (meanWatts * coveredSeconds) / SECONDS_PER_HOUR,
        coveredSeconds,
    }
}

/**
 * Turns an ordered stream of stored readings into energy slices.
 *
 * Raw samples are integrated with the baseline carried over from the previous pass. A tier bucket has lost its sample
 * times, so its mean power is applied to the time the samples cover, which is the sample count times the sampling
 * cadence capped at the bucket width. A tier bucket ends the continuity of the raw run, because the time between the
 * bucket and the next raw sample is unknown.
 * @param input Source kind, previous baseline, ordered rows, sampling cadence and the gap limit.
 */
export function replayStream(input: ReplayInput): Replay {
    const slices: EnergySlice[] = []
    let baseline = input.baseline
    let tierEndMs: number | null = null
    let run: EnergyPoint[] = []
    const flushRun = (): void => {
        if (run.length === 0) return
        const result = integrateEnergy(input.kind, baseline, run, input.gapMs)
        slices.push(...result.slices)
        baseline = result.baseline
        run = []
    }
    for (const row of input.rows) {
        if (row.tier === 'raw') {
            run.push({ atMs: row.atMs, value: row.total })
            continue
        }
        flushRun()
        baseline = null
        const slice = bucketSlice({ ...row, tier: row.tier }, input.cadenceMs)
        if (slice) slices.push(slice)
        tierEndMs = row.atMs + BUCKET_WIDTH_MS[row.tier]
    }
    flushRun()
    return { slices, baseline, tierEndMs }
}

/** Inputs of {@link expectedUntil}. */
export interface ExpectedInput {
    previousMs: number
    baseline: IntegrationBaseline
    tierEndMs: number | null
    exhausted: boolean
    upToMs: number
    gapMs: number
}

/**
 * Decides up to which instant the node was expected to report after a pass.
 *
 * While readings keep coming, the expected time ends at the last reading, so the hour that is still in progress is not
 * counted as missing. When the stream is exhausted and the node has been silent for longer than the gap limit, the
 * expected time runs on to the end of the pass, but only once at least {@link IDLE_ADVANCE_MS} of it has accumulated,
 * which keeps an offline node from being written to on every pass.
 * @param input State after the pass.
 */
export function expectedUntil(input: ExpectedInput): number {
    const lastReadingMs = Math.max(input.baseline?.atMs ?? 0, input.tierEndMs ?? 0)
    const reachedMs = Math.max(input.previousMs, lastReadingMs)
    if (!input.exhausted) return reachedMs
    const silent = input.upToMs - lastReadingMs > input.gapMs
    return silent && input.upToMs - reachedMs >= IDLE_ADVANCE_MS ? input.upToMs : reachedMs
}
