import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const lib = new URL('../src/lib/monitor/sections/', import.meta.url)
const monitor = new URL('../src/components/monitor/', import.meta.url)
const { localCapabilityView } = loadTsModule(new URL('local-capability-view.ts', lib))
const { readPolicyFlag } = loadTsModule(new URL('insights/opt-in.ts', monitor))

const report = (policy = {}, overrides = {}) => ({
    version: 1,
    agentVersion: '0.3.0',
    policyRevision: 'a'.repeat(64),
    readOnly: false,
    policy: {
        taskManagement: true,
        workloadManagement: true,
        dockerControl: true,
        kubernetesControl: true,
        processKill: true,
        logRead: true,
        benchmark: false,
        updater: false,
        cleanup: false,
        serviceControl: false,
        remoteExec: false,
        networkInventory: false,
        vpnInventory: false,
        auditEvents: false,
        trafficSummary: false,
        startupInventory: true,
        ...policy,
    },
    engines: { docker: 'available', kubernetes: 'unavailable', processes: 'available' },
    reportedAt: '2026-12-15T09:00:00.000000Z',
    ...overrides,
})
const section = (payload, overrides = {}) => ({
    name: 'capabilities',
    freshness: 'current',
    partial: false,
    payload,
    ...overrides,
})

test('the capabilities section of the collector becomes the capability view of the local machine', () => {
    const view = localCapabilityView([section(report({ networkInventory: true }))])
    assert.equal(view.state, 'current')
    assert.equal(view.connected, false)
    assert.equal(view.agentVersion, '0.3.0')
    assert.equal(view.readOnly, false)
    assert.equal(view.effective.networkInventory, true)
    assert.equal(view.effective.auditEvents, false)
    assert.equal(view.reasons.auditEvents, 'capabilityMissing')
    assert.equal(view.reasons.networkInventory, undefined)
    assert.equal(view.effective.cleanup, false)
    assert.equal(view.reasons.cleanup, 'capabilityMissing')
})

test('the engines and the read-only override are applied like the server applies them', () => {
    const view = localCapabilityView([section(report({}, { readOnly: true }))])
    assert.equal(view.reasons.processKill, 'readOnly')
    assert.equal(view.effective.processKill, false)
    assert.equal(view.reasons.kubernetesControl, 'readOnly')
    const engines = localCapabilityView([section(report())])
    assert.equal(engines.effective.dockerControl, true)
    assert.equal(engines.reasons.kubernetesControl, 'engineUnavailable')
})

test('the policy flags of the local machine read as on or off and never as unreported', () => {
    const view = localCapabilityView([section(report({ networkInventory: true }))])
    assert.equal(readPolicyFlag(view, 'networkInventory'), 'on')
    assert.equal(readPolicyFlag(view, 'auditEvents'), 'off')
    assert.equal(readPolicyFlag(view, 'trafficSummary'), 'off')
})

test('a flag the report does not name stays unreported instead of off', () => {
    const { networkInventory, ...older } = report().policy
    assert.equal(networkInventory, false)
    const view = localCapabilityView([section({ ...report(), policy: older })])
    assert.equal(readPolicyFlag(view, 'networkInventory'), 'unreported')
})

test('no view is derived from a section that is missing, old or not a capability report', () => {
    assert.equal(localCapabilityView([]), undefined)
    assert.equal(localCapabilityView([section(report(), { freshness: 'stale' })]), undefined)
    assert.equal(localCapabilityView([section(undefined, { freshness: 'unknown' })]), undefined)
    assert.equal(localCapabilityView([section({ version: 1, policy: 'yes' })]), undefined)
    assert.equal(
        localCapabilityView([{ name: 'listeners', freshness: 'current', partial: false, payload: {} }]),
        undefined,
    )
})

test('without a view the local flags read as a host that predates the capability report', () => {
    assert.equal(readPolicyFlag(localCapabilityView([]), 'networkInventory'), 'legacy')
})
