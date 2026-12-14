import 'reflect-metadata'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { runMigrations } from '../../dist/database/migrations.js'
import { AlertDispatcher, MAX_DELIVERY_ATTEMPTS } from '../../dist/monitor/alerts/alert-dispatcher.js'
import { AlertEngine } from '../../dist/monitor/alerts/alert-engine.js'
import { AlertEvaluator } from '../../dist/monitor/alerts/alert-evaluator.js'
import { AlertMutesService } from '../../dist/monitor/alerts/alert-mutes.service.js'
import { AlertOverviewService } from '../../dist/monitor/alerts/alert-overview.service.js'
import { expireAlertRecords } from '../../dist/monitor/alerts/alert-retention.js'
import { AlertSettingsService } from '../../dist/monitor/alerts/alert-settings.service.js'
import { encryptDestination } from '../../dist/monitor/alerts/destination-crypto.js'
import { NotificationChannelsService } from '../../dist/monitor/notification-channels.service.js'
import { PrometheusAlertsService } from '../../dist/monitor/prometheus-alerts.service.js'

const adminUrl = new URL(process.env.TEST_DATABASE_URL || 'invalid:')
assert.ok(adminUrl.pathname.endsWith('_test'), 'TEST_DATABASE_URL must select a disposable database ending in _test')
process.env.BETTER_AUTH_SECRET = 'alert-integration-secret-test-only'
process.env.MAIL_PROVIDER = 'disabled'

const databaseName = 'alerts_' + randomBytes(4).toString('hex') + '_test'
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

const SECOND = 1000
const params = { forDurationMs: 10 * SECOND, maxGapMs: 60 * SECOND, noData: 'keep' }
const webhookDestination = { url: 'https://hooks.example.com/alerts' }
let sequence = 0

function breaching(nodeId, name = 'Build server', rule = 'cpu', overrides = {}) {
    return {
        rule,
        nodeId,
        nodeName: name,
        params: { ...params, ...overrides },
        observe: (_previous, at) => ({ kind: 'breached', at, value: 99, detail: 'CPU 99% (limit 90%).' }),
    }
}

function observing(target, kind, detail) {
    return { ...target, observe: (_previous, at) => ({ kind, at, detail }) }
}

async function createAccount(pool, id, preferences = {}) {
    await pool.query('INSERT INTO "user" (id,name,email,created_at,updated_at) VALUES ($1,$1,$2,now(),now())', [
        id,
        id + '@example.test',
    ])
    await pool.query('INSERT INTO monitor_alert_settings (user_id, preferences) VALUES ($1,$2)', [id, preferences])
}

/**
 * The clock of a dispatcher pass. The database stamps `next_attempt_at` with microseconds, while a JavaScript `Date`
 * is truncated to milliseconds, so `new Date()` read right after a delivery was queued can still lie before it.
 * One extra millisecond is never earlier than a row that was written before the call.
 *
 * @returns {Date} A clock value that is not earlier than any delivery queued before the call.
 */
const dispatchTime = () => new Date(Date.now() + 1)

/**
 * The first millisecond at which the evaluation of an account is due. The database stores `next_evaluation_at`
 * with microseconds, while `Date.now()` is truncated to milliseconds, so a pass that starts in the same
 * millisecond as the settings update would otherwise find the account not yet due.
 *
 * @param {import('pg').Pool} pool The database pool.
 * @param {string} userId The account to evaluate.
 * @returns {Promise<number>} Epoch milliseconds that are never earlier than the stored due time or the clock.
 */
async function firstEvaluationAt(pool, userId) {
    const { rows } = await pool.query(
        'SELECT ceil(extract(epoch FROM next_evaluation_at) * 1000)::float8 AS ms FROM monitor_alert_settings WHERE user_id=$1',
        [userId],
    )
    return Math.max(Date.now(), rows[0].ms)
}

async function createNode(pool, userId, name = 'Build server', metrics = []) {
    const { rows } = await pool.query(
        `INSERT INTO monitor_node (user_id,name,platform,token_hash,last_seen,sample_at,metrics)
         VALUES ($1,$2,'linux',$3,now(),now(),$4) RETURNING id`,
        [userId, name, 'token-' + ++sequence, JSON.stringify(metrics)],
    )
    return rows[0].id
}

async function saveChannel(pool, userId, channel, destination) {
    await pool.query(
        `INSERT INTO monitor_notification_channel (user_id,channel,enabled,destination,excluded_node_ids)
         VALUES ($1,$2,true,$3,'{}')
         ON CONFLICT (user_id,channel) DO UPDATE SET enabled=true, destination=EXCLUDED.destination`,
        [userId, channel, encryptDestination(userId, channel, destination)],
    )
}

const count = async (pool, sql, values = []) => Number((await pool.query(sql, values)).rows[0].count)
const events = (pool, userId, transition) =>
    count(pool, 'SELECT count(*) FROM monitor_alert_event WHERE user_id=$1 AND transition=$2', [userId, transition])
const deliveries = (pool, userId, status = 'pending') =>
    count(pool, 'SELECT count(*) FROM monitor_alert_delivery WHERE user_id=$1 AND status=$2', [userId, status])

function createChannelService(pool) {
    const posts = []
    let respond = () => ({ status: 200, body: '' })
    const cache = { get: async () => null, set: async () => undefined, del: async () => undefined }
    const rateLimit = { consume: async () => ({ allowed: true }) }
    const service = new NotificationChannelsService({ pool }, cache, rateLimit, { send: async () => undefined })
    service.transport.postPublic = async (request) => {
        posts.push(request)
        return respond(request)
    }
    return { service, posts, respondWith: (handler) => void (respond = handler) }
}

async function pass(name, work) {
    await work()
    console.log('PASS ' + name)
}

try {
    const pool = openPool()
    await runMigrations(pool)
    const tables = (await pool.query("select tablename from pg_tables where schemaname='public'")).rows.map(
        (row) => row.tablename,
    )
    for (const table of [
        'monitor_alert_state',
        'monitor_alert_event',
        'monitor_alert_delivery',
        'monitor_alert_mute',
        'monitor_alert_settings',
    ])
        assert.ok(tables.includes(table), table)
    console.log('PASS alert tables are migrated')

    await pass('concurrent workers record one firing event and one delivery', async () => {
        const user = 'workers'
        await createAccount(pool, user)
        await saveChannel(pool, user, 'webhook', webhookDestination)
        const nodeId = await createNode(pool, user)
        const engines = [0, 1, 2].map(() => new AlertEngine({ pool: openPool() }))
        const start = Date.now()
        for (let tick = 0; tick <= 6; tick++) {
            const now = start + tick * 5 * SECOND
            await Promise.all(engines.map((engine) => engine.apply(user, [breaching(nodeId)], now)))
        }
        assert.equal(await events(pool, user, 'firing'), 1)
        assert.equal(await deliveries(pool, user), 1)
        const state = (
            await pool.query('SELECT state, episode, announced_episode FROM monitor_alert_state WHERE user_id=$1', [
                user,
            ])
        ).rows[0]
        assert.deepEqual(state, { state: 'firing', episode: 1, announced_episode: 1 })
    })

    await pass('a restarted worker continues the pending window instead of starting over', async () => {
        const user = 'restart'
        await createAccount(pool, user)
        const nodeId = await createNode(pool, user)
        const start = Date.now()
        const first = new AlertEngine({ pool: openPool() })
        await first.apply(user, [breaching(nodeId)], start)
        await first.apply(user, [breaching(nodeId)], start + 5 * SECOND)
        assert.equal(await events(pool, user, 'firing'), 0)
        const restarted = new AlertEngine({ pool: openPool() })
        await restarted.apply(user, [breaching(nodeId)], start + 10 * SECOND)
        assert.equal(await events(pool, user, 'firing'), 1)
        await restarted.apply(user, [breaching(nodeId)], start + 15 * SECOND)
        assert.equal(await events(pool, user, 'firing'), 1)
    })

    await pass('recovery is recorded and queued exactly once across workers', async () => {
        const user = 'recovery'
        await createAccount(pool, user, { recovery: true })
        await saveChannel(pool, user, 'webhook', webhookDestination)
        const nodeId = await createNode(pool, user)
        const engines = [0, 1, 2, 3].map(() => new AlertEngine({ pool: openPool() }))
        const start = Date.now()
        for (let tick = 0; tick <= 3; tick++)
            await engines[0].apply(user, [breaching(nodeId)], start + tick * 5 * SECOND)
        const healthy = observing(breaching(nodeId), 'healthy', 'Back to normal.')
        for (let tick = 4; tick <= 6; tick++)
            await Promise.all(engines.map((engine) => engine.apply(user, [healthy], start + tick * 5 * SECOND)))
        assert.equal(await events(pool, user, 'firing'), 1)
        assert.equal(await events(pool, user, 'resolved'), 1)
        assert.equal(await deliveries(pool, user), 2)
        assert.equal(
            (await pool.query('SELECT state FROM monitor_alert_state WHERE user_id=$1', [user])).rows[0].state,
            'resolved',
        )
    })

    await pass('unknown data follows the configured no-data behavior', async () => {
        const user = 'nodata'
        await createAccount(pool, user)
        const keepNode = await createNode(pool, user, 'Keep')
        const resolveNode = await createNode(pool, user, 'Resolve')
        const fireNode = await createNode(pool, user, 'Fire')
        const engine = new AlertEngine({ pool })
        const start = Date.now()
        const breach = (nodeId, noData) => breaching(nodeId, 'N', 'cpu', { noData })
        for (let tick = 0; tick <= 3; tick++)
            await engine.apply(
                user,
                [breach(keepNode, 'keep'), breach(resolveNode, 'resolve')],
                start + tick * 5 * SECOND,
            )
        const unknown = (nodeId, noData) => observing(breach(nodeId, noData), 'unknown')
        for (let tick = 4; tick <= 9; tick++)
            await engine.apply(
                user,
                [unknown(keepNode, 'keep'), unknown(resolveNode, 'resolve'), unknown(fireNode, 'fire')],
                start + tick * 5 * SECOND,
            )
        const states = Object.fromEntries(
            (await pool.query('SELECT node_id, state FROM monitor_alert_state WHERE user_id=$1', [user])).rows.map(
                (row) => [row.node_id, row.state],
            ),
        )
        assert.deepEqual(states, { [keepNode]: 'firing', [resolveNode]: 'resolved', [fireNode]: 'firing' })
        const reasons = (
            await pool.query(
                'SELECT node_id, transition, reason FROM monitor_alert_event WHERE user_id=$1 ORDER BY occurred_at',
                [user],
            )
        ).rows
        assert.ok(
            reasons.some(
                (row) => row.node_id === resolveNode && row.transition === 'resolved' && row.reason === 'no-data',
            ),
        )
        assert.ok(
            reasons.some((row) => row.node_id === fireNode && row.transition === 'firing' && row.reason === 'no-data'),
        )
    })

    await pass('parallel snoozes stay consistent and bounded', async () => {
        const user = 'snoozer'
        await createAccount(pool, user)
        const mutes = new AlertMutesService({ pool: openPool() })
        const same = await Promise.allSettled(
            Array.from({ length: 12 }, () => mutes.quick(user, { scope: { kind: 'account' }, minutes: 60 })),
        )
        assert.ok(same.every((result) => result.status === 'fulfilled'))
        assert.equal(await count(pool, 'SELECT count(*) FROM monitor_alert_mute WHERE user_id=$1', [user]), 1)
        const longer = await mutes.quick(user, { minutes: 240 })
        const shorter = await mutes.quick(user, { minutes: 5 })
        assert.equal(shorter.mutedUntil, longer.mutedUntil)
        const exact = new Date(Date.now() + 10 * 60_000).toISOString()
        const shortened = await mutes.set(user, { scope: { kind: 'account' }, mutedUntil: exact })
        assert.equal(shortened.mutedUntil, exact)

        const nodeIds = await Promise.all(
            Array.from({ length: 70 }, (_, index) => createNode(pool, user, 'Node ' + index)),
        )
        const results = await Promise.allSettled(
            nodeIds.map((nodeId) => mutes.quick(user, { scope: { kind: 'node', nodeId }, minutes: 30 })),
        )
        const rejected = results.filter((result) => result.status === 'rejected')
        assert.equal(await count(pool, 'SELECT count(*) FROM monitor_alert_mute WHERE user_id=$1', [user]), 64)
        assert.equal(rejected.length, 7)
        assert.ok(rejected.every((result) => result.reason.getStatus() === 409))
        await assert.rejects(
            mutes.quick(user, { scope: { kind: 'node', nodeId: await createNode(pool, 'workers') } }),
            (error) => error.getStatus() === 404,
        )
        await assert.rejects(
            mutes.set(user, { scope: { kind: 'account' }, mutedUntil: new Date(Date.now() - SECOND).toISOString() }),
            (error) => error.getStatus() === 400,
        )
        const listed = await mutes.list(user)
        assert.equal(listed.mutes.length, 64)
    })

    await pass('a snooze suppresses delivery, keeps the incident and reminds once after it ends', async () => {
        const user = 'reminder'
        await createAccount(pool, user)
        await saveChannel(pool, user, 'webhook', webhookDestination)
        const nodeId = await createNode(pool, user)
        const mutes = new AlertMutesService({ pool })
        const engine = new AlertEngine({ pool })
        const muted = await mutes.quick(user, { scope: { kind: 'node', nodeId } })
        const start = Date.now()
        for (let tick = 0; tick <= 3; tick++) await engine.apply(user, [breaching(nodeId)], start + tick * 5 * SECOND)
        const suppressed = (
            await pool.query('SELECT suppressed_reason FROM monitor_alert_event WHERE user_id=$1', [user])
        ).rows
        assert.deepEqual(suppressed, [{ suppressed_reason: 'snoozed' }])
        assert.equal(await deliveries(pool, user), 0)

        await engine.remindAfterSnooze(user, start + 20 * SECOND)
        assert.equal(await events(pool, user, 'reminder'), 0)

        await mutes.clear(user, muted.id)
        const later = Date.now() + SECOND
        assert.deepEqual(await engine.accountsWithEndedSnooze(later), [user])
        await Promise.all([engine.remindAfterSnooze(user, later), engine.remindAfterSnooze(user, later)])
        await engine.remindAfterSnooze(user, later + 5 * SECOND)
        assert.equal(await events(pool, user, 'reminder'), 1)
        assert.equal(await deliveries(pool, user), 1)
        assert.deepEqual(await engine.accountsWithEndedSnooze(later + 10 * SECOND), [])
    })

    await pass('an incident announced before the snooze is not repeated afterwards', async () => {
        const user = 'announced'
        await createAccount(pool, user)
        await saveChannel(pool, user, 'webhook', webhookDestination)
        const nodeId = await createNode(pool, user)
        const mutes = new AlertMutesService({ pool })
        const engine = new AlertEngine({ pool })
        const start = Date.now()
        for (let tick = 0; tick <= 3; tick++) await engine.apply(user, [breaching(nodeId)], start + tick * 5 * SECOND)
        assert.equal(await deliveries(pool, user), 1)
        const muted = await mutes.quick(user, { scope: { kind: 'node', nodeId } })
        await engine.apply(user, [breaching(nodeId)], start + 25 * SECOND)
        await mutes.clear(user, muted.id)
        await engine.remindAfterSnooze(user, Date.now() + SECOND)
        assert.equal(await events(pool, user, 'reminder'), 0)
        assert.equal(await deliveries(pool, user), 1)
    })

    await pass(
        'the dispatcher delivers once, retries transient failures and never reaches a revoked channel',
        async () => {
            const user = 'dispatch'
            await createAccount(pool, user)
            const { service, posts, respondWith } = createChannelService(pool)
            await saveChannel(pool, user, 'webhook', webhookDestination)
            const engine = new AlertEngine({ pool })
            const nodes = await Promise.all(
                Array.from({ length: 12 }, (_, index) => createNode(pool, user, 'Node ' + index)),
            )
            const start = Date.now()
            for (let tick = 0; tick <= 3; tick++)
                await engine.apply(
                    user,
                    nodes.map((nodeId) => breaching(nodeId)),
                    start + tick * 5 * SECOND,
                )
            assert.equal(await deliveries(pool, user), 12)

            const dispatchers = [0, 1, 2].map(() => new AlertDispatcher({ pool: openPool() }, service))
            const now = dispatchTime()
            await Promise.all(dispatchers.map((dispatcher) => dispatcher.dispatchDue(now)))
            assert.equal(await deliveries(pool, user, 'delivered'), 12)
            assert.equal(await count(pool, "SELECT count(*) FROM monitor_alert_delivery WHERE status='pending'"), 0)
            assert.equal(
                posts.length,
                await count(pool, "SELECT count(*) FROM monitor_alert_delivery WHERE status='delivered'"),
            )
            assert.equal(new Set(posts.map((post) => JSON.parse(post.body).id)).size, posts.length)

            const secondNode = await createNode(pool, user, 'Flaky')
            await engine.apply(user, [breaching(secondNode, 'Flaky')], start + 30 * SECOND)
            await engine.apply(user, [breaching(secondNode, 'Flaky')], start + 45 * SECOND)
            let failures = 1
            respondWith(() => (failures-- > 0 ? { status: 503, body: '' } : { status: 200, body: '' }))
            const dispatcher = dispatchers[0]
            assert.equal(await dispatcher.dispatchDue(dispatchTime()), 1)
            const retry = (
                await pool.query(
                    "SELECT status, attempts, next_attempt_at, lease_until, last_error FROM monitor_alert_delivery WHERE status='pending' AND user_id=$1",
                    [user],
                )
            ).rows[0]
            assert.equal(retry.attempts, 1)
            assert.equal(retry.lease_until, null)
            assert.ok(retry.next_attempt_at.getTime() > Date.now())
            assert.doesNotMatch(retry.last_error, /hooks\.example/)
            assert.equal(await dispatcher.dispatchDue(dispatchTime()), 0)
            assert.equal(await dispatcher.dispatchDue(new Date(retry.next_attempt_at.getTime() + SECOND)), 1)
            assert.equal(await deliveries(pool, user, 'delivered'), 13)

            const revokedNode = await createNode(pool, user, 'Revoked')
            await engine.apply(user, [breaching(revokedNode, 'Revoked')], start + 60 * SECOND)
            await engine.apply(user, [breaching(revokedNode, 'Revoked')], start + 75 * SECOND)
            const before = posts.length
            await saveChannel(pool, user, 'webhook', { url: 'https://hooks.example.com/replacement' })
            await dispatcher.dispatchDue(dispatchTime())
            assert.equal(posts.length, before)
            const skipped = (
                await pool.query(
                    "SELECT status, last_error FROM monitor_alert_delivery WHERE status='skipped' AND user_id=$1",
                    [user],
                )
            ).rows
            assert.equal(skipped.length, 1)

            respondWith(() => ({ status: 404, body: '' }))
            const doomed = await createNode(pool, user, 'Doomed')
            await engine.apply(user, [breaching(doomed, 'Doomed')], start + 90 * SECOND)
            await engine.apply(user, [breaching(doomed, 'Doomed')], start + 105 * SECOND)
            await dispatcher.dispatchDue(dispatchTime())
            assert.equal(await deliveries(pool, user, 'failed'), 1)
            assert.ok(MAX_DELIVERY_ATTEMPTS > 1)
        },
    )

    await pass('the server evaluator turns node telemetry into incidents and honors disabled rules', async () => {
        const user = 'evaluator'
        await createAccount(pool, user, { durationSeconds: 1, cpu: true, memory: false, gpu: false, offline: false })
        await saveChannel(pool, user, 'webhook', webhookDestination)
        const hot = [
            { key: 'cpu.usage', label: 'CPU', unit: '%', value: 97, group: 'cpu' },
            { key: 'memory.usage', label: 'RAM', unit: '%', value: 20, group: 'memory' },
        ]
        const nodeId = await createNode(pool, user, 'Hot node', hot)
        const quiet = await createNode(pool, user, 'Quiet node', [
            { key: 'cpu.usage', label: 'CPU', unit: '%', value: 12, group: 'cpu' },
        ])
        const engine = new AlertEngine({ pool })
        const settings = new AlertSettingsService({ pool })
        const evaluator = new AlertEvaluator({ pool }, engine)
        assert.equal((await settings.get(user)).serverEvaluation, false)
        assert.equal(await evaluator.evaluateDue(Date.now()), 0)
        const enabled = await settings.update(user, { serverEvaluation: true, timeZone: 'Europe/Budapest' })
        assert.equal(enabled.serverEvaluation, true)
        assert.equal(enabled.timeZone, 'Europe/Budapest')
        assert.equal(enabled.noData.offline, 'resolve')
        assert.equal(enabled.noData.cpu, 'keep')

        const start = await firstEvaluationAt(pool, user)
        assert.equal(await evaluator.evaluateDue(start), 1)
        assert.equal(await evaluator.evaluateDue(start + SECOND), 0)
        assert.equal(await evaluator.evaluateDue(start + 5 * SECOND), 1)
        const overview = await new AlertOverviewService({ pool }, new AlertMutesService({ pool })).overview(user)
        const hotIncident = overview.incidents.find((incident) => incident.nodeId === nodeId)
        assert.equal(hotIncident.state, 'firing')
        assert.equal(hotIncident.rule, 'cpu')
        assert.equal(
            overview.incidents.some((incident) => incident.nodeId === quiet),
            false,
        )
        assert.equal(overview.events[0].title, 'CPU usage alert')
        assert.match(overview.events[0].body, /Hot node · CPU 97%/)
        assert.equal(await deliveries(pool, user), 1)

        await pool.query("UPDATE monitor_node SET metrics='[]' WHERE id=$1", [nodeId])
        await evaluator.evaluateDue(start + 10 * SECOND)
        assert.equal(
            (await new AlertOverviewService({ pool }, new AlertMutesService({ pool })).overview(user)).incidents.length,
            1,
        )

        const updated = await settings.update(user, { preferences: { cpu: false } })
        assert.equal('mutes' in updated.preferences, false)
        assert.equal('mutes' in (await settings.get(user)).preferences, false)
        assert.equal(updated.preferences.cpu, false)
        await evaluator.evaluateDue(start + 15 * SECOND)
        const closed = await new AlertOverviewService({ pool }, new AlertMutesService({ pool })).overview(user)
        assert.equal(closed.incidents.length, 0)
        const closing = (
            await pool.query(
                "SELECT reason, suppressed_reason, body FROM monitor_alert_event WHERE user_id=$1 AND transition='resolved'",
                [user],
            )
        ).rows
        assert.deepEqual(
            closing.map((row) => [row.reason, row.suppressed_reason, row.body]),
            [['condition', 'recovery-disabled', 'Hot node · Alert rule disabled.']],
        )
        assert.equal(await deliveries(pool, user), 1)

        await settings.update(user, { serverEvaluation: false })
        assert.equal(await count(pool, 'SELECT count(*) FROM monitor_alert_state WHERE user_id=$1', [user]), 0)
        await assert.rejects(settings.update(user, { timeZone: 'Mars/Base' }), (error) => error.getStatus() === 400)
    })

    await pass('an update that names its revision is applied once and refused when the settings moved on', async () => {
        const user = 'revision-user'
        await createAccount(pool, user)
        const settings = new AlertSettingsService({ pool })
        const first = await settings.update(user, {
            serverEvaluation: true,
            preferences: { recovery: true, cpu: true },
        })
        const second = await settings.update(user, { revision: first.revision, preferences: { threshold: 77 } })
        assert.equal(second.revision, first.revision + 1)
        assert.deepEqual([second.preferences.recovery, second.preferences.threshold], [true, 77])
        const stale = await settings
            .update(user, { revision: first.revision, preferences: { recovery: false } })
            .catch((error) => error)
        assert.equal(stale.getStatus(), 409)
        assert.equal(stale.getResponse().code, 'ALERT_SETTINGS_CONFLICT')
        const kept = await settings.get(user)
        assert.deepEqual(
            [kept.revision, kept.preferences.recovery, kept.preferences.threshold],
            [second.revision, true, 77],
        )
        const latest = await settings.update(user, { revision: kept.revision, preferences: { recovery: false } })
        assert.deepEqual([latest.preferences.recovery, latest.preferences.threshold], [false, 77])
        const unconditional = await settings.update(user, { preferences: { cpu: false } })
        assert.equal(unconditional.revision, latest.revision + 1)
        const zero = 'revision-new-user'
        await pool.query('INSERT INTO "user" (id,name,email,created_at,updated_at) VALUES ($1,$1,$2,now(),now())', [
            zero,
            zero + '@example.test',
        ])
        const created = await settings.update(zero, { revision: 0, preferences: { cpu: false } })
        assert.equal(created.revision, 1)
        const again = await settings.update(zero, { revision: 0, preferences: { cpu: true } }).catch((error) => error)
        assert.equal(again.getStatus(), 409)
    })

    await pass('Prometheus alerts feed the shared engine and honor their no-data behavior', async () => {
        const user = 'prometheus'
        await createAccount(pool, user)
        await pool.query('UPDATE monitor_alert_settings SET server_evaluation=true WHERE user_id=$1', [user])
        await saveChannel(pool, user, 'webhook', webhookDestination)
        process.env.NODESTATS_PROMETHEUS_URL = 'http://prometheus.test:9090'
        process.env.NODESTATS_PROMETHEUS_USER_ID = user
        const originalFetch = globalThis.fetch
        let result = [{ value: [0, '20'] }]
        globalThis.fetch = async () => Response.json({ status: 'success', data: { resultType: 'vector', result } })
        try {
            const service = new PrometheusAlertsService({ pool }, new AlertEngine({ pool }))
            const base = { expression: 'max(queue)', comparison: 'above', threshold: 10, durationSeconds: 0 }
            const kept = await service.create(user, { ...base, name: 'Queue depth', noData: 'keep' })
            const resolved = await service.create(user, { ...base, name: 'Backlog', noData: 'resolve' })
            const evaluate = async () => {
                await pool.query('UPDATE monitor_prometheus_alert SET next_at=now() WHERE user_id=$1', [user])
                await service.evaluateDue()
            }
            await evaluate()
            assert.equal(await events(pool, user, 'firing'), 2)
            assert.equal(await deliveries(pool, user), 2)
            const firing = (
                await pool.query(
                    "SELECT title, body FROM monitor_alert_event WHERE user_id=$1 AND title LIKE 'Queue depth%'",
                    [user],
                )
            ).rows
            assert.deepEqual(firing, [{ title: 'Queue depth alert', body: 'Value 20 is above 10.' }])

            result = []
            await evaluate()
            await evaluate()
            const states = Object.fromEntries(
                (await pool.query('SELECT rule_key, state FROM monitor_alert_state WHERE user_id=$1', [user])).rows.map(
                    (row) => [row.rule_key, row.state],
                ),
            )
            assert.deepEqual(states, { ['prometheus:' + kept.id]: 'firing', ['prometheus:' + resolved.id]: 'resolved' })
            const reason = (
                await pool.query("SELECT reason FROM monitor_alert_event WHERE user_id=$1 AND transition='resolved'", [
                    user,
                ])
            ).rows
            assert.deepEqual(reason, [{ reason: 'no-data' }])

            await service.update(user, kept.id, { ...base, name: 'Queue depth', noData: 'keep' })
            assert.equal(await events(pool, user, 'resolved'), 2)
            await service.remove(user, resolved.id)
            assert.equal(
                await count(pool, 'SELECT count(*) FROM monitor_alert_state WHERE user_id=$1 AND rule_key=$2', [
                    user,
                    'prometheus:' + resolved.id,
                ]),
                0,
            )

            await pool.query('UPDATE monitor_alert_settings SET server_evaluation=false WHERE user_id=$1', [user])
            result = [{ value: [0, '50'] }]
            const before = await count(pool, 'SELECT count(*) FROM monitor_alert_event WHERE user_id=$1', [user])
            await evaluate()
            assert.equal(await count(pool, 'SELECT count(*) FROM monitor_alert_event WHERE user_id=$1', [user]), before)
        } finally {
            globalThis.fetch = originalFetch
        }
    })

    await pass('retention removes old events with their deliveries and long ended snoozes only', async () => {
        const user = 'retention'
        await createAccount(pool, user)
        const insertEvent = (key, daysAgo) =>
            pool.query(
                `INSERT INTO monitor_alert_event
                 (user_id,node_name,rule_key,episode,transition,reason,idempotency_key,occurred_at,title,body)
                 VALUES ($1,'Build server','cpu',1,'firing','threshold',$2,now() - make_interval(days => $3),'t','b')
                 RETURNING id`,
                [user, key, daysAgo],
            )
        const old = (await insertEvent('old', 31)).rows[0].id
        await insertEvent('recent', 2)
        await pool.query(
            `INSERT INTO monitor_alert_delivery (event_id,user_id,channel,destination_fingerprint) VALUES ($1,$2,'webhook','f')`,
            [old, user],
        )
        const insertMute = (key, hoursUntil) =>
            pool.query(
                `INSERT INTO monitor_alert_mute (user_id,scope_key,scope,muted_until)
                 VALUES ($1,$2,'{}',now() + make_interval(hours => $3))`,
                [user, key, hoursUntil],
            )
        await insertMute('ended-long-ago', -48)
        await insertMute('ended-recently', -2)
        await insertMute('active', 5)

        const client = await pool.connect()
        let pruned
        try {
            pruned = await expireAlertRecords(client)
        } finally {
            client.release()
        }

        assert.equal(pruned, 1)
        const keys = async (table, column) =>
            (await pool.query(`SELECT ${column} AS key FROM ${table} WHERE user_id=$1 ORDER BY 1`, [user])).rows.map(
                (row) => row.key,
            )
        assert.deepEqual(await keys('monitor_alert_event', 'idempotency_key'), ['recent'])
        assert.deepEqual(await keys('monitor_alert_mute', 'scope_key'), ['active', 'ended-recently'])
        assert.equal(await count(pool, 'SELECT count(*) FROM monitor_alert_delivery WHERE user_id=$1', [user]), 0)
    })

    await pass('account data is isolated between users', async () => {
        const overview = new AlertOverviewService({ pool }, new AlertMutesService({ pool }))
        const mine = await overview.overview('workers')
        assert.ok(mine.events.length >= 1)
        assert.ok(mine.events.every((event) => event.title.length > 0))
        const nobody = await overview.overview('nobody')
        assert.deepEqual([nobody.incidents, nobody.events, nobody.mutes], [[], [], []])
        const mutes = new AlertMutesService({ pool })
        const [foreign] = (await mutes.list('snoozer')).mutes
        await assert.rejects(mutes.clear('workers', foreign.id), (error) => error.getStatus() === 404)
    })
} finally {
    await Promise.all(pools.map((pool) => pool.end().catch(() => undefined)))
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`)
    await admin.end()
}
