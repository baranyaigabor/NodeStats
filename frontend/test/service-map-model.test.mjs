import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/service-map/', import.meta.url)
const load = (name) => loadTsModule(new URL(name, dir), {})

const layoutModule = load('graph-layout.ts')
const viewport = load('viewport.ts')
const navigation = load('map-navigation.ts')
const model = load('map-model.ts')
const sections = load('map-sections.ts')
const traffic = load('map-traffic.ts')

const node = (id, overrides = {}) => ({ id, ...overrides })
const edge = (from, to, overrides = {}) => ({ from, to, type: 'configured', ...overrides })
const NODES = [
    'k8s/c/ns/service/web',
    'k8s/c/ns/pod/web-1',
    'k8s/c/ns/pod/web-2',
    'k8s/c/ns/service/db',
    'k8s/c/ns/pod/db-1',
].map((id) => node(id))
const EDGES = [
    edge('k8s/c/ns/service/web', 'k8s/c/ns/pod/web-1', { protocol: 'tcp', port: 80 }),
    edge('k8s/c/ns/service/web', 'k8s/c/ns/pod/web-2', { protocol: 'tcp', port: 80 }),
    edge('k8s/c/ns/service/db', 'k8s/c/ns/pod/db-1', { protocol: 'tcp', port: 5432 }),
    edge('k8s/c/ns/pod/web-1', 'k8s/c/ns/service/db', { type: 'observed', protocol: 'tcp', port: 5432, requests: 40 }),
]

const positions = (layout) => Object.fromEntries(layout.nodes.map(({ node: n, x, y }) => [n.id, [x, y]]))

test('the layout is the same whatever order the nodes and edges arrive in', () => {
    const baseline = layoutModule.layoutGraph(NODES, EDGES)
    const reversed = layoutModule.layoutGraph([...NODES].reverse(), [...EDGES].reverse())
    assert.deepEqual(positions(reversed), positions(baseline))
    assert.deepEqual(
        reversed.edges.map(({ path }) => path),
        baseline.edges.map(({ path }) => path),
    )
    assert.deepEqual([reversed.width, reversed.height], [baseline.width, baseline.height])
})

test('nodes are layered from the source of an edge to its target', () => {
    const layout = layoutModule.layoutGraph(NODES, EDGES.slice(0, 3))
    const layer = (id) => layout.byId.get(id).layer
    assert.equal(layer('k8s/c/ns/service/web'), 0)
    assert.equal(layer('k8s/c/ns/pod/web-1'), 1)
    assert.equal(layer('k8s/c/ns/pod/db-1'), 1)
    assert.ok(layout.nodes.every(({ x }) => x % (layoutModule.NODE_WIDTH + layoutModule.COLUMN_GAP) === 0))
})

test('a cycle is broken deterministically and every node is still placed', () => {
    const cycle = [node('a'), node('b'), node('c')]
    const edges = [edge('a', 'b'), edge('b', 'c'), edge('c', 'a')]
    const layout = layoutModule.layoutGraph(cycle, edges)
    assert.equal(layout.nodes.length, 3)
    assert.equal(layout.edges.length, 3)
    assert.deepEqual(positions(layoutModule.layoutGraph([...cycle].reverse(), [...edges].reverse())), positions(layout))
    const selfLoop = layoutModule.layoutGraph([node('a')], [edge('a', 'a')])
    assert.equal(selfLoop.nodes.length, 1)
    assert.equal(selfLoop.edges.length, 1)
})

test('an edge to a missing node is counted and not drawn, and a duplicate id keeps the first node', () => {
    const layout = layoutModule.layoutGraph(
        [node('a', { name: 'first' }), node('a', { name: 'second' }), node('b')],
        [edge('a', 'b'), edge('a', 'ghost')],
    )
    assert.equal(layout.nodes.length, 2)
    assert.equal(layout.byId.get('a').node.name, 'first')
    assert.equal(layout.edges.length, 1)
    assert.equal(layout.danglingEdges, 1)
})

test('a configured and an observed edge between the same nodes are two edges, and a repeated edge is one', () => {
    const layout = layoutModule.layoutGraph(
        [node('a'), node('b')],
        [
            edge('a', 'b', { protocol: 'tcp', port: 1 }),
            edge('a', 'b', { type: 'observed', protocol: 'tcp', port: 1 }),
            edge('a', 'b', { protocol: 'tcp', port: 1 }),
        ],
    )
    assert.equal(layout.edges.length, 2)
    assert.notEqual(layoutModule.edgeKey(edge('a', 'b')), layoutModule.edgeKey(edge('a', 'b', { type: 'observed' })))
    assert.equal(layoutModule.edgeKey(edge('a', 'b', { port: null })), layoutModule.edgeKey(edge('a', 'b')))
})

test('an empty graph lays out to nothing without failing', () => {
    const layout = layoutModule.layoutGraph([], [])
    assert.deepEqual([layout.nodes.length, layout.edges.length, layout.width, layout.height], [0, 0, 0, 0])
})

test('fitting shows the whole layout centered and never enlarges it beyond its natural size', () => {
    const view = { width: 960, height: 520 }
    const small = viewport.fitViewport({ width: 200, height: 100 }, view)
    assert.equal(small.scale, 1)
    assert.equal(small.x, (960 - 200) / 2)
    const huge = viewport.fitViewport({ width: 9600, height: 5200 }, view)
    assert.ok(huge.scale < 0.2)
    assert.ok(huge.scale >= viewport.MIN_SCALE)
    assert.deepEqual(viewport.fitViewport({ width: 0, height: 0 }, view), { x: 0, y: 0, scale: 1 })
})

test('a graph that fits at a readable size starts fitted and a larger one starts readable at its top left corner', () => {
    const view = { width: 960, height: 520 }
    const small = { width: 560, height: 300 }
    assert.deepEqual(viewport.initialViewport(small, view), viewport.fitViewport(small, view))
    const strip = { width: 912, height: 7260 }
    assert.ok(viewport.fitViewport(strip, view).scale < viewport.MIN_READABLE_SCALE)
    const started = viewport.initialViewport(strip, view)
    assert.equal(started.scale, viewport.MIN_READABLE_SCALE)
    assert.equal(started.y, 24)
    assert.ok(started.x >= 24)
    const wide = viewport.initialViewport({ width: 9600, height: 5200 }, view)
    assert.deepEqual([wide.scale, wide.x, wide.y], [viewport.MIN_READABLE_SCALE, 24, 24])
    assert.deepEqual(viewport.initialViewport({ width: 0, height: 0 }, view), { x: 0, y: 0, scale: 1 })
    const focus = { x: 1472, y: 3000, width: 176, height: 44 }
    const focused = viewport.initialViewport(strip, view, focus)
    assert.equal(focused.scale, viewport.MIN_READABLE_SCALE)
    assert.equal(viewport.isVisible(focused, focus, view), true)
    assert.deepEqual(viewport.initialViewport(small, view, focus), viewport.fitViewport(small, view))
})

test('revealing a node zooms in to a readable size, keeps a larger zoom and puts the node in the middle', () => {
    const view = { width: 960, height: 520 }
    const target = { x: 1000, y: 4000, width: 176, height: 44 }
    const far = viewport.revealViewport({ x: 0, y: 0, scale: viewport.MIN_SCALE }, target, view)
    assert.equal(far.scale, viewport.MIN_READABLE_SCALE)
    assert.equal(viewport.isVisible(far, target, view), true)
    assert.equal(far.x + (target.x + target.width / 2) * far.scale, view.width / 2)
    const close = viewport.revealViewport({ x: 0, y: 0, scale: 1.5 }, target, view)
    assert.equal(close.scale, 1.5)
    assert.equal(viewport.isVisible(close, target, view), true)
})

test('zooming keeps the point under the pointer fixed and stays within the scale limits', () => {
    const start = { x: 10, y: 20, scale: 1 }
    const focus = { x: 300, y: 200 }
    const zoomed = viewport.zoomAt(start, viewport.ZOOM_STEP, focus)
    const layoutPoint = { x: (focus.x - start.x) / start.scale, y: (focus.y - start.y) / start.scale }
    assert.ok(Math.abs(layoutPoint.x * zoomed.scale + zoomed.x - focus.x) < 1e-9)
    assert.ok(Math.abs(layoutPoint.y * zoomed.scale + zoomed.y - focus.y) < 1e-9)
    assert.equal(viewport.zoomAt({ x: 0, y: 0, scale: viewport.MAX_SCALE }, 10, focus).scale, viewport.MAX_SCALE)
    assert.equal(viewport.zoomAt({ x: 0, y: 0, scale: viewport.MIN_SCALE }, 0.01, focus).scale, viewport.MIN_SCALE)
})

test('panning moves the viewport without changing the scale', () => {
    assert.deepEqual(viewport.panBy({ x: 5, y: 5, scale: 2 }, viewport.PAN_STEP, -viewport.PAN_STEP), {
        x: 85,
        y: -75,
        scale: 2,
    })
})

test('centering puts a rectangle in the middle and visibility follows the viewport', () => {
    const view = { width: 960, height: 520 }
    const target = { x: 1000, y: 400, width: 176, height: 44 }
    const centered = viewport.centerOn({ x: 0, y: 0, scale: 1 }, target, view)
    assert.equal(centered.x + (target.x + target.width / 2) * centered.scale, view.width / 2)
    assert.equal(viewport.isVisible(centered, target, view), true)
    assert.equal(viewport.isVisible({ x: 0, y: 0, scale: 1 }, target, view), false)
})

const layout = layoutModule.layoutGraph(NODES, EDGES.slice(0, 3))

test('an arrow key moves to the nearest node in that direction and stops at the edge of the graph', () => {
    const web = 'k8s/c/ns/service/web'
    const right = navigation.neighborInDirection(layout, web, 'right')
    assert.ok(right && right.includes('/pod/web'))
    assert.equal(layout.byId.get(navigation.neighborInDirection(layout, right, 'left')).layer, 0)
    assert.equal(navigation.neighborInDirection(layout, web, 'left'), undefined)
    assert.equal(navigation.neighborInDirection(layout, 'ghost', 'right'), undefined)
})

test('vertical arrows move inside a column and the first node follows reading order', () => {
    const lowerColumn = layout.nodes.filter((entry) => entry.layer === 1).sort((a, b) => a.y - b.y)
    const down = navigation.neighborInDirection(layout, lowerColumn[0].node.id, 'down')
    assert.equal(down, lowerColumn[1].node.id)
    assert.equal(navigation.neighborInDirection(layout, lowerColumn[lowerColumn.length - 1].node.id, 'down'), undefined)
    assert.equal(navigation.firstNodeId(layout), layout.nodes[0].node.id)
    assert.equal(navigation.firstNodeId(layoutModule.layoutGraph([], [])), undefined)
    assert.deepEqual(navigation.ARROW_DIRECTIONS, {
        ArrowLeft: 'left',
        ArrowRight: 'right',
        ArrowUp: 'up',
        ArrowDown: 'down',
    })
})

test('the state decides what is said and only an ok and fresh map is current', () => {
    assert.deepEqual(Object.keys(model.MAP_STATE_VIEWS).sort(), [
        'denied',
        'none',
        'ok',
        'stale',
        'unknown',
        'unsupported',
    ])
    const map = (state, freshness = null) => ({
        state,
        freshness,
        partial: false,
        engines: [],
        graph: null,
        snapshotId: null,
    })
    assert.equal(model.isCurrentMap(map('ok')), true)
    assert.equal(model.isCurrentMap(map('ok', { stale: true })), false)
    assert.equal(model.isCurrentMap(map('stale')), false)
    assert.equal(model.isCurrentMap(map('denied')), false)
})

test('an engine that is not readable is named and never counted as an empty map', () => {
    const engines = [
        { engine: 'kubernetes', cluster: 'prod', status: 'ok' },
        { engine: 'docker', status: 'denied' },
        { engine: 'podman' },
    ]
    assert.deepEqual(
        model.engineViews(engines).map(({ label, tone }) => [label, tone]),
        [
            ['kubernetes prod', 'ok'],
            ['docker', 'danger'],
            ['podman', 'muted'],
        ],
    )
    assert.deepEqual(
        model.unreadableEngines(engines).map(({ label }) => label),
        ['docker', 'podman'],
    )
})

test('a node is titled by its name or the last segment of its stable id', () => {
    assert.equal(model.nodeTitle(node('a/b/c', { name: 'api' })), 'api')
    assert.equal(model.nodeTitle(node('docker/local/_/container/redis')), 'redis')
    assert.equal(model.nodeSubtitle(node('x', { kind: 'pod', namespace: 'prod' })), 'pod · prod')
    assert.equal(model.nodeSubtitle(node('x', { kind: 'container', engine: 'docker' })), 'container · docker')
})

test('the counts separate configured and observed edges and traffic exists only where it was measured', () => {
    assert.deepEqual(model.countGraph(NODES, EDGES), { nodes: 5, edges: 4, configured: 3, observed: 1 })
    assert.equal(model.hasMeasuredTraffic(EDGES[0]), false)
    assert.equal(model.hasMeasuredTraffic(EDGES[3]), true)
    assert.equal(model.hasMeasuredTraffic(edge('a', 'b', { requests: 0 })), true)
    assert.deepEqual(model.trafficParts(edge('a', 'b', { requests: 0, bytes: 5 })), [
        { unit: 'requests', value: 0 },
        { unit: 'bytes', value: 5 },
    ])
    assert.deepEqual(model.trafficParts(EDGES[0]), [])
})

test('the connections and the emphasis of a selected node cover its edges and neighbors only', () => {
    const full = layoutModule.layoutGraph(NODES, EDGES)
    const { incoming, outgoing } = model.connectionsOf(full, 'k8s/c/ns/service/db')
    assert.equal(incoming.length, 1)
    assert.equal(outgoing.length, 1)
    const emphasis = model.emphasisOf(full, 'k8s/c/ns/service/db')
    assert.deepEqual([...emphasis.nodes].sort(), ['k8s/c/ns/pod/db-1', 'k8s/c/ns/pod/web-1', 'k8s/c/ns/service/db'])
    assert.equal(emphasis.edges.size, 2)
    assert.equal(model.emphasisOf(full, undefined).nodes.size, 0)
})

const comparison = {
    base: {
        id: '1',
        collectedAt: null,
        receivedAt: '2026-12-13T00:00:00.000Z',
        nodeCount: 3,
        edgeCount: 2,
        partial: false,
    },
    current: {
        id: '2',
        collectedAt: null,
        receivedAt: '2026-12-14T00:00:00.000Z',
        nodeCount: 4,
        edgeCount: 3,
        partial: false,
    },
    skippedEngines: ['docker'],
    nodes: {
        added: [node('k8s/c/ns/pod/web-2')],
        removed: [node('k8s/c/ns/pod/old')],
        changed: [{ id: 'k8s/c/ns/service/web', name: null, instancesChanged: true, attributesChanged: false }],
    },
    edges: {
        added: [
            { from: 'k8s/c/ns/service/web', to: 'k8s/c/ns/pod/web-2', type: 'configured', protocol: 'tcp', port: 80 },
        ],
        removed: [
            { from: 'k8s/c/ns/service/web', to: 'k8s/c/ns/pod/old', type: 'configured', protocol: null, port: null },
        ],
    },
}

test('a comparison marks what was added or changed and lists what is gone beside the graph', () => {
    const overlay = model.buildOverlay(comparison)
    assert.deepEqual([...overlay.addedNodes], ['k8s/c/ns/pod/web-2'])
    assert.deepEqual([...overlay.changedNodes], ['k8s/c/ns/service/web'])
    assert.ok(overlay.addedEdges.has(layoutModule.edgeKey(comparison.edges.added[0])))
    assert.equal(overlay.removedNodes.length, 1)
    assert.equal(overlay.removedEdges.length, 1)
    assert.deepEqual(overlay.skippedEngines, ['docker'])
    assert.equal(model.hasDifferences(overlay), true)
    assert.equal(model.hasDifferences(model.EMPTY_OVERLAY), false)
    assert.equal(model.hasDifferences({ ...model.EMPTY_OVERLAY, skippedEngines: ['docker'] }), false)
})

test('an edge is described with its ends, type, protocol and port', () => {
    assert.equal(model.describeEdge(EDGES[0]), 'k8s/c/ns/service/web → k8s/c/ns/pod/web-1 (configured, tcp/80)')
    assert.equal(model.describeEdge(edge('a', 'b', { protocol: null, port: null })), 'a → b (configured)')
})

test('long labels are shortened with an ellipsis and short ones stay', () => {
    assert.equal(model.truncateLabel('short', 10), 'short')
    assert.equal(model.truncateLabel('a-very-long-service-name', 10), 'a-very-lo…')
    assert.equal(model.truncateLabel('abcdef', 1), 'a…')
})

test('a graph without nodes is a real empty map only when the delivery is current and every engine was readable', () => {
    const map = (overrides) => ({
        state: 'ok',
        freshness: null,
        partial: false,
        engines: [{ engine: 'docker', status: 'ok' }],
        graph: { nodes: [], edges: [], trafficWindow: null },
        snapshotId: null,
        ...overrides,
    })
    assert.equal(model.describeEmptyMap(map({})).title, 'The map is empty')
    const missed = model.describeEmptyMap(map({ engines: [{ engine: 'kubernetes', status: 'denied' }] }))
    assert.equal(missed.title, 'No nodes from the sources that could be read')
    assert.match(missed.detail, /does not prove/)
    assert.equal(model.describeEmptyMap(map({ partial: true })).title, 'No nodes from the sources that could be read')
    assert.equal(model.describeEmptyMap(map({ state: 'stale' })).title, 'The last known map is empty')
    assert.equal(model.describeEmptyMap(map({ freshness: { stale: true } })).title, 'The last known map is empty')
})

const live = (payload, overrides = {}) => ({
    name: 'serviceMap',
    freshness: 'current',
    partial: false,
    payload,
    ...overrides,
})

test('the live section converts to the server shape and the state follows its freshness', () => {
    const payload = { engines: [{ engine: 'docker', status: 'ok' }], nodes: NODES, edges: EDGES.slice(0, 3) }
    const map = sections.readServiceMapSection(live(payload))
    assert.equal(map.state, 'ok')
    assert.equal(map.partial, false)
    assert.equal(map.graph.nodes.length, 5)
    assert.equal(sections.readServiceMapSection(live(payload, { freshness: 'stale' })).state, 'stale')
})

test('a section without nodes, or without data, reads as no map instead of an empty one', () => {
    assert.equal(sections.readServiceMapSection(live({ engines: [] })), undefined)
    assert.equal(sections.readServiceMapSection(live(undefined, { freshness: 'denied' })), undefined)
    assert.equal(sections.readServiceMapSection(undefined), undefined)
})

test('an unreadable engine or a malformed entry marks the graph partial and keeps the rest', () => {
    const denied = sections.readServiceMapSection(
        live({ engines: [{ engine: 'kubernetes', status: 'denied' }], nodes: [], edges: [] }),
    )
    assert.equal(denied.partial, true)
    assert.equal(denied.graph.nodes.length, 0)
    const malformed = sections.readServiceMapSection(
        live({ nodes: [node('a'), { id: 5 }], edges: [edge('a', 'a'), { from: 1 }] }),
    )
    assert.equal(malformed.partial, true)
    assert.equal(malformed.graph.nodes.length, 1)
    assert.equal(malformed.graph.edges.length, 1)
})

const observed = (overrides = {}) => edge('a', 'b', { type: 'observed', protocol: 'tcp', port: 443, ...overrides })

test('the traffic of the live section arrives in the graph with the access of the agent and the connections of an edge', () => {
    const edges = [observed({ connections: 7 }), observed({ port: 80 }), { from: 1 }]
    const map = sections.readServiceMapSection(
        live({ nodes: [node('a'), node('b')], edges, trafficAccess: 'available', traffic: summary() }),
    )
    assert.equal(map.graph.trafficAccess, 'available')
    assert.deepEqual(map.graph.traffic, summary())
    assert.equal(map.graph.edges[0].connections, 7)
    assert.equal(map.graph.edges[1].connections, undefined)
    const silent = sections.readServiceMapSection(live({ nodes: [node('a')] }))
    assert.equal(silent.graph.trafficAccess, null)
    assert.equal(silent.graph.traffic, null)
})

test('an access value the viewer does not know reads as unknown and a malformed summary is dropped', () => {
    const map = sections.readServiceMapSection(live({ nodes: [], trafficAccess: 'whatever', traffic: { method: 5 } }))
    assert.equal(map.graph.trafficAccess, 'unknown')
    assert.equal(map.graph.traffic, null)
})

test('the traffic reading follows the graph and is stale with it', () => {
    const current = sections.readServiceMapSection(live({ nodes: [node('a')], trafficAccess: 'available' }))
    assert.deepEqual(traffic.readTraffic(current), { access: 'available', summary: null, stale: false })
    const stale = sections.readServiceMapSection(
        live({ nodes: [node('a')], trafficAccess: 'available' }, { freshness: 'stale' }),
    )
    assert.equal(traffic.readTraffic(stale).stale, true)
    assert.equal(traffic.readTraffic({ ...current, graph: null }), undefined)
})

const summary = (overrides = {}) => ({
    method: 'procNetTcp',
    attribution: 'supported',
    workloads: 3,
    unobserved: 1,
    connections: 10,
    attributed: 4,
    inbound: 3,
    internal: 1,
    unattributed: 1,
    ambiguous: 1,
    truncated: false,
    ...overrides,
})
const reading = (overrides) => ({
    access: 'available',
    summary: summary(),
    connections: new Map(),
    stale: false,
    ...overrides,
})

test('the outcomes of a summary add up to the connections that were read', () => {
    const outcomes = traffic.trafficOutcomes(summary())
    const [read, ...rest] = outcomes
    assert.equal(read.label, 'Connections read')
    const ended = rest
        .filter(({ label }) => label !== 'Workloads not readable')
        .reduce((sum, { value }) => sum + value, 0)
    assert.equal(ended, read.value)
    assert.deepEqual(outcomes.at(-1), { label: 'Workloads not readable', value: 1 })
})

test('every access state of the traffic has its own tone and an unreadable source is never an empty window', () => {
    const note = (traffic_, flag = 'on') =>
        traffic.describeTraffic({ traffic: traffic_, flag, hasObserved: false, hasEdges: true })
    assert.equal(note(reading()).title, 'Observed edges are a sample')
    assert.equal(note(reading({ summary: summary({ truncated: true }) })).tone, 'warn')
    assert.equal(
        note(reading({ summary: summary({ attribution: 'unsupported' }) })).title,
        'Connections cannot be attributed to workloads here',
    )
    assert.equal(
        note(reading({ summary: summary({ connections: 0 }) })).title,
        'No established connection at the time of the read',
    )
    assert.equal(note(reading({ access: 'denied', summary: null })).tone, 'danger')
    assert.equal(note(reading({ access: 'unavailable', summary: null })).tone, 'warn')
    assert.equal(note(reading({ access: 'unknown', summary: null })).tone, 'warn')
    assert.equal(note(reading({ summary: null })), undefined)
    assert.match(note(reading({ stale: true })).detail, /stale/)
})

test('a map without observed traffic names the switch only when the policy says it is off', () => {
    const note = (flag, hasEdges = true, traffic_ = reading({ access: 'unsupported', summary: null })) =>
        traffic.describeTraffic({ traffic: traffic_, flag, hasObserved: false, hasEdges })
    assert.match(note('off').detail, /allow_traffic_summary = true/)
    assert.equal(note('on').title, 'No connection source on this platform')
    assert.equal(note('unreported').title, 'Configured connections only')
    assert.equal(note('unreported', false), undefined)
    assert.equal(note('unreported', true, undefined).title, 'Configured connections only')
    assert.equal(note('on', true, reading({ access: null, summary: null })).title, 'Configured connections only')
    assert.equal(note('off', true, reading({ access: null, summary: null })).title, 'Observed edges are switched off')
})

test('the count of an edge reads as one connection or many', () => {
    assert.equal(traffic.connectionsLabel(1), '1 connection sampled')
    assert.equal(traffic.connectionsLabel(0), '0 connections sampled')
    assert.equal(traffic.connectionsLabel(12), '12 connections sampled')
})

test('an external node reads as the class of the endpoints it stands for and never as an address', () => {
    const external = node('external/_/_/endpoint/linkLocal', { kind: 'external' })
    assert.equal(model.nodeTitle(external), 'External linkLocal')
    assert.equal(model.nodeTitle({ ...external, name: 'public' }), 'External public')
    assert.equal(model.nodeTitle(node('docker/local/_/container/web', { kind: 'container' })), 'web')
})

const placedNodes = (nodes) => layoutModule.layoutGraph(nodes, []).nodes
const FLEET = [
    node('docker/local/_/container/web-1', { kind: 'container', name: 'web-1', engine: 'docker' }),
    node('docker/local/_/container/web-2', { kind: 'container', name: 'web-2', engine: 'docker' }),
    node('docker/local/_/container/db', { kind: 'container', name: 'database', engine: 'docker' }),
    node('k8s/prod/shop/service/web', { kind: 'service', name: 'web', namespace: 'shop' }),
    node('k8s/prod/shop/pod/api-7d9', { kind: 'pod', name: 'api-7d9', namespace: 'shop' }),
]

test('finding nodes needs every word, reads name, kind, namespace and id, and ranks a name that starts with the first word before the others', () => {
    const nodes = placedNodes(FLEET)
    const ids = (query, limit = 10) => model.findNodes(nodes, query, limit).matches.map(({ node: found }) => found.id)
    assert.deepEqual(ids('web'), [
        'k8s/prod/shop/service/web',
        'docker/local/_/container/web-1',
        'docker/local/_/container/web-2',
    ])
    assert.deepEqual(ids('shop'), ['k8s/prod/shop/pod/api-7d9', 'k8s/prod/shop/service/web'])
    assert.deepEqual(ids('shop pod'), ['k8s/prod/shop/pod/api-7d9'])
    assert.deepEqual(ids('  WEB  docker '), ['docker/local/_/container/web-1', 'docker/local/_/container/web-2'])
    assert.deepEqual(ids('base'), ['docker/local/_/container/db'])
    assert.deepEqual(ids('nothing like this'), [])
    assert.deepEqual(model.findNodes(nodes, '   ', 10), { matches: [], total: 0 })
})

test('a search that matches more nodes than the limit still counts every match', () => {
    const nodes = placedNodes(FLEET)
    const found = model.findNodes(nodes, 'web', 2)
    assert.equal(found.matches.length, 2)
    assert.equal(found.total, 3)
})

test('the busiest node is the one with the most edges and a tie goes to the first in the layout', () => {
    assert.equal(model.busiestNode(layoutModule.layoutGraph([], [])), undefined)
    const hub = layoutModule.layoutGraph(
        ['a', 'b', 'c', 'd'].map((id) => node(id)),
        [edge('a', 'b'), edge('c', 'b'), edge('d', 'b')],
    )
    assert.equal(model.busiestNode(hub).node.id, 'b')
    const tied = layoutModule.layoutGraph(NODES, EDGES)
    assert.equal(model.busiestNode(tied).node.id, 'k8s/c/ns/service/web')
    const isolated = layoutModule.layoutGraph(NODES, [])
    assert.equal(model.busiestNode(isolated).node.id, isolated.nodes[0].node.id)
})

test('the placeholder namespace of the agent is never shown and the engine takes its place', () => {
    assert.equal(model.namespaceOf({ namespace: '_' }), undefined)
    assert.equal(model.namespaceOf({}), undefined)
    assert.equal(model.namespaceOf({ namespace: 'shop' }), 'shop')
    assert.equal(
        model.nodeSubtitle(node('docker/local/_/network/web', { kind: 'network', namespace: '_', engine: 'docker' })),
        'network · docker',
    )
    assert.equal(
        model.nodeSubtitle(node('k8s/c/shop/pod/web', { kind: 'pod', namespace: 'shop', engine: 'kubernetes' })),
        'pod · shop',
    )
    const map = sections.readServiceMapSection(
        live({
            nodes: [
                node('docker/local/_/network/web', { namespace: '_', engine: 'docker' }),
                node('k8s/c/shop/pod/web', { namespace: 'shop' }),
                node('plain'),
            ],
        }),
    )
    assert.deepEqual(
        map.graph.nodes.map((entry) => entry.namespace),
        [undefined, 'shop', undefined],
    )
    assert.equal('namespace' in map.graph.nodes[2], false)
})

test('a graph of many nodes starts in the measured view at the top of the layout, with its first nodes readable', () => {
    const pods = Array.from({ length: 122 }, (_, index) => node(`pod-${index}`))
    const layout = layoutModule.layoutGraph(
        [node('gateway'), ...pods],
        pods.map((pod) => edge('gateway', pod.id)),
    )
    assert.ok(layout.height > 4000)
    const content = { width: layout.width, height: layout.height }
    const top = [...layout.nodes].sort((a, b) => a.y - b.y || a.x - b.x)[0]
    const box = { x: top.x, y: top.y, width: layoutModule.NODE_WIDTH, height: layoutModule.NODE_HEIGHT }
    for (const view of [
        { width: 960, height: 520 },
        { width: 1480, height: 802 },
    ]) {
        const started = viewport.initialViewport(content, view)
        assert.equal(started.scale, viewport.MIN_READABLE_SCALE)
        assert.equal(started.y, 24)
        assert.equal(viewport.isVisible(started, box, view), true)
    }
})
