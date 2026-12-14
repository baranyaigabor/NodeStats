import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planSubjectAdmission } from '../dist/monitor/anomaly/memory-subject-admission.js'

const MIB = 1024 ** 2
const HOUR = 3_600_000
const NOW = Date.UTC(2026, 11, 14, 12)

function stored(id, usage, extra = {}) {
    return { id, kind: 'workload', updatedAt: NOW, stale: false, usage: usage * MIB, growth: 0, ...extra }
}

function incoming(id, usage, kind = 'workload') {
    return { id, kind, usage: usage * MIB }
}

test('a node with room takes every new series', () => {
    const plan = planSubjectAdmission({
        stored: [stored('a', 10)],
        incoming: [incoming('a', 10), incoming('b', 20), incoming('c', 30)],
        cap: 3,
    })
    assert.deepEqual(plan, { admitted: ['c', 'b'], evicted: [] })
})

test('the free room goes to the largest newcomer and the rest compete for the smaller stored series', () => {
    const plan = planSubjectAdmission({
        stored: [stored('a', 10), stored('b', 11)],
        incoming: [incoming('small', 1), incoming('huge', 900), incoming('big', 500)],
        cap: 3,
    })
    assert.deepEqual(plan, { admitted: ['huge', 'big'], evicted: ['a'] })
})

test('a full node gives up the series unseen for the longest time before it looks at usage', () => {
    const plan = planSubjectAdmission({
        stored: [
            stored('tiny', 1),
            stored('old', 900, { stale: true, updatedAt: NOW - 3 * HOUR }),
            stored('older', 900, { stale: true, updatedAt: NOW - 5 * HOUR }),
        ],
        incoming: [incoming('tiny', 1), incoming('new', 2)],
        cap: 3,
    })
    assert.deepEqual(plan, { admitted: ['new'], evicted: ['older'] })
})

test('several newcomers empty the stale series one by one, oldest first', () => {
    const plan = planSubjectAdmission({
        stored: [
            stored('a', 100, { stale: true, updatedAt: NOW - 2 * HOUR }),
            stored('b', 100, { stale: true, updatedAt: NOW - 4 * HOUR }),
            stored('c', 100),
        ],
        incoming: [incoming('c', 100), incoming('x', 5), incoming('y', 6)],
        cap: 3,
    })
    assert.deepEqual(plan, { admitted: ['y', 'x'], evicted: ['b', 'a'] })
})

test('a stale series that reports again is not unseen and keeps its place', () => {
    const plan = planSubjectAdmission({
        stored: [stored('back', 50, { stale: true, updatedAt: NOW - 2 * HOUR }), stored('b', 60)],
        incoming: [incoming('back', 50), incoming('new', 40)],
        cap: 2,
    })
    assert.deepEqual(plan, { admitted: [], evicted: [] })
})

test('without a stale series a newcomer replaces the smallest stored series when it uses more', () => {
    const plan = planSubjectAdmission({
        stored: [stored('a', 300), stored('b', 100), stored('c', 200)],
        incoming: [incoming('a', 300), incoming('leak', 150)],
        cap: 3,
    })
    assert.deepEqual(plan, { admitted: ['leak'], evicted: ['b'] })
})

test('a newcomer that uses less or the same as the smallest stored series is dropped', () => {
    const plan = planSubjectAdmission({
        stored: [stored('a', 300), stored('b', 100)],
        incoming: [incoming('lower', 99), incoming('equal', 100)],
        cap: 2,
    })
    assert.deepEqual(plan, { admitted: [], evicted: [] })
})

test('the stored series is ranked by what it uses now, not by its last stored point', () => {
    const plan = planSubjectAdmission({
        stored: [stored('shrunk', 400), stored('b', 300)],
        incoming: [incoming('shrunk', 50), incoming('new', 100)],
        cap: 2,
    })
    assert.deepEqual(plan, { admitted: ['new'], evicted: ['shrunk'] })
})

test('a newcomer that ties on usage never outranks a stored series because it has no growth', () => {
    const plan = planSubjectAdmission({
        stored: [stored('growing', 100, { growth: 40 * MIB }), stored('flat', 100), stored('c', 500)],
        incoming: [incoming('new', 100)],
        cap: 3,
    })
    assert.deepEqual(plan, { admitted: [], evicted: [] })
})

test('equal usage between stored series is settled by growth, the steadier series is the one given up', () => {
    const plan = planSubjectAdmission({
        stored: [stored('growing', 100, { growth: 40 * MIB }), stored('flat', 100), stored('c', 500)],
        incoming: [incoming('new', 101)],
        cap: 3,
    })
    assert.deepEqual(plan, { admitted: ['new'], evicted: ['flat'] })
})

test('every newcomer is weighed against the next smallest series, larger newcomers first', () => {
    const plan = planSubjectAdmission({
        stored: [stored('a', 10), stored('b', 20), stored('c', 30)],
        incoming: [incoming('y', 25), incoming('x', 40), incoming('z', 5)],
        cap: 3,
    })
    assert.deepEqual(plan, { admitted: ['x', 'y'], evicted: ['a', 'b'] })
})

test('a watched process outranks every workload but a workload never takes the place of a process', () => {
    const watchedWins = planSubjectAdmission({
        stored: [stored('big', 5000), stored('bigger', 6000)],
        incoming: [incoming('firefox', 10, 'process')],
        cap: 2,
    })
    assert.deepEqual(watchedWins, { admitted: ['firefox'], evicted: ['big'] })
    const workloadLoses = planSubjectAdmission({
        stored: [stored('firefox', 10, { kind: 'process' }), stored('code', 20, { kind: 'process' })],
        incoming: [incoming('huge', 9000)],
        cap: 2,
    })
    assert.deepEqual(workloadLoses, { admitted: [], evicted: [] })
})

test('a series stored beyond a lowered cap is kept and nothing new is admitted over it', () => {
    const plan = planSubjectAdmission({
        stored: [stored('a', 10), stored('b', 20), stored('c', 30)],
        incoming: [incoming('a', 10), incoming('new', 5)],
        cap: 2,
    })
    assert.deepEqual(plan, { admitted: [], evicted: [] })
})

test('a series listed twice in a sample is admitted once', () => {
    const plan = planSubjectAdmission({
        stored: [],
        incoming: [incoming('a', 10), incoming('a', 12)],
        cap: 4,
    })
    assert.deepEqual(plan, { admitted: ['a'], evicted: [] })
})
