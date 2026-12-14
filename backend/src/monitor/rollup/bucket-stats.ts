import { QuantileSketch } from './quantile-sketch.js'

/** Quantile reported as the 95th percentile of a bucket. */
export const P95_QUANTILE = 0.95

/** Width of one warm-tier bucket in milliseconds. */
export const MINUTE_BUCKET_MS = 60_000

/** Width of one cold-tier bucket in milliseconds. */
export const HOUR_BUCKET_MS = 3_600_000

/**
 * Mergeable statistics of every sample that fell into one bucket.
 *
 * `sum` and `count` always give the exact average. `sketch` may cover fewer samples than `count` when
 * part of the bucket came from history that predates the distribution (see {@link hasFullDistribution}).
 */
export interface BucketStats {
    sum: number
    count: number
    min: number
    max: number
    sketch: QuantileSketch | null
}

/** A bucket of one metric key, positioned by its UTC start. */
export interface KeyedBucket {
    key: string
    bucketStart: Date
    stats: BucketStats
}

/** Result of asking a bucket for its 95th percentile. */
export type P95Reading = { available: true; value: number } | { available: false }

/** Start of the UTC bucket that contains the instant, for a bucket width in milliseconds. */
export function bucketStartMs(instantMs: number, widthMs: number): number {
    return Math.floor(instantMs / widthMs) * widthMs
}

/** Collects samples of one bucket one at a time. */
export class StatsAccumulator {
    private sum = 0
    private count = 0
    private min = Number.POSITIVE_INFINITY
    private max = Number.NEGATIVE_INFINITY
    private readonly sketch = new QuantileSketch()

    /** Counts one finite sample. */
    add(value: number): void {
        this.sum += value
        this.count += 1
        this.min = Math.min(this.min, value)
        this.max = Math.max(this.max, value)
        this.sketch.add(value)
    }

    /** Snapshot of the collected samples. Only call after at least one sample was added. */
    finish(): BucketStats {
        return { sum: this.sum, count: this.count, min: this.min, max: this.max, sketch: this.sketch }
    }
}

/** Combines two buckets of the same key and start into one without changing the inputs. */
export function mergeStats(a: BucketStats, b: BucketStats): BucketStats {
    const sketches = [a.sketch, b.sketch].filter((sketch): sketch is QuantileSketch => sketch !== null)
    return {
        sum: a.sum + b.sum,
        count: a.count + b.count,
        min: Math.min(a.min, b.min),
        max: Math.max(a.max, b.max),
        sketch: sketches.length > 0 ? QuantileSketch.merged(sketches) : null,
    }
}

/** True when the distribution covers every sample of the bucket. */
export function hasFullDistribution(stats: BucketStats): boolean {
    return stats.sketch !== null && stats.sketch.count === stats.count
}

/**
 * Reads the 95th percentile of a bucket.
 * The reading is unavailable, never estimated, when the distribution is missing or incomplete.
 */
export function readP95(stats: BucketStats): P95Reading {
    if (!stats.sketch || !hasFullDistribution(stats)) return { available: false }
    const estimate = stats.sketch.quantile(P95_QUANTILE)
    if (estimate === null) return { available: false }
    return { available: true, value: Math.min(stats.max, Math.max(stats.min, estimate)) }
}

/** Merges buckets into a map from bucket start to key to statistics, the working set of a transfer. */
export class BucketBook {
    private readonly starts = new Map<number, Map<string, BucketStats>>()

    /** Merges the statistics into the bucket at the given start. */
    put(key: string, bucketStartMsValue: number, stats: BucketStats): void {
        let keys = this.starts.get(bucketStartMsValue)
        if (!keys) {
            keys = new Map()
            this.starts.set(bucketStartMsValue, keys)
        }
        const existing = keys.get(key)
        keys.set(key, existing ? mergeStats(existing, stats) : stats)
    }

    /** All merged buckets in ascending start order. */
    entries(): KeyedBucket[] {
        return [...this.starts.entries()]
            .sort(([a], [b]) => a - b)
            .flatMap(([start, keys]) =>
                [...keys.entries()].map(([key, stats]) => ({ key, bucketStart: new Date(start), stats })),
            )
    }
}

/** Groups timestamped readings into buckets of the given width. */
export function aggregateReadings(
    samples: readonly { at: Date; readings: Record<string, unknown> }[],
    widthMs: number,
): KeyedBucket[] {
    const accumulators = new Map<number, Map<string, StatsAccumulator>>()
    for (const { at, readings } of samples) {
        const start = bucketStartMs(at.getTime(), widthMs)
        let keys = accumulators.get(start)
        if (!keys) {
            keys = new Map()
            accumulators.set(start, keys)
        }
        for (const [key, value] of Object.entries(readings)) {
            if (typeof value !== 'number' || !Number.isFinite(value)) continue
            let accumulator = keys.get(key)
            if (!accumulator) {
                accumulator = new StatsAccumulator()
                keys.set(key, accumulator)
            }
            accumulator.add(value)
        }
    }
    const book = new BucketBook()
    for (const [start, keys] of accumulators) for (const [key, acc] of keys) book.put(key, start, acc.finish())
    return book.entries()
}

/** Regroups finer buckets into coarser buckets of the given width by merging their statistics. */
export function regroupBuckets(buckets: readonly KeyedBucket[], widthMs: number): KeyedBucket[] {
    const book = new BucketBook()
    for (const { key, bucketStart, stats } of buckets)
        book.put(key, bucketStartMs(bucketStart.getTime(), widthMs), stats)
    return book.entries()
}
