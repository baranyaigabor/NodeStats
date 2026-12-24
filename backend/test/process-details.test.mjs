import assert from 'node:assert/strict'
import test from 'node:test'
import { PROCESS_ACTION_FEATURE, PROCESS_DETAILS_FEATURE } from '@fullstack-starter/shared'
import { COMMAND_FAMILY_KINDS, commandFamily, needsControlChannel } from '../dist/monitor/control/command-types.js'
import { admitCommand } from '../dist/monitor/control/command-gate.js'
import { CommandService } from '../dist/monitor/control/command-service.js'
import { applyEvent } from '../dist/monitor/control/command-lifecycle.js'

const NODE_ID = '00000000-0000-4000-8000-000000000010'
const USER_ID = '00000000-0000-4000-8000-000000000020'

const baseRow = (now, overrides = {}) => ({
    id: NODE_ID,
    user_id: USER_ID,
    platform: 'linux',
    workload: null,
    task_state: {
        at: now,
        processes: [{ pid: 1, started: '10', name: 'systemd', cpu: 0, memory: 1000, canQuit: false }],
    },
    metrics: [],
    refresh_interval_ms: 2000,
    last_seen: new Date(now),
    capabilities: {
        version: 1,
        agentVersion: '0.3.0',
        policyRevision: 'b'.repeat(64),
        readOnly: true,
        policy: {
            taskManagement: true,
            workloadManagement: false,
            dockerControl: false,
            kubernetesControl: false,
            processRead: true,
            processKill: true,
            logRead: false,
            benchmark: false,
            stress: false,
            updater: false,
            cleanup: false,
            remoteExec: false,
        },
        engines: { docker: 'unknown', kubernetes: 'unknown', processes: 'denied' },
        reportedAt: new Date(now).toISOString(),
    },
    capabilities_seen_at: new Date(now),
    control_seen_at: new Date(now),
    ...overrides,
})

test('processDetails uses its own command family separate from process kills', () => {
    assert.equal(commandFamily('processDetails'), 'processRead')
    assert.equal(commandFamily('processForceQuit'), 'process')
    assert.equal(commandFamily('processAction'), 'process')
    assert.notEqual(commandFamily('processDetails'), commandFamily('processForceQuit'))
    assert.deepEqual(COMMAND_FAMILY_KINDS.processRead, ['processDetails'])
    assert.equal(needsControlChannel('processDetails'), true)
})

test('admitCommand allows processDetails in read-only mode even for canQuit: false processes', () => {
    const now = Date.now()
    const row = baseRow(now)
    const label = admitCommand(row, { kind: 'processDetails', args: { pid: 1, started: '10' } }, now)
    assert.equal(label, 'systemd')

    // processForceQuit is still blocked in read-only mode
    assert.throws(
        () => admitCommand(row, { kind: 'processForceQuit', args: { pid: 1, started: '10' } }, now),
        /read-only/i,
    )
})

test('CommandService rejects processDetails on older agents without processDetails.v1', async () => {
    const now = Date.now()
    const row = baseRow(now)
    const store = {
        transaction: async (fn) => fn({ query: async () => ({ rows: [] }) }),
        findByRequestKey: async () => undefined,
        sweepDue: async () => [],
        hasActive: async () => false,
        activeCount: async () => 0,
        insert: async () => {
            throw new Error('should not insert')
        },
    }
    const nodes = { loadForUser: async () => row }
    const registry = {
        get: () => ({ ready: true, features: new Set([PROCESS_ACTION_FEATURE]) }),
    }
    const service = new CommandService(store, nodes, { kick: () => {} }, {}, undefined, registry)

    assert.equal(service.supportsProcessDetails(NODE_ID), false)
    await assert.rejects(
        () => service.processDetails(USER_ID, NODE_ID, { pid: 1, started: '10' }),
        (error) => error?.getResponse?.()?.code === 'PROCESS_DETAILS_UNSUPPORTED',
    )

    registry.get = () => ({ ready: true, features: new Set([PROCESS_DETAILS_FEATURE]) })
    assert.equal(service.supportsProcessDetails(NODE_ID), true)
})

test('command lifecycle preserves validated processDetails output', () => {
    const now = new Date()
    const details = {
        pid: 1,
        started: '10',
        collectedAt: now.toISOString(),
        threads: { ok: true, value: 1 },
        openFiles: { ok: true, value: { count: 4 } },
        ports: { ok: false, reason: 'permission' },
        container: { ok: true, value: null },
        service: { ok: true, value: { manager: 'systemd', name: 'init.service' } },
        exe: { ok: true, value: '/sbin/init' },
        command: { ok: true, value: '/sbin/init' },
        priority: { ok: true, value: 0 },
    }
    const record = {
        id: '00000000-0000-4000-8000-000000000099',
        userId: USER_ID,
        nodeId: NODE_ID,
        kind: 'processDetails',
        args: { pid: 1, started: '10' },
        state: 'running',
        label: 'init',
        requestKey: null,
        requestedBy: USER_ID,
        channel: 'ws',
        attempts: 1,
        createdAt: now,
        expiresAt: new Date(now.getTime() + 10_000),
        sentAt: now,
        ackedAt: now,
        startedAt: now,
        timeoutAt: new Date(now.getTime() + 15_000),
        finishedAt: null,
        result: null,
        failureCode: null,
    }
    const applied = applyEvent(record, {
        type: 'result',
        at: now,
        status: 'succeeded',
        processDetails: details,
    })
    assert.equal(applied.applied, true)
    assert.deepEqual(applied.patch.result.processDetails, details)
})
