import 'reflect-metadata'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { MonitorHistoryQuerySchema } from '@fullstack-starter/shared'
import { runMigrations } from '../../dist/database/migrations.js'
import { MonitorService } from '../../dist/monitor/monitor.service.js'
import { NodeQuota } from '../../dist/monitor/node-quota.js'
import { RETENTION_LOCK_ID, RetentionService } from '../../dist/monitor/retention.service.js'
import { retentionPolicyFromEnvironment } from '../../dist/monitor/rollup/retention-policy.js'
import { createControlStack } from '../support/control-stack.mjs'

const url = new URL(process.env.TEST_DATABASE_URL || 'invalid:')
assert.ok(url.pathname.endsWith('_test'), 'TEST_DATABASE_URL must select a disposable database ending in _test')

const MINUTE = 60_000
const HOUR = 3_600_000
const DAY = 86_400_000
const SAMPLE_STEP = 5000
const CPU = 'cpu.usage'
const NETWORK = 'network.up'
const ACCURACY = 0.01

const pool = new Pool({ connectionString: url.toString(), options: '-c search_path=public' })
const kolkataPool = new Pool({
    connectionString: url.toString(),
    options: '-c search_path=public -c TimeZone=Asia/Kolkata',
})
const policy = retentionPolicyFromEnvironment({})
const retention = new RetentionService({ pool })
const stack = createControlStack(pool)
const monitor = new MonitorService({ pool }, new NodeQuota({ pool }), stack.commands, stack.sections)
const suffix = randomUUID().slice(0, 8)
const owner = 'tsdb_owner_' + suffix
const stranger = 'tsdb_stranger_' + suffix
const nowMs = Date.now()
const hourAnchor = Math.floor(nowMs / HOUR) * HOUR
const minuteAnchor = Math.floor(nowMs / MINUTE) * MINUTE
const compactionTime = new Date(nowMs)

const cpuAt = (index) => (index * 7) % 100
const networkAt = (index) => (index % 13) * 1000 + 0.5

function samplesOf(startMs, count, stepMs = SAMPLE_STEP) {
    return Array.from({ length: count }, (_, index) => ({
        at: startMs + index * stepMs,
        [CPU]: cpuAt(index),
        [NETWORK]: networkAt(index),
    }))
}

function exactQuantile(values, q) {
    const sorted = [...values].sort((a, b) => a - b)
    return sorted[Math.floor(q * (sorted.length - 1))]
}

function binsOf(samples, key, binMs) {
    const bins = new Map()
    for (const sample of samples) {
        const start = Math.floor(sample.at / binMs) * binMs
        const bin = bins.get(start) ?? { sum: 0, count: 0, min: Infinity, max: -Infinity, values: [] }
        bin.sum += sample[key]
        bin.count += 1
        bin.min = Math.min(bin.min, sample[key])
        bin.max = Math.max(bin.max, sample[key])
        bin.values.push(sample[key])
        bins.set(start, bin)
    }
    return bins
}

async function createUser(id) {
    await pool.query('INSERT INTO "user"(id,name,email,created_at,updated_at) VALUES ($1,$1,$2,now(),now())', [
        id,
        id + '@example.test',
    ])
}

async function createNode(user, host = randomUUID()) {
    const {
        rows: [node],
    } = await pool.query(
        `INSERT INTO monitor_node(user_id,name,platform,hostname,arch,token_hash,position)
         VALUES ($1,$2,'linux',$2,'x86_64',$3,0) RETURNING id`,
        [user, host, randomUUID()],
    )
    return node.id
}

async function insertSamples(nodeId, samples) {
    await pool.query(
        `INSERT INTO monitor_sample(node_id,at,readings)
         SELECT $1, to_timestamp(t.at / 1000.0), jsonb_build_object($4::text, t.cpu, $5::text, t.network)
         FROM unnest($2::float8[], $3::float8[], $6::float8[]) AS t(at, cpu, network)`,
        [nodeId, samples.map((s) => s.at), samples.map((s) => s[CPU]), CPU, NETWORK, samples.map((s) => s[NETWORK])],
    )
}

async function drain(service = retention, at = compactionTime) {
    for (let pass = 0; pass < 2000; pass++) if (!(await service.compact(at, policy))) return pass
    throw new Error('Retention did not settle')
}

const tables = { raw: 'monitor_sample', minute: 'monitor_rollup_minute', hour: 'monitor_rollup_hour' }

async function rowCount(table, nodeId) {
    const {
        rows: [row],
    } = await pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE node_id=$1`, [nodeId])
    return row.n
}

async function tierCounts(nodeId) {
    return {
        raw: await rowCount(tables.raw, nodeId),
        minute: await rowCount(tables.minute, nodeId),
        hour: await rowCount(tables.hour, nodeId),
    }
}

async function snapshot(nodeId) {
    const rows = await pool.query(
        `SELECT 'raw' AS tier, '' AS key, at AS start, readings::text AS payload FROM monitor_sample WHERE node_id=$1
         UNION ALL SELECT 'minute', key, bucket_start, concat_ws('|', total, samples, low, high, encode(sketch,'hex'))
         FROM monitor_rollup_minute WHERE node_id=$1
         UNION ALL SELECT 'hour', key, bucket_start, concat_ws('|', total, samples, low, high, encode(sketch,'hex'))
         FROM monitor_rollup_hour WHERE node_id=$1
         ORDER BY 1,2,3`,
        [nodeId],
    )
    return JSON.stringify(rows.rows)
}

const window = (from, to) =>
    MonitorHistoryQuerySchema.parse({ from: new Date(from).toISOString(), to: new Date(to).toISOString() })

async function read(service, user, nodeId, from, to, percentiles = false) {
    return service.series(user, nodeId, window(from, to), [CPU, NETWORK], percentiles)
}

function assertSeriesMatches(result, samples, key, binMs, label) {
    const expected = binsOf(samples, key, binMs)
    const points = result.series[key]
    assert.equal(points.length, expected.size, `${label}: number of points`)
    for (const point of points) {
        const bin = expected.get(point.at.getTime())
        assert.ok(bin, `${label}: unexpected bin ${point.at.toISOString()}`)
        assert.equal(point.value, bin.sum / bin.count, `${label}: average of ${point.at.toISOString()}`)
        assert.equal(point.min, bin.min, `${label}: minimum`)
        assert.equal(point.max, bin.max, `${label}: maximum`)
    }
}

function failingPool(pattern) {
    return {
        connect: async () => {
            const client = await pool.connect()
            return new Proxy(client, {
                get(target, property) {
                    if (property === 'query')
                        return (text, values) => {
                            if (typeof text === 'string' && pattern.test(text)) throw new Error('simulated failure')
                            return target.query(text, values)
                        }
                    const value = target[property]
                    return typeof value === 'function' ? value.bind(target) : value
                },
            })
        },
    }
}

try {
    await runMigrations(pool)
    await createUser(owner)
    await createUser(stranger)

    const nodeId = await createNode(owner)
    const hot = samplesOf(minuteAnchor - 20 * MINUTE, 120)
    const warm = samplesOf(hourAnchor - 6 * HOUR, 1440)
    const cold = samplesOf(hourAnchor - 10 * DAY, 1440)
    await insertSamples(nodeId, [...hot, ...warm, ...cold])
    const warmWindow = [hourAnchor - 6 * HOUR, hourAnchor - 4 * HOUR]
    const coldWindow = [hourAnchor - 10 * DAY, hourAnchor - 10 * DAY + 2 * HOUR]

    const warmBefore = await read(monitor, owner, nodeId, ...warmWindow)
    const coldBefore = await read(monitor, owner, nodeId, ...coldWindow)
    assert.equal(warmBefore.tier, 'minute')
    assert.equal(warmBefore.resolutionSeconds, 60)
    assert.equal(coldBefore.tier, 'hour')
    assert.equal(coldBefore.resolutionSeconds, 3600)
    assertSeriesMatches(warmBefore, warm, CPU, MINUTE, 'warm before transfer')
    assertSeriesMatches(coldBefore, cold, NETWORK, HOUR, 'cold before transfer')
    console.log('PASS windows that reach a coarser tier are binned to that tier before any transfer')

    assert.ok((await drain()) > 1, 'the transfer is split into bounded batches')
    assert.deepEqual(await tierCounts(nodeId), { raw: hot.length, minute: 2 * 120, hour: 2 * 2 })
    const warmAfter = await read(monitor, owner, nodeId, ...warmWindow)
    const coldAfter = await read(monitor, owner, nodeId, ...coldWindow)
    assertSeriesMatches(warmAfter, warm, CPU, MINUTE, 'warm after transfer')
    assertSeriesMatches(warmAfter, warm, NETWORK, MINUTE, 'warm after transfer')
    assertSeriesMatches(coldAfter, cold, CPU, HOUR, 'cold after transfer')
    assertSeriesMatches(coldAfter, cold, NETWORK, HOUR, 'cold after transfer')
    assert.deepEqual(warmAfter.series, warmBefore.series)
    assert.deepEqual(coldAfter.series, coldBefore.series)
    const spanning = await read(monitor, owner, nodeId, hourAnchor - 10 * DAY, hourAnchor - 4 * HOUR)
    assert.equal(spanning.tier, 'hour')
    assert.equal(spanning.resolutionSeconds, 3600)
    assertSeriesMatches(spanning, [...cold, ...warm], CPU, HOUR, 'window across the tier boundary')
    console.log('PASS the same window gives the same points before and after the tier transfers')

    const settled = await snapshot(nodeId)
    assert.equal(await drain(), 0)
    assert.equal(await snapshot(nodeId), settled)
    await Promise.all([drain(), drain()])
    assert.equal(await snapshot(nodeId), settled)
    console.log('PASS re-running the rollup neither duplicates nor changes any bucket')

    const hotWindow = [minuteAnchor - 20 * MINUTE, minuteAnchor - 10 * MINUTE]
    const hotResult = await read(monitor, owner, nodeId, ...hotWindow, true)
    assert.equal(hotResult.tier, 'raw')
    assert.equal(hotResult.resolutionSeconds, 2)
    assert.equal(hotResult.series[CPU].length, hot.length)
    for (const point of hotResult.series[CPU]) {
        assert.equal(point.p95Missing, undefined)
        assert.equal(point.p95, point.value)
    }
    console.log('PASS the hot tier reports its real sampling interval and a percentile from raw values')

    const warmPercentiles = await read(monitor, owner, nodeId, ...warmWindow, true)
    const warmBins = binsOf(warm, CPU, MINUTE)
    for (const point of warmPercentiles.series[CPU]) {
        const exact = exactQuantile(warmBins.get(point.at.getTime()).values, 0.95)
        assert.ok(Math.abs(point.p95 - exact) <= exact * ACCURACY + 1e-9, 'minute p95 stays within the error bound')
        assert.equal(point.p95Missing, undefined)
    }
    const coldPercentiles = await read(monitor, owner, nodeId, ...coldWindow, true)
    const coldBins = binsOf(cold, CPU, HOUR)
    assert.equal(coldPercentiles.series[CPU].length, 2)
    for (const point of coldPercentiles.series[CPU]) {
        const exact = exactQuantile(coldBins.get(point.at.getTime()).values, 0.95)
        assert.ok(Math.abs(point.p95 - exact) <= exact * ACCURACY + 1e-9, 'hour p95 comes from merged distributions')
    }
    const plain = await read(monitor, owner, nodeId, ...warmWindow)
    assert.deepEqual(Object.keys(plain.series[CPU][0]).sort(), ['at', 'max', 'min', 'value'])
    console.log('PASS hour and minute 95th percentiles come from merged distributions within the error bound')

    const lateMinute = hourAnchor - 5 * HOUR
    const lateBefore = (
        await pool.query(
            'SELECT total,samples,low,high FROM monitor_rollup_minute WHERE node_id=$1 AND key=$2 AND bucket_start=$3',
            [nodeId, CPU, new Date(lateMinute)],
        )
    ).rows[0]
    assert.equal(lateBefore.samples, 12)
    await insertSamples(nodeId, [{ at: lateMinute + 2000, [CPU]: 100.5, [NETWORK]: 0.25 }])
    await drain()
    const lateAfter = (
        await pool.query(
            'SELECT total,samples,low,high FROM monitor_rollup_minute WHERE node_id=$1 AND key=$2 AND bucket_start=$3',
            [nodeId, CPU, new Date(lateMinute)],
        )
    ).rows[0]
    assert.deepEqual(lateAfter, {
        total: lateBefore.total + 100.5,
        samples: 13,
        low: lateBefore.low,
        high: 100.5,
    })
    const lateResult = await monitor.series(owner, nodeId, window(lateMinute, lateMinute + 5 * MINUTE), [CPU], true)
    assert.equal(lateResult.series[CPU][0].max, 100.5)
    assert.equal(lateResult.series[CPU][0].value, lateAfter.total / 13)
    assert.equal(lateResult.series[CPU][0].p95Missing, undefined)

    const lateCold = coldWindow[0] + 30 * MINUTE + 2000
    const hourBefore = (
        await pool.query(
            'SELECT total,samples FROM monitor_rollup_hour WHERE node_id=$1 AND key=$2 AND bucket_start=$3',
            [nodeId, CPU, new Date(coldWindow[0])],
        )
    ).rows[0]
    await insertSamples(nodeId, [{ at: lateCold, [CPU]: 40, [NETWORK]: 1 }])
    await drain()
    const hourAfter = (
        await pool.query(
            'SELECT total,samples FROM monitor_rollup_hour WHERE node_id=$1 AND key=$2 AND bucket_start=$3',
            [nodeId, CPU, new Date(coldWindow[0])],
        )
    ).rows[0]
    assert.deepEqual(hourAfter, { total: hourBefore.total + 40, samples: hourBefore.samples + 1 })
    assert.equal((await tierCounts(nodeId)).minute, 2 * 120)
    console.log('PASS a late sample is merged into its already transferred minute and hour exactly once')

    const rolledBack = await createNode(owner)
    const backlog = samplesOf(hourAnchor - 3 * HOUR, 500)
    await insertSamples(rolledBack, backlog)
    const failingMinute = new RetentionService({ pool: failingPool(/INSERT INTO monitor_rollup_minute/) })
    await assert.rejects(() => failingMinute.compact(compactionTime, policy), /simulated failure/)
    assert.deepEqual(await tierCounts(rolledBack), { raw: backlog.length, minute: 0, hour: 0 })
    await drain()
    const backlogMinutes = binsOf(backlog, CPU, MINUTE)
    assert.deepEqual(await tierCounts(rolledBack), { raw: 0, minute: 2 * backlogMinutes.size, hour: 0 })

    const staged = samplesOf(hourAnchor - 12 * DAY, 240, MINUTE)
    await pool.query(
        `INSERT INTO monitor_rollup_minute(node_id,key,bucket_start,total,samples,low,high)
         SELECT $1,$2,to_timestamp(t.at / 1000.0),t.value,1,t.value,t.value
         FROM unnest($3::float8[],$4::float8[]) AS t(at,value)`,
        [rolledBack, CPU, staged.map((s) => s.at), staged.map((s) => s[CPU])],
    )
    const beforeFailure = await snapshot(rolledBack)
    const failingHour = new RetentionService({ pool: failingPool(/INSERT INTO monitor_rollup_hour/) })
    await assert.rejects(() => failingHour.compact(compactionTime, policy), /simulated failure/)
    assert.equal(await snapshot(rolledBack), beforeFailure)
    await drain()
    const stagedHours = binsOf(staged, CPU, HOUR)
    const moved = await pool.query(
        'SELECT bucket_start,total,samples FROM monitor_rollup_hour WHERE node_id=$1 AND key=$2 ORDER BY bucket_start',
        [rolledBack, CPU],
    )
    assert.equal(moved.rows.length, stagedHours.size)
    for (const row of moved.rows) {
        const bin = stagedHours.get(row.bucket_start.getTime())
        assert.deepEqual([row.total, row.samples], [bin.sum, bin.count])
    }
    assert.deepEqual(await tierCounts(rolledBack), {
        raw: 0,
        minute: 2 * backlogMinutes.size,
        hour: stagedHours.size,
    })
    console.log('PASS a failed transfer rolls back completely and the retry produces the exact result')

    const locked = await createNode(owner)
    await insertSamples(locked, samplesOf(hourAnchor - 5 * HOUR, 100))
    const holder = await pool.connect()
    try {
        await holder.query('BEGIN')
        await holder.query('SELECT pg_advisory_xact_lock($1)', [RETENTION_LOCK_ID])
        assert.equal(await retention.compact(compactionTime, policy), false)
        assert.deepEqual(await tierCounts(locked), { raw: 100, minute: 0, hour: 0 })
    } finally {
        await holder.query('ROLLBACK')
        holder.release()
    }
    assert.equal(await retention.compact(compactionTime, policy), true)
    console.log('PASS a worker that cannot take the retention lock moves nothing')

    const contended = await createNode(owner)
    const busy = samplesOf(hourAnchor - 4 * HOUR, 3000, 1000)
    await insertSamples(contended, busy)
    await Promise.all(Array.from({ length: 4 }, () => drain(new RetentionService({ pool }))))
    await drain()
    const contendedMinutes = binsOf(busy, CPU, MINUTE)
    const totals = await pool.query(
        'SELECT key, sum(samples)::int AS samples, sum(total) AS total FROM monitor_rollup_minute WHERE node_id=$1 GROUP BY key',
        [contended],
    )
    assert.equal(totals.rows.length, 2)
    for (const row of totals.rows) assert.equal(row.samples, busy.length)
    assert.equal(await rowCount(tables.raw, contended), 0)
    assert.equal((await tierCounts(contended)).minute, 2 * contendedMinutes.size)
    console.log('PASS concurrent workers never count a sample twice')

    const legacyNode = await createNode(owner)
    const legacyWarm = hourAnchor - 3 * DAY
    const legacyCold = hourAnchor - 12 * DAY
    const mixedHour = hourAnchor - 9 * DAY
    const legacyRow = (at, sum, count, min, max) => [
        legacyNode,
        new Date(at),
        JSON.stringify({ [CPU]: [sum, count, min, max] }),
    ]
    const legacyInserts = [
        legacyRow(legacyWarm, 100, 10, 5, 20),
        ...Array.from({ length: 60 }, (_, minute) => legacyRow(legacyCold + minute * MINUTE, 120, 4, 10, 50)),
        ...Array.from({ length: 30 }, (_, minute) => legacyRow(mixedHour + minute * MINUTE, 60, 3, 10, 30)),
    ]
    for (const row of legacyInserts)
        await pool.query('INSERT INTO monitor_minute(node_id,at,statistics) VALUES ($1,$2,$3)', row)
    const mixedSamples = samplesOf(mixedHour + 30 * MINUTE, 360)
    await insertSamples(legacyNode, mixedSamples)
    const legacyBefore = await monitor.series(
        owner,
        legacyNode,
        window(legacyWarm - HOUR, legacyWarm + HOUR),
        [CPU],
        true,
    )
    assert.equal(legacyBefore.series[CPU].length, 1)
    assert.equal(legacyBefore.series[CPU][0].value, 10)
    assert.equal(legacyBefore.series[CPU][0].p95Missing, true)
    assert.equal(legacyBefore.series[CPU][0].p95, undefined)
    await drain()
    assert.equal(await rowCount('monitor_minute', legacyNode), 1)
    const legacyAfter = await monitor.series(
        owner,
        legacyNode,
        window(legacyWarm - HOUR, legacyWarm + HOUR),
        [CPU],
        true,
    )
    assert.deepEqual(legacyAfter.series, legacyBefore.series)
    const migrated = await monitor.series(owner, legacyNode, window(legacyCold, legacyCold + HOUR), [CPU], true)
    assert.equal(migrated.tier, 'hour')
    assert.equal(migrated.series[CPU].length, 1)
    assert.equal(migrated.series[CPU][0].value, 30)
    assert.equal(migrated.series[CPU][0].min, 10)
    assert.equal(migrated.series[CPU][0].max, 50)
    assert.equal(migrated.series[CPU][0].p95Missing, true)
    const mixed = await monitor.series(owner, legacyNode, window(mixedHour, mixedHour + HOUR), [CPU], true)
    const mixedSum = 30 * 60 + mixedSamples.reduce((sum, sample) => sum + sample[CPU], 0)
    const mixedCount = 30 * 3 + mixedSamples.length
    assert.equal(mixed.series[CPU][0].value, mixedSum / mixedCount)
    assert.equal(mixed.series[CPU][0].p95Missing, true)
    console.log('PASS legacy minutes migrate to hours with exact averages and a flagged missing percentile')

    const expiring = await createNode(owner)
    for (const age of [100, 80])
        await pool.query(
            `INSERT INTO monitor_rollup_hour(node_id,key,bucket_start,total,samples,low,high) VALUES ($1,$2,$3,10,1,10,10)`,
            [expiring, CPU, new Date(hourAnchor - age * DAY)],
        )
    await drain()
    const survivors = await pool.query('SELECT bucket_start FROM monitor_rollup_hour WHERE node_id=$1', [expiring])
    assert.deepEqual(
        survivors.rows.map((row) => row.bucket_start.getTime()),
        [hourAnchor - 80 * DAY],
    )
    console.log('PASS hour buckets are kept for the configured window and expire afterwards')

    await assert.rejects(
        () =>
            pool.query(
                `INSERT INTO monitor_rollup_minute(node_id,key,bucket_start,total,samples,low,high) VALUES ($1,$2,$3,1,1,1,1)`,
                [expiring, CPU, new Date(hourAnchor + 30_000)],
            ),
        /monitor_rollup_minute_valid/,
    )
    const aligned = new Date(hourAnchor - 20 * DAY)
    const insertHour = (service, at) =>
        service.query(
            `INSERT INTO monitor_rollup_hour(node_id,key,bucket_start,total,samples,low,high) VALUES ($1,'zone.check',$2,1,1,1,1)`,
            [expiring, at],
        )
    await insertHour(kolkataPool, aligned)
    await assert.rejects(
        () => insertHour(kolkataPool, new Date(hourAnchor - 20 * DAY + 30 * MINUTE)),
        /monitor_rollup_hour_valid/,
    )
    await assert.rejects(() => insertHour(pool, aligned), /monitor_rollup_hour_node_id_key_bucket_start_pk/)
    console.log('PASS bucket keys are unique and must sit on UTC boundaries whatever the session time zone is')

    const kolkataStack = createControlStack(kolkataPool)
    const kolkata = new MonitorService(
        { pool: kolkataPool },
        new NodeQuota({ pool: kolkataPool }),
        kolkataStack.commands,
        kolkataStack.sections,
    )
    const zoneResult = await read(kolkata, owner, nodeId, ...coldWindow)
    assertSeriesMatches(zoneResult, [...cold, { at: lateCold, [CPU]: 40, [NETWORK]: 1 }], CPU, HOUR, 'time zone')
    console.log('PASS history bins are UTC aligned in a session with a half hour time zone offset')

    const gapResult = await monitor.series(
        owner,
        nodeId,
        window(hourAnchor - 8 * HOUR, hourAnchor - 4 * HOUR),
        [CPU, 'unknown.key'],
        false,
    )
    assert.equal(gapResult.tier, 'minute')
    assert.deepEqual(
        gapResult.gaps[CPU].map(({ from, to }) => [from.getTime(), to.getTime()]),
        [[hourAnchor - 8 * HOUR, hourAnchor - 6 * HOUR]],
    )
    assert.equal(gapResult.gaps['unknown.key'].length, 1)
    const single = await monitor.history(owner, nodeId, window(hourAnchor - 8 * HOUR, hourAnchor - 4 * HOUR), CPU)
    assert.equal(single.tier, 'minute')
    assert.equal(single.resolutionSeconds, 60)
    assert.equal(single.gaps.length, 1)
    assert.equal(single.points.length, 120)
    console.log('PASS the history response names the tier, the resolution and the missing intervals')

    await assert.rejects(() => monitor.series(stranger, nodeId, '15m', [CPU]), /Node not found/)
    const strangerNode = await createNode(stranger)
    await insertSamples(
        strangerNode,
        samplesOf(hourAnchor - 6 * HOUR, 1440).map((s) => ({ ...s, [CPU]: 999 })),
    )
    await drain()
    const isolated = await read(monitor, owner, nodeId, ...warmWindow)
    assert.ok(isolated.series[CPU].every((point) => point.max < 999))
    const foreign = await read(monitor, stranger, strangerNode, ...warmWindow)
    assert.ok(foreign.series[CPU].every((point) => point.value === 999))
    console.log('PASS accounts and nodes never see each other data in any tier')

    const hostA = await createNode(owner, 'merge-host')
    const hostB = await createNode(owner, 'merge-host')
    for (const [node, key] of [
        [hostA, 'merge.a'],
        [hostB, 'merge.b'],
    ])
        for (const table of ['monitor_rollup_minute', 'monitor_rollup_hour'])
            await pool.query(
                `INSERT INTO ${table}(node_id,key,bucket_start,total,samples,low,high) VALUES ($1,$2,$3,5,1,5,5)`,
                [node, key, new Date(hourAnchor - 30 * DAY)],
            )
    const pairing = await monitor.start({
        name: 'merge-host',
        platform: 'linux',
        hostname: 'merge-host',
        arch: 'x86_64',
    })
    const { nodeId: keeper } = await monitor.approve(owner, pairing.code)
    const merged = await pool.query(
        `SELECT key FROM monitor_rollup_minute WHERE node_id=$1 UNION ALL SELECT key FROM monitor_rollup_hour WHERE node_id=$1 ORDER BY 1`,
        [keeper],
    )
    assert.deepEqual(
        merged.rows.map((row) => row.key),
        ['merge.a', 'merge.a', 'merge.b', 'merge.b'],
    )
    console.log('PASS merging duplicate hosts keeps the minute and hour history of every duplicate')

    const sparseNode = await createNode(owner)
    const sparseKeys = ['workload.alpha.cpu.used', 'workload.beta.cpu.used']
    const sparseStart = minuteAnchor - 10 * MINUTE
    await pool.query(
        `INSERT INTO monitor_sample(node_id,at,readings)
         SELECT $1, to_timestamp(($2::float8 + g * 1000) / 1000.0),
                CASE WHEN g % 10 = 0 THEN jsonb_build_object($3::text, g, $4::text, g * 2)
                     ELSE jsonb_build_object('cpu.usage', g) END
         FROM generate_series(0, 599) AS g`,
        [sparseNode, sparseStart, ...sparseKeys],
    )
    const sparseWindow = window(sparseStart, sparseStart + 10 * MINUTE)
    const sparsePair = await monitor.series(owner, sparseNode, sparseWindow, sparseKeys, false)
    for (const key of sparseKeys) {
        const single = await monitor.series(owner, sparseNode, sparseWindow, [key], false)
        assert.equal(sparsePair.series[key].length, 60, `${key}: one reading per sparse sample`)
        assert.deepEqual(sparsePair.series[key], single.series[key], `${key}: same points as a single key request`)
    }
    console.log('PASS requesting several raw workload readings returns the same points as requesting each one alone')

    await monitor.remove(owner, nodeId, 'monitor_node')
    assert.deepEqual(await tierCounts(nodeId), { raw: 0, minute: 0, hour: 0 })
    console.log('PASS deleting a node removes its history from every tier')
} finally {
    await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [[owner, stranger]])
    await kolkataPool.end()
    await pool.end()
}
