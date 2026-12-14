import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
    AuthEventsSectionSchema,
    InventorySectionSchema,
    MonitorSampleSchema,
    ServiceMapSectionSchema,
    UptimeCheckResultSchema,
    UptimeChecksSectionSchema,
    WorkloadInventorySectionSchema,
    authEventsSectionSchema,
} from '@fullstack-starter/shared'
import { readBuckets, readState } from '../dist/monitor/audit-events/audit-buckets.js'
import { auditSourceIsReadable } from '../dist/monitor/audit-events/audit-rule-targets.js'
import { factKey, inventorySnapshot, workloadSnapshot } from '../dist/monitor/drift/drift-facts.js'
import { topologyGraph, topologyHash } from '../dist/monitor/service-map/service-map-build.js'
import { planDelivery } from '../dist/monitor/service-map/service-map-plan.js'
import { deriveTransitions, normalizeResult } from '../dist/monitor/uptime/uptime-result.js'
import { serviceMapWire, workloadInventoryWire } from './support/workload-wire.mjs'

const EXAMPLES = new URL('../../docs/spec/sections/examples/', import.meta.url)
const RECEIVED = new Date('2026-12-14T01:45:00Z')
const example = (name) => JSON.parse(readFileSync(new URL(name, EXAMPLES), 'utf8'))

test('the authentication events of a real agent are read bucket by bucket with their sources', () => {
    const section = AuthEventsSectionSchema.parse(example('authEvents.json'))
    const buckets = readBuckets(section, RECEIVED)
    assert.equal(buckets.rejected, 0)
    assert.equal(buckets.bucketSeconds, 300)
    assert.deepEqual(
        buckets.rows.map((row) => [row.kind, row.service, row.count]).sort(),
        [
            ['invalidUser', 'sshd', 3],
            ['loginFailure', 'sshd', 2],
            ['loginSuccess', 'sshd', 24],
        ].sort(),
    )
    const state = readState(section)
    assert.equal(state.coverage, 'journal')
    assert.equal(state.eventsStatus, 'ok')
    assert.equal(state.journalStatus, 'ok')
    assert.equal(state.sessionsSource, 'loginctl')
    assert.equal(state.sessionsTotal, 8)
    assert.equal(state.sessionsRemote, 2)
})

test('the names and addresses of an agent that sends its sources never reach the server', () => {
    const payload = example('authEvents.json')
    payload.includeSources = true
    payload.events[1].users = [{ name: 'root', count: 2 }]
    payload.events[1].addresses = [{ name: '203.0.113.9', count: 2 }]
    payload.sessions.items[0].user = 'alice'
    payload.sessions.items[0].remoteHost = 'laptop.example'
    const section = AuthEventsSectionSchema.parse(payload)
    const serialized = JSON.stringify({
        rows: readBuckets(section, RECEIVED).rows,
        state: readState(section),
        sessions: section.sessions,
    })
    for (const secret of ['root', '203.0.113.9', 'alice', 'laptop.example'])
        assert.equal(serialized.includes(secret), false, secret)
})

test('the checks of a real agent become results with the state the agent judged', () => {
    const section = UptimeChecksSectionSchema.parse(example('uptimeChecks.json'))
    const results = section.checks.map((entry) =>
        normalizeResult(UptimeCheckResultSchema.parse(entry), RECEIVED, section),
    )
    assert.equal(results.length, 3)
    const [expired, selfSigned, sshd] = results
    assert.equal(expired.up, false)
    assert.equal(expired.tlsError, 'certificate has expired')
    assert.equal(expired.certNotAfter.toISOString(), '2024-01-02T00:00:00.000Z')
    assert.equal(expired.failure, 'TLS validation failed: certificate has expired')
    assert.equal(selfSigned.up, false)
    assert.equal(selfSigned.certNotAfter.toISOString(), '2027-01-13T01:33:12.000Z')
    assert.equal(sshd.up, true)
    assert.equal(sshd.kind, 'tcp')
    assert.equal(sshd.target, '127.0.0.1:22')
    assert.equal(sshd.tlsError, null)
    assert.equal(sshd.certNotAfter, null)
    assert.equal(sshd.latencyMs, 0)
    assert.deepEqual(
        deriveTransitions(null, expired).map((draft) => draft.kind),
        ['down', 'tls_error'],
    )
    assert.deepEqual(deriveTransitions(null, sshd), [])
})

test('the inventory of a real agent is a whole snapshot although the agent could not collect the CPU model', () => {
    const section = InventorySectionSchema.parse(example('inventory.json'))
    assert.equal(section.complete, false)
    assert.deepEqual(section.uncollected, ['cpu.model'])
    const snapshot = inventorySnapshot(section)
    assert.equal(snapshot.complete, true)
    assert.equal(snapshot.facts[factKey('kernel', null, 'version')], '6.12.121+deb13-arm64')
    assert.equal(snapshot.facts[factKey('os', null, 'architecture')], 'aarch64')
    assert.equal(snapshot.facts[factKey('memory', null, 'physicalBytes')], '4103823360')
    assert.equal(snapshot.facts[factKey('cpu', null, 'logicalCount')], '4')
    assert.equal(snapshot.facts[factKey('cpu', null, 'model')], undefined)
    assert.equal(
        snapshot.facts[factKey('disk', '6d35e1977d084f40e9d04899', 'device')],
        'VMware Virtual NVMe Disk | 21474836480 B',
    )
    assert.deepEqual([...snapshot.authoritative].sort(), ['disk', 'engine'])
})

test('an inventory whose container engine could not be read is not whole', () => {
    const payload = example('inventory.json')
    payload.uncollected = ['containerEngines.docker']
    assert.equal(inventorySnapshot(InventorySectionSchema.parse(payload)).complete, false)
    payload.uncollected = ['disks.id']
    assert.equal(inventorySnapshot(InventorySectionSchema.parse(payload)).complete, false)
})

test('a container engine without a version is a fact and an engine of an unknown shape is skipped', () => {
    const payload = example('inventory.json')
    payload.containerEngines = [{ name: 'podman', source: 'client' }, { version: '1' }]
    const snapshot = inventorySnapshot(InventorySectionSchema.parse(payload))
    assert.equal(snapshot.facts[factKey('engine', 'podman', 'version')], 'present')
    assert.equal(snapshot.complete, false)
})

const readAuditExample = (name) => {
    const raw = example(name)
    const section = AuthEventsSectionSchema.parse(raw)
    const received = new Date(raw.collectedAt)
    return { raw, section, state: readState(section), buckets: readBuckets(section, received), received }
}

const distinct = (rows, field) => [...new Set(rows.map((row) => row[field]))].sort()

test('the Windows event log example of a real agent keeps its coverage, its source and every counter', () => {
    const { raw, state, buckets, received } = readAuditExample('authEventsWindows.json')
    assert.equal(authEventsSectionSchema.safeParse(raw).success, true)
    assert.deepEqual(
        [state.coverage, state.eventsStatus, state.eventlogStatus, state.journalStatus, state.unifiedlogStatus],
        ['eventlog', 'ok', 'ok', null, null],
    )
    assert.equal(state.sessionsSource, 'wts')
    assert.equal(buckets.rejected, 0)
    assert.equal(buckets.rows.length, raw.events.length)
    assert.deepEqual(distinct(buckets.rows, 'kind'), ['invalidUser', 'loginFailure', 'loginSuccess', 'logoff'])
    assert.deepEqual(distinct(buckets.rows, 'service'), ['console', 'network', 'sshd', 'system'])
    const facts = {
        nodeId: 'n',
        nodeName: 'win',
        coverage: state.coverage,
        eventsStatus: state.eventsStatus,
        updatedAt: received,
    }
    assert.equal(auditSourceIsReadable(facts, received.getTime()), true)
})

test('the macOS unified log example of a real agent keeps its coverage, its source and every counter', () => {
    const { raw, state, buckets, received } = readAuditExample('authEventsMacos.json')
    assert.equal(authEventsSectionSchema.safeParse(raw).success, true)
    assert.deepEqual(
        [state.coverage, state.eventsStatus, state.unifiedlogStatus, state.eventlogStatus],
        ['unifiedlog', 'ok', 'ok', null],
    )
    assert.equal(buckets.rejected, 0)
    assert.equal(buckets.rows.length, raw.events.length)
    assert.deepEqual(distinct(buckets.rows, 'kind'), ['loginFailure', 'privilegeUse'])
    assert.deepEqual(distinct(buckets.rows, 'service'), ['sudo'])
    const facts = {
        nodeId: 'n',
        nodeName: 'mac',
        coverage: state.coverage,
        eventsStatus: state.eventsStatus,
        updatedAt: received,
    }
    assert.equal(auditSourceIsReadable(facts, received.getTime()), true)
})

test('a Windows agent that may not read the event log is denied with its source and never counted as quiet', () => {
    const { raw, state, buckets, received } = readAuditExample('authEventsWindowsDenied.json')
    assert.equal(authEventsSectionSchema.safeParse(raw).success, true)
    assert.deepEqual([state.coverage, state.eventsStatus, state.eventlogStatus], ['none', 'denied', 'denied'])
    assert.equal(buckets.rows.length, 0)
    const facts = {
        nodeId: 'n',
        nodeName: 'win',
        coverage: state.coverage,
        eventsStatus: state.eventsStatus,
        updatedAt: received,
    }
    assert.equal(auditSourceIsReadable(facts, received.getTime()), false)
})

test('a Windows service that cannot save its state reports unknown with a reason and is never evaluated', () => {
    const { raw, state, buckets, received } = readAuditExample('authEventsWindowsStateNotWritable.json')
    assert.equal(authEventsSectionSchema.safeParse(raw).success, true)
    assert.deepEqual(
        [state.coverage, state.eventsStatus, state.eventsReason, state.eventlogStatus],
        ['eventlog', 'unknown', 'stateNotWritable', 'ok'],
    )
    assert.equal(buckets.rejected, 0)
    assert.equal(buckets.rows.length, raw.events.length)
    const facts = {
        nodeId: 'n',
        nodeName: 'win',
        coverage: state.coverage,
        eventsStatus: state.eventsStatus,
        updatedAt: received,
    }
    assert.equal(auditSourceIsReadable(facts, received.getTime()), false)
    const sample = MonitorSampleSchema.parse({ at: raw.collectedAt, metrics: [METRIC], authEvents: raw })
    assert.equal(sample.authEvents?.eventsReason, 'stateNotWritable')
})

const METRIC = { key: 'cpu.usage', label: 'CPU', unit: '%', value: 1, group: 'cpu' }
const SINK_SCHEMAS = {
    authEvents: AuthEventsSectionSchema,
    inventory: InventorySectionSchema,
    uptimeChecks: UptimeChecksSectionSchema,
}

for (const name of ['authEvents', 'inventory', 'listeners', 'meshVpn', 'uptimeChecks']) {
    test(`the ${name} example of a real agent survives the sample parse and keeps what its sink reads`, () => {
        const raw = example(`${name}.json`)
        const section = MonitorSampleSchema.parse({ at: '2026-12-14T01:45:00Z', metrics: [METRIC], [name]: raw })[name]
        assert.notEqual(section, undefined, 'a real payload is never dropped by the typed sample schema')
        assert.equal(section.status, 'ok')
        const sinkSchema = SINK_SCHEMAS[name]
        if (sinkSchema) assert.deepEqual(sinkSchema.parse(section), sinkSchema.parse(raw))
    })
}

const plan = (payload) => planDelivery(null, ServiceMapSectionSchema.parse(payload), RECEIVED)

test('the service map example of a real agent is delivered whole with every node and edge', () => {
    const raw = example('serviceMap.json')
    const delivery = plan(raw)
    assert.equal(delivery.state, 'ok')
    assert.equal(delivery.partial, false)
    assert.equal(delivery.replacement.graph.nodes.length, raw.nodes.length)
    assert.equal(delivery.replacement.graph.edges.length, raw.edges.length)
    assert.equal(delivery.replacement.graph.trafficWindow, null)
    assert.ok(delivery.replacement.graph.edges.every((edge) => edge.type === 'configured'))
    assert.deepEqual(
        delivery.engines.map((engine) => [engine.engine, engine.status]),
        [
            ['docker', 'ok'],
            ['kubernetes', 'ok'],
        ],
    )
})

const TRAFFIC_EXAMPLES = [
    ['serviceMapTraffic', { access: 'available', observed: 2, external: 1, attribution: 'supported' }],
    ['serviceMapTrafficKube', { access: 'available', observed: 4, external: 1, attribution: 'supported' }],
    ['serviceMapTrafficUnattributed', { access: 'available', observed: 0, external: 0, attribution: 'unsupported' }],
    ['serviceMapTrafficDenied', { access: 'denied', observed: 0, external: 0, attribution: undefined }],
]

for (const [name, expected] of TRAFFIC_EXAMPLES) {
    test(`the ${name} example of a real agent keeps its observed edges and its traffic fields`, () => {
        const raw = example(`${name}.json`)
        const delivery = plan(raw)
        const { graph } = delivery.replacement
        assert.equal(delivery.state, 'ok')
        assert.equal(delivery.partial, false)
        assert.equal(graph.nodes.length, raw.nodes.length)
        assert.equal(graph.edges.length, raw.edges.length)
        const observed = graph.edges.filter((edge) => edge.type === 'observed')
        assert.equal(observed.length, expected.observed)
        for (const edge of observed) {
            assert.deepEqual([edge.protocol, typeof edge.port, typeof edge.connections], ['tcp', 'number', 'number'])
            assert.deepEqual(
                ['bytes', 'errors', 'requests', 'relation'].filter((field) => field in edge),
                [],
            )
        }
        assert.ok(graph.edges.filter((edge) => edge.type === 'configured').every((edge) => edge.relation !== undefined))
        assert.equal(graph.trafficAccess, expected.access)
        assert.equal(graph.traffic?.attribution, expected.attribution)
        assert.deepEqual(graph.trafficWindow, raw.trafficWindow ?? null)
        assert.equal(graph.nodes.filter((node) => node.kind === 'external').length, expected.external)
        const topology = topologyGraph(graph)
        assert.equal(topology.nodes.length, raw.nodes.length - expected.external)
        assert.ok(topology.edges.every((edge) => edge.type === 'configured'))
    })
}

test('the observed edges of a real agent never change the topology hash of its configured map', () => {
    const hashes = ['serviceMapTraffic', 'serviceMapTrafficUnattributed', 'serviceMapTrafficDenied'].map((name) =>
        topologyHash(plan(example(`${name}.json`)).replacement.graph),
    )
    assert.equal(new Set(hashes).size, 1)
    assert.notEqual(topologyHash(plan(example('serviceMapTrafficKube.json')).replacement.graph), hashes[0])
})

test('the unattributed traffic of a real agent counts connections but names no edge', () => {
    const { traffic } = plan(example('serviceMapTrafficUnattributed.json')).replacement.graph
    assert.deepEqual([traffic.method, traffic.attribution, traffic.attributed], ['netstat', 'unsupported', 0])
    assert.equal(traffic.unattributed, traffic.connections)
})

test('the workload inventory example of a real agent is a whole snapshot of both engines', () => {
    const raw = example('workloadInventory.json')
    const snapshot = workloadSnapshot(WorkloadInventorySectionSchema.parse(raw))
    assert.equal(snapshot.complete, true)
    assert.deepEqual([...snapshot.authoritative].sort(), ['docker', 'kubernetes'])
    assert.equal(Object.keys(snapshot.facts).length, 20)
    assert.equal(
        snapshot.facts[factKey('docker', 'docker/ns-wp14-exit3', 'image')],
        'docker.io/library/node:22.23.2-alpine',
    )
})

test('the service map of a real agent becomes a configured graph without the extras of the agent', () => {
    const delivery = plan(serviceMapWire())
    assert.equal(delivery.state, 'ok')
    assert.equal(delivery.partial, false)
    const { graph } = delivery.replacement
    assert.equal(graph.nodes.length, 4)
    assert.deepEqual(
        graph.edges.map((edge) => [edge.type, edge.protocol, edge.port, edge.requests, edge.errors]).sort(),
        [
            ['configured', 'tcp', 8080, undefined, undefined],
            ['configured', undefined, undefined, undefined, undefined],
        ].sort(),
    )
    const container = graph.nodes.find((node) => node.name === 'web' && node.kind === 'container')
    assert.deepEqual(container.addresses, [{ network: 'ns-net', address: '172.18.0.2' }])
    assert.deepEqual(Object.keys(container).sort(), [
        'addresses',
        'cluster',
        'engine',
        'id',
        'instances',
        'kind',
        'name',
        'namespace',
    ])
    assert.equal(graph.trafficWindow, null)
    assert.deepEqual(
        delivery.engines.map((engine) => [engine.engine, engine.status]),
        [
            ['docker', 'ok'],
            ['kubernetes', 'ok'],
        ],
    )
})

test('a service map that the agent marks incomplete is partial although every engine was read', () => {
    assert.equal(plan(serviceMapWire({ complete: false })).partial, true)
    assert.equal(plan(serviceMapWire({ complete: true })).partial, false)
    assert.equal(plan(serviceMapWire({ complete: undefined })).partial, false)
})

test('an engine the agent could not read marks the service map partial and never empties it', () => {
    const delivery = plan(
        serviceMapWire({
            complete: false,
            engines: [{ engine: 'docker', cluster: 'local', status: 'denied' }],
            nodes: [],
            edges: [],
        }),
    )
    assert.equal(delivery.replacement, null)
    assert.equal(delivery.state, 'denied')
})

test('the workload inventory of a real agent is a whole snapshot of every container image', () => {
    const section = WorkloadInventorySectionSchema.parse(workloadInventoryWire())
    const snapshot = workloadSnapshot(section)
    assert.equal(snapshot.complete, true)
    assert.deepEqual([...snapshot.authoritative].sort(), ['docker', 'kubernetes'])
    assert.equal(snapshot.facts[factKey('kubernetes', 'local/shop/web/app', 'image')], 'ghcr.io/acme/web:1.4.2')
    assert.equal(snapshot.facts[factKey('kubernetes', 'local/shop/web/app', 'digest')], `sha256:${'1'.repeat(64)}`)
    assert.equal(snapshot.facts[factKey('docker', 'docker/ns-sleep', 'image')], 'docker.io/library/node:22.23.2-alpine')
    assert.equal(snapshot.facts[factKey('docker', 'docker/idle', 'image')], `sha256:${'b'.repeat(64)}`)
    assert.equal(snapshot.facts[factKey('docker', 'docker/idle', 'digest')], undefined)
    assert.equal(Object.keys(snapshot.facts).length, 5)
})

test('a workload inventory with an unreadable engine is not whole and a stopped engine has no list', () => {
    const denied = WorkloadInventorySectionSchema.parse(
        workloadInventoryWire({
            engines: { docker: 'denied', kubernetes: 'available' },
            complete: false,
            unavailable: ['containers'],
            containers: undefined,
        }),
    )
    const deniedSnapshot = workloadSnapshot(denied)
    assert.equal(deniedSnapshot.complete, false)
    assert.deepEqual([...deniedSnapshot.authoritative], ['kubernetes'])
    const stopped = WorkloadInventorySectionSchema.parse(
        workloadInventoryWire({ engines: { docker: 'unavailable', kubernetes: 'available' }, containers: undefined }),
    )
    const stoppedSnapshot = workloadSnapshot(stopped)
    assert.equal(stoppedSnapshot.complete, true)
    assert.deepEqual([...stoppedSnapshot.authoritative], ['kubernetes'])
})

test('names up to the Kubernetes limit and a cut inventory are read as the agent sends them', () => {
    const long = 'n'.repeat(253)
    const section = WorkloadInventorySectionSchema.parse(
        workloadInventoryWire({
            complete: false,
            deployments: [
                {
                    id: 'x',
                    kind: 'statefulSet',
                    cluster: 'local',
                    namespace: 'shop',
                    name: long,
                    containers: [{ name: long, image: 'redis' }],
                },
            ],
        }),
    )
    assert.equal(section.deployments[0].name.length, 253)
    assert.equal(section.deployments[0].containers[0].name.length, 253)
    const snapshot = workloadSnapshot(section)
    assert.equal(Object.keys(snapshot.facts).length, 4)
    assert.equal(snapshot.complete, false)
})
