import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { BadRequestException, NotFoundException } from '@nestjs/common'
import {
    AccountUptimeSchema,
    NodeUptimeSchema,
    UPTIME_HISTORY_MAX_ROWS,
    UPTIME_MAX_RULES,
    UptimeEventListSchema,
    UptimeHistorySchema,
    UptimeRuleSchema,
} from '@fullstack-starter/shared'
import { AlertEngine } from '../../dist/monitor/alerts/alert-engine.js'
import { AlertMutesService } from '../../dist/monitor/alerts/alert-mutes.service.js'
import { UptimeReadService } from '../../dist/monitor/uptime/uptime-read.service.js'
import { UptimeRuleWorker } from '../../dist/monitor/uptime/uptime-rule-worker.service.js'
import { UptimeRulesService } from '../../dist/monitor/uptime/uptime-rules.service.js'
import { UptimeChecksSink } from '../../dist/monitor/uptime/uptime-sink.js'
import { UptimeStore } from '../../dist/monitor/uptime/uptime-store.js'
import {
    DAY,
    MINUTE,
    assertNoSinkFailures,
    count,
    createNode,
    createRegistry,
    createUser,
    ingest,
    openDatabase,
} from './events-harness.mjs'
import { wireCheck } from '../support/uptime-wire.mjs'

const { pool, warnings } = await openDatabase()
const suffix = randomUUID().slice(0, 8)
const owner = 'uptime_owner_' + suffix
const stranger = 'uptime_stranger_' + suffix
const database = { pool }
const engine = new AlertEngine(database)
const rules = new UptimeRulesService(database, engine)
const worker = new UptimeRuleWorker(database, engine)
const reader = new UptimeReadService(database)
const registry = createRegistry(new UptimeChecksSink(new UptimeStore()))

const T0 = Date.now()
const iso = (ms) => new Date(ms).toISOString()
const result = (at, overrides = {}) =>
    wireCheck({
        name: 'api',
        kind: 'http',
        target: 'https://deploy:hunter2@api.example.com/health?token=abc',
        up: true,
        checkedAt: iso(at),
        latencyMs: 40,
        httpStatus: 200,
        certNotAfter: iso(at + 90 * DAY),
        intervalSeconds: 60,
        ...overrides,
    })
const report = (node, at, ...checks) =>
    ingest(pool, registry, node, { uptimeChecks: { status: 'ok', checks } }, new Date(at))
const checkRow = async (node, name = 'api') =>
    (await pool.query('SELECT * FROM monitor_uptime_check WHERE node_id=$1 AND name=$2', [node, name])).rows[0]
const eventKinds = async (node) =>
    (await pool.query('SELECT kind FROM monitor_uptime_event WHERE node_id=$1 ORDER BY id', [node])).rows.map(
        (row) => row.kind,
    )
const alertEvents = async (user = owner) =>
    (
        await pool.query(
            `SELECT rule_key, transition, reason, title, body, suppressed_reason FROM monitor_alert_event
             WHERE user_id=$1 ORDER BY occurred_at, id`,
            [user],
        )
    ).rows
const alertState = async (user = owner) =>
    (await pool.query('SELECT rule_key, state FROM monitor_alert_state WHERE user_id=$1 ORDER BY rule_key', [user]))
        .rows
const tlsRule = (overrides = {}) => ({
    kind: 'tls-expiry',
    daysBefore: 14,
    nodeId: null,
    checkName: null,
    noData: 'keep',
    enabled: true,
    ...overrides,
})
const downRule = (overrides = {}) => ({
    kind: 'check-down',
    downMinutes: 5,
    nodeId: null,
    checkName: null,
    noData: 'keep',
    enabled: true,
    ...overrides,
})

try {
    await createUser(pool, owner)
    await createUser(pool, stranger)
    const node = await createNode(pool, owner, 'edge-1')

    await report(node, T0, result(T0))
    let row = await checkRow(node)
    assert.equal(row.target, 'https://api.example.com/health')
    assert.equal(row.state, 'up')
    assert.equal(row.stale_after_seconds, 300)
    assert.equal(await count(pool, 'SELECT count(*) FROM monitor_uptime_result WHERE check_id=$1', [row.id]), 1)
    assert.deepEqual(await eventKinds(node), [])
    console.log('PASS the first result is stored with a clean target and records no event')

    await report(node, T0 + 1000, result(T0))
    await report(node, T0 + 2000, result(T0 - 60_000, { up: false }))
    assert.equal(await count(pool, 'SELECT count(*) FROM monitor_uptime_result WHERE check_id=$1', [row.id]), 1)
    assert.equal((await checkRow(node)).state, 'up')
    console.log('PASS a repeated and an older result change nothing')

    await report(
        node,
        T0 + MINUTE,
        result(T0 + MINUTE, {
            up: false,
            httpStatus: 503,
            latencyMs: undefined,
            certNotAfter: undefined,
            consecutiveFailures: 1,
        }),
    )
    row = await checkRow(node)
    assert.deepEqual([row.state, row.http_status, row.consecutive_failures], ['down', 503, 1])
    assert.equal(
        row.cert_not_after.getTime(),
        T0 + 90 * DAY,
        'an unreachable host keeps the last known certificate expiry',
    )
    await report(
        node,
        T0 + 2 * MINUTE,
        result(T0 + 2 * MINUTE, { up: false, httpStatus: 503, consecutiveFailures: 2, certNotAfter: undefined }),
    )
    await report(node, T0 + 3 * MINUTE, result(T0 + 3 * MINUTE))
    assert.deepEqual(await eventKinds(node), ['down', 'recovered'])
    row = await checkRow(node)
    assert.equal(row.state_since.getTime(), T0 + 3 * MINUTE)
    console.log('PASS a retry then a recovery records one down and one recovered event')

    await report(
        node,
        T0 + 4 * MINUTE,
        result(T0 + 4 * MINUTE, { tlsError: 'certificate has expired', certNotAfter: iso(T0 - DAY) }),
    )
    await report(
        node,
        T0 + 5 * MINUTE,
        result(T0 + 5 * MINUTE, { tlsError: 'certificate has expired', certNotAfter: iso(T0 - DAY) }),
    )
    await report(node, T0 + 6 * MINUTE, result(T0 + 6 * MINUTE, { certNotAfter: iso(T0 + 90 * DAY) }))
    assert.deepEqual(await eventKinds(node), ['down', 'recovered', 'tls_error', 'tls_ok', 'certificate_renewed'])
    console.log('PASS a broken certificate and its renewal are recorded once')

    const created = UptimeRuleSchema.parse(await rules.create(owner, tlsRule()))
    assert.deepEqual([created.daysBefore, created.downMinutes], [14, null])
    await report(node, T0 + 7 * MINUTE, result(T0 + 7 * MINUTE, { certNotAfter: iso(T0 + 10 * DAY) }))
    await worker.evaluateAccount(owner, T0 + 7 * MINUTE)
    let events = await alertEvents()
    assert.equal(events.length, 1)
    assert.deepEqual(
        [events[0].transition, events[0].reason, events[0].title],
        ['firing', 'condition', 'TLS certificate · api alert'],
    )
    assert.match(events[0].body, /^edge-1 · Certificate of "api" expires in 9 days/)
    console.log('PASS the 14 day TLS rule fires for an expiring certificate')

    await worker.evaluateAccount(owner, T0 + 7 * MINUTE + 30_000)
    assert.equal((await alertEvents()).length, 1)
    await report(node, T0 + 8 * MINUTE, result(T0 + 8 * MINUTE, { certNotAfter: iso(T0 + 90 * DAY) }))
    await worker.evaluateAccount(owner, T0 + 8 * MINUTE)
    await worker.evaluateAccount(owner, T0 + 8 * MINUTE + 30_000)
    events = await alertEvents()
    assert.deepEqual(
        events.map((event) => event.transition),
        ['firing', 'resolved'],
    )
    assert.match(events[1].body, /Certificate of "api" is valid for 8\d days/)
    console.log('PASS the rule resolves once when the certificate is renewed')

    await report(
        node,
        T0 + 9 * MINUTE,
        result(T0 + 9 * MINUTE, { tlsError: 'unable to get local issuer certificate', certNotAfter: undefined }),
    )
    await worker.evaluateAccount(owner, T0 + 9 * MINUTE)
    events = await alertEvents()
    assert.equal(events.at(-1).transition, 'firing')
    assert.match(events.at(-1).body, /is not valid: unable to get local issuer certificate/)
    await report(node, T0 + 10 * MINUTE, result(T0 + 10 * MINUTE, { certNotAfter: iso(T0 + 90 * DAY) }))
    await worker.evaluateAccount(owner, T0 + 10 * MINUTE)
    assert.equal((await alertEvents()).at(-1).transition, 'resolved')
    console.log('PASS a certificate that fails validation fires the TLS rule as well')

    const downRuleRow = UptimeRuleSchema.parse(await rules.create(owner, downRule({ checkName: 'api' })))
    assert.equal(downRuleRow.downMinutes, 5)
    const base = T0 + 20 * MINUTE
    const minute = (offset) => base + offset * MINUTE
    const countBefore = (await alertEvents()).length
    for (const offset of [0, 2]) {
        await report(
            node,
            minute(offset),
            result(minute(offset), { up: false, httpStatus: 503, certNotAfter: undefined }),
        )
        await worker.evaluateAccount(owner, minute(offset))
    }
    assert.equal((await alertEvents()).length, countBefore, 'the down rule waits for its window')
    await report(node, minute(3), result(minute(3)))
    await worker.evaluateAccount(owner, minute(3))
    for (const offset of [4, 5, 6, 8, 9]) {
        await report(
            node,
            minute(offset),
            result(minute(offset), { up: false, httpStatus: 503, certNotAfter: undefined }),
        )
        await worker.evaluateAccount(owner, minute(offset))
    }
    events = (await alertEvents()).slice(countBefore)
    assert.deepEqual(
        events.map((event) => event.transition),
        ['firing'],
    )
    assert.equal(events[0].title, 'Uptime check · api alert')
    assert.match(events[0].body, /"api" is down \(HTTP 503\)/)
    await report(node, minute(10), result(minute(10)))
    await worker.evaluateAccount(owner, minute(10))
    await worker.evaluateAccount(owner, minute(10) + 30_000)
    assert.deepEqual(
        (await alertEvents()).slice(countBefore).map((event) => event.transition),
        ['firing', 'resolved'],
    )
    console.log('PASS a retry that recovers inside the window stays silent and a long outage fires and recovers once')

    const database2 = await createNode(pool, owner, 'edge-2')
    await report(
        database2,
        minute(11),
        result(minute(11), {
            name: 'db',
            kind: 'tcp',
            target: 'db.internal:5432',
            up: false,
            httpStatus: undefined,
            certNotAfter: undefined,
        }),
    )
    const resolving = UptimeRuleSchema.parse(
        await rules.create(owner, downRule({ nodeId: database2, noData: 'resolve', downMinutes: 1 })),
    )
    const keeping = UptimeRuleSchema.parse(
        await rules.create(owner, downRule({ nodeId: database2, noData: 'keep', downMinutes: 1 })),
    )
    const dbEventsBefore = (await alertEvents()).length
    for (const offset of [11, 12, 13]) {
        await report(
            database2,
            minute(offset),
            result(minute(offset), {
                name: 'db',
                kind: 'tcp',
                target: 'db.internal:5432',
                up: false,
                httpStatus: undefined,
                certNotAfter: undefined,
            }),
        )
        await worker.evaluateAccount(owner, minute(offset))
    }
    let dbEvents = (await alertEvents()).slice(dbEventsBefore)
    assert.equal(dbEvents.filter((event) => event.transition === 'firing').length, 2)
    await worker.evaluateAccount(owner, minute(60))
    dbEvents = (await alertEvents()).slice(dbEventsBefore)
    const resolved = dbEvents.filter((event) => event.transition === 'resolved')
    assert.deepEqual(
        resolved.map((event) => event.reason),
        ['no-data'],
    )
    assert.ok(resolved[0].rule_key.startsWith(`uptime:${resolving.id}:`))
    const open = (await alertState()).filter((state) => state.rule_key.startsWith(`uptime:${keeping.id}:`))
    assert.deepEqual(
        open.map((state) => state.state),
        ['firing'],
    )
    console.log('PASS a stale check follows the no-data policy of each rule')

    await pool.query(
        `INSERT INTO monitor_alert_mute(user_id,scope_key,scope,muted_until) VALUES ($1,$2,$3,now() + interval '1 day')`,
        [owner, 'node:' + database2, JSON.stringify({ kind: 'node', nodeId: database2 })],
    )
    await report(
        database2,
        minute(61),
        result(minute(61), {
            name: 'db',
            kind: 'tcp',
            target: 'db.internal:5432',
            up: false,
            httpStatus: undefined,
            certNotAfter: undefined,
        }),
    )
    await report(
        database2,
        minute(62),
        result(minute(62), {
            name: 'db',
            kind: 'tcp',
            target: 'db.internal:5432',
            up: false,
            httpStatus: undefined,
            certNotAfter: undefined,
        }),
    )
    await worker.evaluateAccount(owner, minute(61))
    await worker.evaluateAccount(owner, minute(62))
    const snoozed = (await alertEvents()).filter((event) => event.rule_key.startsWith(`uptime:${resolving.id}:`)).at(-1)
    assert.equal(snoozed.transition, 'firing')
    assert.equal(snoozed.suppressed_reason, 'snoozed')
    console.log('PASS a snooze of the node suppresses the delivery of an uptime incident')

    const ofRule = (id) => (rows) => rows.filter((row) => row.rule_key.startsWith(`uptime:${id}:`))
    await rules.update(owner, keeping.id, downRule({ nodeId: database2, enabled: false }), minute(63))
    assert.deepEqual(
        ofRule(keeping.id)(await alertState()).map((state) => state.state),
        ['resolved'],
    )
    assert.equal(ofRule(keeping.id)(await alertEvents()).at(-1).transition, 'resolved')
    console.log('PASS disabling a rule closes its incidents with a recovery and keeps the episode counter')

    await rules.update(owner, keeping.id, downRule({ nodeId: database2, downMinutes: 1 }), minute(63) + 1000)
    for (const offset of [64, 65]) {
        await report(
            database2,
            minute(offset),
            result(minute(offset), {
                name: 'db',
                kind: 'tcp',
                target: 'db.internal:5432',
                up: false,
                httpStatus: undefined,
                certNotAfter: undefined,
            }),
        )
        await worker.evaluateAccount(owner, minute(offset))
    }
    const reopened = ofRule(keeping.id)(await alertEvents())
    assert.deepEqual(
        reopened.map((event) => event.transition),
        ['firing', 'resolved', 'firing'],
    )
    console.log('PASS a rule that is enabled again fires a new incident')

    await pool.query('DELETE FROM monitor_uptime_check WHERE node_id=$1', [database2])
    await worker.evaluateAccount(owner, minute(66))
    assert.deepEqual(
        ofRule(resolving.id)(await alertState()).map((state) => state.state),
        ['resolved'],
    )
    assert.deepEqual(
        ofRule(keeping.id)(await alertState()).map((state) => state.state),
        ['resolved'],
    )
    await rules.remove(owner, downRuleRow.id, minute(67))
    await rules.remove(owner, keeping.id, minute(67))
    assert.deepEqual(ofRule(keeping.id)(await alertState()), [])
    assert.deepEqual(ofRule(downRuleRow.id)(await alertState()), [])
    assert.deepEqual((await rules.list(owner)).rules.map((rule) => rule.id).includes(downRuleRow.id), false)
    console.log('PASS a vanished check closes its incident and deleting a rule forgets its incidents')

    await pool.query(
        `INSERT INTO monitor_uptime_result(check_id,source_at,checked_at,state)
         SELECT $1, now() - (g * interval '1 second'), now() - (g * interval '1 second'), 'up' FROM generate_series(1, $2) AS g`,
        [row.id, UPTIME_HISTORY_MAX_ROWS + 100],
    )
    await pool.query(
        `INSERT INTO monitor_uptime_result(check_id,source_at,checked_at,state) VALUES ($1, now() - interval '20 days', now() - interval '20 days', 'up')`,
        [row.id],
    )
    await report(node, minute(70), result(minute(70)))
    assert.ok(
        (await count(pool, 'SELECT count(*) FROM monitor_uptime_result WHERE check_id=$1', [row.id])) <=
            UPTIME_HISTORY_MAX_ROWS,
    )
    assert.equal(
        await count(
            pool,
            "SELECT count(*) FROM monitor_uptime_result WHERE check_id=$1 AND checked_at < now() - interval '14 days'",
            [row.id],
        ),
        0,
    )
    console.log('PASS the result history is bounded by count and by age')

    const crowded = await createNode(pool, owner, 'edge-3')
    await report(
        crowded,
        minute(71),
        ...Array.from({ length: 64 }, (_, index) =>
            result(minute(71), {
                name: `check-${index}`,
                ...(index === 0 ? { certNotAfter: iso(minute(71) + 3 * DAY) } : {}),
            }),
        ),
    )
    await report(crowded, minute(72), result(minute(72), { name: 'one-too-many' }))
    assert.equal(await count(pool, 'SELECT count(*) FROM monitor_uptime_check WHERE node_id=$1', [crowded]), 64)
    console.log('PASS a node keeps at most 64 checks')

    const view = NodeUptimeSchema.parse(await reader.nodeUptime(owner, node, new Date(minute(70) + 10_000)))
    const api = view.checks.find((check) => check.name === 'api')
    assert.equal(api.state, 'up')
    assert.equal(api.stale, false)
    assert.equal(api.target, 'https://api.example.com/health')
    assert.equal(api.certDaysLeft, 89)
    const aged = NodeUptimeSchema.parse(await reader.nodeUptime(owner, node, new Date(minute(70) + 2 * DAY)))
    assert.equal(aged.checks[0].stale, true)
    const overview = AccountUptimeSchema.parse(await reader.accountUptime(owner, new Date(minute(70) + 10_000)))
    assert.ok(overview.checks.every((check) => check.nodeName))
    assert.ok(overview.summary.up >= 1 && overview.summary.certificateProblems >= 1)
    const stale = AccountUptimeSchema.parse(await reader.accountUptime(owner, new Date(minute(70) + 2 * DAY)))
    assert.equal(stale.summary.up, 0)
    assert.equal(stale.summary.stale, stale.checks.length)
    const history = UptimeHistorySchema.parse(
        await reader.history(
            owner,
            node,
            api.id,
            { limit: 5, from: iso(T0 - 10 * MINUTE), to: iso(minute(80)) },
            new Date(minute(80)),
        ),
    )
    assert.equal(history.results.length, 5)
    assert.equal(history.truncated, true)
    const timeline = UptimeEventListSchema.parse(
        await reader.events(
            owner,
            node,
            { limit: 50, from: iso(T0 - MINUTE), to: iso(minute(80)) },
            new Date(minute(80)),
        ),
    )
    const times = timeline.events.map((event) => Date.parse(event.at))
    assert.deepEqual(
        times,
        [...times].sort((left, right) => right - left),
    )
    for (const kind of ['down', 'recovered', 'tls_error', 'tls_ok', 'certificate_renewed'])
        assert.ok(
            timeline.events.some((event) => event.kind === kind),
            kind,
        )
    assert.ok(timeline.events.every((event) => event.checkName === 'api'))
    console.log('PASS the read API reports freshness, certificate days, history and events')

    await assert.rejects(() => reader.nodeUptime(stranger, node), NotFoundException)
    await assert.rejects(() => reader.history(stranger, node, api.id, { limit: 5 }), NotFoundException)
    await assert.rejects(() => reader.history(owner, crowded, api.id, { limit: 5 }), NotFoundException)
    await assert.rejects(() => reader.events(stranger, node, { limit: 5 }), NotFoundException)
    assert.equal((await reader.accountUptime(stranger)).checks.length, 0)
    await assert.rejects(() => rules.create(stranger, tlsRule({ nodeId: node })), NotFoundException)
    await assert.rejects(() => rules.update(stranger, created.id, tlsRule()), NotFoundException)
    await assert.rejects(() => rules.remove(stranger, created.id), NotFoundException)
    assert.deepEqual((await rules.list(stranger)).rules, [])
    console.log('PASS other accounts cannot read checks, history, events or rules')

    const strangerNode = await createNode(pool, stranger, 'foreign')
    await report(
        strangerNode,
        minute(80),
        result(minute(80), { name: 'foreign-check', certNotAfter: iso(minute(80) + 2 * DAY) }),
    )
    await rules.create(stranger, tlsRule())
    await worker.evaluateAccount(stranger, minute(80))
    assert.ok((await worker.evaluateDue(minute(80))) >= 0)
    assert.deepEqual(
        (await alertEvents(owner)).filter((event) => event.body.includes('foreign')),
        [],
    )
    assert.equal((await alertEvents(stranger)).length, 1)
    console.log('PASS the worker keeps the incidents of two accounts apart')

    const sleeper = 'uptime_snooze_' + suffix
    await createUser(pool, sleeper)
    const sleeperNode = await createNode(pool, sleeper, 'edge-snooze')
    const mutes = new AlertMutesService(database)
    const sleeperRules = new UptimeRulesService(database, engine)
    const muted = await sleeperRules.create(sleeper, downRule({ downMinutes: 1 }))
    const unmuted = await sleeperRules.create(sleeper, tlsRule())
    const snooze = await mutes.quick(sleeper, { scope: { kind: 'rule', rule: `uptime:${muted.id}` }, minutes: 1440 })
    assert.deepEqual(snooze.scope, { kind: 'rule', rule: `uptime:${muted.id}` })
    const sleeperResult = (at) =>
        result(at, { up: false, httpStatus: 503, certNotAfter: iso(at + 2 * DAY), consecutiveFailures: 3 })
    for (const offset of [90, 92]) {
        await report(sleeperNode, minute(offset), sleeperResult(minute(offset)))
        await worker.evaluateAccount(sleeper, minute(offset))
    }
    const firings = (await alertEvents(sleeper)).filter((event) => event.transition === 'firing')
    const byRule = (id) => firings.find((event) => event.rule_key.startsWith(`uptime:${id}:`))
    assert.equal(byRule(muted.id).suppressed_reason, 'snoozed')
    assert.equal(byRule(unmuted.id).suppressed_reason, null)
    assert.equal((await mutes.list(sleeper)).mutes.length, 1)
    console.log('PASS a snooze of one uptime rule silences only the incidents of that rule')

    for (let index = (await rules.list(owner)).rules.length; index < UPTIME_MAX_RULES; index += 1)
        await rules.create(owner, tlsRule({ checkName: `bulk-${index}` }))
    await assert.rejects(() => rules.create(owner, tlsRule({ checkName: 'one-more' })), BadRequestException)
    console.log('PASS an account keeps at most 50 uptime rules')

    assertNoSinkFailures(warnings)
    console.log('PASS no section sink failed')
} finally {
    await pool.end()
}
