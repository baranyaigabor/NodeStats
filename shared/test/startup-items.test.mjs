import test from 'node:test'
import assert from 'node:assert/strict'
import {
    CONTROL_CAPABILITIES,
    ControlCommandRequestSchema,
    SAMPLE_SECTION_SCHEMAS,
    SECTION_CAPABILITIES,
    SECTION_CAPABILITY_SECTIONS,
    SERVICE_CONTROL_CAPABILITY,
    SERVICE_CONTROL_CONFIG_KEY,
    STARTUP_INVENTORY_CAPABILITY,
    STARTUP_INVENTORY_CONFIG_KEY,
    STARTUP_ITEM_ACTION_FEATURE,
    STARTUP_ITEMS_SECTION,
    SUPPORTED_COMMAND_KINDS,
    StartupItemActionArgsSchema,
    StartupItemActionResultSchema,
    StartupItemSchema,
    StartupItemsPayloadSchema,
    StartupItemsSectionSchema,
    WHOLE_SECTION_CAPABILITIES,
    WRITE_CAPABILITIES,
    capabilityDenial,
    capabilityForCommand,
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
        serviceControl: false,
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

test('serviceControl is a write capability blocked by read-only mode and gates startupItemAction', () => {
    assert.equal(SERVICE_CONTROL_CAPABILITY, 'serviceControl')
    assert.equal(SERVICE_CONTROL_CONFIG_KEY, 'allow_service_control')
    assert.equal(STARTUP_ITEM_ACTION_FEATURE, 'startupItemAction.v1')
    assert.equal(CONTROL_CAPABILITIES.includes('serviceControl'), true)
    assert.equal(WRITE_CAPABILITIES.includes('serviceControl'), true)
    assert.equal(SUPPORTED_COMMAND_KINDS.includes('startupItemAction'), true)

    assert.equal(capabilityDenial(baseReport(), 'serviceControl'), 'capabilityMissing')
    assert.equal(capabilityDenial(baseReport({ serviceControl: true }), 'serviceControl'), undefined)
    assert.equal(
        capabilityDenial(baseReport({ serviceControl: true }, { readOnly: true }), 'serviceControl'),
        'readOnly',
    )
    assert.equal(
        computeEffectiveCapabilities(baseReport({ serviceControl: true }, { readOnly: true })).serviceControl,
        false,
    )
    assert.equal(computeEffectiveCapabilities(baseReport({ serviceControl: true })).serviceControl, true)

    const request = ControlCommandRequestSchema.parse({
        kind: 'startupItemAction',
        args: { id: 'launchAgent:0123456789abcdef', action: 'disable' },
    })
    assert.equal(capabilityForCommand(request), 'serviceControl')
    assert.equal(
        StartupItemActionArgsSchema.safeParse({
            id: 'launchAgent:0123456789abcdef',
            action: 'delete',
        }).success,
        false,
    )
    assert.equal(
        StartupItemActionArgsSchema.safeParse({
            id: 'launchAgent:0123456789abcdef',
            action: 'enable',
            extra: true,
        }).success,
        false,
    )
    const result = StartupItemActionResultSchema.parse({
        status: 'done',
        itemId: 'launchAgent:0123456789abcdef',
        action: 'disable',
        observed: { enabled: false, running: false },
    })
    assert.equal(result.observed?.enabled, false)
})
