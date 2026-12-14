import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/heatmap/', import.meta.url)
const section = loadTsModule(new URL('cpu-topology-section.ts', dir))
const topology = loadTsModule(new URL('core-topology.ts', dir))

const plain = (value) => JSON.parse(JSON.stringify(value))
const cpuTopology = (payload, overrides = {}) => ({
    name: 'cpuTopology',
    freshness: 'current',
    partial: false,
    payload,
    ...overrides,
})
const entry = (id, coreClass, osId = id) => ({ id, osId, online: true, ...(coreClass ? { class: coreClass } : {}) })

test('the section yields the id and the class of every performance and efficiency core', () => {
    const cores = section.topologyFromSection(
        cpuTopology({
            source: 'ioreg',
            heterogeneous: true,
            cpus: [entry(0, 'efficiency'), entry(1, 'efficiency'), entry(2, 'performance'), entry(3, 'performance')],
        }),
    )
    assert.deepEqual(plain(cores), [
        { id: 0, class: 'efficiency' },
        { id: 1, class: 'efficiency' },
        { id: 2, class: 'performance' },
        { id: 3, class: 'performance' },
    ])
})

test('an unknown class is left out instead of guessed, and a core without an id is skipped', () => {
    const cores = section.topologyFromSection(
        cpuTopology({
            cpus: [
                entry(0, 'performance'),
                entry(1, 'unknown'),
                entry(2),
                { osId: 3, online: false },
                { id: -4 },
                'bad',
            ],
        }),
    )
    assert.deepEqual(plain(cores), [{ id: 0, class: 'performance' }, { id: 1 }, { id: 2 }])
})

test('a machine of identical cores keeps one unlabeled group', () => {
    const cores = section.topologyFromSection(cpuTopology({ cpus: [entry(0), entry(1), entry(2)] }))
    assert.deepEqual(topology.groupCores([0, 1, 2], cores), [{ id: 'all', label: null, cores: [0, 1, 2] }])
})

test('the topology groups the live cores into P and E groups and leaves cores of unknown class as other cores', () => {
    const cores = section.topologyFromSection(
        cpuTopology({
            cpus: [entry(0, 'efficiency'), entry(1, 'performance'), entry(2, 'performance'), entry(3, 'unknown')],
        }),
    )
    const groups = topology.groupCores([0, 1, 2, 3], cores)
    assert.deepEqual(
        groups.map(({ label, cores: members }) => [label, members]),
        [
            ['P-cores', [1, 2]],
            ['E-cores', [0]],
            ['Other cores', [3]],
        ],
    )
})

test('a section without usable data gives no topology', () => {
    const none = (candidate) => section.topologyFromSection(candidate)
    assert.equal(none(undefined), undefined)
    assert.equal(none(cpuTopology(undefined, { freshness: 'unknown' })), undefined)
    assert.equal(none(cpuTopology({ cpus: [entry(0, 'performance')] }, { freshness: 'denied' })), undefined)
    assert.equal(none(cpuTopology({ cpus: [entry(0, 'performance')] }, { freshness: 'unsupported' })), undefined)
    assert.equal(none(cpuTopology({ cpus: [] })), undefined)
    assert.equal(none(cpuTopology({ cpus: 'many' })), undefined)
    assert.equal(none(cpuTopology({})), undefined)
})

test('a stale topology is still used, because cores rarely change', () => {
    const cores = section.topologyFromSection(cpuTopology({ cpus: [entry(0, 'performance')] }, { freshness: 'stale' }))
    assert.deepEqual(plain(cores), [{ id: 0, class: 'performance' }])
})

test('a report longer than the limit is rejected as a whole', () => {
    const cpus = Array.from({ length: section.MAX_TOPOLOGY_CPUS + 1 }, (_, id) => entry(id, 'performance'))
    assert.equal(section.topologyFromSection(cpuTopology({ cpus })), undefined)
})

test('the serialized topology is stable for equal topologies and reads back unchanged', () => {
    const cores = [{ id: 0, class: 'efficiency' }, { id: 1 }]
    assert.equal(section.topologyKey(cores), section.topologyKey([...cores]))
    assert.notEqual(section.topologyKey(cores), section.topologyKey([{ id: 0 }]))
    assert.deepEqual(section.parseTopologyKey(section.topologyKey(cores)), cores)
    assert.equal(section.topologyKey(undefined), '')
    assert.equal(section.parseTopologyKey(''), undefined)
})
