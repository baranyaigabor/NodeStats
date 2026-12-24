import test from 'node:test'
import assert from 'node:assert/strict'
import {
    SAMPLE_SECTION_SCHEMAS,
    SECTION_CAPABILITIES,
    SECTION_CAPABILITY_SECTIONS,
    STARTUP_INVENTORY_CAPABILITY,
    STARTUP_INVENTORY_CONFIG_KEY,
    STARTUP_ITEMS_SECTION,
    StartupItemSchema,
    StartupItemsPayloadSchema,
    StartupItemsSectionSchema,
    WHOLE_SECTION_CAPABILITIES,
    capabilityDenial,
    computeEffectiveCapabilities,
    wholeSectionCapabilityOf,
} from '../dist/index.js'

const baseReport = (policy = {}, overrides = {}) => ({
    version: 1,
    agentVersion: '0.3.0',
    policyRevision: 'a'.repeat(64),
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
    reportedAt: '2026-12-24T12:00:00Z',
    ...overrides,
})

test('startupInventory capability constants and section gating match the contract', () => {
    assert.equal(STARTUP_ITEMS_SECTION, 'startupItems')
    assert.equal(STARTUP_INVENTORY_CAPABILITY, 'startupInventory')
    assert.equal(STARTUP_INVENTORY_CONFIG_KEY, 'allow_startup_inventory')
    assert.equal(SECTION_CAPABILITIES.includes('startupInventory'), true)
    assert.equal(WHOLE_SECTION_CAPABILITIES.includes('startupInventory'), true)
    assert.equal(SECTION_CAPABILITY_SECTIONS.startupInventory, 'startupItems')
    assert.equal(wholeSectionCapabilityOf('startupItems'), 'startupInventory')
    assert.equal(Object.hasOwn(SAMPLE_SECTION_SCHEMAS, 'startupItems'), true)
})

test('startupInventory is absent as notSupported, false as capabilityMissing, and survives read-only mode', () => {
    assert.equal(capabilityDenial(baseReport(), 'startupInventory'), 'notSupported')
    assert.equal(capabilityDenial(baseReport({ startupInventory: false }), 'startupInventory'), 'capabilityMissing')
    assert.equal(
        capabilityDenial(baseReport({ startupInventory: true }, { readOnly: true }), 'startupInventory'),
        undefined,
    )
    assert.equal(
        computeEffectiveCapabilities(baseReport({ startupInventory: true }, { readOnly: true })).startupInventory,
        true,
    )
})

test('StartupItemSchema and StartupItemsPayloadSchema validate valid items and reject invalid kinds', () => {
    const item = StartupItemSchema.parse({
        id: 'launchAgent:0123456789abcdef',
        name: 'com.example.helper',
        kind: 'launchAgent',
        publisher: 'com.example',
        path: '/Applications/Example.app/Contents/MacOS/helper',
        scope: 'user',
        enabled: true,
        running: true,
        pid: 1234,
        changeable: false,
        changeReason: 'Needs administrator rights',
    })
    assert.equal(item.kind, 'launchAgent')

    const payload = StartupItemsPayloadSchema.parse({
        platform: 'darwin',
        items: [item],
        partialReasons: [],
        total: 1,
    })
    assert.equal(payload.items.length, 1)

    const section = StartupItemsSectionSchema.parse({
        ...payload,
        tier: 'slow',
        status: 'ok',
        collectedAt: '2026-12-24T12:00:00Z',
        intervalMs: 3_600_000,
    })
    assert.equal(section.status, 'ok')

    assert.equal(
        StartupItemSchema.safeParse({
            ...item,
            kind: 'unknownKind',
        }).success,
        false,
    )
})
