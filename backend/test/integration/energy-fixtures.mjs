import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

export const SECOND = 1000
export const MINUTE = 60 * SECOND
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

/** Asserts that two numbers are equal within a tolerance. */
export function near(actual, expected, tolerance, message) {
    assert.ok(
        Math.abs(actual - expected) <= tolerance,
        `${message ?? 'value'}: expected ${expected} but got ${actual} (tolerance ${tolerance})`,
    )
}

/** Builds a power group metric as the agent reports it. */
export function powerMetric(key, unit, scope, label, value = 1) {
    return { key, label, unit, group: 'power', scope, value }
}

export async function createUser(pool, id) {
    await pool.query('INSERT INTO "user"(id,name,email,created_at,updated_at) VALUES ($1,$1,$2,now(),now())', [
        id,
        id + '@example.test',
    ])
}

export async function createNode(pool, user, name, metrics, refreshIntervalMs = null) {
    const {
        rows: [node],
    } = await pool.query(
        `INSERT INTO monitor_node(user_id,name,platform,hostname,arch,token_hash,position,metrics,sample_at,refresh_interval_ms)
         VALUES ($1,$2,'linux',$2,'x86_64',$3,0,$4,now(),$5) RETURNING id`,
        [user, name, randomUUID(), JSON.stringify(metrics), refreshIntervalMs],
    )
    return node.id
}

/**
 * Stores raw samples whose readings may hold several metrics.
 * @param readingsAt Maps the sample index to the readings object.
 */
export async function insertReadings(pool, nodeId, startMs, count, stepMs, readingsAt) {
    const times = Array.from({ length: count }, (_, index) => startMs + index * stepMs)
    const readings = times.map((_, index) => JSON.stringify(readingsAt(index)))
    await pool.query(
        `INSERT INTO monitor_sample(node_id,at,readings)
         SELECT $1, to_timestamp(t.at / 1000.0), t.readings::jsonb
         FROM unnest($2::float8[], $3::text[]) AS t(at, readings)`,
        [nodeId, times, readings],
    )
}

/**
 * Stores raw samples of one metric.
 * @param valueAt Maps the sample index to the reading.
 */
export function insertSamples(pool, nodeId, key, startMs, count, stepMs, valueAt) {
    return insertReadings(pool, nodeId, startMs, count, stepMs, (index) => ({ [key]: valueAt(index) }))
}

/** Reads the stored hours of a node as comparable plain rows. */
export async function storedHours(pool, nodeId) {
    const { rows } = await pool.query(
        `SELECT bucket_start, energy_wh, covered_seconds, expected_seconds FROM monitor_energy_hour
         WHERE node_id=$1 ORDER BY bucket_start`,
        [nodeId],
    )
    return rows.map((row) => ({
        bucketStart: row.bucket_start.toISOString(),
        energyWh: row.energy_wh,
        coveredSeconds: row.covered_seconds,
        expectedSeconds: row.expected_seconds,
    }))
}

export async function storedCursor(pool, nodeId) {
    const {
        rows: [cursor],
    } = await pool.query('SELECT * FROM monitor_energy_cursor WHERE node_id=$1', [nodeId])
    return cursor ?? null
}

/** Sums a column over the hours of a node. */
export async function hourTotal(pool, nodeId) {
    const {
        rows: [row],
    } = await pool.query(
        `SELECT coalesce(sum(energy_wh),0) AS energy, coalesce(sum(covered_seconds),0) AS covered,
                coalesce(sum(expected_seconds),0) AS expected
         FROM monitor_energy_hour WHERE node_id=$1`,
        [nodeId],
    )
    return { energyWh: row.energy, coveredSeconds: row.covered, expectedSeconds: row.expected }
}

/** Runs worker rounds until the node's cursor stops moving, so a backlog longer than one pass is worked off. */
export async function settle(worker, pool, nodeId, nowMs) {
    let previous = null
    for (let round = 0; round < 50; round++) {
        await worker.runRound(nowMs)
        const cursor = await storedCursor(pool, nodeId)
        const marker = cursor ? `${cursor.at.getTime()}|${cursor.expected_until.getTime()}` : null
        if (marker === previous) return
        previous = marker
    }
    throw new Error('Energy accounting did not settle')
}
