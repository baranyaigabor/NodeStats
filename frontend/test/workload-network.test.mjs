import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTsModule } from './ts-graph.mjs'

const monitor = new URL('../src/components/monitor/', import.meta.url)
const network = loadTsModule(new URL('workload-network.ts', monitor))
const rows = loadTsModule(new URL('child-rows.ts', monitor))

const PROJECT = 'workload.docker.project'
const WEB = 'workload.docker.web'
const DB = 'workload.docker.db'

const reading = (key, value, extra = {}) => ({ key, label: key, group: 'network', unit: 'B/s', value, ...extra })
const readingsOf = (...items) => new Map(items.map((item) => [item.key, item]))
const target = (id, extra = {}) => ({ id, kind: 'docker', name: id, running: true, ...extra })

test('a container shows its receive and send rate', () => {
    const view = network.workloadNetwork(
        readingsOf(reading(`${WEB}.network.rx`, 1500), reading(`${WEB}.network.tx`, 300)),
        target(WEB),
        true,
    )
    assert.equal(view.rx.value, 1500)
    assert.equal(view.tx.value, 300)
    assert.equal(view.note, undefined)
    assert.equal(view.coverage, undefined)
})

test('only Docker workloads have a Network card', () => {
    assert.equal(
        network.workloadNetwork(new Map(), target('workload.k8s.pod', { kind: 'kubernetes' }), true),
        undefined,
    )
})

test('an agent without the metrics gives a dash with a reason and never a zero', () => {
    const view = network.workloadNetwork(new Map(), target(WEB), true)
    assert.equal(view.rx.value, null)
    assert.equal(view.tx.value, null)
    assert.equal(view.rx.reason, network.NETWORK_NOT_REPORTED)
    assert.equal(view.note, network.NETWORK_NOT_REPORTED)
    assert.equal(
        network.describeNetworkCard(view.rx.value, view.tx.value, (value) => (value == null ? '—' : 'x')),
        '↓ — · ↑ —',
    )
})

test('a rate the agent could not measure keeps the reason of the agent', () => {
    const reason = 'Workload is stopped.'
    const view = network.workloadNetwork(
        readingsOf(reading(`${WEB}.network.rx`, null, { reason }), reading(`${WEB}.network.tx`, null, { reason })),
        target(WEB, { running: false }),
        true,
    )
    assert.equal(view.rx.value, null)
    assert.equal(view.note, reason)
})

test('a genuine zero rate stays a zero', () => {
    const view = network.workloadNetwork(
        readingsOf(reading(`${WEB}.network.rx`, 0), reading(`${WEB}.network.tx`, 0)),
        target(WEB),
        true,
    )
    assert.equal(view.rx.value, 0)
    assert.equal(view.tx.value, 0)
})

test('a rollup reports how many running containers its rate covers', () => {
    const view = network.workloadNetwork(
        readingsOf(
            reading(`${PROJECT}.network.rx`, 4000),
            reading(`${PROJECT}.network.tx`, 900),
            reading(`${PROJECT}.network.coverage.represented`, 2, { unit: 'n' }),
            reading(`${PROJECT}.network.coverage.expected`, 3, { unit: 'n' }),
        ),
        target(PROJECT),
        true,
    )
    assert.deepEqual({ ...view.coverage }, { represented: 2, expected: 3 })
    assert.equal(view.note, '2 of 3 running containers report a rate')
})

test('a rollup the agent does not report is summed from its running members that have a rate', () => {
    const members = [
        target(WEB),
        target(DB),
        target('workload.docker.idle', { running: false }),
        target('workload.docker.host', { running: true }),
    ]
    const view = network.workloadNetwork(
        readingsOf(
            reading(`${WEB}.network.rx`, 100),
            reading(`${WEB}.network.tx`, 10),
            reading(`${DB}.network.rx`, 50),
            reading(`${DB}.network.tx`, 5),
            reading('workload.docker.idle.network.rx', 999),
        ),
        target(PROJECT, { members }),
        true,
    )
    assert.equal(view.rx.value, 150)
    assert.equal(view.tx.value, 15)
    assert.deepEqual({ ...view.coverage }, { represented: 2, expected: 3 })
})

test('members without any rate leave the rollup unknown instead of zero', () => {
    const view = network.workloadNetwork(new Map(), target(PROJECT, { members: [target(WEB), target(DB)] }), true)
    assert.equal(view.rx.value, null)
    assert.equal(view.tx.value, null)
})

test('a stale observation hides the rates', () => {
    const view = network.workloadNetwork(readingsOf(reading(`${WEB}.network.rx`, 1500)), target(WEB), false)
    assert.equal(view.rx.value, null)
    assert.equal(view.rx.reason, network.NETWORK_STALE)
})

test('the total of a child needs both rates, so a missing one is a gap', () => {
    assert.equal(network.combineNetwork('total', 100, 20), 120)
    assert.equal(network.combineNetwork('total', 0, 0), 0)
    assert.equal(network.combineNetwork('total', 100, null), null)
    assert.equal(network.combineNetwork('total', undefined, 20), null)
    assert.equal(network.combineNetwork('rx', 100, null), 100)
    assert.equal(network.combineNetwork('tx', 100, null), null)
    assert.equal(network.combineNetwork('tx', Number.NaN, Number.NaN), null)
})

test('the children charts read the receive and send key of every child', () => {
    assert.deepEqual([...network.childNetworkKeys(WEB)], [`${WEB}.network.rx`, `${WEB}.network.tx`])
    assert.deepEqual(
        network.NETWORK_DIRECTIONS.map(({ key }) => key),
        ['total', 'rx', 'tx'],
    )
})

const at = (t) => new Date(t).toISOString()
const point = (t, value) => ({ at: at(t), value })
const timestamps = (...times) => new Map(times.map((t) => [at(t), t]))
const bounds = { start: 0, end: 10_000 }
const children = [
    { id: WEB, stopped: false },
    { id: DB, stopped: true },
]
const collect = (direction, history, extra = {}) =>
    rows.collectChildRows({
        children,
        keysOf: network.childNetworkKeys,
        combine: ([rx, tx]) => network.combineNetwork(direction, rx, tx),
        history,
        timestamps: timestamps(1000, 2000, 3000),
        live: [],
        bounds,
        moving: false,
        ...extra,
    })

test('the rows add receive and send of a child and leave a gap where one is missing', () => {
    const history = {
        [`${WEB}.network.rx`]: [point(1000, 100), point(2000, 200), point(3000, 300)],
        [`${WEB}.network.tx`]: [point(1000, 10), point(2000, null)],
    }
    const total = collect('total', history)
    assert.equal(total.get(1000)[WEB], 110)
    assert.equal(WEB in total.get(2000), false)
    assert.equal(WEB in total.get(3000), false)
    assert.equal(total.size, 3)
    const receive = collect('rx', history)
    assert.deepEqual(
        [1000, 2000, 3000].map((t) => receive.get(t)[WEB]),
        [100, 200, 300],
    )
})

test('a stopped child has no rate and a child without the metrics has no value', () => {
    const history = {
        [`${DB}.network.rx`]: [point(1000, 0)],
        [`${DB}.network.tx`]: [point(1000, 0)],
    }
    const total = collect('total', history)
    assert.equal(DB in total.get(1000), false)
    assert.equal(WEB in total.get(1000), false)
    assert.equal(collect('total', {}).size, 0)
})

test('points outside the range are dropped and a live value never replaces a stored one with an unknown', () => {
    const history = {
        [`${WEB}.network.rx`]: [point(1000, 100), point(20_000, 5)],
        [`${WEB}.network.tx`]: [point(1000, 10), point(20_000, 5)],
    }
    const live = [
        { at: at(1000), t: 1000, values: { [`${WEB}.network.rx`]: null } },
        { at: at(4000), t: 4000, values: { [`${WEB}.network.rx`]: 7, [`${WEB}.network.tx`]: 3 } },
    ]
    const stamps = timestamps(1000, 20_000)
    const stored = collect('total', history, { timestamps: stamps, live, moving: false })
    assert.deepEqual([...stored.keys()], [1000])
    const merged = collect('total', history, { timestamps: stamps, live, moving: true })
    assert.equal(merged.get(1000)[WEB], 110)
    assert.equal(merged.get(4000)[WEB], 10)
})

test('cpu and memory rows still read a single key', () => {
    const history = { [`${WEB}.cpu.used`]: [point(1000, 0.5), point(2000, null)] }
    const result = rows.collectChildRows({
        children,
        keysOf: (id) => [`${id}.cpu.used`],
        combine: rows.firstValue,
        history,
        timestamps: timestamps(1000, 2000),
        live: [],
        bounds,
        moving: false,
    })
    assert.equal(result.get(1000)[WEB], 0.5)
    assert.equal(WEB in result.get(2000), false)
})
