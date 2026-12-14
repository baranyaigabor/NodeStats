import assert from 'node:assert/strict'
import test from 'node:test'
import {
    SERVICE_MAP_MAX_OBSERVED_EDGES,
    ServiceMapGraphSchema,
    ServiceMapSectionSchema,
} from '@fullstack-starter/shared'
import {
    buildGraph,
    carriesTraffic,
    edgeKey,
    topologyGraph,
    topologyHash,
    withoutTraffic,
} from '../dist/monitor/service-map/service-map-build.js'
import { compareGraphs } from '../dist/monitor/service-map/service-map-compare.js'
import { stateOfEngines } from '../dist/monitor/service-map/service-map-engines.js'
import { planDelivery } from '../dist/monitor/service-map/service-map-plan.js'

const RECEIVED_AT = new Date('2026-12-14T10:00:00.000Z')
const WINDOW = { from: '2026-12-14T09:59:00.000Z', to: '2026-12-14T10:00:00.000Z' }
const EXTERNAL_PUBLIC = 'external/_/_/endpoint/public'
const OBSERVED = { type: 'observed', protocol: 'tcp' }
const TRAFFIC = {
    method: 'procNetTcp',
    attribution: 'supported',
    workloads: 2,
    unobserved: 0,
    connections: 5,
    attributed: 3,
    inbound: 2,
    internal: 0,
    unattributed: 0,
    ambiguous: 0,
    truncated: false,
}
const externalNode = {
    id: EXTERNAL_PUBLIC,
    kind: 'external',
    name: 'public',
    engine: 'external',
    cluster: '_',
    namespace: '_',
}
const toExternal = (from, overrides = {}) => ({
    from: `docker/-/shop/${from}`,
    to: EXTERNAL_PUBLIC,
    ...OBSERVED,
    port: 443,
    connections: 2,
    ...overrides,
})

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

test('the topology hash ignores traffic, instances and addresses but not services or configured edges', () => {
    const base = build([service('web'), service('api')], [edge('web', 'api', { relation: 'serves' })]).graph
    const busier = build(
        [service('web', { instances: ['web-2'], addresses: [{ network: 'n', address: '1' }] }), service('api')],
        [
            edge('web', 'api', { relation: 'serves' }),
            edge('web', 'api', { type: 'observed', protocol: 'tcp', port: 80, connections: 900 }),
        ],
        { trafficAccess: 'available', trafficWindow: WINDOW },
    ).graph
    assert.equal(topologyHash(base), topologyHash(busier))
    const renamed = build([service('web', { name: 'storefront' }), service('api')], [edge('web', 'api')])
    assert.notEqual(topologyHash(base), topologyHash(renamed.graph))
    const extra = build([service('web'), service('api')], [edge('web', 'api'), edge('api', 'web')])
    assert.notEqual(topologyHash(base), topologyHash(extra.graph))
    const earlier = topologyGraph(busier)
    assert.equal(earlier.trafficWindow, null)
    assert.equal(earlier.traffic, null)
    assert.equal(earlier.trafficAccess, null)
    assert.deepEqual(
        earlier.edges.map((entry) => entry.type),
        ['configured'],
    )
    assert.equal('connections' in earlier.edges[0], false)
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
        [edge('web', 'api'), edge('web', 'fresh')],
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

test('an observed edge keeps its protocol, port and connections and a configured edge its relation', () => {
    const { graph, partial } = build(
        [service('web'), service('api'), externalNode],
        [
            edge('web', 'api', { relation: 'serves' }),
            edge('web', 'api', { ...OBSERVED, port: 8080, connections: 3 }),
            edge('web', 'api', { ...OBSERVED, port: 9090, connections: 1 }),
            toExternal('web'),
        ],
        { trafficAccess: 'available', trafficWindow: WINDOW, traffic: TRAFFIC },
    )
    assert.equal(partial, false)
    assert.equal(graph.edges.length, 4)
    const configured = graph.edges.find((entry) => entry.type === 'configured')
    assert.equal(configured.relation, 'serves')
    assert.equal('connections' in configured, false)
    const api = graph.edges.find((entry) => entry.port === 8080)
    assert.deepEqual(api, { ...edge('web', 'api'), ...OBSERVED, port: 8080, connections: 3, type: 'observed' })
    for (const entry of graph.edges.filter((candidate) => candidate.type === 'observed')) {
        assert.deepEqual(
            ['bytes', 'errors', 'requests'].filter((field) => field in entry),
            [],
        )
    }
    assert.deepEqual([graph.trafficAccess, graph.trafficWindow, graph.traffic], ['available', WINDOW, TRAFFIC])
})

test('the same observed flow reported twice keeps the larger count whatever the order', () => {
    const flows = [
        edge('web', 'api', { ...OBSERVED, port: 80, connections: 2 }),
        edge('web', 'api', { ...OBSERVED, port: 80, connections: 7 }),
    ]
    const forward = build([service('web'), service('api')], flows).graph
    const backward = build([service('web'), service('api')], [...flows].reverse()).graph
    assert.deepEqual(forward, backward)
    assert.deepEqual(
        forward.edges.map((entry) => entry.connections),
        [7],
    )
})

test('a graph without traffic fields reads them as null, also when it was stored before they existed', () => {
    const { graph } = build([service('web')], [])
    assert.deepEqual([graph.trafficAccess, graph.trafficWindow, graph.traffic], [null, null, null])
    const legacy = ServiceMapGraphSchema.parse({ nodes: [], edges: [], trafficWindow: null })
    assert.deepEqual([legacy.trafficAccess, legacy.traffic], [null, null])
})

test('the section drops a broken traffic summary and an unknown access, never the section', () => {
    const broken = section([service('web')], [], { traffic: { method: 'carrierPigeon' }, trafficAccess: 'sometimes' })
    assert.equal(broken.traffic, undefined)
    assert.equal(broken.trafficAccess, 'unknown')
    assert.equal(broken.nodes.length, 1)
    const limited = build(
        [service('web'), service('api')],
        [edge('web', 'api', { ...OBSERVED, type: 'sampled' }), edge('web', 'api', { ...OBSERVED, port: 80 })],
    )
    assert.equal(limited.graph.edges.length, 1)
    assert.equal(limited.partial, true)
})

test('observed edges and external nodes are no topology: hash, earlier topology and comparison ignore them', () => {
    const quiet = build([service('web'), service('api')], [edge('web', 'api')]).graph
    const busy = build(
        [service('web'), service('api'), externalNode],
        [edge('web', 'api'), edge('web', 'api', { ...OBSERVED, port: 80, connections: 4 }), toExternal('web')],
        { trafficAccess: 'available', trafficWindow: WINDOW, traffic: TRAFFIC },
    ).graph
    assert.equal(topologyHash(quiet), topologyHash(busy))
    const earlier = topologyGraph(busy)
    assert.deepEqual(
        earlier.nodes.map((node) => node.name),
        ['api', 'web'],
    )
    assert.deepEqual(
        earlier.edges.map((entry) => entry.type),
        ['configured'],
    )
    const engines = [{ engine: 'docker', status: 'ok' }]
    const difference = compareGraphs({ graph: quiet, engines }, { graph: busy, engines })
    assert.deepEqual([difference.nodes.added, difference.nodes.removed, difference.nodes.changed], [[], [], []])
    assert.deepEqual([difference.edges.added, difference.edges.removed], [[], []])
    const reverse = compareGraphs({ graph: busy, engines }, { graph: quiet, engines })
    assert.deepEqual([reverse.nodes.removed, reverse.edges.removed], [[], []])
})

test('a delivery with other observed edges replaces the graph without changing the topology hash', () => {
    const first = planDelivery(
        null,
        section([service('web'), service('api'), externalNode], [edge('web', 'api'), toExternal('web')], {
            trafficAccess: 'available',
            trafficWindow: WINDOW,
            traffic: TRAFFIC,
        }),
        RECEIVED_AT,
    )
    const previous = stored(first.replacement.graph)
    assert.equal(previous.graphHash, first.replacement.hash)
    const second = planDelivery(
        previous,
        section(
            [service('web'), service('api')],
            [edge('web', 'api'), edge('web', 'api', { ...OBSERVED, port: 80, connections: 1 })],
            { trafficAccess: 'available', trafficWindow: WINDOW, traffic: TRAFFIC },
        ),
        RECEIVED_AT,
    )
    assert.equal(second.replacement.hash, previous.graphHash)
    assert.deepEqual(
        second.replacement.graph.edges.map((entry) => entry.type),
        ['configured', 'observed'],
    )
    const denied = planDelivery(
        stored(second.replacement.graph),
        section([service('web'), service('api')], [edge('web', 'api')], { trafficAccess: 'denied' }),
        RECEIVED_AT,
    )
    assert.equal(denied.replacement.hash, previous.graphHash)
    assert.deepEqual(
        denied.replacement.graph.edges.map((entry) => entry.type),
        ['configured'],
    )
    assert.deepEqual([denied.replacement.graph.trafficAccess, denied.replacement.graph.traffic], ['denied', null])
    assert.equal(denied.partial, false)
})

const trafficSection = () =>
    section(
        [service('web'), service('api'), externalNode],
        [
            edge('web', 'api', { relation: 'dependsOn' }),
            edge('web', 'api', { ...OBSERVED, port: 80 }),
            toExternal('web'),
        ],
        { trafficAccess: 'available', trafficWindow: WINDOW, traffic: TRAFFIC },
    )

test('the graph without traffic keeps the configured topology and reads as not granted', () => {
    const busy = planDelivery(null, trafficSection(), RECEIVED_AT).replacement.graph
    assert.equal(carriesTraffic(busy), true)
    const quiet = withoutTraffic(busy)
    assert.deepEqual(
        quiet.nodes.map((node) => node.name),
        ['api', 'web'],
    )
    assert.deepEqual(
        quiet.edges.map((entry) => [entry.type, entry.relation]),
        [['configured', 'dependsOn']],
    )
    assert.deepEqual([quiet.trafficAccess, quiet.trafficWindow, quiet.traffic], ['unsupported', null, null])
    assert.equal(carriesTraffic(quiet), false)
    assert.equal(topologyHash(quiet), topologyHash(busy))
    assert.deepEqual(withoutTraffic(quiet), quiet)
    assert.equal(carriesTraffic(build([service('web')], []).graph), true, 'an unreported access is not yet withdrawn')
})

test('a delivery while the traffic summary is switched off stores no observed edge and no traffic', () => {
    const allowed = planDelivery(null, trafficSection(), RECEIVED_AT)
    const withheld = planDelivery(null, trafficSection(), RECEIVED_AT, false)
    assert.equal(allowed.replacement.graph.edges.length, 3)
    assert.deepEqual(
        withheld.replacement.graph.edges.map((entry) => entry.type),
        ['configured'],
    )
    assert.deepEqual(
        withheld.replacement.graph.nodes.map((node) => node.kind),
        ['container', 'container'],
    )
    assert.deepEqual(
        [withheld.replacement.graph.trafficAccess, withheld.replacement.graph.traffic],
        ['unsupported', null],
    )
    assert.equal(withheld.replacement.hash, allowed.replacement.hash)
    const denied = planDelivery(
        stored(allowed.replacement.graph),
        section(undefined, undefined, { status: 'denied' }),
        RECEIVED_AT,
        false,
    )
    assert.equal(denied.replacement, null)
})

test('a delivery that is not current keeps the graph with the traffic fields it was stored with', () => {
    const known = build(
        [service('web'), service('api')],
        [edge('web', 'api'), edge('web', 'api', { ...OBSERVED, port: 80, connections: 2 })],
        { trafficAccess: 'available', trafficWindow: WINDOW, traffic: TRAFFIC },
    ).graph
    const plan = planDelivery(stored(known), section(undefined, undefined, { status: 'denied' }), RECEIVED_AT)
    assert.equal(plan.replacement, null)
})

test('configured edges of an unreadable engine are carried over and observed edges are not', () => {
    const kubernetes = (name) => service(name, { engine: 'kubernetes', cluster: 'prod' })
    const before = build(
        [service('web'), service('api'), kubernetes('db'), kubernetes('cache')],
        [
            edge('db', 'cache'),
            edge('db', 'cache', { ...OBSERVED, port: 5432, connections: 4 }),
            edge('web', 'api', { ...OBSERVED, port: 80, connections: 2 }),
        ],
    ).graph
    const engines = [
        { engine: 'docker', status: 'ok' },
        { engine: 'kubernetes', cluster: 'prod', status: 'denied' },
    ]
    const after = build([service('web'), service('api')], [edge('web', 'api')], { engines }, before)
    assert.deepEqual(
        after.graph.edges.map((entry) => [entry.type, entry.port ?? null]),
        [
            ['configured', null],
            ['configured', null],
        ],
    )
    assert.deepEqual(
        after.graph.nodes.map((node) => node.name),
        ['api', 'cache', 'db', 'web'],
    )
    assert.deepEqual([after.graph.trafficAccess, after.graph.traffic], [null, null])
})

test('only the busiest observed edges are kept up to the bound and configured edges are never cut', () => {
    const extra = 5
    const targets = Array.from({ length: SERVICE_MAP_MAX_OBSERVED_EDGES + extra }, (_, index) => `target-${index}`)
    const { graph, partial } = build(
        [service('web'), ...targets.map((name) => service(name))],
        [
            edge('web', 'target-0'),
            ...targets.map((name, index) => edge('web', name, { ...OBSERVED, port: 80, connections: index + 1 })),
        ],
    )
    const observed = graph.edges.filter((entry) => entry.type === 'observed')
    assert.equal(observed.length, SERVICE_MAP_MAX_OBSERVED_EDGES)
    assert.equal(Math.min(...observed.map((entry) => entry.connections)), extra + 1)
    assert.equal(graph.edges.filter((entry) => entry.type === 'configured').length, 1)
    assert.equal(partial, true)
})
