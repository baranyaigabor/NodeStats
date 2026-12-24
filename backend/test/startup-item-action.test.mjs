import assert from 'node:assert/strict'
import test from 'node:test'
import { STARTUP_ITEM_ACTION_FEATURE } from '@fullstack-starter/shared'
import { admitCommand } from '../dist/monitor/control/command-gate.js'
import { commandFamily, needsControlChannel } from '../dist/monitor/control/command-types.js'
import { deliveryDenial } from '../dist/monitor/control/delivery-policy.js'
import { buildNodeControlState, nodeCapabilityStatus } from '../dist/monitor/control/node-control-state.js'
import { CommandService } from '../dist/monitor/control/command-service.js'
import { capabilityReport } from './support/control-client.mjs'

const NODE_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const CMD_ID = '33333333-3333-4333-8333-333333333333'
const ITEM_ID = 'launchAgent:0123456789abcdef'

function makeNode(overrides = {}, reportOverrides = {}) {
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
        capabilities: capabilityReport({
            policy: { serviceControl: true, startupInventory: true, ...reportOverrides.policy },
            ...reportOverrides,
        }),
        metrics: [],
        task_state: {
            at: now,
            processes: [],
        },
        ...overrides,
    }
}

test('startupItemAction uses its own startup family and requires the control channel', () => {
    assert.equal(commandFamily('startupItemAction'), 'startup')
    assert.equal(needsControlChannel('startupItemAction'), true)
})

test('admitCommand gates startupItemAction on serviceControl, readOnly, and connection', () => {
    const now = Date.now()
    const request = { kind: 'startupItemAction', args: { id: ITEM_ID, action: 'disable' } }
    assert.equal(admitCommand(makeNode(), request, now), ITEM_ID)

    // Missing serviceControl policy is refused.
    assert.throws(
        () => admitCommand(makeNode({}, { policy: { serviceControl: false } }), request, now),
        (err) => err?.response?.code === 'CAPABILITY_MISSING',
    )

    // Read-only mode blocks serviceControl even when granted.
    assert.throws(
        () => admitCommand(makeNode({}, { readOnly: true }), request, now),
        (err) => err?.response?.code === 'CAPABILITY_READ_ONLY',
    )

    // Offline control channel is refused even when HTTP last_seen is fresh.
    assert.throws(
        () => admitCommand(makeNode({ control_seen_at: null }), request, now),
        (err) => err?.response?.code === 'AGENT_OFFLINE',
    )

    // deliveryDenial blocks queued startupItemAction in read-only mode.
    const roStatus = nodeCapabilityStatus(buildNodeControlState(makeNode({}, { readOnly: true }), now), now)
    assert.equal(deliveryDenial(roStatus, request), 'readOnly')
})

test('CommandService rejects startupItemAction on agents without startupItemAction.v1', async () => {
    const node = makeNode()
    const store = {
        reader: {},
        transaction: (fn) => fn({}),
        findByRequestKey: async () => undefined,
        sweepDue: async () => [],
        hasActive: async () => false,
        activeCount: async () => 0,
        latestOfKinds: async () => undefined,
        findForUser: async () => undefined,
        insert: async () => ({
            created: true,
            record: {
                id: CMD_ID,
                userId: USER_ID,
                nodeId: NODE_ID,
                kind: 'startupItemAction',
                args: { id: ITEM_ID, action: 'disable' },
                state: 'queued',
                label: ITEM_ID,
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

    const oldRegistry = { get: () => ({ ready: true, features: new Set(['logStream.v1']) }) }
    const oldService = new CommandService(store, nodes, dispatcher, exchange, undefined, oldRegistry)
    assert.equal(oldService.supportsStartupItemAction(NODE_ID), false)
    await assert.rejects(
        () => oldService.startupItemAction(USER_ID, NODE_ID, { id: ITEM_ID, action: 'disable' }),
        (err) => err?.response?.code === 'STARTUP_ITEM_ACTION_UNSUPPORTED',
    )

    const newRegistry = { get: () => ({ ready: true, features: new Set([STARTUP_ITEM_ACTION_FEATURE]) }) }
    const newService = new CommandService(store, nodes, dispatcher, exchange, undefined, newRegistry)
    assert.equal(newService.supportsStartupItemAction(NODE_ID), true)
    const status = await newService.startupItemAction(USER_ID, NODE_ID, { id: ITEM_ID, action: 'disable' })
    assert.equal(status.kind, 'startupItemAction')
    assert.equal(status.state, 'queued')

    const control = await newService.startupItemsControl(USER_ID, NODE_ID)
    assert.equal(control.supported, true)
    assert.equal(control.connected, true)
    assert.equal(control.capabilities?.effective.serviceControl, true)
})
