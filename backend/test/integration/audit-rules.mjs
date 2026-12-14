import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { BadRequestException, NotFoundException } from '@nestjs/common'
import { AUDIT_MAX_RULES, AuditRuleSchema } from '@fullstack-starter/shared'
import { AlertEngine } from '../../dist/monitor/alerts/alert-engine.js'
import { AlertMutesService } from '../../dist/monitor/alerts/alert-mutes.service.js'
import { AuditRuleWorker } from '../../dist/monitor/audit-events/audit-rule-worker.service.js'
import { AuditRulesService } from '../../dist/monitor/audit-events/audit-rules.service.js'
import { AuthEventsSink } from '../../dist/monitor/audit-events/audit-sink.js'
import { AuditStore } from '../../dist/monitor/audit-events/audit-store.js'
import {
    MINUTE,
    assertNoSinkFailures,
    capabilitiesSection,
    createNode,
    createRegistry,
    createUser,
    ingest,
    openDatabase,
} from './events-harness.mjs'

const { pool, warnings } = await openDatabase()
const suffix = randomUUID().slice(0, 8)
const owner = 'audit_rule_owner_' + suffix
const stranger = 'audit_rule_stranger_' + suffix
const sleeper = 'audit_rule_sleeper_' + suffix
const database = { pool }
const engine = new AlertEngine(database)
const rules = new AuditRulesService(database, engine)
const worker = new AuditRuleWorker(database, engine)
const mutes = new AlertMutesService(database)
const registry = createRegistry(new AuthEventsSink(new AuditStore()))

const BUCKET_MS = 300_000
const T0 = Date.now()
const at = (minutes) => T0 + minutes * MINUTE
const aligned = (ms) => Math.floor(ms / BUCKET_MS) * BUCKET_MS
const bucket = (ms, kind, count, service = 'sshd') => ({
    kind,
    service,
    bucketStart: new Date(aligned(ms)).toISOString(),
    count,
})
const delivery = (events, overrides = {}) => ({
    authEvents: {
        status: 'ok',
        version: 1,
        coverage: 'journal',
        eventsStatus: 'ok',
        sourceStatus: { journal: 'ok' },
        lastOkAt: new Date(T0).toISOString(),
        bucketSeconds: 300,
        eventsDropped: 0,
        events,
        ...overrides,
    },
})
const report = (node, minutes, events, overrides) =>
    ingest(pool, registry, node, delivery(events, overrides), new Date(at(minutes)))
const input = (overrides = {}) => ({
    threshold: 5,
    windowMinutes: 10,
    kinds: ['loginFailure'],
    services: [],
    nodeId: null,
    noData: 'keep',
    enabled: true,
    ...overrides,
})
const events = async (user, ruleId) =>
    (
        await pool.query(
            `SELECT rule_key, transition, reason, title, body, suppressed_reason FROM monitor_alert_event
             WHERE user_id=$1 AND rule_key LIKE $2 ORDER BY occurred_at, id`,
            [user, `auth:${ruleId}:%`],
        )
    ).rows
const states = async (user, ruleId) =>
    (
        await pool.query('SELECT rule_key, state FROM monitor_alert_state WHERE user_id=$1 AND rule_key LIKE $2', [
            user,
            `auth:${ruleId}:%`,
        ])
    ).rows
const openStates = async (user, ruleId) =>
    (await states(user, ruleId)).filter((state) => ['pending', 'firing'].includes(state.state))
const transitions = async (user, ruleId) => (await events(user, ruleId)).map((event) => event.transition)

try {
    await createUser(pool, owner)
    await createUser(pool, stranger)
    await createUser(pool, sleeper)
    const alpha = await createNode(pool, owner, 'edge-alpha')
    const beta = await createNode(pool, owner, 'edge-beta')

    const rule = AuditRuleSchema.parse(await rules.create(owner, input()))
    assert.deepEqual([rule.threshold, rule.windowMinutes, rule.kinds, rule.nodeId], [5, 10, ['loginFailure'], null])

    await report(alpha, 0, [
        bucket(at(-6), 'loginFailure', 3),
        bucket(at(-6), 'invalidUser', 40),
        bucket(at(-6), 'loginSuccess', 100),
    ])
    await worker.evaluateAccount(owner, at(0))
    assert.deepEqual(await transitions(owner, rule.id), [])
    console.log('PASS counts below the threshold and other event kinds do not fire the rule')

    await report(alpha, 1, [bucket(at(-6), 'loginFailure', 3), bucket(at(1), 'loginFailure', 3)])
    await worker.evaluateAccount(owner, at(1))
    await worker.evaluateAccount(owner, at(2))
    const fired = await events(owner, rule.id)
    assert.deepEqual(
        fired.map((event) => event.transition),
        ['firing'],
    )
    assert.equal(fired[0].rule_key, `auth:${rule.id}:${alpha}`)
    assert.equal(fired[0].title, 'Failed authentication burst alert')
    assert.match(fired[0].body, /6 failed authentication events in the last 10 minutes \(threshold 5\)/)
    console.log('PASS a burst inside the window fires once')

    await worker.evaluateAccount(owner, at(20))
    assert.deepEqual(await transitions(owner, rule.id), ['firing', 'resolved'])
    console.log('PASS the rule resolves once the burst leaves the window')

    await report(beta, 60, [bucket(at(60), 'invalidUser', 30)])
    await worker.evaluateAccount(owner, at(61))
    assert.equal((await events(owner, rule.id)).filter((event) => event.rule_key.endsWith(beta)).length, 0)
    await rules.update(owner, rule.id, input({ kinds: ['loginFailure', 'invalidUser'] }), at(62))
    await worker.evaluateAccount(owner, at(62))
    assert.equal(
        (await events(owner, rule.id)).filter((event) => event.rule_key.endsWith(beta))[0].transition,
        'firing',
    )
    console.log('PASS the counted kinds follow the rule')

    await report(beta, 63, undefined, { status: 'denied', eventsStatus: 'denied', coverage: 'none' })
    await worker.evaluateAccount(owner, at(63))
    assert.deepEqual(
        (await states(owner, rule.id)).filter((state) => state.rule_key.endsWith(beta)).map((state) => state.state),
        ['firing'],
    )
    await rules.update(owner, rule.id, input({ kinds: ['loginFailure', 'invalidUser'], noData: 'resolve' }), at(64))
    await worker.evaluateAccount(owner, at(64))
    const resolvedBeta = (await events(owner, rule.id)).filter((event) => event.rule_key.endsWith(beta)).at(-1)
    assert.deepEqual([resolvedBeta.transition, resolvedBeta.reason], ['resolved', 'no-data'])
    console.log('PASS an unreadable source follows the no-data policy of the rule')

    await report(beta, 65, [bucket(at(65), 'loginFailure', 50)])
    await worker.evaluateAccount(owner, at(65))
    assert.equal((await events(owner, rule.id)).at(-1).transition, 'firing')
    await rules.update(owner, rule.id, input({ enabled: false }), at(66))
    assert.deepEqual(await openStates(owner, rule.id), [])
    assert.equal((await events(owner, rule.id)).at(-1).transition, 'resolved')
    await rules.update(owner, rule.id, input(), at(67))
    await worker.evaluateAccount(owner, at(67))
    assert.equal((await events(owner, rule.id)).at(-1).transition, 'firing')
    await pool.query('DELETE FROM monitor_audit_state WHERE node_id=$1', [beta])
    await worker.evaluateAccount(owner, at(68))
    assert.deepEqual(await openStates(owner, rule.id), [])
    assert.equal((await events(owner, rule.id)).at(-1).transition, 'resolved')
    console.log('PASS disabling a rule or losing the source closes the incident and enabling it again fires anew')

    await report(beta, 70, [bucket(at(70), 'loginFailure', 50)])
    await worker.evaluateAccount(owner, at(70))
    assert.equal((await events(owner, rule.id)).at(-1).transition, 'firing')
    await rules.remove(owner, rule.id, at(71))
    assert.deepEqual(await states(owner, rule.id), [])
    assert.equal((await events(owner, rule.id)).at(-1).transition, 'resolved')
    assert.deepEqual((await rules.list(owner)).rules, [])
    console.log('PASS deleting a rule closes its incidents')

    const scoped = await rules.create(owner, input({ nodeId: alpha, threshold: 1 }))
    await report(beta, 72, [bucket(at(72), 'loginFailure', 9)])
    await report(alpha, 72, [bucket(at(72), 'loginFailure', 1)])
    await worker.evaluateAccount(owner, at(73))
    assert.deepEqual(
        (await events(owner, scoped.id)).map((event) => event.rule_key),
        [`auth:${scoped.id}:${alpha}`],
    )
    console.log('PASS a rule scoped to one node covers only that node')

    const windows = await createNode(pool, owner, 'edge-windows')
    await report(
        windows,
        77,
        [
            bucket(at(77), 'loginFailure', 30, 'system'),
            bucket(at(77), 'loginFailure', 6, 'rdp'),
            bucket(at(77), 'logoff', 40, 'console'),
        ],
        { coverage: 'eventlog', sourceStatus: { eventlog: 'ok' } },
    )
    const allServices = await rules.create(owner, input({ threshold: 20, nodeId: windows }))
    const farAbove = await rules.create(owner, input({ threshold: 20, nodeId: windows, services: ['rdp', 'network'] }))
    const rdpOnly = AuditRuleSchema.parse(
        await rules.create(owner, input({ threshold: 5, nodeId: windows, services: ['rdp', 'network'] })),
    )
    assert.deepEqual(rdpOnly.services, ['rdp', 'network'])
    await worker.evaluateAccount(owner, at(78))
    assert.deepEqual(await transitions(owner, allServices.id), ['firing'])
    assert.deepEqual(await transitions(owner, farAbove.id), [])
    assert.deepEqual(await transitions(owner, rdpOnly.id), ['firing'])
    assert.match(
        (await events(owner, rdpOnly.id))[0].body,
        /6 failed authentication events on rdp, network in the last/,
    )
    console.log('PASS the Windows event log is a readable source and the services of a rule limit what it counts')

    const mac = await createNode(pool, owner, 'edge-macos')
    await report(mac, 79, [bucket(at(79), 'loginFailure', 8, 'sudo')], {
        coverage: 'unifiedlog',
        sourceStatus: { unifiedlog: 'ok' },
    })
    const sudoRule = await rules.create(owner, input({ threshold: 5, nodeId: mac, services: ['sudo'] }))
    await worker.evaluateAccount(owner, at(80))
    assert.deepEqual(await transitions(owner, sudoRule.id), ['firing'])
    const listed = (await rules.list(owner)).rules.find((entry) => entry.id === sudoRule.id)
    assert.deepEqual(listed.services, ['sudo'])
    console.log('PASS the macOS unified log is a readable source of a rule')

    const service = await createNode(pool, owner, 'edge-windows-service')
    const unconfirmed = { coverage: 'eventlog', sourceStatus: { eventlog: 'ok' } }
    await report(service, 83, [bucket(at(83), 'loginFailure', 50, 'rdp')], {
        ...unconfirmed,
        eventsStatus: 'unknown',
        eventsReason: 'stateNotWritable',
    })
    const serviceRule = await rules.create(owner, input({ threshold: 5, nodeId: service }))
    await worker.evaluateAccount(owner, at(84))
    assert.deepEqual(await transitions(owner, serviceRule.id), [])
    await report(service, 85, [bucket(at(85), 'loginFailure', 50, 'rdp')], unconfirmed)
    await worker.evaluateAccount(owner, at(86))
    assert.deepEqual(await transitions(owner, serviceRule.id), ['firing'])
    console.log(
        'PASS a node whose agent cannot save its state is unknown to a rule until the agent confirms its counts',
    )

    const strangerNode = await createNode(pool, stranger, 'foreign')
    await report(strangerNode, 74, [bucket(at(74), 'loginFailure', 99)])
    const foreign = await rules.create(stranger, input({ threshold: 1 }))
    await worker.evaluateAccount(stranger, at(75))
    assert.equal((await events(stranger, foreign.id)).length, 1)
    assert.deepEqual(
        (await events(owner, foreign.id))
            .concat(await events(owner, scoped.id))
            .filter((event) => event.body.includes('foreign')),
        [],
    )
    await assert.rejects(() => rules.create(owner, input({ nodeId: strangerNode })), NotFoundException)
    await assert.rejects(() => rules.update(stranger, scoped.id, input()), NotFoundException)
    await assert.rejects(() => rules.remove(stranger, scoped.id), NotFoundException)
    assert.deepEqual(
        (await rules.list(stranger)).rules.map((entry) => entry.id),
        [foreign.id],
    )
    assert.ok((await worker.evaluateDue(at(76))) >= 0)
    console.log('PASS the worker and the rules keep two accounts apart')

    const sleepNode = await createNode(pool, sleeper, 'edge-snooze')
    const snoozed = await rules.create(sleeper, input({ threshold: 1 }))
    await mutes.quick(sleeper, { scope: { kind: 'rule', rule: `auth:${snoozed.id}` }, minutes: 1440 })
    await report(sleepNode, 80, [bucket(at(80), 'loginFailure', 7)])
    await worker.evaluateAccount(sleeper, at(81))
    const [snoozedFiring] = await events(sleeper, snoozed.id)
    assert.deepEqual([snoozedFiring.transition, snoozedFiring.suppressed_reason], ['firing', 'snoozed'])
    console.log('PASS a snooze of one authentication rule silences its incidents')

    const optional = await createNode(pool, owner, 'edge-optional')
    const optionalRule = await rules.create(owner, input({ threshold: 1, nodeId: optional }))
    const optInReport = (minutes, granted) =>
        ingest(
            pool,
            registry,
            optional,
            capabilitiesSection({ auditEvents: granted }, new Date(at(minutes))),
            new Date(at(minutes)),
        )
    await optInReport(89, true)
    await report(optional, 90, [bucket(at(90), 'loginFailure', 9)])
    await worker.evaluateAccount(owner, at(91))
    assert.deepEqual(await transitions(owner, optionalRule.id), ['firing'])
    await optInReport(92, false)
    await worker.evaluateAccount(owner, at(93))
    assert.deepEqual(await transitions(owner, optionalRule.id), ['firing', 'resolved'])
    assert.deepEqual(await openStates(owner, optionalRule.id), [])
    await report(optional, 94, [bucket(at(94), 'loginFailure', 9)])
    await worker.evaluateAccount(owner, at(95))
    assert.deepEqual(await transitions(owner, optionalRule.id), ['firing', 'resolved'])
    console.log('PASS switching the audit capability off closes the incident and a late delivery fires no rule')

    for (let index = (await rules.list(owner)).rules.length; index < AUDIT_MAX_RULES; index += 1)
        await rules.create(owner, input({ threshold: index + 1 }))
    await assert.rejects(() => rules.create(owner, input()), BadRequestException)
    console.log('PASS an account keeps at most 50 authentication rules')

    assertNoSinkFailures(warnings)
    console.log('PASS no section sink failed')
} finally {
    await pool.end()
}
