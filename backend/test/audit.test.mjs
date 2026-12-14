import assert from 'node:assert/strict'
import test from 'node:test'
import { AuthEventsSectionSchema } from '@fullstack-starter/shared'
import { mergeState, readBuckets, readState } from '../dist/monitor/audit-events/audit-buckets.js'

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
