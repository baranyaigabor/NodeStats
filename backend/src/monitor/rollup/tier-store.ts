import type { PoolClient } from 'pg'
import { z } from 'zod'
import { BucketBook, type BucketStats, type KeyedBucket } from './bucket-stats.js'
import { QuantileSketch, SketchDecodeError } from './quantile-sketch.js'

/** Time series tiers that are stored as bucket rows. */
export type RollupTier = 'minute' | 'hour'

/** A raw sample as it is stored in the hot tier. */
export type RawSampleRow = {
    at: Date
    readings: Record<string, unknown>
}

/** Rows removed from a source tier for one node, ready to be merged into the next tier. */
export interface ConsumedRows<Row> {
    nodeId: string
    rows: Row[]
}

/** A legacy minute row that stores every key of a minute in one JSON document. */
export type LegacyMinuteRow = {
    at: Date
    statistics: Record<string, unknown>
}

type BucketRowRecord = {
    key: string
    bucket_start: Date
    total: number
    samples: number
    low: number
    high: number
    sketch: Buffer | null
}

const tierTables: Record<RollupTier, string> = { minute: 'monitor_rollup_minute', hour: 'monitor_rollup_hour' }

const LegacyStatisticsSchema = z.tuple([z.number(), z.number().int().positive(), z.number(), z.number()])

const BUCKET_COLUMNS = 'key,bucket_start,total,samples,low,high,sketch'

function decodeStoredSketch(stored: Buffer | null): QuantileSketch | null {
    if (!stored) return null
    try {
        return QuantileSketch.decode(stored)
    } catch (error) {
        if (error instanceof SketchDecodeError) return null
        throw error
    }
}

function bucketFromRecord(record: BucketRowRecord): KeyedBucket {
    return {
        key: record.key,
        bucketStart: record.bucket_start,
        stats: {
            sum: record.total,
            count: record.samples,
            min: record.low,
            max: record.high,
            sketch: decodeStoredSketch(record.sketch),
        },
    }
}

/** Converts the JSON statistics of a legacy minute row into buckets without a distribution. */
export function legacyMinuteBuckets(rows: readonly LegacyMinuteRow[]): KeyedBucket[] {
    return rows.flatMap(({ at, statistics }) =>
        Object.entries(statistics).flatMap(([key, value]) => {
            const parsed = LegacyStatisticsSchema.safeParse(value)
            if (!parsed.success) return []
            const [sum, count, min, max] = parsed.data
            return [{ key, bucketStart: at, stats: { sum, count, min, max, sketch: null } }]
        }),
    )
}

async function readExistingBuckets(
    client: PoolClient,
    tier: RollupTier,
    nodeId: string,
    buckets: readonly KeyedBucket[],
): Promise<KeyedBucket[]> {
    const { rows } = await client.query<BucketRowRecord>(
        `SELECT ${BUCKET_COLUMNS} FROM ${tierTables[tier]} t
         JOIN unnest($2::text[], $3::timestamptz[]) AS wanted(wanted_key, wanted_start)
           ON t.key = wanted.wanted_key AND t.bucket_start = wanted.wanted_start
         WHERE t.node_id = $1
         FOR UPDATE OF t`,
        [nodeId, buckets.map(({ key }) => key), buckets.map(({ bucketStart }) => bucketStart)],
    )
    return rows.map(bucketFromRecord)
}

function mergeWithExisting(buckets: readonly KeyedBucket[], existing: readonly KeyedBucket[]): KeyedBucket[] {
    const book = new BucketBook()
    for (const { key, bucketStart, stats } of [...existing, ...buckets]) book.put(key, bucketStart.getTime(), stats)
    return book.entries()
}

function encodedSketch(stats: BucketStats): Buffer | null {
    return stats.sketch ? stats.sketch.encode() : null
}

/**
 * Adds the buckets to a tier of one node. A bucket that already exists is merged with the new
 * statistics, so a late sample extends its minute instead of replacing it. The affected rows are
 * locked first, so the caller must run inside a transaction.
 */
export async function mergeBucketsIntoTier(
    client: PoolClient,
    tier: RollupTier,
    nodeId: string,
    buckets: readonly KeyedBucket[],
): Promise<void> {
    if (buckets.length === 0) return
    const merged = mergeWithExisting(buckets, await readExistingBuckets(client, tier, nodeId, buckets))
    await client.query(
        `INSERT INTO ${tierTables[tier]}(node_id,${BUCKET_COLUMNS})
         SELECT $1,u.key,u.bucket_start,u.total,u.samples,u.low,u.high,u.sketch
         FROM unnest($2::text[],$3::timestamptz[],$4::float8[],$5::int[],$6::float8[],$7::float8[],$8::bytea[])
           AS u(key,bucket_start,total,samples,low,high,sketch)
         ON CONFLICT (node_id,key,bucket_start) DO UPDATE SET
           total=EXCLUDED.total, samples=EXCLUDED.samples, low=EXCLUDED.low, high=EXCLUDED.high,
           sketch=EXCLUDED.sketch`,
        [
            nodeId,
            merged.map(({ key }) => key),
            merged.map(({ bucketStart }) => bucketStart),
            merged.map(({ stats }) => stats.sum),
            merged.map(({ stats }) => stats.count),
            merged.map(({ stats }) => stats.min),
            merged.map(({ stats }) => stats.max),
            merged.map(({ stats }) => encodedSketch(stats)),
        ],
    )
}

/**
 * Removes up to `limit` of the oldest raw samples of the node that holds the oldest sample before the
 * cutoff, and returns them. Removing and returning is one statement, so the caller owns exactly the
 * rows that left the hot tier.
 */
export async function consumeRawSamples(
    client: PoolClient,
    cutoff: Date,
    limit: number,
): Promise<ConsumedRows<RawSampleRow> | null> {
    const {
        rows: [oldest],
    } = await client.query<{ node_id: string }>(
        'SELECT node_id FROM monitor_sample WHERE at < $1 ORDER BY at LIMIT 1',
        [cutoff],
    )
    if (!oldest) return null
    const { rows } = await client.query<RawSampleRow>(
        `DELETE FROM monitor_sample
         WHERE node_id = $1 AND at IN (
             SELECT at FROM monitor_sample WHERE node_id = $1 AND at < $2 ORDER BY at LIMIT $3
         )
         RETURNING at, readings`,
        [oldest.node_id, cutoff, limit],
    )
    return { nodeId: oldest.node_id, rows }
}

/**
 * Removes the legacy minute rows (one JSON document per node and minute) of the node that holds the oldest
 * row before the cutoff, up to `limit` rows, and returns them.
 */
export async function consumeLegacyMinutes(
    client: PoolClient,
    cutoff: Date,
    limit: number,
): Promise<ConsumedRows<LegacyMinuteRow> | null> {
    const {
        rows: [oldest],
    } = await client.query<{ node_id: string }>(
        'SELECT node_id FROM monitor_minute WHERE at < $1 ORDER BY at LIMIT 1',
        [cutoff],
    )
    if (!oldest) return null
    const { rows } = await client.query<LegacyMinuteRow>(
        `DELETE FROM monitor_minute
         WHERE node_id = $1 AND at IN (
             SELECT at FROM monitor_minute WHERE node_id = $1 AND at < $2 ORDER BY at LIMIT $3
         )
         RETURNING at, statistics`,
        [oldest.node_id, cutoff, limit],
    )
    return { nodeId: oldest.node_id, rows }
}

/**
 * Removes the buckets of one node that belong to the hour of the oldest bucket before the cutoff
 * (at most `limit` rows) and returns them. The cutoff must be aligned to the hour so that a whole
 * hour is always handed over together.
 */
export async function consumeMinuteHour(
    client: PoolClient,
    cutoff: Date,
    limit: number,
): Promise<ConsumedRows<KeyedBucket> | null> {
    const {
        rows: [oldest],
    } = await client.query<{ node_id: string; hour_start: Date }>(
        `SELECT node_id, date_bin('1 hour', bucket_start, timestamptz '2000-01-01 00:00:00+00') AS hour_start
         FROM monitor_rollup_minute WHERE bucket_start < $1 ORDER BY bucket_start LIMIT 1`,
        [cutoff],
    )
    if (!oldest) return null
    const { rows } = await client.query<BucketRowRecord>(
        `DELETE FROM monitor_rollup_minute
         WHERE (node_id, key, bucket_start) IN (
             SELECT node_id, key, bucket_start FROM monitor_rollup_minute
             WHERE node_id = $1 AND bucket_start >= $2 AND bucket_start < $2::timestamptz + interval '1 hour'
               AND bucket_start < $4
             ORDER BY bucket_start LIMIT $3
         )
         RETURNING ${BUCKET_COLUMNS}`,
        [oldest.node_id, oldest.hour_start, limit, cutoff],
    )
    return { nodeId: oldest.node_id, rows: rows.map(bucketFromRecord) }
}

/** Deletes up to `limit` buckets that start before the cutoff and returns how many were removed. */
export async function expireBuckets(
    client: PoolClient,
    tier: RollupTier,
    cutoff: Date,
    limit: number,
): Promise<number> {
    const table = tierTables[tier]
    const result = await client.query(
        `DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM ${table} WHERE bucket_start < $1 LIMIT $2)`,
        [cutoff, limit],
    )
    return result.rowCount ?? 0
}
