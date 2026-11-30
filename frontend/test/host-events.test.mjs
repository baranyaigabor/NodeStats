import test from 'node:test'
import assert from 'node:assert/strict'
import { HostEventHistory, operationEvent, sampleEvents } from '../src/components/monitor/host-events.ts'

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
