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
    const fired = evaluate(state(30, { cpu: 93, memory: 95 }), at(30))
    assert.deepEqual(
        fired.map((e) => e.rule),
        ['cpu', 'memory'],
    )
    assert.match(fired[0].body, /CPU 93%/)
    assert.match(fired[1].body, /RAM 95%/)
    assert.deepEqual(evaluate(state(40, { cpu: 89 }), at(40)), [])
    assert.deepEqual(evaluate(state(50, { cpu: 91 }), at(50)), [])
    assert.deepEqual(
        evaluate(state(60, { cpu: 83 }), at(60)).map((e) => [e.rule, e.status]),
        [['cpu', 'resolved']],
    )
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

test('an outage restarts the confirmed offline interval for a previously live node', () => {
    const evaluate = createAlertMonitor()
    evaluate(state(0), at(0))
    evaluate(state(4, {}, 'Offline'), at(4))
    evaluate({ ...snapshot, phase: 'error' }, at(6))
    assert.deepEqual(evaluate(state(100, {}, 'Offline'), at(100)), [])
    assert.deepEqual(evaluate(state(105, {}, 'Offline'), at(105)), [])
    assert.equal(evaluate(state(110, {}, 'Offline'), at(110))[0].rule, 'offline')
})

test('disk and offline use configured durations; stale or missing readings never resolve a firing incident', () => {
    const evalDisk = createAlertMonitor()
    function read(t, used, sample = t) {
        const s = state(sample)
        s.alerts = { disk: true, durationSeconds: 5 }
        s.nodes[0].readings = { storage: { value: used, unit: '%' } }
        return evalDisk(s, at(t))
    }
    assert.deepEqual(read(0, 97), [])
    assert.deepEqual(read(4, 97), [])
    assert.equal(read(5, 97)[0].rule, 'disk')
    assert.deepEqual(read(60, 10, 8), [])
    assert.deepEqual(read(61, null), [])
    assert.equal(read(62, 60)[0].status, 'resolved')
    const evalOffline = createAlertMonitor()
    function status(t, value) {
        return evalOffline({ ...state(t, {}, value), alerts: { offlineSeconds: 5 } }, at(t))
    }
    status(1, 'Live')
    status(2, 'Offline')
    assert.deepEqual(status(6, 'Offline'), [])
    assert.equal(status(7, 'Offline')[0].status, 'firing')
    assert.deepEqual(status(8, 'Paired'), [])
    assert.equal(status(9, 'Live')[0].status, 'resolved')
})
test('observed running/stopped/running cycles never bridge missing workloads or telemetry gaps', () => {
    const evaluate = createAlertMonitor()
    const observe = (t, running) => {
        const s = state(t)
        s.alerts = { restarts: true, restartCount: 2, restartMinutes: 1 }
        if (running !== undefined) s.nodes[0].workloads = [{ id: 'one', name: 'worker', running }]
        return evaluate(s, at(t))
    }
    for (const [t, value] of [
        [0, true],
        [1, false],
        [2, true],
        [3, false],
        [4, undefined],
        [5, true],
        [6, false],
        [7, true],
        [40, false],
        [41, true],
        [42, false],
        [43, true],
        [44, false],
    ]) {
        assert.deepEqual(observe(t, value), [])
    }
    assert.equal(observe(45, true)[0].title, 'Repeated workload stop/start cycles')
    for (const t of [60, 80, 100]) assert.deepEqual(observe(t, true), [])
    assert.equal(observe(104, true)[0].status, 'resolved')
})
test('restored active incidents recover on a new measurement after reload', () => {
    const evaluate = createAlertMonitor(() => new Set(['cpu']))
    assert.deepEqual(evaluate(state(1, { cpu: null }), at(1)), [])
    assert.equal(evaluate(state(2, { cpu: 12 }), at(2))[0].status, 'resolved')
})

test('restart inventory churn bounds volatile firing rules without resolving missing workloads; returning persisted incidents recover on evidence', () => {
    const persisted = new Set()
    const withInbox = createAlertMonitor(() => new Set(persisted))
    const volatile = createAlertMonitor()
    const cohort = (prefix) => Array.from({ length: 256 }, (_, i) => prefix + i)
    const old = cohort('old-'),
        recent = cohort('new-')
    function observation(t, ids, running, restarts = true) {
        const s = state(t)
        s.alerts = { restarts, restartCount: 2, restartMinutes: 1 }
        s.nodes[0].workloads = ids.map((id) => ({ id, name: id, running }))
        return s
    }
    for (let t = 0; t < 10; t++) {
        const ids = t < 5 ? old : recent
        const s = observation(t, ids, (t % 5) % 2 === 0)
        const transitions = withInbox(s, at(t))
        assert.deepEqual(volatile(s, at(t)), transitions)
        assert.equal(transitions.length, t % 5 === 4 ? 256 : 0)
        for (const transition of transitions) {
            assert.equal(transition.status, 'firing')
            persisted.add(transition.rule)
        }
    }
    // Disabling the volatile evaluator reveals exactly which active records it still tracks.
    const disabled = volatile(observation(10, [], true, false), at(10))
    assert.equal(disabled.length, 256)
    assert.ok(disabled.every((event) => event.rule.startsWith('restart:new-')))
    for (const t of [10, 20, 30, 40, 50, 60]) assert.deepEqual(withInbox(observation(t, [old[0]], true), at(t)), [])
    const recovered = withInbox(observation(70, [old[0]], true), at(70))
    assert.deepEqual(
        recovered.map(({ rule, status }) => [rule, status]),
        [['restart:old-0', 'resolved']],
    )
})

test('metric rules fire independently and legacy overload preferences carry forward', () => {
    const evaluate = createAlertMonitor()
    const sample = (second, upload, download, extra = {}) => {
        const input = state(second, { cpu: 95, gpu: 95, memory: 95 })
        return {
            ...input,
            alerts: {
                overload: false,
                cpu: true,
                disk: true,
                upload: true,
                download: true,
                uploadThreshold: 10,
                downloadThreshold: 20,
                durationSeconds: 10,
                ...extra,
            },
            nodes: [
                {
                    ...input.nodes[0],
                    readings: {
                        storage: { value: 97, unit: '%' },
                        upload: upload == null ? null : { value: upload * 1024 ** 2, unit: 'B/s' },
                        download: { value: download * 1024 ** 2, unit: 'B/s' },
                    },
                },
            ],
        }
    }

    assert.deepEqual(evaluate(sample(0, 12, 19), at(0)), [])
    const fired = evaluate(sample(10, 12, 21), at(10))
    assert.deepEqual(
        fired.map(({ rule }) => rule),
        ['cpu', 'upload', 'disk'],
    )
    assert.match(fired[1].body, /Upload 12 MiB\/s/)
    assert.deepEqual(
        evaluate(sample(20, null, 21), at(20)).map(({ rule, status }) => [rule, status]),
        [['download', 'firing']],
    )
    assert.deepEqual(
        evaluate(sample(30, 8, 21, { download: false }), at(30)).map(({ rule, status }) => [rule, status]),
        [
            ['download', 'resolved'],
            ['upload', 'resolved'],
        ],
    )
})

test('hardware health rules fire on a critical verdict, resolve on a healthy one and keep state without data', () => {
    const evaluate = createAlertMonitor()
    const withHealth = (second, health, overrides = {}) => {
        const input = state(second, {})
        return {
            ...input,
            alerts: { ...input.alerts, ...overrides },
            nodes: [{ ...input.nodes[0], health }],
        }
    }
    const smart = (verdict, reason) => ({ id: 'smart', verdict, ...(reason ? { reason } : {}) })

    assert.deepEqual(evaluate(withHealth(0, [smart('ok')]), at(0)), [])
    const fired = evaluate(withHealth(10, [smart('critical', 'Drive disk0 reports a SMART failure.')]), at(10))
    assert.deepEqual(
        fired.map(({ rule, status, title }) => [rule, status, title]),
        [['hardware_health:smart', 'firing', 'Drive SMART failure']],
    )
    assert.match(fired[0].body, /SMART failure/)
    assert.deepEqual(evaluate(withHealth(20, [smart('critical', 'again')]), at(20)), [])
    assert.deepEqual(evaluate(withHealth(30, [smart('unavailable')]), at(30)), [])
    assert.deepEqual(evaluate(withHealth(40, undefined), at(40)), [])
    assert.deepEqual(
        evaluate(withHealth(50, [smart('warning')]), at(50)).map(({ rule, status }) => [rule, status]),
        [['hardware_health:smart', 'resolved']],
    )
})

test('a disabled hardware health rule stays silent and closes its open incident', () => {
    const evaluate = createAlertMonitor()
    const input = (second, health, alerts) => ({
        ...state(second, {}),
        alerts: { ...snapshot.alerts, ...alerts },
        nodes: [{ ...state(second, {}).nodes[0], health }],
    })
    const ecc = [{ id: 'memoryEcc', verdict: 'critical', reason: 'Uncorrected errors.' }]
    assert.deepEqual(evaluate(input(0, ecc, { memoryEcc: false }), at(0)), [])
    assert.equal(evaluate(input(10, ecc, {}), at(10))[0].title, 'Uncorrected memory error')
    assert.deepEqual(
        evaluate(input(20, ecc, { memoryEcc: false }), at(20)).map(({ rule, status }) => [rule, status]),
        [['hardware_health:memoryEcc', 'resolved']],
    )
})
