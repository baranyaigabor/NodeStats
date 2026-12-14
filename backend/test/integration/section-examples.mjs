import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { MonitorSampleSchema } from '@fullstack-starter/shared'
import { AuthEventsSink } from '../../dist/monitor/audit-events/audit-sink.js'
import { AuditStore } from '../../dist/monitor/audit-events/audit-store.js'
import { DriftRecorder } from '../../dist/monitor/drift/drift-recorder.js'
import { InventorySink, WorkloadInventorySink } from '../../dist/monitor/drift/drift-sinks.js'
import { ServiceMapReadService } from '../../dist/monitor/service-map/service-map-read.service.js'
import { ServiceMapSink } from '../../dist/monitor/service-map/service-map-sink.js'
import { ServiceMapStore } from '../../dist/monitor/service-map/service-map-store.js'
import { UptimeChecksSink } from '../../dist/monitor/uptime/uptime-sink.js'
import { UptimeStore } from '../../dist/monitor/uptime/uptime-store.js'
import { assertNoSinkFailures, count, createNode, createRegistry, createUser, openDatabase } from './events-harness.mjs'
import { workloadSectionPayloads } from '../support/workload-section-payloads.mjs'

const EXAMPLES = new URL('../../../docs/spec/sections/examples/', import.meta.url)
const NAMES = ['authEvents', 'inventory', 'listeners', 'meshVpn', 'uptimeChecks']
const WORKLOAD_NAMES = ['serviceMap', 'workloadInventory']
const METRIC = { key: 'cpu.usage', label: 'CPU', unit: '%', value: 1, group: 'cpu' }

const { pool, warnings } = await openDatabase()
const owner = 'section_examples_' + randomUUID().slice(0, 8)
const recorder = new DriftRecorder()
const registry = createRegistry(
    new InventorySink(recorder),
    new WorkloadInventorySink(recorder),
    new AuthEventsSink(new AuditStore()),
    new UptimeChecksSink(new UptimeStore()),
    new ServiceMapSink(new ServiceMapStore()),
)

/**
 * Reads the trimmed payload a real agent captured for a section.
 *
 * @param {string} name The section name.
 * @returns {object} The parsed example payload.
 */
const example = (name) => JSON.parse(readFileSync(new URL(name + '.json', EXAMPLES), 'utf8'))

/**
 * Hands the examples to the registry the way the ingest does: the whole sample is parsed first, then every
 * section goes to the store and to its sink inside one transaction.
 *
 * @param {string} nodeId The node that reports.
 * @param {Record<string, object>} sections The raw sections by name.
 * @param {Date} receivedAt The receive time of the sample.
 * @returns {Promise<void>} Resolves when the transaction committed.
 */
async function ingestParsed(nodeId, sections, receivedAt) {
    const sample = MonitorSampleSchema.parse({ at: receivedAt.toISOString(), metrics: [METRIC], ...sections })
    const client = await pool.connect()
    try {
        await client.query('BEGIN')
        const {
            rows: [{ user_id: userId }],
        } = await client.query('SELECT user_id FROM monitor_node WHERE id=$1', [nodeId])
        await registry.ingest({ client, node: { id: nodeId, user_id: userId }, sample, receivedAt })
        await client.query('COMMIT')
    } catch (error) {
        await client.query('ROLLBACK')
        throw error
    } finally {
        client.release()
    }
}

try {
    await createUser(pool, owner)
    const node = await createNode(pool, owner, 'section-examples')
    const received = new Date()
    await ingestParsed(node, Object.fromEntries(NAMES.map((name) => [name, example(name)])), received)
    assertNoSinkFailures(warnings)

    const { rows } = await pool.query(
        'SELECT name, payload_kind AS kind, status, partial FROM monitor_node_section WHERE node_id=$1 ORDER BY name',
        [node],
    )
    assert.deepEqual(
        rows.map(({ name, kind, status }) => [name, kind, status]),
        NAMES.map((name) => [name, 'typed', 'ok']),
        'every real example is accepted as a typed, current section',
    )
    console.log('PASS the real example payloads pass the sample parse and are stored typed')

    const { rows: stored } = await pool.query(
        'SELECT name, payload FROM monitor_node_section WHERE node_id=$1 AND name = ANY($2) ORDER BY name',
        [node, ['listeners', 'meshVpn']],
    )
    for (const { name, payload } of stored) {
        assert.ok(payload && typeof payload === 'object', `${name} keeps its payload`)
        assert.equal('status' in payload, false, `${name} keeps no metadata in the payload`)
    }
    assert.equal(stored.length, 2)
    console.log('PASS sections without a sink keep their payload in the generic store')

    const state = await pool.query('SELECT scope, facts FROM monitor_drift_state WHERE node_id=$1', [node])
    assert.deepEqual(
        state.rows.map(({ scope }) => scope),
        ['host'],
    )
    assert.ok(Object.keys(state.rows[0].facts).length > 0, 'the host inventory became facts')
    console.log('PASS the inventory example reaches the drift sink with its facts')

    assert.equal(await count(pool, 'SELECT count(*) FROM monitor_audit_bucket WHERE node_id=$1', [node]), 3)
    const audit = await pool.query('SELECT coverage, events_status FROM monitor_audit_state WHERE node_id=$1', [node])
    assert.deepEqual([audit.rows[0].coverage, audit.rows[0].events_status], ['journal', 'ok'])
    console.log('PASS the authEvents example reaches the audit sink with its buckets')

    const checks = await count(pool, 'SELECT count(*) FROM monitor_uptime_check WHERE node_id=$1', [node])
    const results = await count(
        pool,
        'SELECT count(*) FROM monitor_uptime_result r JOIN monitor_uptime_check c ON c.id = r.check_id WHERE c.node_id=$1',
        [node],
    )
    assert.equal(checks, example('uptimeChecks').checks.length)
    assert.equal(results, checks)
    console.log('PASS the uptimeChecks example reaches the uptime sink with one result per check')

    const workloadNode = await createNode(pool, owner, 'section-examples-workloads')
    const workloadReceived = new Date(example('serviceMap').collectedAt)
    await ingestParsed(
        workloadNode,
        Object.fromEntries(WORKLOAD_NAMES.map((name) => [name, example(name)])),
        workloadReceived,
    )
    assertNoSinkFailures(warnings)
    const workloadSections = await pool.query(
        'SELECT name, status FROM monitor_node_section WHERE node_id=$1 ORDER BY name',
        [workloadNode],
    )
    assert.deepEqual(
        workloadSections.rows.map(({ name, status }) => [name, status]),
        WORKLOAD_NAMES.map((name) => [name, 'ok']),
    )
    const workloadFacts = await pool.query(
        "SELECT facts, baseline_complete FROM monitor_drift_state WHERE node_id=$1 AND scope='workloads'",
        [workloadNode],
    )
    assert.equal(workloadFacts.rows.length, 1)
    assert.equal(workloadFacts.rows[0].baseline_complete, true)
    assert.equal(Object.keys(workloadFacts.rows[0].facts).length, 20)
    console.log('PASS the workloadInventory example reaches the drift sink as a whole snapshot with its facts')

    const reader = new ServiceMapReadService({ pool })
    const wireMap = example('serviceMap')
    const storedMap = await reader.nodeMap(owner, workloadNode, workloadReceived)
    assert.equal(storedMap.state, 'ok')
    assert.equal(storedMap.graph.nodes.length, wireMap.nodes.length)
    assert.equal(storedMap.graph.edges.length, wireMap.edges.length)
    assert.equal(storedMap.graph.trafficWindow, null)
    console.log('PASS the serviceMap example reaches the service map sink with every node and edge')

    const deepNode = await createNode(pool, owner, 'section-examples-workload-sections')
    const deepPayloads = workloadSectionPayloads()
    await ingestParsed(deepNode, deepPayloads, new Date(deepPayloads.workloadDeep.collectedAt))
    assertNoSinkFailures(warnings)
    const deepSections = await pool.query(
        'SELECT name, payload_kind AS kind, status, payload FROM monitor_node_section WHERE node_id=$1 ORDER BY name',
        [deepNode],
    )
    assert.deepEqual(
        deepSections.rows.map(({ name, kind, status }) => [name, kind, status]),
        Object.keys(deepPayloads)
            .sort()
            .map((name) => [name, 'typed', 'ok']),
        'the workload sections are stored typed and current',
    )
    const storedBenchmark = deepSections.rows.find(({ name }) => name === 'benchmark').payload
    assert.equal(storedBenchmark.lastResult.cases[1].status, 'skipped')
    assert.equal('status' in storedBenchmark, false, 'the stored payload keeps no metadata')
    const storedDeep = deepSections.rows.find(({ name }) => name === 'workloadDeep').payload
    assert.equal(storedDeep.containers[0].lastExit.oomKilled, true)
    console.log('PASS the workloadDeep, cleanupInventory, imageFreshness and benchmark sections are stored typed')

    const trafficExamples = {
        serviceMapTraffic: { observed: 2, external: 1, access: 'available' },
        serviceMapTrafficKube: { observed: 4, external: 1, access: 'available' },
        serviceMapTrafficUnattributed: { observed: 0, external: 0, access: 'available' },
        serviceMapTrafficDenied: { observed: 0, external: 0, access: 'denied' },
    }
    for (const [name, expected] of Object.entries(trafficExamples)) {
        const trafficNode = await createNode(pool, owner, `section-examples-${name}`)
        const raw = example(name)
        const receivedAt = new Date(raw.collectedAt)
        await ingestParsed(trafficNode, { serviceMap: raw }, receivedAt)
        const trafficMap = await reader.nodeMap(owner, trafficNode, receivedAt)
        assert.equal(trafficMap.state, 'ok', name)
        assert.equal(trafficMap.graph.nodes.length, raw.nodes.length, name)
        assert.equal(trafficMap.graph.edges.length, raw.edges.length, name)
        assert.equal(trafficMap.graph.edges.filter((edge) => edge.type === 'observed').length, expected.observed, name)
        assert.equal(trafficMap.graph.trafficAccess, expected.access, name)
        assert.equal(trafficMap.graph.traffic?.connections, raw.traffic?.connections, name)
        const {
            rows: [snapshot],
        } = await pool.query('SELECT node_count, edge_count FROM monitor_service_map_snapshot WHERE node_id=$1', [
            trafficNode,
        ])
        assert.equal(snapshot.node_count, raw.nodes.length - expected.external, name)
        assert.equal(snapshot.edge_count, raw.edges.length - expected.observed, name)
    }
    assertNoSinkFailures(warnings)
    console.log('PASS the observed edge examples reach the service map sink and stay out of the earlier topology')

    const auditSources = {
        authEventsWindows: ['eventlog', 'eventlog_status', 'ok'],
        authEventsMacos: ['unifiedlog', 'unifiedlog_status', 'ok'],
        authEventsWindowsDenied: ['none', 'eventlog_status', 'denied'],
        authEventsWindowsStateNotWritable: ['eventlog', 'eventlog_status', 'ok'],
    }
    for (const [name, [coverage, statusColumn, status]] of Object.entries(auditSources)) {
        const auditNode = await createNode(pool, owner, `section-examples-${name}`)
        const raw = example(name)
        await ingestParsed(auditNode, { authEvents: raw }, new Date(raw.collectedAt))
        const {
            rows: [auditState],
        } = await pool.query(
            `SELECT coverage, events_status, events_reason, ${statusColumn} AS source
             FROM monitor_audit_state WHERE node_id=$1`,
            [auditNode],
        )
        assert.deepEqual([auditState.coverage, auditState.source], [coverage, status], name)
        assert.equal(auditState.events_reason, raw.eventsReason ?? null, name)
        assert.equal(
            await count(pool, 'SELECT count(*) FROM monitor_audit_bucket WHERE node_id=$1', [auditNode]),
            raw.events.length,
            name,
        )
    }
    assertNoSinkFailures(warnings)
    console.log(
        'PASS the Windows and macOS authEvents examples keep their coverage, source status, reason and every counter',
    )

    const bad = example('listeners')
    bad.listeners = 'not a list'
    await ingestParsed(node, { listeners: bad, meshVpn: { status: 'denied', tier: 'medium' } }, new Date())
    const {
        rows: [listeners],
    } = await pool.query("SELECT status, payload FROM monitor_node_section WHERE node_id=$1 AND name='listeners'", [
        node,
    ])
    assert.equal(listeners.status, 'ok', 'a malformed section is skipped and the stored value stays')
    assert.ok(Array.isArray(listeners.payload.listeners))
    const {
        rows: [mesh],
    } = await pool.query("SELECT status, payload FROM monitor_node_section WHERE node_id=$1 AND name='meshVpn'", [node])
    assert.equal(mesh.status, 'denied', 'a permission gap is recorded as denied, not as an empty list')
    console.log('PASS a malformed section keeps the stored value and a denied one records its status')
    assertNoSinkFailures(warnings)
} finally {
    await pool.query('DELETE FROM "user" WHERE id=$1', [owner])
    await pool.end()
}
