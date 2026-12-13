import test from 'node:test'
import assert from 'node:assert/strict'
import { HostEventHistory, operationEvent, sampleEvents } from '../src/components/monitor/host-events.ts'
import { eventsCsv } from '../src/components/monitor/export-data.ts'
import { filterPresentedEvents, presentHostEvents } from '../src/components/monitor/event-presentation.ts'

const observation = (at, states) => ({ at, workloads: states.map(([id, running]) => ({ id, name: id, running })) })

test('only consecutive observed workload states can establish a transition', () => {
    const a = observation(1000, [['app', true]])
    const b = observation(2000, [
        ['app', false],
        ['new', true],
    ])
    assert.equal(sampleEvents(a, b, 1000)[0].message, 'app was observed stopped.')
    assert.equal(sampleEvents(a, b, 1000).length, 1)
    assert.deepEqual(sampleEvents(b, a, 1000), [])
    assert.deepEqual(sampleEvents(null, b, 1000), [])
    assert.equal(sampleEvents(a, { ...b, at: 9000 }, 1000)[0].kind, 'gap')
})

test('operation results omit logs, deduplicate repeated observations and stay bounded and scoped', () => {
    const history = new HostEventHistory()
    const job = { id: 'job', target: 'app', operation: 'logs', status: 'done', logs: 'private output' }
    assert.equal(operationEvent({ ...job, status: 'sent' }, 'App', 1), null)
    for (let at = 1; at <= 2; at++) history.record('host', operationEvent(job, 'App', at))
    assert.equal(history.read('host').length, 1)
    assert.doesNotMatch(JSON.stringify(history.read('host')), /private output/)
    for (let at = 3; at <= 250; at++) history.record('host', { id: String(at), at, kind: 'alert', message: 'Test' })
    assert.equal(history.read('host').length, 200)
    assert.equal(history.read('host')[0].at, 51)
    assert.equal(history.read('other').length, 0)
    assert.equal(new HostEventHistory().read('host').length, 0)
})

test('event windows keep overlapping intervals and an ongoing gap keeps its ID after recovery', () => {
    const input = {
        host: 'host-a',
        start: 1000,
        end: 2000,
        events: [
            { id: 'coverage', kind: 'gap', from: 500, at: 3000, message: 'Observation gap' },
            { id: 'outside', kind: 'workload', at: 2500, message: 'Outside the window' },
        ],
    }
    const [ongoing, coverage] = presentHostEvents({ ...input, gaps: [{ from: 1000, at: null }] })
    assert.deepEqual([coverage.type, coverage.start, coverage.end], ['coverage-gap', 500, 3000])
    assert.deepEqual([ongoing.type, ongoing.status, ongoing.end], ['metric-gap', 'ongoing', null])

    const [resolved] = presentHostEvents({ ...input, gaps: [{ from: 1000, at: 2000 }] })
    assert.deepEqual([resolved.id, resolved.status, resolved.end], [ongoing.id, 'resolved', 2000])
    const afterRecovery = presentHostEvents({
        ...input,
        events: [],
        start: 2001,
        end: 3000,
        gaps: [
            { from: 1000, at: null },
            { from: 1000, at: 2000 },
        ],
    })
    assert.deepEqual(afterRecovery, [])
})

test('event CSV uses the filtered rows, UTC timestamps, and safe spreadsheet cells', () => {
    const events = presentHostEvents({
        host: 'host-a',
        start: 0,
        end: 5000,
        gaps: [{ from: 2000, at: null }],
        events: [
            { id: 'w', kind: 'workload', at: 1000, message: ' =1+1', workloadId: 'w' },
            { id: 'a', kind: 'alert', at: 3000, message: 'Firing · Temperature' },
        ],
        workloads: [{ id: 'w', name: 'Worker API' }],
        includeAlerts: true,
    })
    const filtered = filterPresentedEvents(events, { query: ' worker api ', type: 'workload', severity: 'info' })
    assert.deepEqual(
        filtered.map((event) => event.id),
        ['w'],
    )
    const csv = eventsCsv(filtered)
    assert.equal(csv.split('\r\n').length, 3)
    assert.ok(csv.includes('"instant","1970-01-01T00:00:01.000Z","","Live observation"'))
    assert.ok(csv.includes('"\' =1+1"'))
})
