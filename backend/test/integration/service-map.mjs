import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { NotFoundException } from '@nestjs/common'
import {
    NodeServiceMapSchema,
    SERVICE_MAP_MAX_SNAPSHOTS,
    ServiceMapComparisonSchema,
    ServiceMapSnapshotListSchema,
} from '@fullstack-starter/shared'
import { ServiceMapReadService } from '../../dist/monitor/service-map/service-map-read.service.js'
import { ServiceMapSink } from '../../dist/monitor/service-map/service-map-sink.js'
import { ServiceMapStore } from '../../dist/monitor/service-map/service-map-store.js'
import {
    DAY,
    HOUR,
    MINUTE,
    assertNoSinkFailures,
    capabilitiesSection,
    count,
    createNode,
    createRegistry,
    createUser,
    ingest,
    openDatabase,
} from './events-harness.mjs'

const { pool, warnings } = await openDatabase()
const suffix = randomUUID().slice(0, 8)
const owner = 'map_owner_' + suffix
const stranger = 'map_stranger_' + suffix
const reader = new ServiceMapReadService({ pool })
const registry = createRegistry(new ServiceMapSink(new ServiceMapStore()))
const T0 = Date.now()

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
const map = (fields, at) => ({ status: 'ok', collectedAt: new Date(at).toISOString(), ...fields })
const deliver = (node, fields, at = T0) => ingest(pool, registry, node, { serviceMap: map(fields, at) }, new Date(at))
const snapshotCount = (node) =>
    count(pool, 'SELECT count(*) FROM monitor_service_map_snapshot WHERE node_id=$1', [node])
const latest = async (node, now) => NodeServiceMapSchema.parse(await reader.nodeMap(owner, node, now))

try {
    await createUser(pool, owner)
    await createUser(pool, stranger)
    const node = await createNode(pool, owner, 'edge-1')

    const missing = await latest(node)
    assert.deepEqual([missing.state, missing.graph, missing.freshness, missing.snapshotId], ['none', null, null, null])
    console.log('PASS a node without a delivery has the state none and no graph')

    const shop = {
        nodes: [service('web'), service('api'), service('db')],
        edges: [edge('web', 'api'), edge('api', 'db')],
    }
    await deliver(node, shop, T0)
    let current = await latest(node, new Date(T0 + 1000))
    assert.equal(current.state, 'ok')
    assert.equal(current.graph.nodes.length, 3)
    assert.equal(current.freshness.stale, false)
    assert.equal(await snapshotCount(node), 1)
    assert.equal((await reader.snapshots(owner, node)).snapshots[0].id, current.snapshotId)
    await deliver(node, shop, T0 + MINUTE)
    await deliver(node, { nodes: [...shop.nodes].reverse(), edges: [...shop.edges].reverse() }, T0 + 2 * MINUTE)
    assert.equal(await snapshotCount(node), 1)
    console.log('PASS the first delivery is the baseline and a repeated or reordered delivery adds no snapshot')

    await deliver(
        node,
        { ...shop, nodes: [service('web'), service('api', { instances: ['api-2'] }), service('db')] },
        T0 + 3 * MINUTE,
    )
    current = await latest(node, new Date(T0 + 3 * MINUTE))
    assert.equal(await snapshotCount(node), 1, 'a restarted pod is not a topology change')
    assert.deepEqual(current.graph.nodes.find((entry) => entry.name === 'api').instances, ['api-2'])
    const afterRestart = ServiceMapComparisonSchema.parse(
        await reader.compare(owner, node, { base: current.snapshotId }),
    )
    assert.deepEqual([afterRestart.nodes.added, afterRestart.nodes.removed], [[], []])
    assert.deepEqual(afterRestart.nodes.changed, [
        { id: 'docker/-/shop/api', name: 'api', instancesChanged: true, attributesChanged: false },
    ])
    console.log('PASS a restarted pod keeps its logical node and only changes its instances')

    const overlap = await createNode(pool, owner, 'edge-overlap')
    await deliver(
        overlap,
        {
            nodes: [
                service('billing', { addresses: [{ network: 'tenant-a', address: '10.0.0.5' }] }),
                service('reports', { addresses: [{ network: 'tenant-b', address: '10.0.0.5' }] }),
            ],
            edges: [],
        },
        T0,
    )
    const overlapping = (await latest(overlap)).graph.nodes
    assert.equal(overlapping.length, 2)
    assert.deepEqual(
        overlapping.map((entry) => entry.addresses),
        [[{ network: 'tenant-a', address: '10.0.0.5' }], [{ network: 'tenant-b', address: '10.0.0.5' }]],
    )
    console.log('PASS the same address in two networks stays two separate nodes')

    const quiet = await createNode(pool, owner, 'edge-quiet')
    await deliver(
        quiet,
        {
            nodes: [service('web'), service('api')],
            edges: [edge('web', 'api', { type: 'observed', protocol: 'http', port: 8080 })],
            trafficWindow: { from: new Date(T0 - MINUTE).toISOString(), to: new Date(T0).toISOString() },
        },
        T0,
    )
    const silent = (await latest(quiet)).graph
    assert.deepEqual(Object.keys(silent.edges[0]).sort(), ['from', 'port', 'protocol', 'to', 'type'])
    assert.ok(silent.trafficWindow)
    assert.equal(JSON.stringify(silent).includes('requests'), false)
    await deliver(
        quiet,
        {
            nodes: [service('web'), service('api')],
            edges: [edge('web', 'api', { type: 'observed', protocol: 'http', port: 8080, requests: 120, errors: 3 })],
        },
        T0 + MINUTE,
    )
    assert.equal(await snapshotCount(quiet), 1, 'traffic is not a topology change')
    const busy = (await latest(quiet)).graph
    assert.deepEqual([busy.edges[0].requests, busy.edges[0].errors, busy.edges[0].bytes], [120, 3, undefined])
    const stored = (await pool.query('SELECT graph FROM monitor_service_map_snapshot WHERE node_id=$1', [quiet]))
        .rows[0].graph
    assert.equal(JSON.stringify(stored).includes('requests'), false, 'an earlier topology carries no traffic counts')
    console.log('PASS an empty traffic window shows no invented traffic and counts never reach the history')

    await deliver(node, { status: 'denied' }, T0 + 4 * MINUTE)
    await ingest(
        pool,
        registry,
        node,
        { serviceMap: { status: 'denied', nodes: [], edges: [] } },
        new Date(T0 + 5 * MINUTE),
    )
    await ingest(
        pool,
        registry,
        node,
        { serviceMap: { status: 'stale', nodes: [service('rogue')], edges: [] } },
        new Date(T0 + 6 * MINUTE),
    )
    const denied = await latest(node, new Date(T0 + 6 * MINUTE))
    assert.equal(denied.state, 'stale')
    assert.deepEqual(
        denied.graph.nodes.map((entry) => entry.name),
        ['api', 'db', 'web'],
    )
    await ingest(pool, registry, node, { serviceMap: { status: 'denied' } }, new Date(T0 + 7 * MINUTE))
    const deniedAgain = await latest(node, new Date(T0 + 7 * MINUTE))
    assert.equal(deniedAgain.state, 'denied')
    assert.equal(deniedAgain.graph.nodes.length, 3, 'a denied delivery never empties the map')
    assert.equal(await snapshotCount(node), 1)
    console.log('PASS a denied or stale delivery keeps the last graph and only changes the access state')

    const refused = await createNode(pool, owner, 'edge-refused')
    await ingest(pool, registry, refused, { serviceMap: { status: 'denied' } }, new Date(T0))
    const never = await latest(refused)
    assert.deepEqual([never.state, never.graph, never.snapshotId], ['denied', null, null])
    assert.equal(await snapshotCount(refused), 0)
    console.log('PASS a node whose first delivery is denied has no graph at all')

    await deliver(node, shop, T0 + 8 * MINUTE)
    assert.equal((await latest(node, new Date(T0 + 8 * MINUTE))).state, 'ok')
    const aged = await latest(node, new Date(T0 + 8 * MINUTE + 2 * HOUR))
    assert.equal(aged.state, 'stale')
    assert.equal(aged.freshness.stale, true)
    assert.equal(aged.graph.nodes.length, 3)
    console.log('PASS an old delivery is reported stale with its last graph')

    const grown = { nodes: [...shop.nodes, service('cache')], edges: [...shop.edges, edge('api', 'cache')] }
    await deliver(node, grown, T0 + 9 * MINUTE)
    assert.equal(await snapshotCount(node), 2)
    const added = ServiceMapComparisonSchema.parse(await reader.compare(owner, node, {}))
    assert.deepEqual(
        added.nodes.added.map((entry) => entry.name),
        ['cache'],
    )
    assert.deepEqual(
        added.edges.added.map((entry) => [entry.from, entry.to]),
        [['docker/-/shop/api', 'docker/-/shop/cache']],
    )
    assert.deepEqual([added.nodes.removed, added.edges.removed], [[], []])
    assert.deepEqual([added.base.nodeCount, added.current.nodeCount], [3, 4])
    await deliver(node, shop, T0 + 10 * MINUTE)
    assert.equal(await snapshotCount(node), 3)
    const removed = ServiceMapComparisonSchema.parse(await reader.compare(owner, node, {}))
    assert.deepEqual(
        removed.nodes.removed.map((entry) => entry.name),
        ['cache'],
    )
    const wide = ServiceMapComparisonSchema.parse(
        await reader.compare(owner, node, { base: (await reader.snapshots(owner, node)).snapshots[2].id }),
    )
    assert.deepEqual([wide.nodes.added, wide.nodes.removed, wide.edges.added, wide.edges.removed], [[], [], [], []])
    console.log('PASS a topology change adds a snapshot and the comparison lists added and removed parts')

    const mixed = await createNode(pool, owner, 'edge-mixed')
    const engines = (kubernetes) => [
        { engine: 'docker', status: 'ok' },
        { engine: 'kubernetes', cluster: 'prod', status: kubernetes },
    ]
    const queueId = 'kubernetes/prod/shop/queue'
    const queue = service('queue', { id: queueId, engine: 'kubernetes', cluster: 'prod' })
    const toQueue = { from: 'docker/-/shop/web', to: queueId, type: 'configured' }
    await deliver(mixed, { engines: engines('ok'), nodes: [service('web'), queue], edges: [toQueue] }, T0)
    await deliver(mixed, { engines: engines('denied'), nodes: [service('web')], edges: [] }, T0 + MINUTE)
    const half = await latest(mixed, new Date(T0 + MINUTE))
    assert.equal(half.state, 'ok')
    assert.equal(half.partial, true)
    assert.deepEqual(
        half.graph.nodes.map((entry) => entry.name),
        ['web', 'queue'],
    )
    assert.equal(half.engines.find((entry) => entry.engine === 'kubernetes').status, 'denied')
    assert.equal(await snapshotCount(mixed), 2, 'the lost web to queue edge was not reported again')
    await deliver(
        mixed,
        { engines: engines('denied'), nodes: [service('web'), service('extra')], edges: [] },
        T0 + 2 * MINUTE,
    )
    const skipped = ServiceMapComparisonSchema.parse(
        await reader.compare(owner, mixed, { base: (await reader.snapshots(owner, mixed)).snapshots[2].id }),
    )
    assert.deepEqual(skipped.skippedEngines, ['kubernetes/prod'])
    assert.deepEqual([skipped.nodes.removed, skipped.edges.removed], [[], []])
    assert.deepEqual(
        skipped.nodes.added.map((entry) => entry.name),
        ['extra'],
    )
    console.log('PASS an engine without access keeps its services and is skipped by the comparison')

    const sampled = await createNode(pool, owner, 'edge-sampled')
    const publicId = 'external/_/_/endpoint/public'
    const external = {
        id: publicId,
        kind: 'external',
        name: 'public',
        engine: 'external',
        cluster: '_',
        namespace: '_',
    }
    const flow = (to, port, connections) => ({
        from: 'docker/-/shop/web',
        to,
        type: 'observed',
        protocol: 'tcp',
        port,
        connections,
    })
    const summary = {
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
    const window = { from: new Date(T0 - MINUTE).toISOString(), to: new Date(T0).toISOString() }
    const structure = { nodes: [service('web'), service('api')], edges: [edge('web', 'api', { relation: 'serves' })] }
    await deliver(
        sampled,
        {
            nodes: [...structure.nodes, external],
            edges: [...structure.edges, flow('docker/-/shop/api', 8080, 3), flow(publicId, 443, 1)],
            trafficAccess: 'available',
            trafficWindow: window,
            traffic: summary,
        },
        T0,
    )
    const firstSample = (await latest(sampled, new Date(T0 + 1000))).graph
    assert.deepEqual(
        firstSample.edges.map((entry) => [entry.type, entry.port ?? null, entry.connections ?? null]),
        [
            ['configured', null, null],
            ['observed', 8080, 3],
            ['observed', 443, 1],
        ],
    )
    assert.equal(firstSample.nodes.length, 3, 'the latest map keeps the external node of its observed edge')
    assert.deepEqual(
        [firstSample.trafficAccess, firstSample.trafficWindow, firstSample.traffic],
        ['available', window, summary],
    )
    const [baseline] = (await reader.snapshots(owner, sampled)).snapshots
    assert.deepEqual([baseline.nodeCount, baseline.edgeCount], [2, 1], 'an earlier topology counts configured parts')
    const baselineGraph = (
        await pool.query('SELECT graph FROM monitor_service_map_snapshot WHERE node_id=$1', [sampled])
    ).rows[0].graph
    assert.equal(/observed|external|connections/.test(JSON.stringify(baselineGraph)), false)
    await deliver(
        sampled,
        { ...structure, edges: [...structure.edges, flow('docker/-/shop/api', 8080, 9)], trafficAccess: 'available' },
        T0 + MINUTE,
    )
    const secondSample = (await latest(sampled, new Date(T0 + MINUTE))).graph
    assert.equal(await snapshotCount(sampled), 1, 'other observed edges are not a topology change')
    assert.deepEqual(
        [secondSample.nodes.length, secondSample.edges.length, secondSample.traffic, secondSample.trafficWindow],
        [2, 2, null, null],
    )
    assert.equal(secondSample.edges.find((entry) => entry.type === 'observed').connections, 9)
    await deliver(
        sampled,
        {
            nodes: [...structure.nodes, service('cache')],
            edges: [...structure.edges, edge('api', 'cache'), flow('docker/-/shop/cache', 6379, 2)],
            trafficAccess: 'available',
        },
        T0 + 2 * MINUTE,
    )
    assert.equal(await snapshotCount(sampled), 2)
    const sampledChange = ServiceMapComparisonSchema.parse(await reader.compare(owner, sampled, {}))
    assert.deepEqual(
        sampledChange.edges.added.map((entry) => [entry.type, entry.to]),
        [['configured', 'docker/-/shop/cache']],
    )
    assert.deepEqual([sampledChange.base.edgeCount, sampledChange.current.edgeCount], [1, 2])
    assert.deepEqual([sampledChange.base.nodeCount, sampledChange.current.nodeCount], [2, 3])
    console.log('PASS observed edges are measurements: stored in the latest map, never in a topology or a comparison')

    await deliver(sampled, { ...structure, trafficAccess: 'denied' }, T0 + 3 * MINUTE)
    const withheld = (await latest(sampled, new Date(T0 + 3 * MINUTE))).graph
    assert.deepEqual(
        [withheld.edges.map((entry) => entry.type), withheld.trafficAccess, withheld.traffic, withheld.trafficWindow],
        [['configured'], 'denied', null, null],
    )
    await deliver(sampled, { status: 'denied' }, T0 + 4 * MINUTE)
    const kept = await latest(sampled, new Date(T0 + 4 * MINUTE))
    assert.equal(kept.state, 'denied')
    assert.equal(kept.graph.trafficAccess, 'denied', 'a denied delivery leaves the traffic fields of the stored graph')
    await pool.query("UPDATE monitor_service_map SET graph = graph - 'trafficAccess' - 'traffic' WHERE node_id=$1", [
        sampled,
    ])
    const legacy = (await latest(sampled, new Date(T0 + 4 * MINUTE))).graph
    assert.deepEqual([legacy.trafficAccess, legacy.traffic], [null, null])
    assert.equal(legacy.nodes.length, 2, 'a graph stored before the traffic fields stays readable')
    console.log('PASS a withheld traffic reading says why there are no observed edges and old graphs stay readable')

    const optional = await createNode(pool, owner, 'edge-optional-traffic')
    const trafficPolicy = (granted, minutes) =>
        ingest(
            pool,
            registry,
            optional,
            capabilitiesSection({ trafficSummary: granted }, new Date(T0 + minutes * MINUTE)),
            new Date(T0 + minutes * MINUTE),
        )
    const sampledFields = {
        nodes: [...structure.nodes, external],
        edges: [...structure.edges, flow('docker/-/shop/api', 8080, 3), flow(publicId, 443, 1)],
        trafficAccess: 'available',
        trafficWindow: window,
        traffic: summary,
    }
    const shape = (graph) => [
        graph.nodes.length,
        graph.edges.map((entry) => entry.type),
        graph.trafficAccess,
        graph.traffic,
        graph.trafficWindow,
    ]
    await trafficPolicy(true, 10)
    await deliver(optional, sampledFields, T0 + 11 * MINUTE)
    assert.deepEqual(shape((await latest(optional, new Date(T0 + 11 * MINUTE))).graph), [
        3,
        ['configured', 'observed', 'observed'],
        'available',
        summary,
        window,
    ])
    const before = await snapshotCount(optional)
    await trafficPolicy(false, 12)
    const withdrawn = await latest(optional, new Date(T0 + 12 * MINUTE))
    assert.deepEqual(shape(withdrawn.graph), [2, ['configured'], 'unsupported', null, null])
    assert.equal(withdrawn.state, 'ok')
    assert.equal(await snapshotCount(optional), before, 'withdrawing traffic is not a topology change')
    await deliver(optional, sampledFields, T0 + 13 * MINUTE)
    assert.deepEqual(shape((await latest(optional, new Date(T0 + 13 * MINUTE))).graph), [
        2,
        ['configured'],
        'unsupported',
        null,
        null,
    ])
    await deliver(optional, { ...structure, trafficAccess: 'denied' }, T0 + 14 * MINUTE)
    assert.equal((await latest(optional, new Date(T0 + 14 * MINUTE))).graph.trafficAccess, 'unsupported')
    await deliver(optional, { status: 'denied' }, T0 + 15 * MINUTE)
    const deniedDelivery = await latest(optional, new Date(T0 + 15 * MINUTE))
    assert.deepEqual([deniedDelivery.state, deniedDelivery.graph.edges.length], ['denied', 1])
    assert.equal(await snapshotCount(optional), before)
    await trafficPolicy(true, 16)
    await deliver(optional, sampledFields, T0 + 17 * MINUTE)
    assert.deepEqual(shape((await latest(optional, new Date(T0 + 17 * MINUTE))).graph), [
        3,
        ['configured', 'observed', 'observed'],
        'available',
        summary,
        window,
    ])
    console.log(
        'PASS switching the traffic summary off strips the latest map and later deliveries, keeping the topology',
    )

    const busyNode = await createNode(pool, owner, 'edge-busy')
    for (let index = 0; index < SERVICE_MAP_MAX_SNAPSHOTS + 5; index += 1)
        await deliver(busyNode, { nodes: [service('web'), service(`extra-${index}`)], edges: [] }, T0 + index * MINUTE)
    assert.equal(await snapshotCount(busyNode), SERVICE_MAP_MAX_SNAPSHOTS)
    const list = ServiceMapSnapshotListSchema.parse(await reader.snapshots(owner, busyNode))
    assert.equal(list.snapshots.length, SERVICE_MAP_MAX_SNAPSHOTS)
    assert.equal(list.snapshots[0].id, (await latest(busyNode)).snapshotId)
    console.log('PASS the number of earlier topologies is bounded')

    const aging = await createNode(pool, owner, 'edge-aging')
    for (const [index, name] of ['a', 'b', 'c', 'd'].entries())
        await deliver(aging, { nodes: [service(name)], edges: [] }, T0 - (40 - index) * DAY)
    await deliver(aging, { nodes: [service('e')], edges: [] }, T0)
    assert.equal(await snapshotCount(aging), 2)
    const predecessor = ServiceMapComparisonSchema.parse(await reader.compare(owner, aging, {}))
    assert.deepEqual(
        [predecessor.nodes.added.map((entry) => entry.name), predecessor.nodes.removed.map((entry) => entry.name)],
        [['e'], ['d']],
    )
    console.log('PASS old topologies expire but the predecessor of the latest one is kept')

    await assert.rejects(() => reader.nodeMap(stranger, node), NotFoundException)
    await assert.rejects(() => reader.snapshots(stranger, node), NotFoundException)
    await assert.rejects(() => reader.compare(stranger, node, {}), NotFoundException)
    const foreignBase = (await reader.snapshots(owner, busyNode)).snapshots[0].id
    await assert.rejects(() => reader.compare(owner, node, { base: foreignBase }), NotFoundException)
    await assert.rejects(() => reader.compare(owner, overlap, {}), NotFoundException)
    await assert.rejects(() => reader.compare(owner, refused, {}), NotFoundException)
    console.log('PASS other accounts and other nodes cannot reach a map or a snapshot')

    assertNoSinkFailures(warnings)
    console.log('PASS no section sink failed')
} finally {
    await pool.end()
}
