import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const model = loadTsModule(new URL('../src/components/monitor/tasks/startup-items-model.ts', import.meta.url))

const sampleItems = [
    {
        id: 'launchAgent:1',
        name: 'com.acme.helper',
        kind: 'launchAgent',
        publisher: 'com.acme',
        path: '/Applications/Acme.app/Contents/MacOS/helper',
        scope: 'user',
        enabled: true,
        running: true,
        pid: 412,
        changeable: true,
    },
    {
        id: 'xdgAutostart:2',
        name: 'Notes',
        kind: 'xdgAutostart',
        path: '/usr/bin/notes',
        scope: 'user',
        enabled: false,
        running: false,
        changeable: true,
    },
    {
        id: 'launchDaemon:3',
        name: 'com.nodestats.agent',
        kind: 'launchDaemon',
        publisher: 'com.nodestats',
        path: '/Library/Application Support/NodeStats/nodestats',
        scope: 'system',
        enabled: true,
        running: true,
        pid: 99,
        changeable: false,
        changeReason: 'Protected: NodeStats itself',
    },
]

test('summarizeStartupItems counts scopes, enabled/disabled, running, and read-only items', () => {
    assert.deepEqual(model.summarizeStartupItems(sampleItems), {
        total: 3,
        user: 2,
        system: 1,
        enabled: 2,
        disabled: 1,
        running: 2,
        readOnly: 1,
    })
})

test('filterStartupItems filters by query, scope, and status', () => {
    assert.equal(model.filterStartupItems(sampleItems, '', 'user', 'all').length, 2)
    assert.equal(model.filterStartupItems(sampleItems, '', 'system', 'all').length, 1)
    assert.equal(model.filterStartupItems(sampleItems, '', 'all', 'disabled').length, 1)
    assert.equal(model.filterStartupItems(sampleItems, '', 'all', 'running').length, 2)
    assert.deepEqual(
        model.filterStartupItems(sampleItems, '412', 'all', 'all').map((item) => item.id),
        ['launchAgent:1'],
    )
    assert.deepEqual(
        model.filterStartupItems(sampleItems, 'protected: nodestats', 'all', 'all').map((item) => item.id),
        ['launchDaemon:3'],
    )
    assert.deepEqual(
        model.filterStartupItems(sampleItems, 'xdg autostart', 'all', 'all').map((item) => item.id),
        ['xdgAutostart:2'],
    )
})

test('groupStartupItems partitions items by scope preserving order', () => {
    const grouped = model.groupStartupItems(sampleItems)
    assert.deepEqual(
        grouped.user.map((item) => item.id),
        ['launchAgent:1', 'xdgAutostart:2'],
    )
    assert.deepEqual(
        grouped.system.map((item) => item.id),
        ['launchDaemon:3'],
    )
})

test('startupCapabilityState reads enabled, disabled, unreported, and legacy states', () => {
    assert.equal(model.startupCapabilityState(undefined), 'legacy')
    assert.equal(
        model.startupCapabilityState({
            state: 'stale',
            connected: true,
            effective: { startupInventory: true },
            reasons: {},
        }),
        'unreported',
    )
    assert.equal(
        model.startupCapabilityState({
            state: 'current',
            connected: true,
            effective: { startupInventory: true },
            reasons: {},
        }),
        'enabled',
    )
    assert.equal(
        model.startupCapabilityState({
            state: 'current',
            connected: true,
            effective: { startupInventory: false },
            reasons: { startupInventory: 'capabilityMissing' },
        }),
        'disabled',
    )
    assert.equal(
        model.startupCapabilityState({
            state: 'current',
            connected: true,
            effective: { startupInventory: false },
            reasons: { startupInventory: 'notSupported' },
        }),
        'unreported',
    )
})

test('parseStartupItems validates section payload and ignores non-data freshness states', () => {
    assert.equal(
        model.parseStartupItems({
            name: 'startupItems',
            freshness: 'denied',
            partial: false,
            payload: { platform: 'darwin', items: sampleItems, partialReasons: [] },
        }),
        undefined,
    )
    const parsed = model.parseStartupItems({
        name: 'startupItems',
        freshness: 'current',
        partial: false,
        payload: { platform: 'darwin', items: sampleItems, partialReasons: ['Could not read /Library/LaunchDaemons'] },
    })
    assert.equal(parsed?.items.length, 3)
    assert.deepEqual(parsed?.partialReasons, ['Could not read /Library/LaunchDaemons'])
})

test('isMacOsPlatform and formatStartupKind map known values', () => {
    assert.equal(model.isMacOsPlatform('darwin'), true)
    assert.equal(model.isMacOsPlatform('macOS 15.2'), true)
    assert.equal(model.isMacOsPlatform('linux'), false)
    assert.equal(model.isMacOsPlatform('windows'), false)
    assert.equal(model.formatStartupKind('launchAgent'), 'LaunchAgent')
    assert.equal(model.formatStartupKind('systemdUnit'), 'systemd unit')
    assert.equal(model.formatStartupKind('registryRun'), 'Registry Run')
})

test('startupActionGate handles feature support, read-only mode, capability off, and enabled state', () => {
    const baseCaps = {
        state: 'current',
        connected: true,
        readOnly: false,
        effective: { startupInventory: true, serviceControl: true },
        reasons: {},
    }
    assert.equal(model.startupActionGate(baseCaps, { local: false, supported: false }).visible, false)
    assert.equal(model.startupActionGate(baseCaps, { local: false, supported: true }).enabled, true)
    assert.equal(
        model.startupActionGate({ ...baseCaps, connected: false }, { local: true, supported: false }).enabled,
        true,
    )
    const ro = model.startupActionGate({ ...baseCaps, readOnly: true }, { local: false, supported: true })
    assert.equal(ro.visible, true)
    assert.equal(ro.enabled, false)
    assert.match(ro.reason, /read-only/i)

    const off = model.startupActionGate(
        {
            ...baseCaps,
            effective: { startupInventory: true, serviceControl: false },
            reasons: { serviceControl: 'capabilityMissing' },
        },
        { local: true, supported: false },
    )
    assert.equal(off.visible, false)
    assert.equal(off.enabled, false)
    assert.match(off.reason, /allow_service_control/)
})

test('isServiceStartupItem and applyObservedStartupStates reflect observed host state', () => {
    assert.equal(model.isServiceStartupItem({ kind: 'launchAgent' }), true)
    assert.equal(model.isServiceStartupItem({ kind: 'systemdUnit' }), true)
    assert.equal(model.isServiceStartupItem({ kind: 'xdgAutostart' }), false)
    assert.equal(model.isServiceStartupItem({ kind: 'registryRun' }), false)

    const merged = model.applyObservedStartupStates(sampleItems, {
        'launchAgent:1': { enabled: false, running: false },
    })
    assert.equal(merged[0].enabled, false)
    assert.equal(merged[0].running, false)
    assert.equal(merged[0].pid, undefined)
    assert.equal(merged[1].enabled, false)
})
