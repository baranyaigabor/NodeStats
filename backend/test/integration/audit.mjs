import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { NotFoundException } from '@nestjs/common'
import { AUDIT_LIST_MAX, NodeAuditEventsSchema, NodeAuditSummarySchema } from '@fullstack-starter/shared'
import { AuditReadService } from '../../dist/monitor/audit-events/audit-read.service.js'
import { AuthEventsSink } from '../../dist/monitor/audit-events/audit-sink.js'
import { AuditStore } from '../../dist/monitor/audit-events/audit-store.js'
import {
    DAY,
    HOUR,
    MINUTE,
    assertNoSinkFailures,
    capabilitiesSection,
    count,
    createNode,
    createRegistry,
    createUser,
    ingest,
    openDatabase,
} from './events-harness.mjs'

const { pool, warnings } = await openDatabase()
const suffix = randomUUID().slice(0, 8)
const owner = 'audit_owner_' + suffix
const stranger = 'audit_stranger_' + suffix

const registryOf = () => createRegistry(new AuthEventsSink(new AuditStore()))
const bucket = (at, kind, count, service = 'sshd') => ({
    kind,
    service,
    bucketStart: new Date(at).toISOString(),
    count,
})
const delivery = (events, overrides = {}) => ({
    authEvents: {
        status: 'ok',
        version: 1,
        coverage: 'journal',
        eventsStatus: 'ok',
        sourceStatus: { journal: 'ok' },
        lastOkAt: new Date().toISOString(),
        bucketSeconds: 300,
        eventsDropped: 0,
        events,
        sessions: { status: 'ok', source: 'loginctl', total: 1, items: [{ id: '1', remote: true }] },
        ...overrides,
    },
})
const stored = async (node) =>
    (
        await pool.query(
            'SELECT bucket_start, kind, service, count FROM monitor_audit_bucket WHERE node_id=$1 ORDER BY bucket_start, kind, service',
            [node],
        )
    ).rows.map((row) => [row.bucket_start.getTime(), row.kind, row.service, row.count])

try {
    await createUser(pool, owner)
    await createUser(pool, stranger)
    const node = await createNode(pool, owner, 'audit-node')
    const registry = registryOf()
    const now = Date.now()
    const base = Math.floor((now - 2 * HOUR) / (5 * MINUTE)) * 5 * MINUTE
    const t = (index) => base + index * 5 * MINUTE

    const first = [bucket(t(0), 'loginFailure', 4), bucket(t(1), 'loginFailure', 9), bucket(t(1), 'loginSuccess', 1)]
    await ingest(pool, registry, node, delivery(first), new Date(now - 10 * MINUTE))
    assert.deepEqual(await stored(node), [
        [t(0), 'loginFailure', 'sshd', 4],
        [t(1), 'loginFailure', 'sshd', 9],
        [t(1), 'loginSuccess', 'sshd', 1],
    ])
    console.log('PASS aggregated counters are stored per bucket, kind and service')

    await ingest(pool, registry, node, delivery(first), new Date(now - 9 * MINUTE))
    await ingest(pool, registry, node, delivery(first), new Date(now - 8 * MINUTE))
    assert.equal((await stored(node)).length, 3)
    assert.equal((await stored(node))[1][3], 9)
    console.log('PASS a repeated ingest never double counts')

    await ingest(
        pool,
        registry,
        node,
        delivery([bucket(t(1), 'loginFailure', 12), bucket(t(2), 'loginFailure', 2)]),
        new Date(now - 7 * MINUTE),
    )
    await ingest(pool, registry, node, delivery([bucket(t(1), 'loginFailure', 3)]), new Date(now - 6 * MINUTE))
    assert.deepEqual(
        (await stored(node)).map((row) => row[3]),
        [4, 12, 1, 2],
    )
    console.log(
        'PASS a growing bucket is raised and a rebuilt lower count after a restart or a rotation never lowers it',
    )

    const restarted = registryOf()
    await ingest(pool, restarted, node, delivery([bucket(t(2), 'loginFailure', 2)]), new Date(now - 5 * MINUTE))
    assert.equal((await stored(node)).length, 4)
    console.log('PASS the history survives a restart and a delivery without the old buckets deletes nothing')

    await ingest(
        pool,
        registry,
        node,
        delivery(
            [
                {
                    ...bucket(t(3), 'loginFailure', 6),
                    users: [{ name: 'attacker-user', count: 6 }],
                    addresses: [{ name: '203.0.113.99', count: 6 }],
                },
            ],
            {
                includeSources: true,
                sessions: {
                    status: 'ok',
                    source: 'loginctl',
                    total: 2,
                    items: [{ id: '9', user: 'attacker-user', remoteHost: '203.0.113.99', remote: true }],
                },
            },
        ),
        new Date(now - 4 * MINUTE),
    )
    const dump = JSON.stringify([
        (await pool.query('SELECT * FROM monitor_audit_bucket WHERE node_id=$1', [node])).rows,
        (await pool.query('SELECT * FROM monitor_audit_state WHERE node_id=$1', [node])).rows,
    ])
    assert.equal(dump.includes('attacker-user') || dump.includes('203.0.113.99'), false)
    console.log('PASS users, addresses and session details stay hidden even when the agent sends them')

    await ingest(
        pool,
        registry,
        node,
        delivery([], {
            coverage: 'none',
            eventsStatus: 'denied',
            sourceStatus: { journal: 'denied', authlog: 'unsupported' },
            sessions: undefined,
        }),
        new Date(now - 3 * MINUTE),
    )
    const {
        rows: [denied],
    } = await pool.query(
        'SELECT coverage, events_status, journal_status, authlog_status, sessions_total FROM monitor_audit_state WHERE node_id=$1',
        [node],
    )
    assert.deepEqual(
        [denied.coverage, denied.events_status, denied.journal_status, denied.authlog_status, denied.sessions_total],
        ['none', 'denied', 'denied', 'unsupported', null],
    )
    assert.equal((await stored(node)).length, 5)
    console.log('PASS missing journal access is stored as denied and keeps the counters')

    await ingest(
        pool,
        registry,
        node,
        { authEvents: { status: 'stale', events: [bucket(t(4), 'loginFailure', 50)] } },
        new Date(now - 2 * MINUTE),
    )
    const {
        rows: [afterStale],
    } = await pool.query('SELECT coverage, events_status FROM monitor_audit_state WHERE node_id=$1', [node])
    assert.deepEqual([afterStale.coverage, afterStale.events_status], ['none', 'stale'])
    assert.equal(
        await count(pool, 'SELECT count(*) FROM monitor_audit_bucket WHERE node_id=$1 AND count=50', [node]),
        0,
    )
    console.log('PASS a stale section updates the status and stores no counters')

    await pool.query(
        "INSERT INTO monitor_audit_bucket(node_id,bucket_start,kind,service,bucket_seconds,count) VALUES ($1, now() - interval '40 days', 'loginFailure', 'sshd', 300, 1)",
        [node],
    )
    await ingest(
        pool,
        registry,
        node,
        delivery([bucket(now - 45 * DAY, 'loginFailure', 8), bucket(t(5), 'loginFailure', 1)]),
        new Date(now - MINUTE),
    )
    assert.equal(
        await count(
            pool,
            "SELECT count(*) FROM monitor_audit_bucket WHERE node_id=$1 AND bucket_start < now() - interval '30 days'",
            [node],
        ),
        0,
    )
    console.log('PASS counters older than the retention are rejected and pruned')

    const reader = new AuditReadService({ pool })
    const later = new Date(now)
    const hourly = NodeAuditEventsSchema.parse(await reader.nodeEvents(owner, node, { granularity: 'hour' }, later))
    assert.equal(hourly.state.coverage, 'journal')
    assert.equal(hourly.state.eventsStatus, 'ok')
    assert.equal(hourly.state.stale, false)
    const failures = hourly.buckets
        .filter((row) => row.kind === 'loginFailure')
        .reduce((sum, row) => sum + row.count, 0)
    assert.equal(failures, 4 + 12 + 2 + 6 + 1)
    const raw = await reader.nodeEvents(owner, node, { granularity: 'bucket', kind: 'loginSuccess' }, later)
    assert.deepEqual(
        raw.buckets.map((row) => [row.kind, row.service, row.count]),
        [['loginSuccess', 'sshd', 1]],
    )
    const summary = NodeAuditSummarySchema.parse(await reader.nodeSummary(owner, node, { granularity: 'hour' }, later))
    assert.deepEqual(summary.totals, [
        { kind: 'loginFailure', service: 'sshd', count: 25 },
        { kind: 'loginSuccess', service: 'sshd', count: 1 },
    ])
    assert.equal(summary.total, 26)
    assert.equal(summary.firstBucketAt, new Date(t(0)).toISOString())
    const old = await reader.nodeEvents(owner, node, { granularity: 'hour' }, new Date(now + HOUR))
    assert.equal(old.state.stale, true)
    console.log('PASS list and summary aggregate by hour and bucket, filter by kind and flag a stale report')

    const windows = await createNode(pool, owner, 'audit-windows')
    await ingest(
        pool,
        registry,
        windows,
        delivery(
            [
                bucket(t(0), 'loginFailure', 6, 'rdp'),
                bucket(t(0), 'loginFailure', 30, 'system'),
                bucket(t(1), 'logoff', 12, 'console'),
                bucket(t(1), 'logCleared', 1, 'system'),
                bucket(t(1), 'loginSuccess', 3, 'other'),
            ],
            {
                coverage: 'eventlog',
                sourceStatus: { eventlog: 'ok' },
                sessions: { status: 'ok', source: 'wts', total: 1 },
            },
        ),
        new Date(now - 5 * MINUTE),
    )
    const windowsList = NodeAuditEventsSchema.parse(
        await reader.nodeEvents(owner, windows, { granularity: 'bucket' }, later),
    )
    assert.deepEqual(
        [
            windowsList.state.coverage,
            windowsList.state.eventlogStatus,
            windowsList.state.journalStatus,
            windowsList.state.unifiedlogStatus,
        ],
        ['eventlog', 'ok', null, null],
    )
    assert.equal(windowsList.state.sessions.source, 'wts')
    const onlyRdp = await reader.nodeEvents(owner, windows, { granularity: 'bucket', service: 'rdp' }, later)
    assert.deepEqual(
        onlyRdp.buckets.map((row) => [row.kind, row.service, row.count]),
        [['loginFailure', 'rdp', 6]],
    )
    const cleared = NodeAuditSummarySchema.parse(
        await reader.nodeSummary(owner, windows, { granularity: 'hour', kind: 'logCleared' }, later),
    )
    assert.deepEqual(cleared.totals, [{ kind: 'logCleared', service: 'system', count: 1 }])
    const systemOnly = NodeAuditSummarySchema.parse(
        await reader.nodeSummary(owner, windows, { granularity: 'hour', service: 'system' }, later),
    )
    assert.deepEqual(
        systemOnly.totals.map((entry) => [entry.kind, entry.count]),
        [
            ['logCleared', 1],
            ['loginFailure', 30],
        ],
    )
    assert.equal(systemOnly.total, 31)
    const mac = await createNode(pool, owner, 'audit-macos')
    await ingest(
        pool,
        registry,
        mac,
        delivery([bucket(t(0), 'privilegeUse', 15, 'sudo')], {
            coverage: 'unifiedlog',
            sourceStatus: { unifiedlog: 'ok' },
        }),
        new Date(now - 5 * MINUTE),
    )
    const macState = (await reader.nodeEvents(owner, mac, { granularity: 'hour' }, later)).state
    assert.deepEqual(
        [macState.coverage, macState.unifiedlogStatus, macState.eventlogStatus],
        ['unifiedlog', 'ok', null],
    )
    await ingest(
        pool,
        registry,
        windows,
        delivery(undefined, {
            coverage: 'none',
            eventsStatus: 'denied',
            sourceStatus: { eventlog: 'denied' },
            sessions: undefined,
        }),
        new Date(now - 4 * MINUTE),
    )
    const deniedState = (await reader.nodeEvents(owner, windows, { granularity: 'bucket' }, later)).state
    assert.deepEqual(
        [deniedState.coverage, deniedState.eventsStatus, deniedState.eventlogStatus],
        ['none', 'denied', 'denied'],
    )
    assert.equal(await count(pool, 'SELECT count(*) FROM monitor_audit_bucket WHERE node_id=$1', [windows]), 5)
    console.log('PASS Windows and macOS counters, sources and the service filter reach the list and the summary')

    const service = await createNode(pool, owner, 'audit-windows-service')
    const unconfirmed = (extra = {}) =>
        delivery([bucket(t(0), 'loginFailure', 3, 'rdp')], {
            coverage: 'eventlog',
            eventsStatus: 'unknown',
            eventsReason: 'stateNotWritable',
            sourceStatus: { eventlog: 'ok' },
            sessions: undefined,
            ...extra,
        })
    const reasonOf = async () =>
        (await pool.query('SELECT events_status, events_reason FROM monitor_audit_state WHERE node_id=$1', [service]))
            .rows[0]
    const apiStateOf = async () =>
        NodeAuditEventsSchema.parse(await reader.nodeEvents(owner, service, { granularity: 'bucket' }, later)).state
    await ingest(pool, registry, service, unconfirmed(), new Date(now - 6 * MINUTE))
    assert.deepEqual(await reasonOf(), { events_status: 'unknown', events_reason: 'stateNotWritable' })
    assert.deepEqual(await stored(service), [[t(0), 'loginFailure', 'rdp', 3]])
    const unconfirmedState = await apiStateOf()
    assert.deepEqual(
        [unconfirmedState.eventsStatus, unconfirmedState.eventsReason, unconfirmedState.eventlogStatus],
        ['unknown', 'stateNotWritable', 'ok'],
    )
    await ingest(
        pool,
        registry,
        service,
        { authEvents: { status: 'stale', eventsStatus: 'stale', eventsReason: 'stateNotWritable', events: [] } },
        new Date(now - 5 * MINUTE),
    )
    assert.deepEqual(await reasonOf(), { events_status: 'stale', events_reason: 'stateNotWritable' })
    assert.equal((await apiStateOf()).coverage, 'eventlog')
    await ingest(pool, registry, service, { authEvents: { status: 'stale', events: [] } }, new Date(now - 4 * MINUTE))
    assert.deepEqual(await reasonOf(), { events_status: 'stale', events_reason: null })
    await ingest(pool, registry, service, unconfirmed({ eventsReason: 'diskFull' }), new Date(now - 3 * MINUTE))
    assert.equal((await apiStateOf()).eventsReason, 'diskFull')
    await ingest(pool, registry, service, unconfirmed({ eventsReason: 'not a token' }), new Date(now - 2 * MINUTE))
    assert.deepEqual(await reasonOf(), { events_status: 'unknown', events_reason: null })
    await ingest(pool, registry, service, unconfirmed(), new Date(now - 90 * 1000))
    await ingest(
        pool,
        registry,
        service,
        unconfirmed({ eventsStatus: 'ok', eventsReason: undefined }),
        new Date(now - 60 * 1000),
    )
    assert.deepEqual(await reasonOf(), { events_status: 'ok', events_reason: null })
    assert.equal((await apiStateOf()).eventsReason, null)
    assert.deepEqual(await stored(service), [[t(0), 'loginFailure', 'rdp', 3]])
    console.log(
        'PASS the reason of an events status is stored, listed, replaced by every delivery and never lowers a counter',
    )

    await pool.query(
        `INSERT INTO monitor_audit_bucket(node_id,bucket_start,kind,service,bucket_seconds,count)
         SELECT $1, now() - interval '3 days' + (g * interval '1 second'), 'invalidUser', 'sshd', 300, 1 FROM generate_series(1, $2) AS g`,
        [node, AUDIT_LIST_MAX + 50],
    )
    const crowded = await reader.nodeEvents(owner, node, { granularity: 'bucket', kind: 'invalidUser' }, later)
    assert.equal(crowded.buckets.length, AUDIT_LIST_MAX)
    assert.equal(crowded.truncated, true)
    console.log('PASS a list is bounded and reports truncation')

    const neverReported = await createNode(pool, owner, 'silent-node')
    const silent = await reader.nodeEvents(owner, neverReported, { granularity: 'hour' }, later)
    assert.equal(silent.state, null)
    assert.deepEqual(silent.buckets, [])
    await assert.rejects(() => reader.nodeEvents(stranger, node, { granularity: 'hour' }, later), NotFoundException)
    await assert.rejects(() => reader.nodeSummary(stranger, node, { granularity: 'hour' }, later), NotFoundException)
    await assert.rejects(() =>
        reader.nodeEvents(owner, node, { granularity: 'hour', from: new Date(now - 40 * DAY).toISOString() }, later),
    )
    console.log('PASS a node without a report has no state, other accounts get 404 and the window is limited')

    const revoked = await createNode(pool, owner, 'audit-revoked')
    const at = (minutes) => new Date(now - minutes * MINUTE)
    await ingest(
        pool,
        registry,
        revoked,
        { ...capabilitiesSection({ auditEvents: true }, at(30)), ...delivery(first) },
        at(29),
    )
    assert.equal((await stored(revoked)).length, 3)
    const hasState = () => count(pool, 'SELECT count(*) FROM monitor_audit_state WHERE node_id=$1', [revoked])
    assert.equal(await hasState(), 1)
    await ingest(pool, registry, revoked, capabilitiesSection({ auditEvents: false }, at(28)), at(28))
    assert.deepEqual(await stored(revoked), [])
    assert.equal(await hasState(), 0)
    const sectionRow = () =>
        pool
            .query("SELECT status, payload FROM monitor_node_section WHERE node_id=$1 AND name='authEvents'", [revoked])
            .then(({ rows }) => rows[0])
    assert.deepEqual(await sectionRow(), { status: 'denied', payload: null })
    assert.equal((await reader.nodeEvents(owner, revoked, { granularity: 'bucket' }, later)).state, null)
    await ingest(pool, registry, revoked, delivery(first), at(27))
    assert.deepEqual([await stored(revoked), await hasState()], [[], 0])
    assert.deepEqual(await sectionRow(), { status: 'denied', payload: null })
    await ingest(pool, registry, revoked, capabilitiesSection({ auditEvents: false }, at(26)), at(26))
    await ingest(
        pool,
        registry,
        revoked,
        { ...capabilitiesSection({ auditEvents: true }, at(25)), ...delivery(first) },
        at(25),
    )
    assert.equal((await stored(revoked)).length, 3)
    assert.equal(await hasState(), 1)
    console.log('PASS switching the audit capability off deletes the counters and state and refuses later deliveries')

    assertNoSinkFailures(warnings)
    console.log('PASS no section sink failed')
} finally {
    await pool.end()
}
