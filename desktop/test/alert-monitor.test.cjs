/* eslint-disable @typescript-eslint/no-require-imports -- The module runs in Electron main. */
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createAlertMonitor } = require('../src/alert-monitor.cjs')

const epoch = Date.parse('2026-01-01T00:00:00Z')
const snapshot = {
    signedIn: true,
    account: 'one',
    phase: 'ready',
    alerts: { offline: true, overload: true, threshold: 90 },
}
function state(second, values = {}, status = 'Live') {
    return {
        ...snapshot,
        nodes: [
            {
                id: 'test-node',
                name: 'Test node',
                status,
                values,
                sampleAt: new Date(epoch + second * 1000).toISOString(),
            },
        ],
    }
}
const at = (second) => epoch + second * 1000

test('overload needs fresh sustained samples and fires once until utilization recovers', () => {
    const evaluate = createAlertMonitor()
    for (const second of [0, 10, 20]) assert.deepEqual(evaluate(state(second, { cpu: 93, memory: 95 }), at(second)), [])
    assert.deepEqual(evaluate(state(20, { cpu: 93, memory: 95 }), at(30)), [])
    assert.match(evaluate(state(30, { cpu: 93, memory: 95 }), at(30))[0].body, /CPU 93%.*RAM 95%/)
    assert.deepEqual(evaluate(state(40, { cpu: 89 }), at(40)), [])
    assert.deepEqual(evaluate(state(50, { cpu: 91 }), at(50)), [])
    assert.deepEqual(evaluate(state(60, { cpu: 83 }), at(60)), [])
    for (const second of [70, 80, 90]) assert.deepEqual(evaluate(state(second, { cpu: 91 }), at(second)), [])
    assert.equal(evaluate(state(100, { cpu: 91 }), at(100))[0].title, 'Node overload')
})

test('an API outage breaks a pending overload and switching accounts clears prior samples', () => {
    const evaluate = createAlertMonitor()
    for (const second of [0, 10, 20]) evaluate(state(second, { gpu: 99 }), at(second))
    evaluate({ ...snapshot, phase: 'error' }, at(25))
    assert.deepEqual(evaluate(state(30, { gpu: 99 }), at(30)), [])
    assert.deepEqual(evaluate(state(40, { gpu: 99 }), at(40)), [])
    assert.deepEqual(evaluate(state(50, { gpu: 99 }), at(50)), [])
    assert.deepEqual(evaluate({ ...state(60, { gpu: 99 }), account: 'two' }, at(60)), [])
})

test('offline alerts happen once per confirmed transition from a live node', () => {
    const evaluate = createAlertMonitor()
    assert.deepEqual(evaluate(state(0, {}, 'Offline'), at(0)), [])
    evaluate(state(10), at(10))
    assert.deepEqual(evaluate(state(20, {}, 'Offline'), at(20)), [])
    assert.equal(evaluate(state(30, {}, 'Offline'), at(30))[0].title, 'Node offline')
    assert.deepEqual(evaluate(state(40, {}, 'Offline'), at(40)), [])
    evaluate(state(50), at(50))
    evaluate(state(60, {}, 'Offline'), at(60))
    assert.equal(evaluate(state(70, {}, 'Offline'), at(70)).length, 1)
})
