import type { Pool } from 'pg'
import { readP95, type BucketStats } from '../rollup/bucket-stats.js'
import { QuantileSketch, SketchDecodeError } from '../rollup/quantile-sketch.js'

/** Everything needed to read the binned series of several metrics of one node. */
export interface SeriesQuery {
    nodeId: string
    keys: readonly string[]
    from: Date
    to: Date
    resolutionSeconds: number
    percentiles: boolean
}

/** One binned point of a series. `p95Missing` is only present when percentiles were requested. */
export interface SeriesPoint {
    at: Date
    value: number
    min: number
    max: number
    p95?: number
    p95Missing?: true
}

type SeriesRow = {
    at: Date
    key: string
    value: number
    min: number
    max: number
    samples?: number
    sketches?: Buffer[] | null
    raw_values?: number[] | null
}

/** Prefix of the keys of workload readings, which a sample holds only every few seconds. */
export const WORKLOAD_KEY_PREFIX = 'workload.'

const SOURCES_SQL = `
    SELECT at AS bucket, key, v AS total, 1 AS samples, v AS low, v AS high, NULL::bytea AS sketch, true AS is_raw
    FROM monitor_sample
    CROSS JOIN unnest($2::text[]) AS keys(key)
    CROSS JOIN LATERAL (SELECT (readings->>key)::float8 AS v OFFSET 0) r
    WHERE node_id=$1 AND at >= $3 AND at <= $4 AND r.v IS NOT NULL
        AND (NOT $6::boolean OR readings ?| $2::text[])
    UNION ALL
    SELECT bucket_start, key, total, samples, low, high, sketch, false
    FROM monitor_rollup_minute
    WHERE node_id=$1 AND key = ANY($2::text[]) AND bucket_start >= $3 AND bucket_start <= $4::timestamptz - interval '1 minute'
    UNION ALL
    SELECT at, key, (s->>0)::float8, (s->>1)::int, (s->>2)::float8, (s->>3)::float8, NULL::bytea, false
    FROM monitor_minute
    CROSS JOIN unnest($2::text[]) AS keys(key)
    CROSS JOIN LATERAL (SELECT statistics->key AS s OFFSET 0) r
    WHERE node_id=$1 AND at >= $3 AND at <= $4::timestamptz - interval '1 minute' AND r.s IS NOT NULL
    UNION ALL
    SELECT bucket_start, key, total, samples, low, high, sketch, false
    FROM monitor_rollup_hour
    WHERE node_id=$1 AND key = ANY($2::text[]) AND bucket_start >= $3 AND bucket_start <= $4::timestamptz - interval '1 hour'`

const BIN_SQL = `GREATEST(date_bin(make_interval(secs=>$5), bucket, timestamptz '2000-01-01 00:00:00+00'), $3::timestamptz)`

const AVERAGE_COLUMNS = `SUM(total)/SUM(samples) AS value, MIN(low) AS min, MAX(high) AS max`

const DISTRIBUTION_COLUMNS = `SUM(samples)::int AS samples,
    array_agg(sketch) FILTER (WHERE sketch IS NOT NULL) AS sketches,
    array_agg(total) FILTER (WHERE is_raw) AS raw_values`

function seriesSql(percentiles: boolean): string {
    const columns = percentiles ? `${AVERAGE_COLUMNS}, ${DISTRIBUTION_COLUMNS}` : AVERAGE_COLUMNS
    return `WITH source AS (${SOURCES_SQL}
    )
    SELECT ${BIN_SQL} AS at, key, ${columns}
    FROM source GROUP BY 1,2 ORDER BY 1`
}

function hasSparseRawReadings(keys: readonly string[]): boolean {
    return keys.length > 1 && keys.every((key) => key.startsWith(WORKLOAD_KEY_PREFIX))
}

function decodeSketches(stored: readonly Buffer[]): QuantileSketch[] | null {
    try {
        return stored.map((bytes) => QuantileSketch.decode(bytes))
    } catch (error) {
        if (error instanceof SketchDecodeError) return null
        throw error
    }
}

function binStatistics(row: SeriesRow): BucketStats {
    const samples = row.samples ?? 0
    const stored = decodeSketches(row.sketches ?? [])
    const distributions = stored ? [...stored, QuantileSketch.fromValues(row.raw_values ?? [])] : []
    return {
        sum: row.value * samples,
        count: samples,
        min: row.min,
        max: row.max,
        sketch: stored ? QuantileSketch.merged(distributions) : null,
    }
}

function toPoint(row: SeriesRow, percentiles: boolean): SeriesPoint {
    const point: SeriesPoint = { at: row.at, value: row.value, min: row.min, max: row.max }
    if (!percentiles) return point
    const reading = readP95(binStatistics(row))
    if (reading.available) point.p95 = reading.value
    else point.p95Missing = true
    return point
}

/**
 * Reads every tier in one statement, so a transfer that commits while the request runs can never show a
 * sample twice or not at all, and bins the rows to the requested resolution. Averages are weighted by the
 * number of samples. With percentiles, the 95th percentile of a bin comes from merging the distributions of
 * its buckets and is reported as missing when any sample of the bin has no distribution. Raw workload readings
 * are sparse, so a request for several of them first drops the samples that hold none of the requested keys.
 * @returns The points of each requested key in ascending time order. Keys without data map to an empty list.
 */
export async function readSeriesPoints(pool: Pool, query: SeriesQuery): Promise<Record<string, SeriesPoint[]>> {
    const series: Record<string, SeriesPoint[]> = Object.fromEntries(query.keys.map((key) => [key, []]))
    const { rows } = await pool.query<SeriesRow>(seriesSql(query.percentiles), [
        query.nodeId,
        query.keys,
        query.from,
        query.to,
        query.resolutionSeconds,
        hasSparseRawReadings(query.keys),
    ])
    for (const row of rows) series[row.key]?.push(toPoint(row, query.percentiles))
    return series
}
