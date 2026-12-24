import assert from 'node:assert/strict'
import test from 'node:test'
import { Logger } from '@nestjs/common'
import {
    SECTION_CAPABILITY_SECTIONS,
    capabilitiesGatingSection,
    revokedByReport,
    revokedByStatus,
    wholeSectionCapabilityOf,
} from '@fullstack-starter/shared'
import { z } from 'zod'
import { CapabilitiesSink } from '../dist/monitor/sections/capabilities-sink.js'
import { NO_REVOKED_CAPABILITIES, revokedCapabilitiesOf } from '../dist/monitor/sections/opt-in-gate.js'
import { SectionDrops } from '../dist/monitor/sections/section-drops.js'
import { SampleSectionRegistry } from '../dist/monitor/sections/section-sink.js'
import { toNodeSection } from '../dist/monitor/sections/section-view.js'
import { capabilityReport } from './support/control-client.mjs'

const NOW = Date.parse('2026-01-01T12:00:00Z')
const HOUR_MS = 3_600_000
const at = '2026-01-01T00:00:00Z'
const metric = { key: 'cpu.usage', label: 'CPU', unit: '%', value: 1, group: 'cpu' }
const LOG_LEVELS = ['log', 'error', 'warn', 'debug', 'verbose', 'fatal']

async function quietly(work) {
    Logger.overrideLogger(false)
    try {
        return await work()
    } finally {
        Logger.overrideLogger(LOG_LEVELS)
    }
}

const reportWith = (policy, extra = {}) =>
    capabilityReport({ policy, reportedAt: new Date(NOW - 1000).toISOString(), ...extra })

const nodeRow = (report, seenAt = NOW - 1000) => ({
    task_state: null,
    refresh_interval_ms: null,
    last_seen: null,
    capabilities: report,
    capabilities_seen_at: report ? new Date(seenAt) : null,
    control_seen_at: null,
})

function recordingClient() {
    const queries = []
    return { queries, query: async (text) => void queries.push(text) }
}

function fakeStore() {
    const writes = []
    const withdrawn = []
    return {
        writes,
        withdrawn,
        upsert: async (_client, write) => {
            writes.push(write)
            return { outcome: 'stored' }
        },
        withdraw: async (_client, nodeId, names) => void withdrawn.push([nodeId, [...names]]),
    }
}

function fakeGate(revoked) {
    const calls = []
    return {
        calls,
        revoked: async (nodeId, now) => {
            calls.push([nodeId, now])
            return new Set(revoked)
        },
    }
}

function sinkFor(section, hooks = {}) {
    const calls = { ingest: [], withdrawn: [] }
    return {
        calls,
        section,
        schema: z.object({ value: z.string().optional() }),
        ingest: async (context) => void calls.ingest.push(context),
        ...hooks,
    }
}

function setup(revoked) {
    const store = fakeStore()
    const drops = new SectionDrops()
    const gate = fakeGate(revoked)
    return { store, drops, gate, registry: new SampleSectionRegistry(store, drops, gate) }
}

const input = (sample, client = recordingClient()) => ({
    client,
    node: { id: 'node-1', user_id: 'user-1' },
    sample: { at, metrics: [metric], ...sample },
    receivedAt: new Date(NOW),
})

test('the gating map names the section of every section capability and the whole ones are a subset', () => {
    assert.deepEqual(SECTION_CAPABILITY_SECTIONS, {
        networkInventory: 'listeners',
        vpnInventory: 'meshVpn',
        auditEvents: 'authEvents',
        trafficSummary: 'serviceMap',
        startupInventory: 'startupItems',
    })
    assert.deepEqual(capabilitiesGatingSection('serviceMap'), ['trafficSummary'])
    assert.deepEqual(capabilitiesGatingSection('startupItems'), ['startupInventory'])
    assert.deepEqual(capabilitiesGatingSection('uptimeChecks'), [])
    assert.deepEqual(
        ['listeners', 'meshVpn', 'authEvents', 'startupItems', 'serviceMap', 'inventory'].map(wholeSectionCapabilityOf),
        ['networkInventory', 'vpnInventory', 'auditEvents', 'startupInventory', undefined, undefined],
    )
})

test('a report revokes only the opt-in capabilities its policy or its effective flags switch off', () => {
    assert.deepEqual(revokedByReport(reportWith({})), [])
    assert.deepEqual(revokedByReport(reportWith({ networkInventory: false, vpnInventory: true })), ['networkInventory'])
    assert.deepEqual(
        revokedByReport(
            reportWith({ auditEvents: true }, { effective: { ...reportWith({}).policy, auditEvents: false } }),
        ),
        ['auditEvents'],
    )
    assert.deepEqual(revokedByReport(reportWith({ networkInventory: false, trafficSummary: false })), [
        'networkInventory',
        'trafficSummary',
    ])
})

test('only a current capability view revokes, and a legacy or silent node revokes nothing', () => {
    const current = { state: 'current', reasons: { vpnInventory: 'capabilityMissing', auditEvents: 'notSupported' } }
    assert.deepEqual(revokedByStatus(current), ['vpnInventory'])
    for (const state of ['stale', 'legacy', 'unknown']) assert.deepEqual(revokedByStatus({ ...current, state }), [])
    assert.deepEqual(revokedByStatus(undefined), [])
})

test('the revoked capabilities of a node row follow its report and its freshness', () => {
    const report = reportWith({ networkInventory: false, vpnInventory: true })
    assert.deepEqual([...revokedCapabilitiesOf(nodeRow(report), NOW)], ['networkInventory'])
    assert.deepEqual([...revokedCapabilitiesOf(nodeRow(report, NOW - 4 * HOUR_MS), NOW)], [])
    assert.deepEqual([...revokedCapabilitiesOf(nodeRow(null), NOW)], [])
    assert.deepEqual([...revokedCapabilitiesOf(nodeRow(reportWith({})), NOW)], [])
    assert.equal(NO_REVOKED_CAPABILITIES.size, 0)
})

const storedRow = (name, overrides = {}) => ({
    name,
    payload: { listeners: [{ port: 22 }] },
    payload_kind: 'typed',
    status: 'ok',
    tier: 'slow',
    collected_at: new Date(NOW - 1000),
    interval_ms: 300_000,
    partial: false,
    received_at: new Date(NOW - 500),
    section_version: 1,
    ...overrides,
})

test('a section whose opt-in capability is revoked reads as denied with the reason and no payload', () => {
    const revoked = new Set(['networkInventory', 'trafficSummary'])
    const withheld = toNodeSection(storedRow('listeners'), NOW, revoked)
    assert.deepEqual(withheld, {
        name: 'listeners',
        state: 'denied',
        reportedStatus: 'denied',
        validation: 'typed',
        partial: false,
        receivedAt: new Date(NOW - 500).toISOString(),
        sectionVersion: 1,
        reason: 'capabilityMissing',
        capability: 'networkInventory',
    })
    assert.equal(toNodeSection(storedRow('listeners'), NOW, new Set(['vpnInventory'])).state, 'current')
    assert.equal(toNodeSection(storedRow('listeners'), NOW).state, 'current')
    for (const name of ['serviceMap', 'uptimeChecks', 'inventory'])
        assert.equal(toNodeSection(storedRow(name), NOW, revoked).state, 'current', name)
})

test('a delivery of a revoked opt-in section is stored as denied without a value and never reaches the sink', async () => {
    const { registry, store, gate } = setup(['auditEvents'])
    const sink = sinkFor('authEvents')
    registry.register(sink)
    await registry.ingest(input({ authEvents: { status: 'ok', tier: 'medium', collectedAt: at, value: 'secret' } }))
    assert.equal(sink.calls.ingest.length, 0)
    assert.equal(store.writes.length, 1)
    const [write] = store.writes
    assert.deepEqual([write.name, write.status, 'payload' in write], ['authEvents', 'denied', false])
    assert.deepEqual(gate.calls, [['node-1', NOW]])
})

test('a delivery that already carries no value passes a revoked capability untouched', async () => {
    const { registry, store } = setup(['auditEvents'])
    const sink = sinkFor('authEvents')
    registry.register(sink)
    await registry.ingest(input({ authEvents: { status: 'denied', tier: 'medium' } }))
    assert.equal(sink.calls.ingest.length, 1)
    assert.equal(store.writes[0].status, 'denied')
    assert.deepEqual([...sink.calls.ingest[0].revoked], ['auditEvents'])
})

test('a section is delivered as before while its capability is granted', async () => {
    const { registry, store } = setup(['networkInventory'])
    const sink = sinkFor('authEvents')
    registry.register(sink)
    await registry.ingest(input({ authEvents: { status: 'ok', tier: 'medium', collectedAt: at, value: 'kept' } }))
    assert.equal(sink.calls.ingest.length, 1)
    assert.equal(store.writes[0].status, 'ok')
    assert.deepEqual(store.writes[0].payload, { value: 'kept' })
})

test('a section gated in part reaches its sink with the revoked set and is not withheld', async () => {
    const { registry, store } = setup(['trafficSummary'])
    const sink = sinkFor('serviceMap')
    registry.register(sink)
    await registry.ingest(input({ serviceMap: { status: 'ok', tier: 'slow', collectedAt: at, value: 'map' } }))
    assert.equal(store.writes[0].status, 'ok')
    assert.deepEqual([...sink.calls.ingest[0].revoked], ['trafficSummary'])
})

test('a section that is not opt-in never asks the gate and sees no revoked capability', async () => {
    const { registry, gate } = setup(['auditEvents'])
    const sink = sinkFor('uptimeChecks')
    registry.register(sink)
    await registry.ingest(input({ uptimeChecks: { status: 'ok', tier: 'medium', collectedAt: at } }))
    assert.deepEqual(gate.calls, [])
    assert.equal(sink.calls.ingest[0].revoked.size, 0)
})

test('the gate is asked once per sample and the capabilities section is handled first', async () => {
    const { registry, gate } = setup([])
    registry.register(sinkFor('authEvents'))
    registry.register(sinkFor('serviceMap'))
    registry.register(sinkFor('capabilities'))
    const client = recordingClient()
    await registry.ingest(
        input(
            {
                authEvents: { status: 'ok', collectedAt: at },
                serviceMap: { status: 'ok', collectedAt: at },
                capabilities: { status: 'ok', collectedAt: at },
            },
            client,
        ),
    )
    assert.equal(gate.calls.length, 1)
    assert.deepEqual(
        client.queries.filter((text) => text.startsWith('SAVEPOINT')),
        [
            'SAVEPOINT ingest_section_capabilities',
            'SAVEPOINT ingest_section_authEvents',
            'SAVEPOINT ingest_section_serviceMap',
        ],
    )
})

test('a registry without a gate delivers every section as it always did', async () => {
    const store = fakeStore()
    const registry = new SampleSectionRegistry(store, new SectionDrops())
    const sink = sinkFor('authEvents')
    registry.register(sink)
    await registry.ingest(input({ authEvents: { status: 'ok', collectedAt: at, value: 'x' } }))
    assert.equal(sink.calls.ingest.length, 1)
    assert.equal(sink.calls.ingest[0].revoked.size, 0)
})

test('a withdrawal clears the stored value of a whole section and tells the sink of every revoked capability', async () => {
    const { registry, store } = setup([])
    const audit = sinkFor('authEvents', { withdraw: async (withdrawal) => void audit.calls.withdrawn.push(withdrawal) })
    const map = sinkFor('serviceMap', { withdraw: async (withdrawal) => void map.calls.withdrawn.push(withdrawal) })
    registry.register(audit)
    registry.register(map)
    const client = recordingClient()
    const receivedAt = new Date(NOW)
    await registry.withdraw({
        client,
        nodeId: 'node-1',
        userId: 'user-1',
        capabilities: ['networkInventory', 'auditEvents', 'trafficSummary'],
        receivedAt,
    })
    assert.deepEqual(store.withdrawn, [
        ['node-1', ['listeners']],
        ['node-1', ['authEvents']],
    ])
    assert.deepEqual(audit.calls.withdrawn, [
        { client, nodeId: 'node-1', userId: 'user-1', capability: 'auditEvents', receivedAt },
    ])
    assert.deepEqual(
        map.calls.withdrawn.map(({ capability }) => capability),
        ['trafficSummary'],
    )
    assert.deepEqual(
        client.queries.filter((text) => text.startsWith('SAVEPOINT')),
        ['SAVEPOINT withdraw_listeners', 'SAVEPOINT withdraw_authEvents', 'SAVEPOINT withdraw_serviceMap'],
    )
})

test('a withdrawal that fails is rolled back on its own and never stops the others', async () => {
    const { registry, store, drops } = setup([])
    const broken = sinkFor('authEvents', {
        withdraw: async () => {
            throw new Error('boom')
        },
    })
    const map = sinkFor('serviceMap', { withdraw: async (withdrawal) => void map.calls.withdrawn.push(withdrawal) })
    registry.register(broken)
    registry.register(map)
    const client = recordingClient()
    await quietly(() =>
        registry.withdraw({
            client,
            nodeId: 'node-1',
            userId: 'user-1',
            capabilities: ['auditEvents', 'trafficSummary'],
            receivedAt: new Date(NOW),
        }),
    )
    assert.ok(client.queries.includes('ROLLBACK TO SAVEPOINT withdraw_authEvents'))
    assert.ok(client.queries.includes('RELEASE SAVEPOINT withdraw_serviceMap'))
    assert.equal(map.calls.withdrawn.length, 1)
    assert.equal(drops.snapshot()['authEvents:failed'], 1)
    assert.deepEqual(store.withdrawn, [['node-1', ['authEvents']]])
})

function capabilitiesSink({ stored }) {
    const withdrawals = []
    const nodes = { recordCapabilities: async () => stored }
    const registry = { withdraw: async (withdrawal) => void withdrawals.push(withdrawal) }
    return { withdrawals, sink: new CapabilitiesSink(nodes, registry) }
}

const capabilitiesContext = (policy) => ({
    client: recordingClient(),
    node: { id: 'node-1', user_id: 'user-1' },
    receivedAt: new Date(NOW),
    payload: reportWith(policy),
    meta: { status: 'ok' },
})

test('a stored report that switches an opt-in capability off withdraws it', async () => {
    const { sink, withdrawals } = capabilitiesSink({ stored: true })
    await sink.ingest(capabilitiesContext({ networkInventory: false, auditEvents: true, trafficSummary: false }))
    assert.equal(withdrawals.length, 1)
    assert.deepEqual(withdrawals[0].capabilities, ['networkInventory', 'trafficSummary'])
    assert.deepEqual([withdrawals[0].nodeId, withdrawals[0].userId], ['node-1', 'user-1'])
})

test('a report that was not stored, an older agent and a report that revokes nothing withdraw nothing', async () => {
    const ignored = capabilitiesSink({ stored: false })
    await ignored.sink.ingest(capabilitiesContext({ networkInventory: false }))
    const granted = capabilitiesSink({ stored: true })
    await granted.sink.ingest(capabilitiesContext({ networkInventory: true, vpnInventory: true }))
    await granted.sink.ingest(capabilitiesContext({}))
    const stale = capabilitiesSink({ stored: true })
    await stale.sink.ingest({ ...capabilitiesContext({ networkInventory: false }), meta: { status: 'stale' } })
    for (const { withdrawals } of [ignored, granted, stale]) assert.deepEqual(withdrawals, [])
})
