import 'reflect-metadata'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { MonitorSampleSchema } from '@fullstack-starter/shared'
import { runMigrations } from '../../dist/database/migrations.js'
import { AlertDispatcher } from '../../dist/monitor/alerts/alert-dispatcher.js'
import { AlertEngine } from '../../dist/monitor/alerts/alert-engine.js'
import { encryptDestination } from '../../dist/monitor/alerts/destination-crypto.js'
import { AnomalyRulesService } from '../../dist/monitor/anomaly/anomaly-rules.service.js'
import { AnomalyService } from '../../dist/monitor/anomaly/anomaly.service.js'
import { MemoryAnalysis } from '../../dist/monitor/anomaly/memory-analysis.js'
import { MemoryGrowthDetector } from '../../dist/monitor/anomaly/memory-growth-detector.js'
import { MemoryHistory } from '../../dist/monitor/anomaly/memory-history.js'
import { expireMemoryHistory } from '../../dist/monitor/anomaly/memory-retention.js'
import { MemorySeriesStore } from '../../dist/monitor/anomaly/memory-series.store.js'
import { MonitorService } from '../../dist/monitor/monitor.service.js'
import { NodeQuota } from '../../dist/monitor/node-quota.js'
import { NotificationChannelsService } from '../../dist/monitor/notification-channels.service.js'
import { createControlStack } from '../support/control-stack.mjs'

const adminUrl = new URL(process.env.TEST_DATABASE_URL || 'invalid:')
assert.ok(adminUrl.pathname.endsWith('_test'), 'TEST_DATABASE_URL must select a disposable database ending in _test')
process.env.BETTER_AUTH_SECRET = 'anomaly-integration-secret-test-only'
process.env.MAIL_PROVIDER = 'disabled'

const databaseName = 'anomaly_' + randomBytes(4).toString('hex') + '_test'
const admin = new Pool({ connectionString: new URL('/postgres', adminUrl).toString() })
await admin.query(`CREATE DATABASE ${databaseName}`)
const databaseUrl = new URL('/' + databaseName, adminUrl).toString()

const pools = []
function openPool() {
    const pool = new Pool({ connectionString: databaseUrl, options: '-c search_path=public', max: 12 })
    pool.on('error', () => undefined)
    pools.push(pool)
    return pool
}

const MINUTE = 60_000
const MIB = 1024 ** 2
const WINDOW_MINUTES = 360
const END = Math.floor(Date.now() / MINUTE) * MINUTE
const at = (minute) => END + (minute - WINDOW_MINUTES) * MINUTE
const webhookDestination = { url: 'https://hooks.example.com/alerts' }
const workloadId = (suffix) => 'workload.docker.0123456789' + suffix
const ruleKey = (suffix) => 'memory_growth:' + workloadId(suffix)
let sequence = 0

function random(seed) {
    let state = seed >>> 0
    return () => {
        state = (state + 0x6d2b79f5) >>> 0
        let value = state
        value = Math.imul(value ^ (value >>> 15), value | 1)
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296
    }
}

const noise = random(42)
const SHAPES = {
    '01': { name: 'steady-rise', bytes: (m) => 500 * MIB + 2 * m * MIB + (noise() - 0.5) * 4 * MIB },
    '02': { name: 'flat', bytes: () => 800 * MIB + (noise() - 0.5) * 6 * MIB },
    '03': { name: 'noisy', bytes: (m) => 1024 * MIB + m * MIB + (noise() - 0.5) * 600 * MIB },
    '04': { name: 'step-jump', bytes: (m) => (m < 180 ? 500 * MIB : 1500 * MIB) },
    '05': { name: 'sawtooth', bytes: (m) => 100 * MIB + ((m % 60) / 60) * 1000 * MIB },
    '06': {
        name: 'gap',
        bytes: (m) => (m > 100 && m < 260 ? null : 500 * MIB + 2 * m * MIB + (noise() - 0.5) * 4 * MIB),
    },
}

function memorySample(minute, readings, processes) {
    const metrics = [{ key: 'cpu.usage', label: 'CPU', unit: '%', value: 5, group: 'cpu' }]
    for (const { id, name, bytes, limit, replicas } of readings) {
        metrics.push({ key: id + '.present', label: name, unit: '', value: 1, group: 'system' })
        metrics.push({ key: id + '.memory.used', label: name, unit: 'B', value: bytes, group: 'memory' })
        if (limit) metrics.push({ key: id + '.memory.limit', label: name, unit: 'B', value: limit, group: 'memory' })
        if (replicas)
            metrics.push({
                key: id + '.storage.coverage.expected',
                label: name,
                unit: 'count',
                value: replicas,
                group: 'storage',
            })
    }
    return MonitorSampleSchema.parse({
        at: new Date(at(minute)).toISOString(),
        metrics,
        ...(processes
            ? {
                  processSample: {
                      partial: true,
                      processes: processes.map((entry) => ({ cpu: 0, canQuit: false, ...entry })),
                  },
              }
            : {}),
    })
}

async function feed(history, nodeId, from, to, shapes, extras = () => undefined) {
    for (let minute = from; minute <= to; minute++) {
        const readings = shapes.map(({ id, name, bytes }) => ({ id, name, bytes: bytes(minute) }))
        await history.record(nodeId, memorySample(minute, readings, extras(minute)))
    }
}

const shapeSet = (keys) =>
    keys.map((key) => ({ id: workloadId(key), name: SHAPES[key].name, bytes: SHAPES[key].bytes }))

async function createAccount(pool, id) {
    await pool.query('INSERT INTO "user" (id,name,email,created_at,updated_at) VALUES ($1,$1,$2,now(),now())', [
        id,
        id + '@example.test',
    ])
    await pool.query('INSERT INTO monitor_alert_settings (user_id, preferences) VALUES ($1,$2)', [id, {}])
}

async function createNode(pool, userId, name = 'Build server') {
    const { rows } = await pool.query(
        `INSERT INTO monitor_node (user_id,name,platform,token_hash,last_seen,sample_at,metrics)
         VALUES ($1,$2,'linux',$3,now(),now(),'[]') RETURNING id`,
        [userId, name, 'token-' + ++sequence],
    )
    return rows[0].id
}

async function saveChannel(pool, userId) {
    await pool.query(
        `INSERT INTO monitor_notification_channel (user_id,channel,enabled,destination,excluded_node_ids)
         VALUES ($1,'webhook',true,$2,'{}')`,
        [userId, encryptDestination(userId, 'webhook', webhookDestination)],
    )
}

const count = async (pool, sql, values = []) => Number((await pool.query(sql, values)).rows[0].count)
const transitions = async (pool, userId) =>
    (
        await pool.query(
            'SELECT rule_key, transition, body, data FROM monitor_alert_event WHERE user_id=$1 ORDER BY occurred_at, created_at',
            [userId],
        )
    ).rows
const firingKeys = async (pool, userId) =>
    (await transitions(pool, userId)).filter((row) => row.transition === 'firing').map((row) => row.rule_key)

function createServices(pool) {
    const database = { pool }
    const store = new MemorySeriesStore(database)
    const history = new MemoryHistory(store)
    const engine = new AlertEngine(database)
    const analysis = new MemoryAnalysis(store, history)
    const rules = new AnomalyRulesService(database, engine, history)
    return {
        database,
        store,
        history,
        engine,
        analysis,
        rules,
        anomalies: new AnomalyService(database, rules, analysis),
        detector: new MemoryGrowthDetector(database, engine, analysis),
    }
}

function createChannelService(pool) {
    const posts = []
    const cache = { get: async () => null, set: async () => undefined, del: async () => undefined }
    const rateLimit = { consume: async () => ({ allowed: true }) }
    const service = new NotificationChannelsService({ pool }, cache, rateLimit, { send: async () => undefined })
    service.transport.postPublic = async (request) => {
        posts.push(request)
        return { status: 200, body: '' }
    }
    return { service, posts }
}

async function enable(rules, pool, account, patch = {}) {
    await rules.update(account, { enabled: true, confirmMinutes: 0, ...patch })
    await pool.query('UPDATE monitor_anomaly_rule SET next_evaluation_at=$2 WHERE user_id=$1', [
        account,
        new Date(END - MINUTE),
    ])
}

async function pass(name, work) {
    await work()
    console.log('PASS ' + name)
}

try {
    const pool = openPool()
    await runMigrations(pool)
    const services = createServices(pool)
    const { history, rules, anomalies, detector } = services

    await pass('the memory history tables and the event data column are migrated', async () => {
        const tables = (await pool.query("select tablename from pg_tables where schemaname='public'")).rows.map(
            (row) => row.tablename,
        )
        for (const table of [
            'monitor_memory_subject',
            'monitor_memory_point',
            'monitor_anomaly_rule',
            'monitor_anomaly_watch',
        ])
            assert.ok(tables.includes(table), table)
        assert.equal(
            await count(
                pool,
                "SELECT count(*) FROM information_schema.columns WHERE table_name='monitor_alert_event' AND column_name='data'",
            ),
            1,
        )
    })

    await pass('every shape is recorded once per slot, unknown values are never stored as zero', async () => {
        const user = 'recorder'
        await createAccount(pool, user)
        const nodeId = await createNode(pool, user)
        const other = createServices(openPool())
        const shapes = shapeSet(['01', '06'])
        await feed(history, nodeId, 0, 120, shapes)
        await feed(other.history, nodeId, 0, 120, shapes)
        const points = (id) =>
            count(pool, 'SELECT count(*) FROM monitor_memory_point WHERE node_id=$1 AND subject=$2', [nodeId, id])
        assert.equal(await points(workloadId('01')), 121)
        assert.equal(await points(workloadId('06')), 101)
        assert.equal(await count(pool, 'SELECT count(*) FROM monitor_memory_point WHERE bytes <= 0'), 0)
        assert.equal(await count(pool, 'SELECT count(*) FROM monitor_memory_subject WHERE node_id=$1', [nodeId]), 2)

        const sample = memorySample(121, [{ id: workloadId('01'), name: 'x', bytes: 900 * MIB }])
        await Promise.all([history.record(nodeId, sample), other.history.record(nodeId, sample)])
        assert.equal(await points(workloadId('01')), 122)
        await history.record(nodeId, sample)
        assert.equal(await points(workloadId('01')), 122)
    })

    await pass(
        'the ingest path records the memory of a node and a failing history never fails the ingest',
        async () => {
            const account = 'ingester'
            await createAccount(pool, account)
            const nodeCount = (name) =>
                count(
                    pool,
                    'SELECT count(*) FROM monitor_memory_subject s JOIN monitor_node n ON n.id=s.node_id WHERE n.name=$1',
                    [name],
                )
            const pair = async (monitor, name) => {
                const pairing = await monitor.start({ name, platform: 'linux' })
                await monitor.approve(account, pairing.code)
                return monitor.poll(pairing.secret)
            }
            const sampleNow = () => ({
                ...memorySample(WINDOW_MINUTES, [{ id: workloadId('01'), name: 'api', bytes: 700 * MIB }]),
                at: new Date().toISOString(),
            })
            const stack = createControlStack(pool)
            const recording = new MonitorService(
                { pool },
                new NodeQuota({ pool }),
                stack.commands,
                stack.sections,
                history,
            )
            const recorded = await pair(recording, 'ingest-recorded')
            await recording.ingest('Bearer ' + recorded.token, sampleNow())
            for (let attempt = 0; attempt < 50 && !(await nodeCount('ingest-recorded')); attempt++)
                await new Promise((resolve) => setTimeout(resolve, 20))
            assert.equal(await nodeCount('ingest-recorded'), 1)

            const failing = new MemoryHistory({
                record: async () => Promise.reject(new Error('history is down')),
                watchedProcesses: async () => new Set(),
            })
            const resilient = new MonitorService(
                { pool },
                new NodeQuota({ pool }),
                stack.commands,
                stack.sections,
                failing,
            )
            const survivor = await pair(resilient, 'ingest-failing')
            assert.deepEqual(await resilient.ingest('Bearer ' + survivor.token, sampleNow()), { ok: true })
            assert.equal(await nodeCount('ingest-failing'), 0)
        },
    )

    await pass('a node cannot create more series than the configured cap', async () => {
        const user = 'capped'
        await createAccount(pool, user)
        const nodeId = await createNode(pool, user)
        process.env.NODESTATS_ANOMALY_SUBJECTS_PER_NODE = '8'
        const capped = new MemoryHistory(new MemorySeriesStore({ pool }))
        delete process.env.NODESTATS_ANOMALY_SUBJECTS_PER_NODE
        assert.equal(capped.policy.maxSubjectsPerNode, 8)
        const many = Array.from({ length: 12 }, (_, index) => ({
            id: workloadId(String(index).padStart(2, '9')),
            name: 'w' + index,
            bytes: () => (index + 1) * MIB,
        }))
        await feed(capped, nodeId, 0, 3, many)
        assert.equal(await count(pool, 'SELECT count(*) FROM monitor_memory_subject WHERE node_id=$1', [nodeId]), 8)
    })

    const hexWorkload = (number) => 'workload.docker.' + number.toString(16).padStart(12, '0')
    const cappedHistory = (cap) => {
        if (cap !== undefined) process.env.NODESTATS_ANOMALY_SUBJECTS_PER_NODE = String(cap)
        const history = new MemoryHistory(new MemorySeriesStore({ pool }))
        delete process.env.NODESTATS_ANOMALY_SUBJECTS_PER_NODE
        return history
    }
    const storedSubjects = async (nodeId) =>
        (
            await pool.query('SELECT subject FROM monitor_memory_subject WHERE node_id=$1 ORDER BY subject', [nodeId])
        ).rows.map(({ subject }) => subject)
    const pointsOf = (nodeId, subject) =>
        count(pool, 'SELECT count(*) FROM monitor_memory_point WHERE node_id=$1 AND subject=$2', [nodeId, subject])
    const unseenFor = (nodeId, subject, interval) =>
        pool.query(
            'UPDATE monitor_memory_subject SET updated_at = now() - $3::interval WHERE node_id=$1 AND subject=$2',
            [nodeId, subject, interval],
        )

    await pass('a leaking container gets a series among more than a hundred foreign workloads', async () => {
        const user = 'crowded'
        await createAccount(pool, user)
        const nodeId = await createNode(pool, user)
        const crowded = cappedHistory()
        const foreign = Array.from({ length: 120 }, (_, index) => ({
            id: hexWorkload(index + 1),
            name: 'foreign-' + index,
            bytes: () => (300 + index) * MIB,
        }))
        const leaker = { id: hexWorkload(0xfeed), name: 'leaker', bytes: (minute) => (20 + 10 * minute) * MIB }
        await feed(crowded, nodeId, 0, 20, [...foreign, leaker])
        assert.equal((await storedSubjects(nodeId)).length, 64)
        assert.equal(await pointsOf(nodeId, leaker.id), 0)
        await feed(crowded, nodeId, 21, 60, [...foreign, leaker])
        const stored = await storedSubjects(nodeId)
        assert.equal(stored.length, 64)
        assert.ok(stored.includes(leaker.id), 'the leaking container is stored once it outgrows the smallest series')
        assert.ok((await pointsOf(nodeId, leaker.id)) > 0)
        assert.equal(stored.includes(hexWorkload(57)), false)
        assert.equal(await pointsOf(nodeId, hexWorkload(57)), 0)
        assert.ok(stored.includes(hexWorkload(120)))
    })

    await pass('a full node gives up its stalest series first and otherwise only to a larger newcomer', async () => {
        const user = 'rotating'
        await createAccount(pool, user)
        const nodeId = await createNode(pool, user)
        const rotating = cappedHistory(8)
        const resident = Array.from({ length: 8 }, (_, index) => ({
            id: hexWorkload(0x100 + index),
            name: 'resident-' + index,
            bytes: () => (100 + index) * MIB,
        }))
        const newcomer = (number, mib) => ({
            id: hexWorkload(0x200 + number),
            name: 'newcomer-' + number,
            bytes: () => mib * MIB,
        })
        await feed(rotating, nodeId, 0, 2, resident)
        const first = newcomer(1, 5)
        await feed(rotating, nodeId, 3, 3, [first])
        assert.equal((await storedSubjects(nodeId)).includes(first.id), false, 'recently seen series are not given up')
        await unseenFor(nodeId, resident[3].id, '3 hours')
        await unseenFor(nodeId, resident[5].id, '90 minutes')
        await feed(rotating, nodeId, 4, 4, [first])
        let stored = await storedSubjects(nodeId)
        assert.ok(stored.includes(first.id))
        assert.equal(stored.includes(resident[3].id), false, 'the series unseen for the longest time goes first')
        assert.ok(stored.includes(resident[5].id))
        assert.equal(await pointsOf(nodeId, resident[3].id), 0)
        const second = newcomer(2, 6)
        await feed(rotating, nodeId, 5, 5, [second])
        stored = await storedSubjects(nodeId)
        assert.ok(stored.includes(second.id))
        assert.equal(stored.includes(resident[5].id), false)
        const third = newcomer(3, 7)
        await feed(rotating, nodeId, 6, 6, [third])
        stored = await storedSubjects(nodeId)
        assert.ok(stored.includes(third.id), 'with nothing stale the newcomer replaces the smallest series it outgrows')
        assert.equal(stored.includes(first.id), false)
        const smaller = newcomer(4, 1)
        await feed(rotating, nodeId, 7, 7, [smaller])
        stored = await storedSubjects(nodeId)
        assert.equal(
            stored.includes(smaller.id),
            false,
            'a newcomer that uses less than every stored series is dropped',
        )
        assert.equal(stored.length, 8)
    })

    await pass('workers that record one node at the same time never exceed the cap', async () => {
        const user = 'parallel'
        await createAccount(pool, user)
        const nodeId = await createNode(pool, user)
        const workers = [cappedHistory(8), cappedHistory(8), cappedHistory(8)]
        for (let minute = 0; minute < 6; minute++) {
            await Promise.all(
                workers.map((worker, index) =>
                    feed(
                        worker,
                        nodeId,
                        minute,
                        minute,
                        Array.from({ length: 8 }, (_, slot) => ({
                            id: hexWorkload(0x300 + index * 8 + slot),
                            name: 'worker-' + index + '-' + slot,
                            bytes: () => (10 + index * 100 + slot + minute * 5) * MIB,
                        })),
                    ),
                ),
            )
        }
        assert.ok((await storedSubjects(nodeId)).length <= 8)
    })

    const user = 'owner'
    const stranger = 'stranger'
    await createAccount(pool, user)
    await createAccount(pool, stranger)
    await saveChannel(pool, user)
    const nodeId = await createNode(pool, user, 'Build server')
    const strangerNode = await createNode(pool, stranger, 'Other server')
    const allShapes = shapeSet(Object.keys(SHAPES))
    await feed(history, nodeId, 0, WINDOW_MINUTES, allShapes)
    await feed(history, strangerNode, 0, WINDOW_MINUTES, [
        { id: workloadId('01'), name: 'steady-rise', bytes: SHAPES['02'].bytes },
    ])
    const pass1 = END + MINUTE

    await pass('a steady rise fires while flat, noisy, step, sawtooth and gapped series stay silent', async () => {
        assert.equal(await detector.evaluateDue(pass1), 0)
        await enable(rules, pool, user)
        await enable(rules, pool, stranger)
        assert.equal(await detector.evaluateDue(pass1), 2)
        assert.deepEqual(await firingKeys(pool, user), [ruleKey('01')])
        assert.deepEqual(await firingKeys(pool, stranger), [])
        const [event] = await transitions(pool, user)
        assert.match(
            event.body,
            /steady-rise memory grows 1\d\d\.\d MiB\/h over 6 h \(R² 1\.00, \d+ samples, 100% coverage\)\./,
        )
        assert.equal(event.data.kind, 'memory_growth')
        assert.equal(event.data.windowSeconds, 21_600)
        assert.deepEqual(event.data.subject, { kind: 'workload', id: workloadId('01'), name: 'steady-rise' })
        assert.ok(Math.abs(event.data.growthBytesPerHour - 120 * MIB) < 3 * MIB)
        assert.ok(event.data.rSquared > 0.99 && event.data.samples >= 300 && event.data.coverage >= 0.95)
    })

    await pass('the suspects of an account list only its own sustained growth with a bounded trend', async () => {
        const { suspects, config } = await anomalies.suspects(user, undefined, pass1)
        assert.equal(config.enabled, true)
        assert.deepEqual(
            suspects.map(({ subject }) => subject.id),
            [workloadId('01')],
        )
        assert.ok(suspects[0].trend.length > 10 && suspects[0].trend.length <= 96)
        assert.deepEqual((await anomalies.suspects(stranger, undefined, pass1)).suspects, [])
        await assert.rejects(anomalies.suspects(stranger, nodeId, pass1), (error) => error.getStatus() === 404)
    })

    await pass('the webhook delivery carries the growth, window and fit quality', async () => {
        assert.equal(await count(pool, 'SELECT count(*) FROM monitor_alert_delivery WHERE user_id=$1', [user]), 1)
        assert.equal(await count(pool, 'SELECT count(*) FROM monitor_alert_delivery WHERE user_id=$1', [stranger]), 0)
        const { service, posts } = createChannelService(pool)
        await new AlertDispatcher({ pool }, service).dispatchDue(new Date(Date.now() + 1))
        assert.equal(posts.length, 1)
        const payload = JSON.parse(posts[0].body)
        assert.equal(payload.type, 'alert.firing')
        assert.equal(payload.rule, ruleKey('01'))
        assert.equal(payload.data.kind, 'memory_growth')
        assert.equal(payload.data.windowSeconds, 21_600)
        assert.ok(payload.data.growthBytesPerHour > 100 * MIB && payload.data.rSquared > 0.99)
    })

    await pass('concurrent detectors, repeated passes and a restart record one incident', async () => {
        const detectors = [0, 1, 2].map(() => createServices(openPool()).detector)
        await pool.query('UPDATE monitor_anomaly_rule SET next_evaluation_at = $1', [new Date(pass1)])
        const handled = await Promise.all(detectors.map((candidate) => candidate.evaluateDue(pass1)))
        assert.equal(
            handled.reduce((total, value) => total + value, 0),
            2,
        )
        assert.equal(await detector.evaluateDue(pass1), 0)
        await feed(history, nodeId, WINDOW_MINUTES + 1, WINDOW_MINUTES + 6, allShapes)
        const restarted = createServices(openPool()).detector
        assert.equal(await restarted.evaluateDue(END + 7 * MINUTE), 2)
        assert.deepEqual(await firingKeys(pool, user), [ruleKey('01')])
        assert.equal(await count(pool, 'SELECT count(*) FROM monitor_alert_delivery WHERE user_id=$1', [user]), 1)
        assert.equal(await count(pool, 'SELECT count(*) FROM monitor_alert_event WHERE user_id=$1', [user]), 1)
    })

    await pass(
        'a restart of the workload closes the incident and does not fire again on the fresh series',
        async () => {
            await feed(history, nodeId, WINDOW_MINUTES + 7, WINDOW_MINUTES + 11, allShapes)
            const restartAt = WINDOW_MINUTES + 12
            await history.record(
                nodeId,
                memorySample(restartAt, [{ id: workloadId('01'), name: 'steady-rise', bytes: 90 * MIB }]),
            )
            assert.equal(await createServices(openPool()).detector.evaluateDue(END + 13 * MINUTE), 2)
            const rows = await transitions(pool, user)
            assert.deepEqual(
                rows.map((row) => [row.rule_key, row.transition]),
                [
                    [ruleKey('01'), 'firing'],
                    [ruleKey('01'), 'resolved'],
                ],
            )
            assert.match(rows[1].body, /restarted or was scaled/)
            assert.deepEqual((await anomalies.suspects(user, undefined, END + 13 * MINUTE)).suspects, [])
        },
    )

    await pass('the confirmation time keeps a new rise pending until it persisted', async () => {
        const account = 'patient'
        await createAccount(pool, account)
        const node = await createNode(pool, account)
        await feed(history, node, 0, WINDOW_MINUTES, shapeSet(['01']))
        await enable(rules, pool, account, { confirmMinutes: 15 })
        const states = []
        for (let step = 1; step <= 4; step++) {
            const minute = WINDOW_MINUTES + (step - 1) * 5
            await feed(history, node, minute + 1, minute + 5, shapeSet(['01']))
            await detector.evaluateDue(END + (step * 5 + 1) * MINUTE)
            states.push(
                (await pool.query('SELECT state FROM monitor_alert_state WHERE user_id=$1', [account])).rows[0]?.state,
            )
        }
        assert.deepEqual(states, ['pending', 'pending', 'pending', 'firing'])
        assert.equal((await firingKeys(pool, account)).length, 1)
    })

    await pass('a watched process is a series of its own and a restart of it starts a new one', async () => {
        const account = 'processes'
        await createAccount(pool, account)
        const node = await createNode(pool, account)
        const watch = await anomalies.watch(account, { nodeId: node, processName: 'leakyd' })
        assert.deepEqual(await anomalies.watch(account, { nodeId: node, processName: 'leakyd' }), watch)
        const processes = (minute, started = '1700000000') => [
            { pid: 7, started, name: 'leakyd', memory: 300 * MIB + 2 * minute * MIB },
            { pid: 8, started, name: 'bystander', memory: 50 * MIB },
        ]
        let recorded = 0
        for (let minute = 0; minute <= WINDOW_MINUTES; minute++)
            if (minute % 11 !== 0) {
                await history.record(node, memorySample(minute, [], processes(minute)))
                recorded++
            }
        const subjects = (await pool.query('SELECT subject, kind FROM monitor_memory_subject WHERE node_id=$1', [node]))
            .rows
        assert.equal(subjects.length, 1)
        assert.equal(subjects[0].kind, 'process')
        assert.equal(await count(pool, 'SELECT count(*) FROM monitor_memory_point WHERE node_id=$1', [node]), recorded)

        await enable(rules, pool, account)
        await detector.evaluateDue(pass1)
        const [event] = await transitions(pool, account)
        assert.equal(event.transition, 'firing')
        assert.equal(event.data.subject.kind, 'process')
        assert.equal(event.data.subject.name, 'leakyd')

        const swapped = 'swapped'
        await createAccount(pool, swapped)
        const swappedNode = await createNode(pool, swapped)
        await anomalies.watch(swapped, { nodeId: swappedNode, processName: 'leakyd' })
        for (let minute = 0; minute <= WINDOW_MINUTES; minute++)
            await history.record(
                swappedNode,
                memorySample(minute, [], processes(minute, minute < 250 ? '1700000000' : '1700099999')),
            )
        await enable(rules, pool, swapped)
        await detector.evaluateDue(pass1)
        assert.deepEqual(await transitions(pool, swapped), [])
    })

    await pass('process watches are limited, owned by their account and removable only by it', async () => {
        const account = 'watchers'
        await createAccount(pool, account)
        const node = await createNode(pool, account)
        for (let index = 0; index < 20; index++)
            await anomalies.watch(account, { nodeId: node, processName: 'proc' + index })
        await assert.rejects(
            anomalies.watch(account, { nodeId: node, processName: 'one-too-many' }),
            (error) => error.getStatus() === 409,
        )
        await assert.rejects(
            anomalies.watch(stranger, { nodeId: node, processName: 'proc' }),
            (error) => error.getStatus() === 404,
        )
        const { watches } = await anomalies.watches(account)
        assert.equal(watches.length, 20)
        assert.deepEqual((await anomalies.watches(stranger)).watches, [])
        await assert.rejects(anomalies.unwatch(stranger, watches[0].id), (error) => error.getStatus() === 404)
        assert.deepEqual(await anomalies.unwatch(account, watches[0].id), { ok: true })
        assert.equal((await anomalies.watches(account)).watches.length, 19)
    })

    await pass('invalid settings are rejected and a window longer than the history is refused', async () => {
        await assert.rejects(rules.update(user, { windowHours: 200 }), (error) => error.getStatus() === 400)
        await assert.rejects(rules.update(user, { windowHours: 30 }), (error) => error.getStatus() === 400)
        await assert.rejects(rules.update(user, { minRSquared: 0.1 }), (error) => error.getStatus() === 400)
        await assert.rejects(rules.update(user, { unknown: true }), (error) => error.getStatus() === 400)
        assert.equal((await rules.get('nobody')).enabled, false)
        assert.equal((await rules.update(user, { windowHours: 12 })).windowHours, 12)
        await rules.update(user, { windowHours: 6 })
    })

    await pass('a series that stopped reporting is closed once its history is pruned', async () => {
        const account = 'vanishing'
        await createAccount(pool, account)
        const node = await createNode(pool, account)
        await feed(history, node, 0, WINDOW_MINUTES, shapeSet(['01']))
        await enable(rules, pool, account)
        await detector.evaluateDue(pass1)
        assert.equal((await firingKeys(pool, account)).length, 1)
        await pool.query('DELETE FROM monitor_memory_subject WHERE node_id=$1', [node])
        await detector.evaluateDue(END + 7 * MINUTE)
        const rows = await transitions(pool, account)
        assert.deepEqual(
            rows.map((row) => row.transition),
            ['firing', 'resolved'],
        )
        assert.match(rows[1].body, /no longer reports its memory/)
    })

    await pass('disabling the rule closes its open incidents and stops the evaluation', async () => {
        const account = 'disabler'
        await createAccount(pool, account)
        const node = await createNode(pool, account)
        await feed(history, node, 0, WINDOW_MINUTES, shapeSet(['01']))
        await enable(rules, pool, account)
        await detector.evaluateDue(Date.now())
        assert.equal((await firingKeys(pool, account)).length, 1)
        await rules.update(account, { enabled: false })
        const rows = await transitions(pool, account)
        assert.deepEqual(
            rows.map((row) => row.transition),
            ['firing', 'resolved'],
        )
        assert.match(rows[1].body, /Alert rule disabled\./)
        const dueAt = () =>
            pool.query('SELECT next_evaluation_at FROM monitor_anomaly_rule WHERE user_id=$1', [account])
        const before = (await dueAt()).rows[0].next_evaluation_at.getTime()
        await detector.evaluateDue(Date.now() + 60 * MINUTE)
        assert.equal((await dueAt()).rows[0].next_evaluation_at.getTime(), before)
    })

    await pass('retention removes old points and silent series but keeps recent history', async () => {
        const account = 'expiring'
        await createAccount(pool, account)
        const node = await createNode(pool, account)
        await pool.query(
            `INSERT INTO monitor_memory_subject (node_id, subject, kind, name, updated_at) VALUES
             ($1,'workload.docker.aaaaaaaaaaaa','workload','old', now() - interval '3 days'),
             ($1,'workload.docker.bbbbbbbbbbbb','workload','live', now())`,
            [node],
        )
        await pool.query(
            `INSERT INTO monitor_memory_point (node_id, subject, bucket_at, bytes) VALUES
             ($1,'workload.docker.bbbbbbbbbbbb', now() - interval '30 hours', 1),
             ($1,'workload.docker.bbbbbbbbbbbb', now() - interval '1 hour', 2),
             ($1,'workload.docker.aaaaaaaaaaaa', now() - interval '2 days', 3)`,
            [node],
        )
        const client = await pool.connect()
        let removed
        try {
            removed = await expireMemoryHistory(client)
        } finally {
            client.release()
        }
        assert.equal(removed, 3)
        assert.deepEqual(
            (await pool.query('SELECT subject FROM monitor_memory_subject WHERE node_id=$1', [node])).rows,
            [{ subject: 'workload.docker.bbbbbbbbbbbb' }],
        )
        assert.equal(await count(pool, 'SELECT count(*) FROM monitor_memory_point WHERE node_id=$1', [node]), 1)
    })

    await pass('deleting a node removes its memory history', async () => {
        await pool.query('DELETE FROM monitor_node WHERE id=$1', [strangerNode])
        assert.equal(await count(pool, 'SELECT count(*) FROM monitor_memory_point WHERE node_id=$1', [strangerNode]), 0)
        assert.equal(
            await count(pool, 'SELECT count(*) FROM monitor_memory_subject WHERE node_id=$1', [strangerNode]),
            0,
        )
    })
} finally {
    await Promise.all(pools.map((pool) => pool.end().catch(() => undefined)))
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`)
    await admin.end()
}
