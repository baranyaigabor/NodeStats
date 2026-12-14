import assert from 'node:assert/strict'
import test from 'node:test'
import {
    HOUR_BUCKET_MS,
    MINUTE_BUCKET_MS,
    StatsAccumulator,
    aggregateReadings,
    bucketStartMs,
    hasFullDistribution,
    mergeStats,
    readP95,
    regroupBuckets,
} from '../dist/monitor/rollup/bucket-stats.js'
import {
    QuantileSketch,
    SKETCH_MAX_BUCKETS_PER_SIDE,
    SKETCH_RELATIVE_ACCURACY,
    SketchDecodeError,
} from '../dist/monitor/rollup/quantile-sketch.js'
import { retentionPolicyFromEnvironment, tierCutoffs } from '../dist/monitor/rollup/retention-policy.js'
import { legacyMinuteBuckets } from '../dist/monitor/rollup/tier-store.js'

function seededRandom(seed) {
    let state = seed
    return () => {
        state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296
        return state / 4_294_967_296
    }
}

function exactQuantile(values, q) {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.floor(q * (sorted.length - 1))]
}

function assertWithinAccuracy(estimate, truth) {
    assert.ok(
        Math.abs(estimate - truth) <= Math.abs(truth) * SKETCH_RELATIVE_ACCURACY + 1e-9,
        `estimate ${estimate} deviates from ${truth} by more than ${SKETCH_RELATIVE_ACCURACY * 100}%`,
    )
}

function sampleValues(random, count) {
    return Array.from({ length: count }, () => Math.exp(random() * 9) * (random() < 0.15 ? -1 : 1))
}

test('sketch quantiles stay within the documented relative error for mixed signs', () => {
    const values = sampleValues(seededRandom(7), 20_000)
    const sketch = QuantileSketch.fromValues(values)
    assert.equal(sketch.count, values.length)
    for (const q of [0, 0.01, 0.25, 0.5, 0.9, 0.95, 0.99, 1]) {
        assertWithinAccuracy(sketch.quantile(q), exactQuantile(values, q))
    }
})

test('merging sketches keeps the error bound and equals the sketch of the union', () => {
    const random = seededRandom(11)
    const parts = Array.from({ length: 60 }, () => sampleValues(random, 120))
    const merged = QuantileSketch.merged(parts.map((part) => QuantileSketch.fromValues(part)))
    const union = QuantileSketch.fromValues(parts.flat())
    assert.equal(merged.count, union.count)
    assert.deepEqual(merged.encode(), union.encode())
    assertWithinAccuracy(merged.quantile(0.95), exactQuantile(parts.flat(), 0.95))
})

test('sketch counts zeros exactly and treats tiny magnitudes as zero', () => {
    const sketch = QuantileSketch.fromValues([0, 0, 1e-9, -1e-9, 5])
    assert.equal(sketch.count, 5)
    assert.equal(sketch.quantile(0.5), 0)
    assertWithinAccuracy(sketch.quantile(1), 5)
    assert.equal(new QuantileSketch().quantile(0.95), null)
})

test('sketch encoding round-trips and stays compact', () => {
    const sketch = QuantileSketch.fromValues(sampleValues(seededRandom(3), 3600))
    const decoded = QuantileSketch.decode(sketch.encode())
    assert.equal(decoded.count, sketch.count)
    assert.equal(decoded.quantile(0.95), sketch.quantile(0.95))
    assert.deepEqual(decoded.encode(), sketch.encode())
    assert.ok(sketch.encode().length < 4000)
})

test('sketch size is bounded by the indexable range', () => {
    const extremes = [1e-6, 1e15, 1e20, -1e20, 3e-6]
    const sketch = QuantileSketch.fromValues(extremes)
    assert.ok(QuantileSketch.decode(sketch.encode()).count === extremes.length)
    assert.ok(SKETCH_MAX_BUCKETS_PER_SIDE < 3000)
})

test('sketch decoding rejects damaged data instead of guessing', () => {
    const valid = QuantileSketch.fromValues([1, 2, 3]).encode()
    assert.throws(() => QuantileSketch.decode(valid.subarray(0, valid.length - 1)), SketchDecodeError)
    assert.throws(() => QuantileSketch.decode(Buffer.concat([valid, Buffer.from([0])])), SketchDecodeError)
    assert.throws(() => QuantileSketch.decode(Buffer.from([9, 0, 0, 0])), SketchDecodeError)
    assert.throws(() => QuantileSketch.decode(Buffer.from([1, 0, 0xff, 0xff, 0xff, 0xff, 0x7f])), SketchDecodeError)
    assert.throws(() => QuantileSketch.decode(Buffer.alloc(0)), SketchDecodeError)
    assert.throws(() => new QuantileSketch().add(Number.NaN), RangeError)
})

test('bucket statistics keep exact sum, count and extremes when merged', () => {
    const first = new StatsAccumulator()
    const second = new StatsAccumulator()
    for (const value of [1, 2, 3]) first.add(value)
    for (const value of [10, -4]) second.add(value)
    const merged = mergeStats(first.finish(), second.finish())
    assert.equal(merged.sum, 12)
    assert.equal(merged.count, 5)
    assert.equal(merged.min, -4)
    assert.equal(merged.max, 10)
    assert.equal(hasFullDistribution(merged), true)
})

test('p95 is read from a full distribution and reported missing when any sample lacks one', () => {
    const accumulator = new StatsAccumulator()
    for (let value = 1; value <= 100; value++) accumulator.add(value)
    const full = accumulator.finish()
    const reading = readP95(full)
    assert.equal(reading.available, true)
    assertWithinAccuracy(reading.value, 95)

    const legacy = { sum: 50, count: 10, min: 1, max: 9, sketch: null }
    assert.deepEqual(readP95(legacy), { available: false })
    const partial = mergeStats(full, legacy)
    assert.equal(hasFullDistribution(partial), false)
    assert.deepEqual(readP95(partial), { available: false })
    assert.equal(partial.count, 110)
})

test('p95 never leaves the observed minimum and maximum', () => {
    const accumulator = new StatsAccumulator()
    accumulator.add(1000)
    const reading = readP95(accumulator.finish())
    assert.deepEqual(reading, { available: true, value: 1000 })
})

test('readings are grouped into UTC minute buckets and non numeric values are ignored', () => {
    const base = Date.UTC(2026, 0, 5, 10, 0, 0)
    const buckets = aggregateReadings(
        [
            { at: new Date(base + 59_999), readings: { 'cpu.usage': 10, 'bad.text': 'x', 'bad.null': null } },
            { at: new Date(base + 60_000), readings: { 'cpu.usage': 30, 'bad.inf': Infinity } },
            { at: new Date(base + 61_000), readings: { 'cpu.usage': 50 } },
        ],
        MINUTE_BUCKET_MS,
    )
    assert.deepEqual(
        buckets.map(({ key, bucketStart, stats }) => [key, bucketStart.toISOString(), stats.sum, stats.count]),
        [
            ['cpu.usage', '2026-01-05T10:00:00.000Z', 10, 1],
            ['cpu.usage', '2026-01-05T10:01:00.000Z', 80, 2],
        ],
    )
})

test('regrouping minutes into an hour equals aggregating the samples into that hour directly', () => {
    const random = seededRandom(5)
    const base = Date.UTC(2026, 0, 5, 10, 0, 0)
    const samples = Array.from({ length: 1800 }, (_, index) => ({
        at: new Date(base + index * 2000),
        readings: { 'cpu.usage': random() * 100, 'network.up': random() * 1e6 },
    }))
    const viaMinutes = regroupBuckets(aggregateReadings(samples, MINUTE_BUCKET_MS), HOUR_BUCKET_MS)
    const direct = aggregateReadings(samples, HOUR_BUCKET_MS)
    assert.equal(viaMinutes.length, direct.length)
    for (const [index, bucket] of viaMinutes.entries()) {
        assert.equal(bucket.key, direct[index].key)
        assert.equal(bucket.bucketStart.getTime(), direct[index].bucketStart.getTime())
        assert.equal(bucket.stats.count, direct[index].stats.count)
        assert.ok(Math.abs(bucket.stats.sum - direct[index].stats.sum) < 1e-6)
        assert.equal(bucket.stats.min, direct[index].stats.min)
        assert.equal(bucket.stats.max, direct[index].stats.max)
        assert.deepEqual(bucket.stats.sketch.encode(), direct[index].stats.sketch.encode())
    }
})

test('legacy minute statistics become buckets without a distribution and skip malformed entries', () => {
    const at = new Date(Date.UTC(2026, 0, 1, 0, 5, 0))
    const buckets = legacyMinuteBuckets([
        { at, statistics: { 'cpu.usage': [120, 4, 10, 60], broken: [1, 2], zero: [0, 0, 0, 0], text: 'x' } },
    ])
    assert.equal(buckets.length, 1)
    assert.deepEqual(buckets[0].stats, { sum: 120, count: 4, min: 10, max: 60, sketch: null })
    assert.deepEqual(readP95(buckets[0].stats), { available: false })
})

test('bucket starts are aligned to the UTC epoch', () => {
    const instant = Date.UTC(2026, 5, 15, 13, 47, 31, 999)
    assert.equal(new Date(bucketStartMs(instant, MINUTE_BUCKET_MS)).toISOString(), '2026-06-15T13:47:00.000Z')
    assert.equal(new Date(bucketStartMs(instant, HOUR_BUCKET_MS)).toISOString(), '2026-06-15T13:00:00.000Z')
})

test('retention policy defaults, bounds and cutoffs', () => {
    const policy = retentionPolicyFromEnvironment({})
    assert.deepEqual(policy, { rawMs: 3_600_000, minuteMs: 7 * 86_400_000, hourMs: 90 * 86_400_000 })
    const custom = retentionPolicyFromEnvironment({
        NODESTATS_RETENTION_RAW_MINUTES: '15',
        NODESTATS_RETENTION_MINUTE_DAYS: '14',
        NODESTATS_RETENTION_HOUR_DAYS: '180',
        NODESTATS_RETENTION_UNRELATED: '',
    })
    assert.deepEqual(custom, { rawMs: 900_000, minuteMs: 14 * 86_400_000, hourMs: 180 * 86_400_000 })
    assert.deepEqual(retentionPolicyFromEnvironment({ NODESTATS_RETENTION_RAW_MINUTES: '' }), policy)
    for (const [name, value] of [
        ['NODESTATS_RETENTION_RAW_MINUTES', '14'],
        ['NODESTATS_RETENTION_RAW_MINUTES', '61'],
        ['NODESTATS_RETENTION_MINUTE_DAYS', '0'],
        ['NODESTATS_RETENTION_MINUTE_DAYS', '31'],
        ['NODESTATS_RETENTION_HOUR_DAYS', '89'],
        ['NODESTATS_RETENTION_HOUR_DAYS', 'ninety'],
    ])
        assert.throws(() => retentionPolicyFromEnvironment({ [name]: value }), new RegExp(name))

    const now = Date.UTC(2026, 5, 15, 13, 47, 31)
    const cutoffs = tierCutoffs(policy, now)
    assert.equal(cutoffs.rawToMinute.toISOString(), '2026-06-15T12:47:00.000Z')
    assert.equal(cutoffs.minuteToHour.toISOString(), '2026-06-08T13:00:00.000Z')
    assert.equal(cutoffs.hourExpiry.toISOString(), '2026-03-17T13:00:00.000Z')
})
