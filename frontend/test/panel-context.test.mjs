import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const monitor = new URL('../src/components/monitor/', import.meta.url)
const replacements = {
    './sections.css': {},
    './section-http': { httpSectionTransport: { list: async () => [], read: async () => undefined } },
}
const load = (name) => loadTsModule(new URL(name, monitor), replacements)

const { accessiblePanels, buildPanelContext, needsSource, panelScopeOf } = load('sections/panel-context.ts')
const { cleanupPanel } = load('cleanup/cleanup-panel.ts')
const { benchmarkPanel } = load('benchmark/benchmark-panel.ts')
const { driftLogPanel } = load('drift/drift-panels.ts')
const { processWatchPanel } = load('process-watch/process-watch-panel.ts')
const { listeningPortsPanel, auditEventsPanel } = load('network/network-panels.ts')

const resource = (name) => ({
    status: 'ready',
    sections: [{ name, freshness: 'current', partial: false, payload: {} }],
    observation: { fetchedAt: 10, validUntil: 20 },
})
const own = resource('listeners')
const paired = resource('cleanupInventory')
const localView = { state: 'current', connected: false, effective: {}, reasons: { auditEvents: 'capabilityMissing' } }
const serverView = { state: 'current', connected: true, effective: { cleanup: true }, reasons: {} }
const sources = { own, paired, localView, nowMs: 5 }
const machine = (overrides = {}) => ({
    nodeId: 'this-machine',
    local: true,
    platform: 'darwin',
    paired: { nodeId: 'paired-1', capabilities: serverView },
    ...overrides,
})

test('on a paired local machine the server backed panels read the paired node with its capability view', () => {
    for (const panel of [driftLogPanel, processWatchPanel]) {
        const context = buildPanelContext(panel, machine(), sources)
        assert.equal(context.scope.nodeId, 'paired-1', panel.id)
        assert.equal(context.scope.local, false, panel.id)
        assert.equal(context.resource, paired, panel.id)
        assert.equal(context.capabilities, serverView, panel.id)
        assert.equal(context.hostNodeId, 'this-machine', panel.id)
        assert.equal(context.nowMs, 10, panel.id)
    }
})

test('on a paired local machine every other panel, the cleanup and the benchmark with their local transport included, keeps reading the local collector and its derived view', () => {
    for (const panel of [cleanupPanel, benchmarkPanel, listeningPortsPanel, auditEventsPanel]) {
        const context = buildPanelContext(panel, machine(), sources)
        assert.equal(context.scope.nodeId, 'this-machine', panel.id)
        assert.equal(context.scope.local, true, panel.id)
        assert.equal(context.resource, own, panel.id)
        assert.equal(context.capabilities, localView, panel.id)
    }
})

test('without a paired node the server backed panels stay on the local machine, which explains what it needs', () => {
    const context = buildPanelContext(driftLogPanel, machine({ paired: undefined }), sources)
    assert.equal(context.scope.nodeId, 'this-machine')
    assert.equal(context.scope.local, true)
    assert.equal(context.resource, own)
})

test('a server node reads itself and its own capability view for every panel', () => {
    const node = { nodeId: 'node-1', local: false, capabilities: serverView, paired: { nodeId: 'paired-1' } }
    for (const panel of [cleanupPanel, listeningPortsPanel]) {
        const context = buildPanelContext(panel, node, { ...sources, localView: undefined })
        assert.equal(context.scope, node, panel.id)
        assert.equal(context.resource, own, panel.id)
        assert.equal(context.capabilities, serverView, panel.id)
    }
})

test('each source is read only while a panel needs it', () => {
    const scope = machine()
    const panels = [driftLogPanel, listeningPortsPanel]
    assert.equal(needsSource(panels, scope, true), true)
    assert.equal(needsSource(panels, scope, false), true)
    assert.equal(needsSource([driftLogPanel], scope, false), false)
    assert.equal(needsSource([listeningPortsPanel], scope, true), false)
    assert.equal(needsSource([cleanupPanel, benchmarkPanel], scope, true), false, 'they have their own local transport')
    assert.equal(needsSource([cleanupPanel], scope, false), true)
    assert.equal(needsSource([driftLogPanel], machine({ paired: undefined }), true), false)
    assert.equal(needsSource([driftLogPanel], machine({ paired: undefined }), false), true)
})

test('the capability gate of a server backed panel uses the paired node', () => {
    const gated = { ...driftLogPanel, requiresCapability: 'benchmark' }
    const denied = {
        state: 'current',
        connected: true,
        effective: { benchmark: false },
        reasons: { benchmark: 'capabilityMissing' },
    }
    assert.equal(accessiblePanels([gated], machine({ paired: { nodeId: 'paired-1', capabilities: denied } })).length, 0)
    assert.equal(accessiblePanels([gated], machine()).length, 1)
    assert.equal(panelScopeOf(gated, machine()).nodeId, 'paired-1')
    assert.equal(panelScopeOf(listeningPortsPanel, machine()).nodeId, 'this-machine')
})
