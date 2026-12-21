import assert from 'node:assert/strict'
import test from 'node:test'
import {
    AgentCapabilitiesSchema,
    GATED_CAPABILITIES,
    SECTION_CAPABILITIES,
    TRAFFIC_SUMMARY_CAPABILITY,
    computeEffectiveCapabilities,
    capabilityForCommand,
    capabilityGate,
} from '@fullstack-starter/shared'
import { capabilityReport } from './support/control-client.mjs'
import { admitCommand } from '../dist/monitor/control/command-gate.js'
import { deliveryDenial } from '../dist/monitor/control/delivery-policy.js'
import {
    buildNodeControlState,
    exposeCapabilities,
    nodeCapabilityStatus,
    parseStoredCapabilities,
} from '../dist/monitor/control/node-control-state.js'

const now = Date.parse('2026-03-01T12:00:00.000Z')
const minutesAgo = (minutes) => new Date(now - minutes * 60_000)
const target = 'workload.docker.012345abcdef'
const process = { pid: 42, started: '100', name: 'Example', cpu: 1, memory: 1, canQuit: true }

const row = (overrides = {}) => ({
    id: '22222222-2222-4222-8222-222222222222',
    user_id: 'user',
    platform: 'linux',
    workload: null,
    task_state: null,
    metrics: [],
    refresh_interval_ms: 2000,
    last_seen: new Date(now - 1000),
    capabilities: null,
    capabilities_seen_at: null,
    control_seen_at: null,
    ...overrides,
})
const reported = (report, seenMinutesAgo = 1) => ({
    capabilities: report,
    capabilities_seen_at: minutesAgo(seenMinutesAgo),
})
const statusOf = (columns) => nodeCapabilityStatus(buildNodeControlState(row(columns), now), now)
const refusal = (fn) => {
    try {
        fn()
    } catch (error) {
        return { status: error.getStatus(), ...error.getResponse() }
    }
    return undefined
}
const forceQuit = { kind: 'processForceQuit', args: { pid: 42, started: '100' } }
const dockerStart = { kind: 'workloadAction', args: { target, operation: 'start' } }
const dockerLogs = { kind: 'workloadLogs', args: { target } }
const dockerMetrics = [
    { key: target + '.present', scope: 'Docker service', composeProject: 'app', composeService: 'web', value: 1 },
    { key: target + '.control', value: 1 },
]
const withTasks = { at: now - 500, processes: [process], control: { at: now - 500 } }

test('an agent that never reported capabilities keeps the behavior of the original endpoints', () => {
    const unknown = statusOf(row())
    assert.equal(unknown.state, 'unknown')
    assert.equal(unknown.effective.processKill, false)
    assert.equal(unknown.reasons.processKill, 'unknown')

    const legacy = statusOf(row({ task_state: withTasks }))
    assert.equal(legacy.state, 'legacy')
    assert.equal(legacy.effective.processKill, true)
    assert.equal(legacy.effective.dockerControl, true)
    assert.equal(legacy.effective.benchmark, false)
    assert.equal(legacy.reasons.benchmark, 'notSupported')
    assert.equal(legacy.readOnly, undefined)

    const staleSnapshot = statusOf(row({ task_state: { ...withTasks, at: now - 60_000, control: undefined } }))
    assert.equal(staleSnapshot.state, 'unknown')
})

test('a current report enables exactly what policy, engines and the read-only switch allow', () => {
    const status = statusOf(reported(capabilityReport({ policy: { benchmark: false } })))
    assert.equal(status.state, 'current')
    assert.deepEqual(
        [status.effective.processKill, status.effective.dockerControl, status.effective.logRead],
        [true, true, true],
    )
    assert.equal(status.effective.benchmark, false)
    assert.equal(status.reasons.benchmark, 'capabilityMissing')
    assert.equal(status.agentVersion, '9.9.9-test')
})

test('read-only mode blocks every write capability but still allows reading logs', () => {
    const status = statusOf(reported(capabilityReport({ readOnly: true })))
    for (const capability of ['processKill', 'dockerControl', 'kubernetesControl']) {
        assert.equal(status.effective[capability], false)
        assert.equal(status.reasons[capability], 'readOnly')
    }
    assert.equal(status.effective.logRead, true)
    assert.equal(status.readOnly, true)
})

test('engine problems are reported separately from missing permissions', () => {
    const status = statusOf(
        reported(capabilityReport({ engines: { docker: 'unavailable', kubernetes: 'denied', processes: 'unknown' } })),
    )
    assert.equal(status.reasons.dockerControl, 'engineUnavailable')
    assert.equal(status.reasons.kubernetesControl, 'engineDenied')
    assert.equal(status.reasons.processKill, 'engineUnknown')
    assert.equal(status.reasons.logRead, 'engineDenied')
})

test('the server never trusts the effective flags of the agent over its own computation', () => {
    const lying = capabilityReport({ readOnly: true, effective: { processKill: true, dockerControl: true } })
    assert.equal(statusOf(reported(lying)).effective.processKill, false)
    const strict = capabilityReport({ effective: { processKill: false } })
    assert.equal(statusOf(reported(strict)).effective.processKill, false)
})

test('a report that is older than three report intervals turns stale and blocks everything', () => {
    const fresh = statusOf(reported(capabilityReport(), 179))
    assert.equal(fresh.state, 'current')
    const stale = statusOf(reported(capabilityReport(), 181))
    assert.equal(stale.state, 'stale')
    assert.deepEqual(Object.keys(stale.effective).sort(), [...GATED_CAPABILITIES].sort())
    assert.equal(
        Object.values(stale.effective).every((allowed) => allowed === false),
        true,
    )
    assert.equal(stale.reasons.processKill, 'stale')
})

test('the connection flag follows the presence stamp', () => {
    assert.equal(statusOf(row()).connected, false)
    assert.equal(statusOf(row({ control_seen_at: new Date(now - 30_000) })).connected, true)
    assert.equal(statusOf(row({ control_seen_at: new Date(now - 120_000) })).connected, false)
})

test('an unparsable stored report counts as no report', () => {
    assert.equal(parseStoredCapabilities({ version: 2 }), null)
    assert.equal(parseStoredCapabilities(null), null)
    assert.equal(parseStoredCapabilities(capabilityReport()).version, 1)
})

test('submitting a command is refused with the most precise reason', () => {
    const ready = (overrides) => row({ task_state: withTasks, metrics: dockerMetrics, ...overrides })
    assert.equal(admitCommand(ready(), forceQuit, now), 'Example')
    assert.equal(admitCommand(ready(), dockerLogs, now), '')

    const notFound = refusal(() => admitCommand(undefined, forceQuit, now))
    assert.deepEqual([notFound.status, notFound.message], [404, 'Task Manager is unavailable for this node'])
    assert.equal(refusal(() => admitCommand(row({ platform: 'docker' }), dockerStart, now)).status, 404)
    assert.equal(refusal(() => admitCommand(row({ workload: 'docker' }), forceQuit, now)).status, 404)

    const offline = refusal(() => admitCommand(row(), forceQuit, now))
    assert.deepEqual(
        [offline.status, offline.code, offline.message],
        [409, 'CAPABILITY_UNKNOWN', 'Task Manager is offline or disabled'],
    )

    const readOnly = refusal(() => admitCommand(ready(reported(capabilityReport({ readOnly: true }))), forceQuit, now))
    assert.deepEqual([readOnly.status, readOnly.code], [403, 'CAPABILITY_READ_ONLY'])
    const missing = refusal(() =>
        admitCommand(ready(reported(capabilityReport({ policy: { processKill: false } }))), forceQuit, now),
    )
    assert.deepEqual([missing.status, missing.code], [403, 'CAPABILITY_MISSING'])
    const engine = refusal(() =>
        admitCommand(ready(reported(capabilityReport({ engines: { docker: 'unavailable' } }))), dockerStart, now),
    )
    assert.deepEqual([engine.status, engine.code], [409, 'ENGINE_UNAVAILABLE'])
    const stale = refusal(() => admitCommand(ready(reported(capabilityReport(), 200)), forceQuit, now))
    assert.deepEqual([stale.status, stale.code], [409, 'CAPABILITY_STALE'])
    assert.equal(admitCommand(ready(reported(capabilityReport({ readOnly: true }))), dockerLogs, now), '')
})

test('unreachable nodes and vanished targets are refused after the capability gate', () => {
    const base = { task_state: withTasks, metrics: dockerMetrics }
    const offline = reported(capabilityReport())
    const quiet = { ...offline, ...base, last_seen: new Date(now - 600_000) }
    assert.equal(refusal(() => admitCommand(row(quiet), dockerStart, now)).code, 'AGENT_OFFLINE')
    const connected = row({ ...quiet, control_seen_at: new Date(now - 1000) })
    assert.equal(admitCommand(connected, dockerStart, now), '')
    const gone = refusal(() =>
        admitCommand(row({ ...offline, ...base }), { ...forceQuit, args: { pid: 43, started: '1' } }, now),
    )
    assert.deepEqual([gone.status, gone.code], [409, 'TARGET_UNAVAILABLE'])
    const missingTarget = refusal(() =>
        admitCommand(row({ ...offline, task_state: withTasks, metrics: [] }), dockerStart, now),
    )
    assert.equal(missingTarget.code, 'TARGET_UNAVAILABLE')
})

test('queued commands are cancelled only when a current report denies them', () => {
    const denying = statusOf(reported(capabilityReport({ readOnly: true })))
    assert.equal(deliveryDenial(denying, forceQuit), 'readOnly')
    assert.equal(deliveryDenial(denying, dockerLogs), undefined)
    assert.equal(deliveryDenial(statusOf(reported(capabilityReport())), forceQuit), undefined)
    assert.equal(deliveryDenial(statusOf(reported(capabilityReport(), 500)), forceQuit), 'stale')
    assert.equal(deliveryDenial(statusOf(row({ task_state: withTasks })), forceQuit), undefined)
    assert.equal(deliveryDenial(statusOf(row()), forceQuit), undefined)
})

test('the node tree exposes capabilities only for nodes that reported them', () => {
    const treeNode = (columns) => ({
        id: 'node',
        refreshIntervalMs: 2000,
        lastSeen: new Date(now - 1000).toISOString(),
        capabilityReport: null,
        capabilitiesSeenAt: null,
        controlSeenAt: null,
        ...columns,
    })
    const plain = exposeCapabilities(treeNode(), now)
    assert.deepEqual(Object.keys(plain).toSorted(), ['id', 'lastSeen', 'refreshIntervalMs'])
    const exposed = exposeCapabilities(
        treeNode({
            capabilityReport: capabilityReport({ readOnly: true }),
            capabilitiesSeenAt: minutesAgo(1).toISOString(),
            controlSeenAt: new Date(now - 5000).toISOString(),
        }),
        now,
    )
    assert.equal(exposed.capabilities.state, 'current')
    assert.equal(exposed.capabilities.connected, true)
    assert.equal(exposed.capabilities.effective.processKill, false)
    assert.equal('capabilityReport' in exposed, false)
})

test('the UI gate hides what a host never offers and explains what is only unusable for now', () => {
    const view = (report, seenMinutesAgo) => statusOf(reported(report, seenMinutesAgo))
    assert.deepEqual(capabilityGate(undefined, 'processKill'), { visible: true, enabled: true })
    assert.deepEqual(capabilityGate(statusOf({}), 'processKill'), { visible: true, enabled: true })
    assert.deepEqual(capabilityGate(view(capabilityReport()), 'processKill'), { visible: true, enabled: true })
    assert.deepEqual(capabilityGate(view(capabilityReport({ readOnly: true })), 'processKill'), {
        visible: true,
        enabled: false,
        reason: 'The host is in read-only mode.',
    })
    assert.equal(capabilityGate(view(capabilityReport({ readOnly: true })), 'logRead').enabled, true)
    assert.equal(
        capabilityGate(view(capabilityReport({ policy: { processKill: false } })), 'processKill').visible,
        false,
    )
    assert.equal(capabilityGate(view(capabilityReport()), 'benchmark').visible, false)
    const unavailable = capabilityGate(view(capabilityReport({ engines: { docker: 'unavailable' } })), 'dockerControl')
    assert.deepEqual([unavailable.visible, unavailable.enabled], [true, false])
    const stale = capabilityGate(view(capabilityReport(), 300), 'processKill')
    assert.deepEqual([stale.visible, stale.enabled], [true, false])
})

test('the section capabilities stay unknown for an old agent, follow the policy and ignore read-only mode', () => {
    const view = (report, seenMinutesAgo) => statusOf(reported(report, seenMinutesAgo))
    const old = view(capabilityReport())
    for (const name of SECTION_CAPABILITIES) {
        assert.equal(old.effective[name], false)
        assert.equal(old.reasons[name], 'notSupported')
        assert.equal(capabilityGate(old, name).visible, false)
    }
    const policy = { networkInventory: true, vpnInventory: false, auditEvents: true }
    const current = view(capabilityReport({ readOnly: true, policy }))
    assert.deepEqual(
        [current.effective.networkInventory, current.effective.vpnInventory, current.effective.auditEvents],
        [true, false, true],
    )
    assert.deepEqual(
        [current.reasons.networkInventory, current.reasons.vpnInventory, current.reasons.auditEvents],
        [undefined, 'capabilityMissing', undefined],
    )
    assert.equal(current.effective.processKill, false)
    assert.deepEqual(capabilityGate(current, 'networkInventory'), { visible: true, enabled: true })
    assert.equal(capabilityGate(current, 'vpnInventory').visible, false)
    const stale = view(capabilityReport({ policy }), 300)
    assert.equal(stale.reasons.networkInventory, 'stale')
    assert.equal(capabilityGate(stale, 'networkInventory').visible, true)
    assert.equal(capabilityGate(stale, 'networkInventory').enabled, false)
    const never = statusOf({})
    assert.equal(never.reasons.networkInventory, 'unknown')
})

test('the policy keeps an absent section capability absent and the agent effective flags cannot clear it', () => {
    const parsed = AgentCapabilitiesSchema.parse(capabilityReport())
    for (const name of SECTION_CAPABILITIES) assert.equal(name in parsed.policy, false)
    assert.equal(computeEffectiveCapabilities(parsed).networkInventory, false)
    const reportedByAgent = AgentCapabilitiesSchema.parse(
        capabilityReport({ policy: { vpnInventory: true }, effective: { processKill: true } }),
    )
    assert.equal(reportedByAgent.policy.vpnInventory, true)
    assert.equal(computeEffectiveCapabilities(reportedByAgent).vpnInventory, true)
    assert.equal(computeEffectiveCapabilities(reportedByAgent).auditEvents, false)
    const denied = AgentCapabilitiesSchema.parse(
        capabilityReport({ policy: { vpnInventory: true }, effective: { vpnInventory: false } }),
    )
    assert.equal(computeEffectiveCapabilities(denied).vpnInventory, false)
})

test('trafficSummary is an opt-in read capability that is off by default and survives read-only mode', () => {
    assert.equal(SECTION_CAPABILITIES.includes(TRAFFIC_SUMMARY_CAPABILITY), true)
    assert.equal(GATED_CAPABILITIES.includes(TRAFFIC_SUMMARY_CAPABILITY), true)
    const view = (report) => statusOf(reported(report))
    const old = view(capabilityReport())
    assert.deepEqual([old.effective.trafficSummary, old.reasons.trafficSummary], [false, 'notSupported'])
    const off = view(capabilityReport({ policy: { trafficSummary: false } }))
    assert.deepEqual([off.effective.trafficSummary, off.reasons.trafficSummary], [false, 'capabilityMissing'])
    assert.equal(capabilityGate(off, 'trafficSummary').visible, false)
    const granted = view(capabilityReport({ readOnly: true, policy: { trafficSummary: true } }))
    assert.deepEqual([granted.effective.trafficSummary, granted.reasons.trafficSummary], [true, undefined])
    assert.deepEqual(capabilityGate(granted, 'trafficSummary'), { visible: true, enabled: true })
    assert.equal(granted.effective.networkInventory, false)
})

test('the policy of the agent report carries trafficSummary and the reported effective flag cannot grant it', () => {
    const parsed = AgentCapabilitiesSchema.parse(capabilityReport({ policy: { trafficSummary: true } }))
    assert.equal(parsed.policy.trafficSummary, true)
    assert.equal(computeEffectiveCapabilities(parsed).trafficSummary, true)
    const withheld = AgentCapabilitiesSchema.parse(
        capabilityReport({ policy: { trafficSummary: true }, effective: { trafficSummary: false } }),
    )
    assert.equal(withheld.effective.trafficSummary, false)
    assert.equal(computeEffectiveCapabilities(withheld).trafficSummary, false)
    const claimed = AgentCapabilitiesSchema.parse(
        capabilityReport({ policy: { trafficSummary: false }, effective: { trafficSummary: true } }),
    )
    assert.equal(computeEffectiveCapabilities(claimed).trafficSummary, false)
})

test('stopping a benchmark needs a live control channel but no capability', () => {
    const stop = { kind: 'cancelBenchmark', args: { runId: '00000000-0000-4000-8000-0000000000aa' } }
    const start = { kind: 'runBenchmark', args: { runId: '00000000-0000-4000-8000-0000000000aa' } }
    const connected = { task_state: withTasks, control_seen_at: new Date(now - 1000) }
    const readOnly = reported(capabilityReport({ readOnly: true, policy: { benchmark: true } }))
    assert.equal(capabilityForCommand(stop), null)
    assert.equal(capabilityForCommand(start), 'benchmark')
    assert.equal(admitCommand(row({ ...readOnly, ...connected }), stop, now), 'Benchmark cancellation')
    assert.equal(
        admitCommand(row({ ...reported(capabilityReport(), 500), ...connected }), stop, now),
        'Benchmark cancellation',
    )
    assert.equal(
        refusal(() => admitCommand(row({ ...readOnly, ...connected }), start, now)).code,
        'CAPABILITY_READ_ONLY',
    )
    const offline = refusal(() => admitCommand(row({ ...readOnly, task_state: withTasks }), stop, now))
    assert.deepEqual([offline.status, offline.code], [409, 'AGENT_OFFLINE'])
    assert.equal(deliveryDenial(statusOf(row({ ...readOnly, ...connected })), stop), undefined)
    assert.equal(deliveryDenial(statusOf(row({ ...readOnly, ...connected })), start), 'readOnly')
})

test('a stress or stability run is gated by the stress capability and never by the benchmark one', () => {
    const runId = '00000000-0000-4000-8000-0000000000aa'
    const stress = { kind: 'runBenchmark', args: { runId, mode: 'stress', durationSeconds: 30 } }
    const standard = { kind: 'runBenchmark', args: { runId } }
    const connected = { task_state: withTasks, control_seen_at: new Date(now - 1000) }
    const benchmarkOnly = reported(capabilityReport({ policy: { benchmark: true } }))
    const stressOnly = reported(capabilityReport({ policy: { stress: true } }))
    assert.equal(admitCommand(row({ ...benchmarkOnly, ...connected }), standard, now), 'Benchmark')
    assert.equal(refusal(() => admitCommand(row({ ...benchmarkOnly, ...connected }), stress, now)).status, 403)
    assert.equal(admitCommand(row({ ...stressOnly, ...connected }), stress, now), 'Benchmark')
    assert.equal(refusal(() => admitCommand(row({ ...stressOnly, ...connected }), standard, now)).status, 403)
    assert.equal(statusOf({ ...stressOnly }).effective.stress, true)
    assert.equal(statusOf({ ...benchmarkOnly }).effective.stress, false)
})
