import assert from 'node:assert/strict'
import test from 'node:test'
import { ServiceMapSectionSchema } from '@fullstack-starter/shared'
import { buildGraph, edgeKey, topologyGraph, topologyHash } from '../dist/monitor/service-map/service-map-build.js'
import { compareGraphs } from '../dist/monitor/service-map/service-map-compare.js'
import { stateOfEngines } from '../dist/monitor/service-map/service-map-engines.js'
import { planDelivery } from '../dist/monitor/service-map/service-map-plan.js'

const RECEIVED_AT = new Date('2026-12-14T10:00:00.000Z')

const service = (name, overrides = {}) => ({
    id: `docker/-/shop/${name}`,
    kind: 'container',
    name,
    engine: 'docker',
    namespace: 'shop',
    instances: [`${name}-1`],
    ...overrides,
})
const edge = (from, to, overrides = {}) => ({
    from: `docker/-/shop/${from}`,
    to: `docker/-/shop/${to}`,
    type: 'configured',
    ...overrides,
})
const section = (nodes, edges = [], overrides = {}) =>
    ServiceMapSectionSchema.parse({ status: 'ok', nodes, edges, ...overrides })
const build = (nodes, edges = [], overrides = {}, previous = null) => {
    const parsed = section(nodes, edges, overrides)
    return buildGraph(parsed, parsed.engines ?? [], previous)
}
const stored = (graph, engines = []) => ({
    state: 'ok',
    partial: false,
    graph,
    graphHash: topologyHash(graph),
    snapshotId: 1,
    engines,
    collectedAt: RECEIVED_AT,
    receivedAt: RECEIVED_AT,
})

test('the graph does not depend on the order of the entries', () => {
    const nodes = [service('web'), service('api'), service('db')]
    const edges = [edge('web', 'api'), edge('api', 'db', { type: 'observed', requests: 5 })]
    const forward = build(nodes, edges)
    const backward = build([...nodes].reverse(), [...edges].reverse())
    assert.deepEqual(forward, backward)
    assert.equal(topologyHash(forward.graph), topologyHash(backward.graph))
    assert.deepEqual(
        forward.graph.nodes.map((node) => node.name),
        ['api', 'db', 'web'],
    )
})

test('an invalid or dangling entry marks the graph partial and is left out', () => {
    const { graph, partial } = build(
        [service('web'), service('api'), { id: '' }, 'text'],
        [edge('web', 'api'), edge('web', 'ghost'), { from: 'x' }],
    )
    assert.equal(partial, true)
    assert.equal(graph.nodes.length, 2)
    assert.deepEqual(
        graph.edges.map((entry) => entry.to),
        ['docker/-/shop/api'],
    )
    assert.equal(build([service('web')], []).partial, false)
})

test('duplicate entries of one node merge without depending on their order', () => {
    const first = service('web', { name: 'web-b', instances: ['b', 'a'] })
    const second = service('web', { name: 'web-a', instances: ['c', 'a'], addresses: [{ network: 'n', address: '1' }] })
    const merged = build([first, second]).graph.nodes
    assert.deepEqual(merged, build([second, first]).graph.nodes)
    assert.equal(merged.length, 1)
    assert.equal(merged[0].name, 'web-a')
    assert.deepEqual(merged[0].instances, ['a', 'b', 'c'])
})

test('the same address in two networks stays two addresses of two nodes', () => {
    const left = service('left', { addresses: [{ network: 'frontend', address: '10.0.0.5' }] })
    const right = service('right', {
        addresses: [
            { network: 'backend', address: '10.0.0.5' },
            { network: 'backend', address: '10.0.0.5' },
            { network: 'frontend', address: '10.0.0.5' },
        ],
    })
    const { graph } = build([left, right])
    assert.equal(graph.nodes.length, 2)
    assert.deepEqual(graph.nodes[0].addresses, [{ network: 'frontend', address: '10.0.0.5' }])
    assert.deepEqual(graph.nodes[1].addresses, [
        { network: 'backend', address: '10.0.0.5' },
        { network: 'frontend', address: '10.0.0.5' },
    ])
})

test('traffic counts exist only when they were reported', () => {
    const { graph } = build(
        [service('web'), service('api'), service('db')],
        [
            edge('web', 'api', { type: 'observed' }),
            edge('api', 'db', { type: 'observed', requests: 0, errors: 0 }),
            edge('web', 'db', { type: 'observed', requests: 4 }),
            edge('web', 'db', { type: 'observed', requests: 9, bytes: 12 }),
        ],
        { trafficWindow: undefined },
    )
    const silent = graph.edges.find((entry) => entry.to.endsWith('/api'))
    assert.deepEqual(Object.keys(silent).sort(), ['from', 'to', 'type'])
    const zero = graph.edges.find((entry) => entry.from.endsWith('/api'))
    assert.deepEqual([zero.requests, zero.errors, zero.bytes], [0, 0, undefined])
    const merged = graph.edges.find((entry) => entry.from.endsWith('/web') && entry.to.endsWith('/db'))
    assert.deepEqual([merged.requests, merged.bytes], [9, 12])
    assert.equal(graph.trafficWindow, null)
})

test('the topology hash ignores traffic, instances and addresses but not services or edges', () => {
    const base = build([service('web'), service('api')], [edge('web', 'api', { type: 'observed', requests: 1 })]).graph
    const busier = build(
        [service('web', { instances: ['web-2'], addresses: [{ network: 'n', address: '1' }] }), service('api')],
        [edge('web', 'api', { type: 'observed', requests: 900 })],
    ).graph
    assert.equal(topologyHash(base), topologyHash(busier))
    const renamed = build(
        [service('web', { name: 'storefront' }), service('api')],
        [edge('web', 'api', { type: 'observed' })],
    )
    assert.notEqual(topologyHash(base), topologyHash(renamed.graph))
    const extra = build([service('web'), service('api')], [edge('web', 'api'), edge('api', 'web')])
    assert.notEqual(topologyHash(base), topologyHash(extra.graph))
    const earlier = topologyGraph(base)
    assert.equal(earlier.trafficWindow, null)
    assert.equal('requests' in earlier.edges[0], false)
})

test('nodes of an engine that could not be read are carried over and never dropped', () => {
    const before = build(
        [
            service('web'),
            service('api'),
            service('db', { engine: 'kubernetes', cluster: 'prod' }),
            service('cache', { engine: 'kubernetes', cluster: 'prod' }),
        ],
        [edge('web', 'api'), edge('db', 'cache'), edge('web', 'db')],
    ).graph
    const engines = [
        { engine: 'docker', status: 'ok' },
        { engine: 'kubernetes', cluster: 'prod', status: 'denied' },
    ]
    const after = build(
        [service('web'), service('api'), service('db', { engine: 'kubernetes', cluster: 'prod' })],
        [edge('web', 'api')],
        { engines },
        before,
    )
    assert.deepEqual(
        after.graph.nodes.map((node) => node.name),
        ['api', 'cache', 'db', 'web'],
    )
    assert.deepEqual(after.graph.edges.map(edgeKey), [edge('db', 'cache'), edge('web', 'api')].map(edgeKey).sort())
    assert.equal(after.partial, true)
    assert.equal(topologyHash(after.graph) === topologyHash(before), false, 'the web to db edge was not reported again')
})

test('the state of the engines adds up to the most serious problem', () => {
    assert.equal(stateOfEngines([]), 'ok')
    assert.equal(
        stateOfEngines([
            { engine: 'docker', status: 'ok' },
            { engine: 'k8s', status: 'denied' },
        ]),
        'ok',
    )
    assert.equal(stateOfEngines([{ engine: 'docker' }]), 'ok')
    assert.equal(
        stateOfEngines([
            { engine: 'a', status: 'stale' },
            { engine: 'b', status: 'denied' },
        ]),
        'denied',
    )
    assert.equal(
        stateOfEngines([
            { engine: 'a', status: 'unsupported' },
            { engine: 'b', status: 'stale' },
        ]),
        'stale',
    )
})

test('only a current delivery with a node list replaces the graph', () => {
    const known = build([service('web'), service('api')], [edge('web', 'api')]).graph
    const previous = stored(known)
    const denied = planDelivery(previous, section(undefined, undefined, { status: 'denied' }), RECEIVED_AT)
    assert.deepEqual([denied.state, denied.replacement], ['denied', null])
    const staleWithNodes = planDelivery(previous, section([], [], { status: 'stale' }), RECEIVED_AT)
    assert.deepEqual([staleWithNodes.state, staleWithNodes.replacement], ['stale', null])
    const silent = planDelivery(previous, ServiceMapSectionSchema.parse({ status: 'ok' }), RECEIVED_AT)
    assert.deepEqual([silent.state, silent.replacement], ['ok', null])
    const unreadable = planDelivery(
        previous,
        section([service('web')], [], { engines: [{ engine: 'docker', status: 'denied' }] }),
        RECEIVED_AT,
    )
    assert.deepEqual([unreadable.state, unreadable.replacement], ['denied', null])
    const emptyButCurrent = planDelivery(previous, section([], []), RECEIVED_AT)
    assert.equal(emptyButCurrent.replacement.graph.nodes.length, 0)
    assert.equal(planDelivery(null, section([service('web')]), RECEIVED_AT).replacement.graph.nodes.length, 1)
})

test('a section that has no status counts as current and the collection time never lies in the future', () => {
    const plan = planDelivery(
        null,
        ServiceMapSectionSchema.parse({ nodes: [service('web')], collectedAt: '2027-01-01T00:00:00.000Z' }),
        RECEIVED_AT,
    )
    assert.equal(plan.state, 'ok')
    assert.equal(plan.replacement.collectedAt.getTime(), RECEIVED_AT.getTime())
})

test('the comparison reports what changed and skips engines that were not readable on both sides', () => {
    const baseGraph = build(
        [service('web'), service('api'), service('old'), service('db', { engine: 'kubernetes', cluster: 'prod' })],
        [edge('web', 'api'), edge('web', 'old'), edge('web', 'db')],
    ).graph
    const currentGraph = build(
        [service('web', { instances: ['web-9'] }), service('api', { name: 'api-v2' }), service('fresh')],
        [edge('web', 'api'), edge('web', 'fresh', { type: 'observed', requests: 3 })],
    ).graph
    const difference = compareGraphs(
        {
            graph: baseGraph,
            engines: [
                { engine: 'docker', status: 'ok' },
                { engine: 'kubernetes', cluster: 'prod', status: 'ok' },
            ],
        },
        {
            graph: currentGraph,
            engines: [
                { engine: 'docker', status: 'ok' },
                { engine: 'kubernetes', cluster: 'prod', status: 'denied' },
            ],
        },
    )
    assert.deepEqual(difference.skippedEngines, ['kubernetes/prod'])
    assert.deepEqual(
        difference.nodes.added.map((node) => node.name),
        ['fresh'],
    )
    assert.deepEqual(
        difference.nodes.removed.map((node) => node.name),
        ['old'],
    )
    assert.deepEqual(
        difference.nodes.changed.map(({ name, instancesChanged, attributesChanged }) => [
            name,
            instancesChanged,
            attributesChanged,
        ]),
        [
            ['api-v2', false, true],
            ['web', true, false],
        ],
    )
    assert.deepEqual(
        difference.edges.added.map((entry) => entry.to),
        ['docker/-/shop/fresh'],
    )
    assert.deepEqual(
        difference.edges.removed.map((entry) => entry.to),
        ['docker/-/shop/old'],
    )
    assert.equal(JSON.stringify(difference).includes('requests'), false, 'the comparison carries no traffic')
})
