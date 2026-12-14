import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { capabilityReport } from '../support/control-client.mjs'
import { LOGS_TARGET, PROCESS_TARGET, RUNTIME_TARGET, refusal, until } from './control-harness.mjs'

const dockerStart = { kind: 'workloadAction', args: { target: RUNTIME_TARGET, operation: 'start' } }
const dockerLogs = { kind: 'workloadLogs', args: { target: LOGS_TARGET } }

/**
 * Looks up the capability view of the node the way the UI receives it.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @param {{ nodeId: string }} node The node.
 * @returns {Promise<object>} The capability status.
 */
async function capabilitiesOf(h, node) {
    return (await h.stack.commands.nodeStatus(h.user, node.nodeId)).capabilities
}

/**
 * Checks that reports from hello, heartbeats, the capabilities message and HTTP samples reach the node views.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkReporting(h) {
    const node = await h.pair(h.user)
    const report = capabilityReport()
    const client = await h.connect(node, { capabilities: report })
    const entry = (await h.monitor.tree(h.user)).nodes.find(({ id }) => id === node.nodeId)
    assert.deepEqual([entry.capabilities.state, entry.capabilities.connected], ['current', true])
    assert.equal(entry.capabilities.effective.processKill, true)
    assert.equal(entry.capabilityReport, undefined)
    assert.equal((await h.monitor.tasks(h.user, node.nodeId)).capabilities.agentVersion, '9.9.9-test')

    client.send({ type: 'ping', nonce: 'n-1', policyRevision: report.policyRevision })
    const pong = await client.nextOfType('pong')
    assert.deepEqual([pong.nonce, pong.resync], ['n-1', undefined])
    client.send({ type: 'ping', policyRevision: 'b'.repeat(64) })
    assert.equal((await client.nextOfType('pong')).resync, true)

    client.send({ type: 'capabilities', capabilities: capabilityReport({ readOnly: true }) })
    await until(async () => (await capabilitiesOf(h, node)).readOnly === true)
    const outdated = capabilityReport({ readOnly: false, reportedAt: new Date(Date.now() - 3_600_000).toISOString() })
    client.send({ type: 'capabilities', capabilities: outdated })
    client.send({ type: 'ping' })
    await client.nextOfType('pong')
    assert.equal((await capabilitiesOf(h, node)).readOnly, true)

    await h.ingest(node, { capabilities: capabilityReport({ readOnly: false }) })
    assert.equal((await capabilitiesOf(h, node)).readOnly, false)
    console.log('PASS capabilities from hello, capabilities message, heartbeat resync and HTTP samples')
}

/**
 * Checks the capability gate for read-only mode, missing policy, unavailable engines and stale reports.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkGate(h) {
    const node = await h.pair(h.user)
    const client = await h.connect(node, { capabilities: capabilityReport({ readOnly: true }) })
    await h.report(node)
    const readOnly = await refusal(h.monitor.forceQuit(h.user, node.nodeId, PROCESS_TARGET))
    assert.deepEqual([readOnly.status, readOnly.code], [403, 'CAPABILITY_READ_ONLY'])
    assert.equal(
        (await refusal(h.stack.commands.submit(h.user, node.nodeId, dockerStart))).code,
        'CAPABILITY_READ_ONLY',
    )
    const view = (await h.monitor.tasks(h.user, node.nodeId)).capabilities
    assert.deepEqual([view.readOnly, view.effective.processKill, view.reasons.processKill], [true, false, 'readOnly'])
    const logs = await h.stack.commands.submit(h.user, node.nodeId, dockerLogs)
    assert.equal((await client.nextOfType('command')).id, logs.id)
    client.result(logs.id, 'succeeded')
    assert.equal((await client.nextOfType('stored')).state, 'succeeded')

    client.send({
        type: 'capabilities',
        capabilities: capabilityReport({ policy: { processKill: false }, engines: { docker: 'unavailable' } }),
    })
    await until(async () => (await capabilitiesOf(h, node)).reasons.processKill === 'capabilityMissing')
    assert.deepEqual(
        [
            (await refusal(h.monitor.forceQuit(h.user, node.nodeId, PROCESS_TARGET))).code,
            (await refusal(h.stack.commands.submit(h.user, node.nodeId, dockerStart))).code,
        ],
        ['CAPABILITY_MISSING', 'ENGINE_UNAVAILABLE'],
    )

    client.send({ type: 'capabilities', capabilities: capabilityReport() })
    await until(async () => (await capabilitiesOf(h, node)).effective.processKill === true)
    await h.pool.query("UPDATE monitor_node SET capabilities_seen_at = now() - interval '4 hours' WHERE id = $1", [
        node.nodeId,
    ])
    const stale = await refusal(h.monitor.forceQuit(h.user, node.nodeId, PROCESS_TARGET))
    assert.deepEqual([stale.status, stale.code], [409, 'CAPABILITY_STALE'])
    assert.equal((await capabilitiesOf(h, node)).state, 'stale')
    client.send({ type: 'capabilities', capabilities: capabilityReport() })
    await until(async () => (await capabilitiesOf(h, node)).state === 'current')
    await h.monitor.forceQuit(h.user, node.nodeId, PROCESS_TARGET)
    console.log('PASS capability gate: read-only override, policy, engines and stale reports with precise reasons')
}

/**
 * Checks that agents without capabilities keep the original HTTP only behavior, including cross channel dedup.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkOldAgent(h) {
    const node = await h.pair(h.user)
    const offline = await refusal(h.monitor.forceQuit(h.user, node.nodeId, PROCESS_TARGET))
    assert.deepEqual([offline.status, offline.message], [409, 'Task Manager is offline or disabled'])
    await h.report(node)
    const view = (await h.monitor.tasks(h.user, node.nodeId)).capabilities
    assert.deepEqual([view.state, view.effective.processKill, view.effective.benchmark], ['legacy', true, false])
    const requestId = randomUUID()
    const queued = await h.stack.commands.submit(h.user, node.nodeId, {
        kind: 'processForceQuit',
        args: PROCESS_TARGET,
        requestId,
    })
    const handoff = await h.report(node)
    assert.deepEqual(handoff.task, { id: queued.id, ...PROCESS_TARGET })
    assert.equal((await h.report(node)).task, undefined)
    assert.equal((await h.row(queued.id)).channel, 'http')

    const client = await h.connect(node, { capabilities: null })
    assert.equal(await client.quietFor('command'), true)
    const repeated = await h.stack.commands.submit(h.user, node.nodeId, {
        kind: 'processForceQuit',
        args: PROCESS_TARGET,
        requestId,
    })
    assert.deepEqual([repeated.id, repeated.state], [queued.id, 'sent'])
    client.result(queued.id, 'succeeded')
    assert.equal((await client.nextOfType('stored')).state, 'succeeded')
    await h.report(node, { tasks: { processes: [], result: { id: queued.id, status: 'failed' } } })
    assert.equal((await h.monitor.tasks(h.user, node.nodeId)).job.status, 'stopped')
    console.log('PASS old agents keep the HTTP path and a command delivered over HTTP is never executed twice')
}

/**
 * Checks capability revocation while a command runs and while one is queued.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkRevocation(h) {
    const node = await h.pair(h.user)
    const client = await h.connect(node)
    await h.report(node)
    await h.monitor.forceQuit(h.user, node.nodeId, PROCESS_TARGET)
    const running = await client.nextOfType('command')
    client.ack(running.id, 'running')
    await h.untilState(running.id, 'running')
    client.send({ type: 'capabilities', capabilities: capabilityReport({ readOnly: true }) })
    await until(async () => (await capabilitiesOf(h, node)).readOnly === true)
    assert.equal(
        (await refusal(h.stack.commands.submit(h.user, node.nodeId, dockerStart))).code,
        'CAPABILITY_READ_ONLY',
    )
    client.result(running.id, 'succeeded')
    assert.equal((await client.nextOfType('stored')).state, 'succeeded')
    await client.close()

    const offline = await h.pair(h.user)
    await (await h.connect(offline)).close()
    await h.report(offline)
    await h.monitor.forceQuit(h.user, offline.nodeId, PROCESS_TARGET)
    const queued = await h.stack.store.latestOfKinds(h.stack.store.reader, offline.nodeId, ['processForceQuit'])
    const returning = await h.connect(offline, { capabilities: capabilityReport({ readOnly: true }) })
    assert.equal(await returning.quietFor('command', 800), true)
    const cancelled = await h.row(queued.id)
    assert.deepEqual([cancelled.state, cancelled.failure_code], ['cancelled', 'readOnly'])
    assert.equal((await h.monitor.tasks(h.user, offline.nodeId)).job.status, 'unavailable')
    console.log('PASS revocation while running keeps the result and cancels queued commands')
}

/**
 * Runs all capability checks.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
export async function checkCapabilities(h) {
    await checkReporting(h)
    await checkGate(h)
    await checkOldAgent(h)
    await checkRevocation(h)
}
