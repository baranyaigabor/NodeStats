import type { PoolClient } from 'pg'
import type { SourceKind } from './energy-integrator.js'
import type { StreamRow, StreamTier } from './energy-replay.js'
import type { EnergyHourRow } from './hour-book.js'

/** Namespace of the per node advisory lock that serializes every writer of one node's energy. */
export const ENERGY_LOCK_NAMESPACE = 519250023

/** How far the stored readings of one node have been accounted. */
export interface EnergyCursor {
    nodeId: string
    sourceKey: string
    kind: SourceKind
    atMs: number
    value: number | null
    expectedUntilMs: number
    trackedFromMs: number
}

/** A node as the worker sees it when it scans for work. */
export interface ScannedNode {
    id: string
    metrics: unknown
    refreshIntervalMs: number | null
    overrideKey: string | null
}

/** Window and limits of one read of the stored readings. */
export interface StreamRequest {
    nodeId: string
    key: string
    afterMs: number
    toMs: number
    includeTiers: boolean
    limit: number
}

type CursorRecord = {
    node_id: string
    source_key: string
    kind: SourceKind
    at: Date
    value: number | null
    expected_until: Date
    tracked_from: Date
}

type StreamRecord = { tier: StreamTier; at: Date; total: number; samples: number }

type ScanRecord = {
    id: string
    metrics: unknown
    refresh_interval_ms: number | null
    override_key: string | null
}

/** Id that sorts before every node id, the start of a scan. */
export const NIL_UUID = '00000000-0000-0000-0000-000000000000'

const POWER_METRICS_PATH = '$[*] ? (@.group == "power" && (@.unit == "W" || @.unit == "Wh"))'

/**
 * Takes the node's energy lock for the rest of the transaction without waiting.
 * @returns False when another worker holds the lock.
 */
export async function tryLockNode(client: PoolClient, nodeId: string): Promise<boolean> {
    const {
        rows: [lock],
    } = await client.query<{ acquired: boolean }>('SELECT pg_try_advisory_xact_lock($1, hashtext($2)) AS acquired', [
        ENERGY_LOCK_NAMESPACE,
        nodeId,
    ])
    return lock.acquired
}

/** Takes the node's energy lock for the rest of the transaction and waits for it. */
export async function lockNode(client: PoolClient, nodeId: string): Promise<void> {
    await client.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [ENERGY_LOCK_NAMESPACE, nodeId])
}

/** Reads the cursor of a node, or `null` when its energy is not tracked yet. */
export async function readCursor(client: PoolClient, nodeId: string): Promise<EnergyCursor | null> {
    const {
        rows: [row],
    } = await client.query<CursorRecord>(
        'SELECT node_id,source_key,kind,at,value,expected_until,tracked_from FROM monitor_energy_cursor WHERE node_id=$1',
        [nodeId],
    )
    if (!row) return null
    return {
        nodeId: row.node_id,
        sourceKey: row.source_key,
        kind: row.kind,
        atMs: row.at.getTime(),
        value: row.value,
        expectedUntilMs: row.expected_until.getTime(),
        trackedFromMs: row.tracked_from.getTime(),
    }
}

/** Inserts or replaces the cursor of a node. */
export async function saveCursor(client: PoolClient, cursor: EnergyCursor): Promise<void> {
    await client.query(
        `INSERT INTO monitor_energy_cursor(node_id,source_key,kind,at,value,expected_until,tracked_from)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (node_id) DO UPDATE SET
             source_key=EXCLUDED.source_key, kind=EXCLUDED.kind, at=EXCLUDED.at, value=EXCLUDED.value,
             expected_until=EXCLUDED.expected_until, tracked_from=EXCLUDED.tracked_from`,
        [
            cursor.nodeId,
            cursor.sourceKey,
            cursor.kind,
            new Date(cursor.atMs),
            cursor.value,
            new Date(cursor.expectedUntilMs),
            new Date(cursor.trackedFromMs),
        ],
    )
}

/** Forgets the cursor and every hour of a node, so its energy is rebuilt from the stored history. */
export async function resetNodeEnergy(client: PoolClient, nodeId: string): Promise<void> {
    await client.query('DELETE FROM monitor_energy_cursor WHERE node_id=$1', [nodeId])
    await client.query('DELETE FROM monitor_energy_hour WHERE node_id=$1', [nodeId])
}

/**
 * Finds the oldest stored reading of a metric across the raw samples and, when asked, both rollup tiers.
 * @returns Epoch milliseconds, or `null` when the node never reported the metric.
 */
export async function firstReadingMs(
    client: PoolClient,
    nodeId: string,
    key: string,
    includeTiers: boolean,
): Promise<number | null> {
    const {
        rows: [row],
    } = await client.query<{ first_at: Date | null }>(
        `SELECT least(
             (SELECT min(bucket_start) FROM monitor_rollup_hour WHERE $3::boolean AND node_id=$1 AND key=$2),
             (SELECT min(bucket_start) FROM monitor_rollup_minute WHERE $3::boolean AND node_id=$1 AND key=$2),
             (SELECT min(at) FROM monitor_sample WHERE node_id=$1 AND jsonb_typeof(readings -> $2) = 'number')
         ) AS first_at`,
        [nodeId, key, includeTiers],
    )
    return row?.first_at ? row.first_at.getTime() : null
}

/**
 * Reads the stored readings of a metric in time order across the hour tier, the minute tier and the raw samples with
 * one statement, so a concurrent retention move cannot hide or repeat a reading.
 */
export async function readStream(client: PoolClient, request: StreamRequest): Promise<StreamRow[]> {
    const { rows } = await client.query<StreamRecord>(
        `SELECT tier, at, total, samples FROM (
             (SELECT 'hour' AS tier, bucket_start AS at, total, samples FROM monitor_rollup_hour
              WHERE $5::boolean AND node_id=$1 AND key=$2 AND bucket_start > $3 AND bucket_start <= $4
              ORDER BY bucket_start LIMIT $6)
             UNION ALL
             (SELECT 'minute', bucket_start, total, samples FROM monitor_rollup_minute
              WHERE $5::boolean AND node_id=$1 AND key=$2 AND bucket_start > $3 AND bucket_start <= $4
              ORDER BY bucket_start LIMIT $6)
             UNION ALL
             (SELECT 'raw', at, (readings ->> $2)::float8, 1 FROM monitor_sample
              WHERE node_id=$1 AND at > $3 AND at <= $4 AND jsonb_typeof(readings -> $2) = 'number'
              ORDER BY at LIMIT $6)
         ) stream ORDER BY at LIMIT $6`,
        [
            request.nodeId,
            request.key,
            new Date(request.afterMs),
            new Date(request.toMs),
            request.includeTiers,
            request.limit,
        ],
    )
    return rows.map((row) => ({ tier: row.tier, atMs: row.at.getTime(), total: row.total, samples: row.samples }))
}

/** Adds the hours to the stored hours of a node. An hour that exists is increased, never replaced. */
export async function addHours(client: PoolClient, nodeId: string, hours: readonly EnergyHourRow[]): Promise<void> {
    if (hours.length === 0) return
    await client.query(
        `INSERT INTO monitor_energy_hour(node_id,bucket_start,energy_wh,covered_seconds,expected_seconds)
         SELECT $1,u.bucket_start,u.energy_wh,u.covered_seconds,u.expected_seconds
         FROM unnest($2::timestamptz[],$3::float8[],$4::float8[],$5::float8[])
           AS u(bucket_start,energy_wh,covered_seconds,expected_seconds)
         ON CONFLICT (node_id,bucket_start) DO UPDATE SET
             energy_wh=monitor_energy_hour.energy_wh+EXCLUDED.energy_wh,
             covered_seconds=monitor_energy_hour.covered_seconds+EXCLUDED.covered_seconds,
             expected_seconds=monitor_energy_hour.expected_seconds+EXCLUDED.expected_seconds`,
        [
            nodeId,
            hours.map((hour) => new Date(hour.bucketStartMs)),
            hours.map((hour) => hour.energyWh),
            hours.map((hour) => hour.coveredSeconds),
            hours.map((hour) => hour.expectedSeconds),
        ],
    )
}

/**
 * Lists the next nodes, in id order, that may have energy to account: nodes that have an override, a cursor, or report
 * a power reading in watts or watt hours.
 * @param client Connection to read with.
 * @param afterId Id after which the scan continues, or {@link NIL_UUID} to start over.
 * @param limit Most nodes returned.
 */
export async function scanNodes(client: PoolClient, afterId: string, limit: number): Promise<ScannedNode[]> {
    const { rows } = await client.query<ScanRecord>(
        `SELECT n.id, n.metrics, n.refresh_interval_ms, s.power_key AS override_key
         FROM monitor_node n
         LEFT JOIN monitor_energy_source s ON s.node_id = n.id
         LEFT JOIN monitor_energy_cursor c ON c.node_id = n.id
         WHERE n.id > $1::uuid AND n.sample_at IS NOT NULL
           AND (s.node_id IS NOT NULL OR c.node_id IS NOT NULL OR jsonb_path_exists(n.metrics, $3::jsonpath))
         ORDER BY n.id LIMIT $2`,
        [afterId, limit, POWER_METRICS_PATH],
    )
    return rows.map((row) => ({
        id: row.id,
        metrics: row.metrics,
        refreshIntervalMs: row.refresh_interval_ms,
        overrideKey: row.override_key,
    }))
}
