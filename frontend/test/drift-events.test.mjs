import test from 'node:test'
import assert from 'node:assert/strict'
import { describeDriftEvent, driftHostEvents, parseDriftHostEvents } from '../src/components/monitor/drift-events.ts'
import { HostEventHistory } from '../src/components/monitor/host-events.ts'
import { presentHostEvents } from '../src/components/monitor/event-presentation.ts'

const NODE = '3f2c9e0a-8c1d-4f6e-9a55-0d3b1c2e4f60'
const DETECTED_AT = '2026-12-14T10:00:00.000Z'

const drift = (overrides) => ({
    id: '1',
    nodeId: NODE,
    scope: 'host',
    category: 'kernel',
    subject: null,
    attribute: 'version',
    change: 'changed',
    oldValue: '6.1.0-18',
    newValue: '6.1.0-21',
    detectedAt: DETECTED_AT,
    ...overrides,
})
const answer = (events) => ({
    from: '2026-11-14T10:00:00.000Z',
    to: DETECTED_AT,
    baselines: [],
    events,
    truncated: false,
})

test('a change is described as one sentence per kind of change', () => {
    assert.equal(describeDriftEvent(drift({})), 'Kernel · version: 6.1.0-18 → 6.1.0-21.')
    assert.equal(
        describeDriftEvent(
            drift({
                category: 'disk',
                subject: 'S3',
                attribute: 'present',
                change: 'added',
                oldValue: null,
                newValue: '500 GB',
            }),
        ),
        'Disk S3 · present was added: 500 GB.',
    )
    assert.equal(
        describeDriftEvent(
            drift({
                category: 'disk',
                subject: 'S1',
                attribute: 'present',
                change: 'removed',
                oldValue: null,
                newValue: null,
            }),
        ),
        'Disk S1 · present was removed.',
    )
    assert.equal(describeDriftEvent(drift({ oldValue: null, newValue: null })), 'Kernel · version: unknown → unknown.')
})

test('workload changes are workload events and every other change is a host operation', () => {
    const events = driftHostEvents([
        drift({ id: '1' }),
        drift({ id: '2', scope: 'workloads', category: 'kubernetes', subject: 'prod/shop/api/api', attribute: 'tag' }),
    ])
    assert.deepEqual(
        events.map((event) => [event.id, event.kind, event.at]),
        [
            ['drift:1', 'operation', Date.parse(DETECTED_AT)],
            ['drift:2', 'workload', Date.parse(DETECTED_AT)],
        ],
    )
})

test('an answer that does not match the contract is ignored', () => {
    assert.deepEqual(parseDriftHostEvents(undefined), [])
    assert.deepEqual(parseDriftHostEvents({ events: 'nope' }), [])
    assert.deepEqual(parseDriftHostEvents(answer([{ id: 1 }])), [])
    assert.equal(parseDriftHostEvents(answer([drift({})])).length, 1)
})

test('the timeline keeps its look and shows each change once however often it is read', () => {
    const history = new HostEventHistory()
    const at = Date.parse(DETECTED_AT)
    const events = parseDriftHostEvents(answer([drift({})]))
    history.record(NODE, ...events)
    history.record(NODE, ...events)
    assert.equal(history.read(NODE).length, 1)
    const [presented] = presentHostEvents({
        events: history.read(NODE),
        gaps: [],
        start: at - 1000,
        end: at + 1000,
        host: NODE,
        hostLabel: 'edge-1',
    })
    assert.deepEqual(
        [presented.title, presented.source, presented.severity, presented.type, presented.status, presented.resource],
        ['Configuration changed', 'Drift log', 'info', 'operation', 'instant', 'edge-1'],
    )
    assert.equal(presented.message, 'Kernel · version: 6.1.0-18 → 6.1.0-21.')
})
