/**
 * Mergeable quantile sketch with a bounded relative error.
 *
 * The sketch follows the DDSketch log-bucket mapping. A finite value `v` with `|v|` in
 * [{@link SKETCH_MIN_INDEXABLE}, {@link SKETCH_MAX_INDEXABLE}] is counted in the bucket
 * `ceil(log_gamma(|v|))` on the side that matches its sign, where
 * `gamma = (1 + alpha) / (1 - alpha)` and `alpha` is {@link SKETCH_RELATIVE_ACCURACY}.
 * Values closer to zero than the lower bound are counted as exact zeros and larger magnitudes are
 * clamped into the highest bucket.
 *
 * Error bound: the value returned for a quantile differs from the sample at rank
 * `floor(q * (n - 1))` of the sorted input by at most `alpha` of that sample (1 %), for every sample
 * inside the indexable range. Merging sketches only adds bucket counts, so the bound is identical
 * for a sketch built from raw samples and for a sketch merged from minute and hour distributions.
 *
 * The number of buckets is bounded by the indexable range (see {@link SKETCH_MAX_BUCKETS_PER_SIDE}),
 * so a stored distribution never grows without limit.
 */

/** Maximum relative error `alpha` of every returned quantile. */
export const SKETCH_RELATIVE_ACCURACY = 0.01

/** Smallest magnitude that is indexed. Anything closer to zero is counted as zero. */
export const SKETCH_MIN_INDEXABLE = 1e-6

/** Largest magnitude that is indexed. Anything larger is clamped into the last bucket. */
export const SKETCH_MAX_INDEXABLE = 1e15

const SKETCH_FORMAT_VERSION = 1
const MAX_SKETCH_COUNT = 2_147_483_647
const MAX_VARINT_BYTES = 5
const VARINT_PAYLOAD_RADIX = 0x80
const GAMMA = (1 + SKETCH_RELATIVE_ACCURACY) / (1 - SKETCH_RELATIVE_ACCURACY)
const LOG_GAMMA = Math.log(GAMMA)
const MIN_INDEX = Math.ceil(Math.log(SKETCH_MIN_INDEXABLE) / LOG_GAMMA)
const MAX_INDEX = Math.ceil(Math.log(SKETCH_MAX_INDEXABLE) / LOG_GAMMA)

/** Upper bound of distinct buckets on one side (positive or negative) of a sketch. */
export const SKETCH_MAX_BUCKETS_PER_SIDE = MAX_INDEX - MIN_INDEX + 1

/** Raised when a stored distribution cannot be decoded. */
export class SketchDecodeError extends Error {
    constructor(reason: string) {
        super('Invalid quantile sketch: ' + reason)
        this.name = 'SketchDecodeError'
    }
}

type BucketCounts = Map<number, number>

function bucketIndex(magnitude: number): number {
    const index = Math.ceil(Math.log(magnitude) / LOG_GAMMA)
    return Math.min(MAX_INDEX, Math.max(MIN_INDEX, index))
}

function bucketRepresentative(index: number): number {
    return (2 * Math.pow(GAMMA, index)) / (GAMMA + 1)
}

function increment(buckets: BucketCounts, index: number, weight: number): void {
    buckets.set(index, (buckets.get(index) ?? 0) + weight)
}

function ascendingIndexes(buckets: BucketCounts): number[] {
    return [...buckets.keys()].sort((a, b) => a - b)
}

function writeVarint(bytes: number[], value: number): void {
    let rest = value
    while (rest >= VARINT_PAYLOAD_RADIX) {
        bytes.push((rest % VARINT_PAYLOAD_RADIX) | VARINT_PAYLOAD_RADIX)
        rest = Math.floor(rest / VARINT_PAYLOAD_RADIX)
    }
    bytes.push(rest)
}

function writeBuckets(bytes: number[], buckets: BucketCounts): void {
    writeVarint(bytes, buckets.size)
    let previous = 0
    for (const index of ascendingIndexes(buckets)) {
        const offset = index - MIN_INDEX
        writeVarint(bytes, offset - previous)
        writeVarint(bytes, buckets.get(index) ?? 0)
        previous = offset
    }
}

class SketchReader {
    private position = 0

    constructor(private readonly bytes: Uint8Array) {}

    get finished(): boolean {
        return this.position === this.bytes.length
    }

    readByte(): number {
        if (this.position >= this.bytes.length) throw new SketchDecodeError('unexpected end of data')
        return this.bytes[this.position++]
    }

    readVarint(): number {
        let value = 0
        let multiplier = 1
        for (let read = 0; read < MAX_VARINT_BYTES; read++) {
            const byte = this.readByte()
            value += (byte % VARINT_PAYLOAD_RADIX) * multiplier
            if (byte < VARINT_PAYLOAD_RADIX) return value
            multiplier *= VARINT_PAYLOAD_RADIX
        }
        throw new SketchDecodeError('integer is too long')
    }
}

function readBuckets(reader: SketchReader): BucketCounts {
    const size = reader.readVarint()
    if (size > SKETCH_MAX_BUCKETS_PER_SIDE) throw new SketchDecodeError('too many buckets')
    const buckets: BucketCounts = new Map()
    let offset = 0
    for (let entry = 0; entry < size; entry++) {
        const delta = reader.readVarint()
        if (entry > 0 && delta === 0) throw new SketchDecodeError('bucket indexes must ascend')
        offset += delta
        if (offset >= SKETCH_MAX_BUCKETS_PER_SIDE) throw new SketchDecodeError('bucket index is out of range')
        const count = reader.readVarint()
        if (count < 1 || count > MAX_SKETCH_COUNT) throw new SketchDecodeError('bucket count is out of range')
        buckets.set(offset + MIN_INDEX, count)
    }
    return buckets
}

function sumCounts(buckets: BucketCounts): number {
    let total = 0
    for (const count of buckets.values()) total += count
    return total
}

/** Distribution of finite numeric samples that supports merging and quantile queries. */
export class QuantileSketch {
    private zeroCount = 0
    private readonly positive: BucketCounts = new Map()
    private readonly negative: BucketCounts = new Map()
    private total = 0

    /** Builds a sketch that counts every finite value once. */
    static fromValues(values: Iterable<number>): QuantileSketch {
        const sketch = new QuantileSketch()
        for (const value of values) sketch.add(value)
        return sketch
    }

    /** Combines any number of sketches into a new one without changing the inputs. */
    static merged(sketches: Iterable<QuantileSketch>): QuantileSketch {
        const result = new QuantileSketch()
        for (const sketch of sketches) result.merge(sketch)
        return result
    }

    /**
     * Restores a sketch from {@link QuantileSketch.encode} output.
     * @throws SketchDecodeError when the bytes are truncated, out of range or have trailing data.
     */
    static decode(bytes: Uint8Array): QuantileSketch {
        const reader = new SketchReader(bytes)
        if (reader.readByte() !== SKETCH_FORMAT_VERSION) throw new SketchDecodeError('unsupported version')
        const sketch = new QuantileSketch()
        sketch.zeroCount = reader.readVarint()
        for (const [index, count] of readBuckets(reader)) sketch.positive.set(index, count)
        for (const [index, count] of readBuckets(reader)) sketch.negative.set(index, count)
        if (!reader.finished) throw new SketchDecodeError('trailing data')
        sketch.total = sketch.zeroCount + sumCounts(sketch.positive) + sumCounts(sketch.negative)
        return sketch
    }

    /** Number of samples counted by this sketch. */
    get count(): number {
        return this.total
    }

    /**
     * Counts one sample.
     * @throws RangeError when the value is not finite.
     */
    add(value: number): void {
        if (!Number.isFinite(value)) throw new RangeError('Sketch values must be finite')
        const magnitude = Math.abs(value)
        if (magnitude < SKETCH_MIN_INDEXABLE) this.zeroCount += 1
        else increment(value > 0 ? this.positive : this.negative, bucketIndex(magnitude), 1)
        this.total += 1
    }

    /** Adds every bucket of another sketch to this one. */
    merge(other: QuantileSketch): void {
        this.zeroCount += other.zeroCount
        for (const [index, count] of other.positive) increment(this.positive, index, count)
        for (const [index, count] of other.negative) increment(this.negative, index, count)
        this.total += other.total
    }

    /**
     * Estimates the value at quantile `q` (0 to 1) of the counted samples.
     * @returns The estimate, or `null` when the sketch is empty.
     */
    quantile(q: number): number | null {
        if (this.total === 0) return null
        const rank = Math.min(1, Math.max(0, q)) * (this.total - 1)
        let seen = 0
        let estimate = 0
        for (const [value, count] of this.orderedBuckets()) {
            seen += count
            estimate = value
            if (seen > rank) break
        }
        return estimate
    }

    /** Serialises the sketch into a compact binary form (version byte followed by varints). */
    encode(): Buffer {
        const bytes: number[] = [SKETCH_FORMAT_VERSION]
        writeVarint(bytes, this.zeroCount)
        writeBuckets(bytes, this.positive)
        writeBuckets(bytes, this.negative)
        return Buffer.from(bytes)
    }

    private *orderedBuckets(): Generator<[number, number]> {
        for (const index of ascendingIndexes(this.negative).reverse())
            yield [-bucketRepresentative(index), this.negative.get(index) ?? 0]
        if (this.zeroCount > 0) yield [0, this.zeroCount]
        for (const index of ascendingIndexes(this.positive))
            yield [bucketRepresentative(index), this.positive.get(index) ?? 0]
    }
}
