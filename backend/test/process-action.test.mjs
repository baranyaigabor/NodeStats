import assert from 'node:assert/strict'
import test from 'node:test'
import { PROCESS_ACTION_FEATURE } from '@fullstack-starter/shared'
import { admitCommand } from '../dist/monitor/control/command-gate.js'
import { commandFamily, needsControlChannel } from '../dist/monitor/control/command-types.js'
import { legacyTaskJob } from '../dist/monitor/control/legacy-projection.js'
import { CommandService } from '../dist/monitor/control/command-service.js'

const NODE_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const CMD_ID = '33333333-3333-4333-8333-333333333333'

function makeNode(overrides = {}) {
    const now = Date.now()
    return {
        id: NODE_ID,
        user_id: USER_ID,
        platform: 'macos',
        workload: null,
        refresh_interval_ms: 2000,
        last_seen: new Date(now),
        control_seen_at: new Date(now),
        capabilities_seen_at: new Date(now),
        capabilities: {
            version: 1,
            agentVersion: '0.3.0',
            policyRevision: 'a'.repeat(64),
            readOnly: false,
            policy: {
                taskManagement: true,
                workloadManagement: false,
                dockerControl: false,
                kubernetesControl: false,
                processKill: true,
                logRead: false,
                benchmark: false,
                stress: false,
                updater: false,
                cleanup: false,
                remoteExec: false,
            },
            engines: { docker: 'unavailable', kubernetes: 'unavailable', processes: 'available' },
            effective: {
                processKill: true,
                dockerControl: false,
                kubernetesControl: false,
                logRead: false,
                benchmark: false,
                stress: false,
                updater: false,
                cleanup: false,
            },
            reportedAt: new Date(now).toISOString(),
        },
        metrics: [],
        task_state: {
            at: now,
            processes: [{ pid: 42, started: '100', name: 'Editor', cpu: 5, memory: 2048, canQuit: true }],
        },
        ...overrides,
    }
}

test('processAction shares the process family and requires a connected control channel', () => {
    assert.equal(commandFamily('processAction'), 'process')
    assert.equal(needsControlChannel('processAction'), true)
    assert.equal(needsControlChannel('processForceQuit'), false)
})

test('admitCommand gates processAction on processKill, connection, and target identity', () => {
    const now = Date.now()
    const node = makeNode()
    const req = {
        kind: 'processAction',
        args: { pid: 42, started: '100', action: 'quit', scope: 'process' },
    }
    assert.equal(admitCommand(node, req, now), 'Editor')

    // Offline control channel is refused even if HTTP last_seen is fresh.
    assert.throws(
        () => admitCommand({ ...node, control_seen_at: null }, req, now),
        (err) => {
            return err?.response?.code === 'AGENT_OFFLINE'
        },
    )

    // Read-only mode refuses processAction.
    assert.throws(
        () => admitCommand({ ...node, capabilities: { ...node.capabilities, readOnly: true } }, req, now),
        (err) => err?.response?.code === 'CAPABILITY_READ_ONLY',
    )

    // Wrong start identity refuses processAction.
    assert.throws(
        () =>
            admitCommand(
                node,
                { kind: 'processAction', args: { pid: 42, started: '999', action: 'suspend', scope: 'process' } },
                now,
            ),
        (err) => err?.response?.code === 'TARGET_UNAVAILABLE',
    )
})

test('CommandService rejects processAction when connected agent lacks processAction.v1', async () => {
    const node = makeNode()
    const store = {
        transaction: (fn) => fn({}),
        findByRequestKey: async () => undefined,
        sweepDue: async () => [],
        hasActive: async () => false,
        activeCount: async () => 0,
        insert: async () => ({
            created: true,
            record: {
                id: CMD_ID,
                userId: USER_ID,
                nodeId: NODE_ID,
                kind: 'processAction',
                args: { pid: 42, started: '100', action: 'quit', scope: 'process' },
                state: 'queued',
                label: 'Editor',
                requestKey: null,
                requestedBy: USER_ID,
                channel: null,
                attempts: 0,
                createdAt: new Date(),
                expiresAt: new Date(Date.now() + 10_000),
                sentAt: null,
                ackedAt: null,
                startedAt: null,
                timeoutAt: null,
                finishedAt: null,
                result: null,
                failureCode: null,
            },
        }),
    }
    const nodes = { loadForUser: async () => node }
    const dispatcher = { kick: () => undefined }
    const exchange = { run: async () => ({}) }
    const loadTaskList = async () => null

    const oldAgentRegistry = {
        get: () => ({ ready: true, features: new Set(['logStream.v1']) }),
    }
    const oldService = new CommandService(store, nodes, dispatcher, exchange, undefined, oldAgentRegistry)
    oldService.loadFreshTaskList = loadTaskList
    assert.equal(oldService.supportsProcessAction(NODE_ID), false)
    await assert.rejects(
        () =>
            oldService.processAction(USER_ID, NODE_ID, {
                pid: 42,
                started: '100',
                action: 'quit',
                scope: 'process',
            }),
        (err) => err?.response?.code === 'PROCESS_ACTION_UNSUPPORTED',
    )

    const newAgentRegistry = {
        get: () => ({ ready: true, features: new Set([PROCESS_ACTION_FEATURE]) }),
    }
    const newService = new CommandService(store, nodes, dispatcher, exchange, undefined, newAgentRegistry)
    newService.loadFreshTaskList = loadTaskList
    assert.equal(newService.supportsProcessAction(NODE_ID), true)
    const status = await newService.processAction(USER_ID, NODE_ID, {
        pid: 42,
        started: '100',
        action: 'quit',
        scope: 'process',
    })
    assert.equal(status.kind, 'processAction')
    assert.equal(status.state, 'queued')
})

test('legacyTaskJob projects typed processAction results including counts and reason', () => {
    const now = Date.now()
    const record = {
        id: CMD_ID,
        userId: USER_ID,
        nodeId: NODE_ID,
        kind: 'processAction',
        args: { pid: 42, started: '100', action: 'quit', scope: 'tree' },
        state: 'succeeded',
        label: 'Editor',
        requestKey: null,
        requestedBy: USER_ID,
        channel: 'ws',
        attempts: 1,
        createdAt: new Date(now - 5000),
        expiresAt: new Date(now + 10_000),
        sentAt: new Date(now - 4000),
        ackedAt: new Date(now - 3500),
        startedAt: new Date(now - 3000),
        timeoutAt: new Date(now + 20_000),
        finishedAt: new Date(now - 1000),
        result: {
            status: 'succeeded',
            processAction: {
                status: 'stillRunning',
                counts: { done: 2, skipped: 1, failed: 0 },
                reason: 'Some processes are still running and may be asking to save unsaved work.',
            },
        },
        failureCode: null,
    }
    const job = legacyTaskJob(record, now)
    assert.deepEqual(job, {
        id: CMD_ID,
        name: 'Editor',
        pid: 42,
        started: '100',
        action: 'quit',
        scope: 'tree',
        status: 'stillRunning',
        counts: { done: 2, skipped: 1, failed: 0 },
        reason: 'Some processes are still running and may be asking to save unsaved work.',
    })
})
