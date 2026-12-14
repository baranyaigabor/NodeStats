import type { Pool } from 'pg'
import type { HourEnergy } from './energy-cost.js'
import { floorToHour } from './zoned-time.js'

type Database = Pick<Pool, 'query'>

type HourRecord = {
    bucket_start: Date
    energy_wh: number
    covered_seconds: number
    expected_seconds: number
}

/** A node row as the energy endpoints need it. */
export interface OwnedNode {
    id: string
    metrics: unknown
    overrideKey: string | null
    sourceKey: string | null
    sourceKind: 'power' | 'counter' | null
}

function toHourEnergy(record: HourRecord): HourEnergy {
    return {
        bucketStartMs: record.bucket_start.getTime(),
        energyWh: record.energy_wh,
        coveredSeconds: record.covered_seconds,
        expectedSeconds: record.expected_seconds,
    }
}

/**
 * Finds a node of the account together with its source setting and cursor.
 * @returns The node, or `null` when it does not exist or belongs to another account.
 */
export async function findOwnedNode(db: Database, userId: string, nodeId: string): Promise<OwnedNode | null> {
    const {
        rows: [row],
    } = await db.query<{
        id: string
        metrics: unknown
        override_key: string | null
        source_key: string | null
        kind: 'power' | 'counter' | null
    }>(
        `SELECT n.id, n.metrics, s.power_key AS override_key, c.source_key, c.kind
         FROM monitor_node n
         LEFT JOIN monitor_energy_source s ON s.node_id = n.id
         LEFT JOIN monitor_energy_cursor c ON c.node_id = n.id
         WHERE n.id = $1 AND n.user_id = $2`,
        [nodeId, userId],
    )
    if (!row) return null
    return {
        id: row.id,
        metrics: row.metrics,
        overrideKey: row.override_key,
        sourceKey: row.source_key,
        sourceKind: row.kind,
    }
}

/** Reads the hourly energy of one node that overlaps `[fromMs, toMs)`. */
export async function readNodeHours(db: Database, nodeId: string, fromMs: number, toMs: number): Promise<HourEnergy[]> {
    const { rows } = await db.query<HourRecord>(
        `SELECT bucket_start, energy_wh, covered_seconds, expected_seconds FROM monitor_energy_hour
         WHERE node_id = $1 AND bucket_start >= $2 AND bucket_start < $3 ORDER BY bucket_start`,
        [nodeId, new Date(floorToHour(fromMs)), new Date(toMs)],
    )
    return rows.map(toHourEnergy)
}

/** Reads the hourly energy of all nodes of the account, summed per hour, that overlaps `[fromMs, toMs)`. */
export async function readAccountHours(
    db: Database,
    userId: string,
    fromMs: number,
    toMs: number,
): Promise<HourEnergy[]> {
    const { rows } = await db.query<HourRecord>(
        `SELECT h.bucket_start, sum(h.energy_wh) AS energy_wh, sum(h.covered_seconds) AS covered_seconds,
                sum(h.expected_seconds) AS expected_seconds
         FROM monitor_energy_hour h JOIN monitor_node n ON n.id = h.node_id
         WHERE n.user_id = $1 AND h.bucket_start >= $2 AND h.bucket_start < $3
         GROUP BY h.bucket_start ORDER BY h.bucket_start`,
        [userId, new Date(floorToHour(fromMs)), new Date(toMs)],
    )
    return rows.map(toHourEnergy)
}

/** Counts the nodes of the account whose energy is being tracked. */
export async function countTrackedNodes(db: Database, userId: string): Promise<number> {
    const {
        rows: [row],
    } = await db.query<{ tracked: number }>(
        `SELECT count(*)::int AS tracked FROM monitor_energy_cursor c JOIN monitor_node n ON n.id = c.node_id
         WHERE n.user_id = $1`,
        [userId],
    )
    return row.tracked
}
