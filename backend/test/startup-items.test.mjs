import test from 'node:test'
import assert from 'node:assert/strict'
import {
    SAMPLE_SECTION_SCHEMAS,
    SECTION_CAPABILITIES,
    STARTUP_ITEMS_SECTION,
    capabilityGate,
} from '@fullstack-starter/shared'
import { buildNodeControlState, nodeCapabilityStatus } from '../dist/monitor/control/node-control-state.js'
import { toNodeSection } from '../dist/monitor/sections/section-view.js'

const NOW = Date.parse('2026-12-24T12:00:00Z')

const reportWith = (policy = {}, overrides = {}) => ({
    version: 1,
    agentVersion: '0.3.0',
    policyRevision: 'b'.repeat(64),
    readOnly: false,
    policy: {
        taskManagement: false,
        workloadManagement: false,
        dockerControl: false,
        kubernetesControl: false,
        processKill: false,
        logRead: false,
        benchmark: false,
        stress: false,
        updater: false,
        cleanup: false,
        remoteExec: false,
        ...policy,
    },
    engines: { docker: 'unknown', kubernetes: 'unknown', processes: 'available' },
    reportedAt: new Date(NOW - 5_000).toISOString(),
    ...overrides,
})

const nodeRow = (capabilities, seenAt = NOW - 5_000) => ({
    task_state: null,
    refresh_interval_ms: 2_000,
    last_seen: new Date(NOW - 1_000),
    capabilities,
    capabilities_seen_at: capabilities ? new Date(seenAt) : null,
    control_seen_at: new Date(NOW - 1_000),
})

test('startupItems schema is registered in SAMPLE_SECTION_SCHEMAS and validates payloads', () => {
    const schema = SAMPLE_SECTION_SCHEMAS[STARTUP_ITEMS_SECTION]
    assert.ok(schema)
    const parsed = schema.safeParse({
        platform: 'linux',
        items: [
            {
                id: 'systemdUnit:abcdef0123456789',
                name: 'cron.service',
                kind: 'systemdUnit',
                scope: 'system',
                enabled: true,
                running: true,
                pid: 456,
                changeable: false,
                changeReason: 'Needs administrator rights',
            },
        ],
        partialReasons: [],
        tier: 'slow',
        status: 'ok',
        collectedAt: new Date(NOW - 1_000).toISOString(),
        intervalMs: 3_600_000,
    })
    assert.equal(parsed.success, true)
})

test('nodeCapabilityStatus exposes startupInventory correctly for old, disabled, and enabled agents', () => {
    assert.equal(SECTION_CAPABILITIES.includes('startupInventory'), true)

    const oldStatus = nodeCapabilityStatus(buildNodeControlState(nodeRow(reportWith({})), NOW), NOW)
    assert.equal(oldStatus.effective.startupInventory, false)
    assert.equal(oldStatus.reasons.startupInventory, 'notSupported')

    const offStatus = nodeCapabilityStatus(
        buildNodeControlState(nodeRow(reportWith({ startupInventory: false })), NOW),
        NOW,
    )
    assert.equal(offStatus.effective.startupInventory, false)
    assert.equal(offStatus.reasons.startupInventory, 'capabilityMissing')
    assert.equal(capabilityGate(offStatus, 'startupInventory').visible, false)

    const onStatus = nodeCapabilityStatus(
        buildNodeControlState(nodeRow(reportWith({ startupInventory: true }, { readOnly: true })), NOW),
        NOW,
    )
    assert.equal(onStatus.effective.startupInventory, true)
    assert.equal(onStatus.reasons.startupInventory, undefined)
    assert.deepEqual(capabilityGate(onStatus, 'startupInventory'), { visible: true, enabled: true })
})

test('toNodeSection withholds startupItems when startupInventory is revoked', () => {
    const row = {
        name: 'startupItems',
        payload: { platform: 'darwin', items: [], partialReasons: [] },
        payload_kind: 'typed',
        status: 'ok',
        tier: 'slow',
        collected_at: new Date(NOW - 1_000),
        interval_ms: 3_600_000,
        partial: false,
        received_at: new Date(NOW - 500),
        section_version: 1,
    }
    const withheld = toNodeSection(row, NOW, new Set(['startupInventory']))
    assert.equal(withheld.state, 'denied')
    assert.equal(withheld.reason, 'capabilityMissing')
    assert.equal(withheld.capability, 'startupInventory')
    assert.equal('payload' in withheld, false)

    const allowed = toNodeSection(row, NOW, new Set())
    assert.equal(allowed.state, 'current')
    assert.deepEqual(allowed.payload, row.payload)
})
