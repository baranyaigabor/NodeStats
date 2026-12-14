import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
    AuthEventsSectionSchema,
    InventorySectionSchema,
    MonitorSampleSchema,
    UptimeCheckResultSchema,
    UptimeChecksSectionSchema,
} from '@fullstack-starter/shared'
import { readBuckets, readState } from '../dist/monitor/audit-events/audit-buckets.js'
import { factKey, inventorySnapshot } from '../dist/monitor/drift/drift-facts.js'
import { deriveTransitions, normalizeResult } from '../dist/monitor/uptime/uptime-result.js'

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
