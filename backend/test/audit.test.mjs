import assert from 'node:assert/strict'
import test from 'node:test'
import { AuditRuleInputSchema, AuthEventsSectionSchema } from '@fullstack-starter/shared'
import { mergeState, readBuckets, readState } from '../dist/monitor/audit-events/audit-buckets.js'
import {
    auditRuleCovers,
    auditRuleKey,
    auditSourceIsReadable,
    auditTarget,
    auditTargets,
    auditWindowStart,
    observeFailedAuthBurst,
} from '../dist/monitor/audit-events/audit-rule-targets.js'

const NOW = new Date('2026-03-10T12:07:30Z')
const section = (value) => AuthEventsSectionSchema.parse({ status: 'ok', ...value })
const entry = (bucketStart, count, kind = 'loginFailure', service = 'sshd') => ({ kind, service, bucketStart, count })

test('counters are aligned to the bucket width and repeated entries keep the highest count', () => {
    const { rows, bucketSeconds, rejected } = readBuckets(
        section({
            bucketSeconds: 300,
            events: [
                entry('2026-03-10T12:05:00Z', 3),
                entry('2026-03-10T12:06:10Z', 7),
                entry('2026-03-10T12:05:00Z', 5),
                entry('2026-03-10T12:00:00Z', 1, 'loginSuccess', 'sudo'),
            ],
        }),
        NOW,
    )
    assert.equal(bucketSeconds, 300)
    assert.equal(rejected, 0)
    assert.deepEqual(rows.map((row) => [row.bucketStart.toISOString(), row.kind, row.service, row.count]).sort(), [
        ['2026-03-10T12:00:00.000Z', 'loginSuccess', 'sudo', 1],
        ['2026-03-10T12:05:00.000Z', 'loginFailure', 'sshd', 7],
    ])
})

test('malformed, expired and future counters are dropped one by one', () => {
    const { rows, rejected } = readBuckets(
        section({
            events: [
                entry('2026-03-10T12:00:00Z', 2),
                { kind: 'loginFailure', bucketStart: 'yesterday', count: 1 },
                { kind: 'login failure', bucketStart: '2026-03-10T12:00:00Z', count: 1 },
                entry('2026-03-10T12:00:00Z', -1),
                entry('2026-01-01T00:00:00Z', 4),
                entry('2026-03-11T12:00:00Z', 4),
                'text',
                null,
            ],
        }),
        NOW,
    )
    assert.equal(rows.length, 1)
    assert.equal(rejected, 7)
})

test('the section schema never keeps users, addresses or session details', () => {
    const parsed = section({
        includeSources: true,
        events: [
            {
                ...entry('2026-03-10T12:00:00Z', 2),
                users: [{ name: 'root', count: 2 }],
                addresses: [{ name: '203.0.113.7', count: 2 }],
            },
        ],
        sessions: {
            status: 'ok',
            source: 'loginctl',
            total: 2,
            items: [
                { id: '4', user: 'alice', remoteHost: '198.51.100.2', remote: true },
                { id: '5', remote: false },
            ],
        },
    })
    const { rows } = readBuckets(parsed, NOW)
    const state = readState(parsed)
    const serialized = JSON.stringify({ rows, state })
    for (const hidden of ['root', '203.0.113.7', 'alice', '198.51.100.2'])
        assert.equal(serialized.includes(hidden), false, hidden)
    assert.equal(state.sessionsTotal, 2)
    assert.equal(state.sessionsRemote, 1)
})

test('the state reports the coverage, the sources and a denied journal', () => {
    const state = readState(
        section({
            coverage: 'none',
            eventsStatus: 'denied',
            sourceStatus: { journal: 'denied', authlog: 'unsupported' },
            eventsDropped: 4,
            events: [],
        }),
    )
    assert.deepEqual(
        [state.coverage, state.eventsStatus, state.journalStatus, state.authlogStatus, state.eventsDropped],
        ['none', 'denied', 'denied', 'unsupported', 4],
    )
})

test('the state keeps the Windows event log and the macOS unified log with their own statuses', () => {
    const windows = readState(
        section({ coverage: 'eventlog', eventsStatus: 'ok', sourceStatus: { eventlog: 'ok' }, events: [] }),
    )
    assert.deepEqual(
        [windows.coverage, windows.eventlogStatus, windows.unifiedlogStatus, windows.journalStatus],
        ['eventlog', 'ok', null, null],
    )
    const mac = readState(
        section({ coverage: 'unifiedlog', eventsStatus: 'ok', sourceStatus: { unifiedlog: 'ok' }, events: [] }),
    )
    assert.deepEqual([mac.coverage, mac.unifiedlogStatus, mac.eventlogStatus], ['unifiedlog', 'ok', null])
    const denied = readState(
        section({ coverage: 'none', eventsStatus: 'denied', sourceStatus: { eventlog: 'denied' }, events: [] }),
    )
    assert.deepEqual([denied.coverage, denied.eventsStatus, denied.eventlogStatus], ['none', 'denied', 'denied'])
})

test('a coverage or source status the server does not know is dropped and never fails the section', () => {
    const state = readState(
        section({
            coverage: 'syslog',
            eventsStatus: 'ok',
            sourceStatus: { eventlog: 'maybe', unifiedlog: 'ok', syslog: 'ok' },
            events: [],
        }),
    )
    assert.deepEqual([state.coverage, state.eventlogStatus, state.unifiedlogStatus], [null, null, 'ok'])
})

test('the kinds and services of Windows and macOS are aggregated like the ones of Linux', () => {
    const { rows, rejected } = readBuckets(
        section({
            bucketSeconds: 300,
            events: [
                entry('2026-03-10T12:05:00Z', 4, 'logoff', 'console'),
                entry('2026-03-10T12:05:00Z', 2, 'logoff', 'network'),
                entry('2026-03-10T12:05:00Z', 1, 'logCleared', 'system'),
                entry('2026-03-10T12:05:00Z', 3, 'loginFailure', 'rdp'),
                entry('2026-03-10T12:05:00Z', 5, 'loginSuccess', 'other'),
            ],
        }),
        NOW,
    )
    assert.equal(rejected, 0)
    assert.deepEqual(rows.map((row) => [row.kind, row.service, row.count]).sort(), [
        ['logCleared', 'system', 1],
        ['loginFailure', 'rdp', 3],
        ['loginSuccess', 'other', 5],
        ['logoff', 'console', 4],
        ['logoff', 'network', 2],
    ])
})

test('a delivery that is not current changes only the statuses it names', () => {
    const stored = readState(
        section({
            coverage: 'journal',
            eventsStatus: 'ok',
            sourceStatus: { journal: 'ok' },
            lastOkAt: '2026-03-10T12:00:00Z',
            sessions: { total: 3 },
        }),
    )
    const denied = readState(section({ status: 'denied', events: undefined }))
    const merged = mergeState(stored, denied, false)
    assert.equal(merged.eventsStatus, 'denied')
    assert.equal(merged.coverage, 'journal')
    assert.equal(merged.sessionsTotal, 3)
    assert.equal(merged.lastOkAt?.toISOString(), '2026-03-10T12:00:00.000Z')
    assert.deepEqual(mergeState(stored, denied, true), denied)
    assert.deepEqual(mergeState(null, denied, false), denied)
})

test('a delivery that is not current keeps the stored event log status and takes the one it names', () => {
    const stored = readState(
        section({ coverage: 'eventlog', eventsStatus: 'ok', sourceStatus: { eventlog: 'ok' }, events: [] }),
    )
    const silent = readState(section({ status: 'stale', events: undefined }))
    assert.equal(mergeState(stored, silent, false).eventlogStatus, 'ok')
    assert.equal(mergeState(stored, silent, false).coverage, 'eventlog')
    const denied = readState(section({ eventsStatus: 'denied', sourceStatus: { eventlog: 'denied' }, events: [] }))
    assert.equal(mergeState(stored, denied, false).eventlogStatus, 'denied')
})

test('the state keeps the reason of an events status and reads none as null', () => {
    const reasoned = readState(
        section({
            coverage: 'eventlog',
            eventsStatus: 'unknown',
            eventsReason: 'stateNotWritable',
            sourceStatus: { eventlog: 'ok' },
            events: [entry('2026-03-10T12:00:00Z', 3)],
        }),
    )
    assert.deepEqual(
        [reasoned.eventsStatus, reasoned.eventsReason, reasoned.eventlogStatus],
        ['unknown', 'stateNotWritable', 'ok'],
    )
    const plain = readState(section({ coverage: 'eventlog', eventsStatus: 'ok', events: [] }))
    assert.equal(plain.eventsReason, null)
})

test('a reason of a newer agent is kept and a malformed one is dropped without failing the section', () => {
    const newer = readState(section({ eventsStatus: 'unknown', eventsReason: 'diskFull', events: [] }))
    assert.deepEqual([newer.eventsStatus, newer.eventsReason], ['unknown', 'diskFull'])
    for (const eventsReason of ['not a token', '1leading', 'x'.repeat(33), 7, null]) {
        const dropped = readState(section({ eventsStatus: 'unknown', eventsReason, events: [] }))
        assert.deepEqual([dropped.eventsStatus, dropped.eventsReason], ['unknown', null], String(eventsReason))
    }
})

test('the reason always belongs to the status of the delivery that carries it', () => {
    const stored = readState(
        section({
            coverage: 'eventlog',
            eventsStatus: 'unknown',
            eventsReason: 'stateNotWritable',
            sourceStatus: { eventlog: 'ok' },
            events: [],
        }),
    )
    const recovered = readState(section({ coverage: 'eventlog', eventsStatus: 'ok', events: [] }))
    assert.equal(mergeState(stored, recovered, true).eventsReason, null)
    assert.equal(mergeState(stored, recovered, false).eventsReason, null)
    const silent = readState(section({ status: 'stale', events: undefined }))
    assert.equal(mergeState(stored, silent, false).eventsReason, null)
    const reasoned = readState(
        section({ status: 'stale', eventsStatus: 'stale', eventsReason: 'stateNotWritable', events: undefined }),
    )
    const merged = mergeState(recovered, reasoned, false)
    assert.deepEqual(
        [merged.eventsStatus, merged.eventsReason, merged.coverage],
        ['stale', 'stateNotWritable', 'eventlog'],
    )
})

const RULE_ID = '7b1f8a5e-3c4d-4e6f-8a9b-0c1d2e3f4a5b'
const NODE_A = 'ae4cbd81-6f70-4192-9dce-3f4a5b6c7d8e'
const NODE_B = 'bf5dce92-7081-4203-8edf-4a5b6c7d8e9f'
const rule = (overrides = {}) => ({
    id: RULE_ID,
    threshold: 20,
    windowMinutes: 10,
    kinds: ['loginFailure'],
    services: [],
    nodeId: null,
    noData: 'keep',
    ...overrides,
})
const node = (overrides = {}) => ({
    nodeId: NODE_A,
    nodeName: 'alpha',
    coverage: 'journal',
    eventsStatus: 'ok',
    updatedAt: new Date(NOW.getTime() - 60_000),
    ...overrides,
})

test('a burst rule fires at the threshold and is healthy below it', () => {
    const at = NOW.getTime()
    const breached = observeFailedAuthBurst(node(), rule(), 20, at)
    assert.equal(breached.kind, 'breached')
    assert.equal(breached.value, 20)
    assert.match(breached.detail, /20 failed authentication events in the last 10 minutes \(threshold 20\)/)
    assert.equal(observeFailedAuthBurst(node(), rule(), 19, at).kind, 'healthy')
    assert.equal(
        observeFailedAuthBurst(node(), rule({ threshold: 1 }), 1, at).detail.includes('1 failed authentication event '),
        true,
    )
    assert.equal(observeFailedAuthBurst(node(), rule(), 0, at).kind, 'healthy')
})

test('a source that cannot be read never fires or resolves a burst rule', () => {
    const at = NOW.getTime()
    for (const facts of [
        node({ eventsStatus: 'denied' }),
        node({ eventsStatus: 'stale' }),
        node({ eventsStatus: 'unsupported' }),
        node({ eventsStatus: 'unknown' }),
        node({ coverage: 'none' }),
        node({ coverage: null }),
        node({ updatedAt: new Date(at - 1_801_000) }),
    ]) {
        assert.equal(auditSourceIsReadable(facts, at), false)
        assert.equal(observeFailedAuthBurst(facts, rule(), 1000, at).kind, 'unknown')
    }
    assert.equal(auditSourceIsReadable(node({ updatedAt: new Date(at - 1_800_000) }), at), true)
})

test('the Windows event log and the macOS unified log are readable sources of a burst rule', () => {
    const at = NOW.getTime()
    for (const coverage of ['journal', 'authlog', 'eventlog', 'unifiedlog']) {
        assert.equal(auditSourceIsReadable(node({ coverage }), at), true, coverage)
        assert.equal(observeFailedAuthBurst(node({ coverage }), rule(), 20, at).kind, 'breached', coverage)
    }
})

test('the detail of a burst rule names the services it is limited to', () => {
    const at = NOW.getTime()
    const limited = observeFailedAuthBurst(node(), rule({ services: ['rdp', 'network'] }), 7, at)
    assert.match(limited.detail, /7 failed authentication events on rdp, network in the last 10 minutes/)
    assert.doesNotMatch(observeFailedAuthBurst(node(), rule(), 7, at).detail, / on /)
})

test('a burst rule is one engine target per covered node with the rule key and the no data policy', () => {
    const nodes = [node(), node({ nodeId: NODE_B, nodeName: 'beta' })]
    const counts = new Map([[auditRuleKey(RULE_ID, NODE_B), 25]])
    const targets = auditTargets([rule({ noData: 'resolve' })], nodes, counts)
    assert.deepEqual(
        targets.map((target) => target.rule),
        [`auth:${RULE_ID}:${NODE_A}`, `auth:${RULE_ID}:${NODE_B}`],
    )
    assert.deepEqual(targets[0].params, { forDurationMs: 0, maxGapMs: 300_000, noData: 'resolve' })
    assert.equal(targets[0].observe(undefined, NOW.getTime()).kind, 'healthy')
    assert.equal(targets[1].observe(undefined, NOW.getTime()).kind, 'breached')
    assert.equal(targets[1].nodeName, 'beta')
    assert.equal(targets[1].ruleName, 'Failed authentication burst')
})

test('a rule scoped to one node covers only that node', () => {
    const scoped = rule({ nodeId: NODE_B })
    assert.equal(auditRuleCovers(scoped, node()), false)
    assert.equal(auditRuleCovers(scoped, node({ nodeId: NODE_B })), true)
    assert.deepEqual(
        auditTargets([scoped], [node(), node({ nodeId: NODE_B })], new Map()).map((target) => target.nodeId),
        [NODE_B],
    )
    assert.equal(auditTarget(rule(), node(), 0).nodeId, NODE_A)
})

test('the window of a burst rule slides back from now in minutes', () => {
    assert.equal(auditWindowStart(rule({ windowMinutes: 10 }), NOW.getTime()), NOW.getTime() - 600_000)
})

test('a burst rule input has safe defaults and rejects values out of range', () => {
    assert.deepEqual(AuditRuleInputSchema.parse({}), {
        threshold: 20,
        windowMinutes: 10,
        kinds: ['loginFailure'],
        services: [],
        nodeId: null,
        noData: 'keep',
        enabled: true,
    })
    assert.equal(AuditRuleInputSchema.parse({ kinds: ['loginFailure', 'invalidUser'] }).kinds.length, 2)
    assert.deepEqual(AuditRuleInputSchema.parse({ services: ['rdp', 'network'] }).services, ['rdp', 'network'])
    for (const bad of [
        { threshold: 0 },
        { threshold: 100_001 },
        { threshold: 1.5 },
        { windowMinutes: 4 },
        { windowMinutes: 1441 },
        { kinds: [] },
        { kinds: ['loginSuccess'] },
        { kinds: ['logoff'] },
        { kinds: ['loginFailure', 'loginFailure'] },
        { services: ['telnet'] },
        { services: ['rdp', 'rdp'] },
        { services: 'rdp' },
        { nodeId: 'not-a-uuid' },
        { noData: 'ignore' },
    ])
        assert.equal(AuditRuleInputSchema.safeParse(bad).success, false, JSON.stringify(bad))
})
