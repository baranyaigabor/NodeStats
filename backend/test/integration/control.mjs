import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { ControlTestClient } from '../support/control-client.mjs'
import { checkCapabilities } from './control-capability-checks.mjs'
import { checkSections } from './control-section-checks.mjs'
import { ControlHarness, LOGS_TARGET, PROCESS_TARGET, RUNTIME_TARGET, refusal, until } from './control-harness.mjs'
import { checkLimits } from './control-limit-checks.mjs'

/**
 * Checks the handshake: credential at the upgrade request, subprotocol, welcome guidance and throttling.
 *
 * @param {ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkHandshake(h) {
    const node = await h.pair(h.user)
    assert.equal(await ControlTestClient.refused({ url: h.url }), 401)
    assert.equal(await ControlTestClient.refused({ url: h.url, token: 'ns_' + 'a'.repeat(64) }), 401)
    assert.equal(await ControlTestClient.refused({ url: h.url, token: 'not-a-credential' }), 401)
    await assert.rejects(ControlTestClient.connect({ url: h.url.replace('/control', '/elsewhere'), token: node.token }))

    const client = await h.connect(node)
    assert.equal(client.protocol, 'nodestats.control.v1')
    const { welcome } = client
    assert.deepEqual(
        [welcome.v, welcome.heartbeatIntervalMs, welcome.heartbeatTimeoutMs, welcome.limits.maxMessageBytes],
        [1, 20_000, 60_000, 65_536],
    )
    assert.deepEqual(welcome.reconnect, { minDelayMs: 1000, maxDelayMs: 60_000, multiplier: 2, jitterRatio: 0.5 })
    assert.equal(welcome.limits.maxInflightCommands, 4)
    assert.ok(Date.now() - Date.parse(welcome.serverTime) < 5000)

    const plain = await ControlTestClient.connect({ url: h.url, token: node.token, subprotocol: false })
    h.clients.push(plain)
    assert.equal(plain.protocol, '')
    await Promise.all([client.close(), plain.close()])

    const wrong = 'ns_' + 'b'.repeat(64)
    const statuses = []
    for (let attempt = 0; attempt < 24; attempt++)
        statuses.push(await ControlTestClient.refused({ url: h.url, token: wrong }))
    assert.equal(statuses[0], 401)
    assert.equal(statuses.at(-1), 429)
    console.log('PASS control handshake: credential at upgrade, subprotocol, welcome guidance, throttling')
}

/**
 * Checks that a command travels over the socket and that results are stored exactly once.
 *
 * @param {ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkWebSocketDelivery(h) {
    const node = await h.pair(h.user)
    const client = await h.connect(node)
    await h.report(node)
    await h.monitor.forceQuit(h.user, node.nodeId, PROCESS_TARGET)
    const command = await client.nextOfType('command')
    assert.deepEqual(
        [command.kind, command.args, command.attempt, command.timeoutMs],
        ['processForceQuit', PROCESS_TARGET, 1, 30_000],
    )
    assert.ok(Date.parse(command.expiresAt) > Date.now())
    assert.equal((await h.monitor.tasks(h.user, node.nodeId)).job.status, 'sent')
    assert.equal((await h.report(node)).task, undefined)

    client.ack(command.id, 'accepted')
    client.ack(command.id, 'running')
    await h.untilState(command.id, 'running')
    client.result(command.id, 'succeeded')
    assert.deepEqual(await client.nextOfType('stored'), {
        v: 1,
        type: 'stored',
        commandId: command.id,
        state: 'succeeded',
    })
    client.result(command.id, 'succeeded')
    client.result(command.id, 'failed', { error: { code: 'late', message: 'conflicting' } })
    assert.equal((await client.nextOfType('stored')).state, 'succeeded')
    assert.equal((await client.nextOfType('stored')).state, 'succeeded')
    const stored = await h.row(command.id)
    assert.deepEqual([stored.state, stored.attempts, stored.channel, stored.failure_code], ['succeeded', 1, 'ws', null])
    assert.equal((await h.monitor.tasks(h.user, node.nodeId)).job.status, 'stopped')
    assert.equal(await client.quietFor('command'), true)
    await client.close()
    await until(async () => (await h.stack.commands.nodeStatus(h.user, node.nodeId)).connected === false)
    console.log('PASS command over WebSocket: delivered once, acknowledged, result stored once, presence cleared')
}

/**
 * Checks request id deduplication and the conflict, reserved kind and queue bound refusals.
 *
 * @param {ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkDeduplicationAndRefusals(h) {
    const node = await h.pair(h.user)
    const client = await h.connect(node)
    await h.report(node)
    const requestId = randomUUID()
    const submit = () =>
        h.stack.commands.submit(h.user, node.nodeId, { kind: 'workloadLogs', args: { target: LOGS_TARGET }, requestId })
    const [first, second] = await Promise.all([submit(), submit()])
    assert.equal(first.id, second.id)
    const delivered = await client.nextOfType('command')
    assert.equal(delivered.id, first.id)
    assert.equal(await client.quietFor('command'), true)
    client.ack(delivered.id, 'running')
    client.result(delivered.id, 'succeeded', { output: { logs: 'one line' } })
    assert.equal((await client.nextOfType('stored')).state, 'succeeded')
    const again = await submit()
    assert.deepEqual([again.id, again.state], [first.id, 'succeeded'])
    assert.equal(
        (await h.pool.query('SELECT count(*)::int AS n FROM monitor_command WHERE node_id = $1', [node.nodeId])).rows[0]
            .n,
        1,
    )
    const job = (await h.monitor.workloadActions(h.user, node.nodeId, LOGS_TARGET)).job
    assert.deepEqual([job.status, job.operation, job.id], ['done', 'logs', first.id])

    const start = { kind: 'workloadAction', args: { target: RUNTIME_TARGET, operation: 'start' } }
    const running = await h.stack.commands.submit(h.user, node.nodeId, start)
    const busy = await refusal(
        h.stack.commands.submit(h.user, node.nodeId, { ...start, args: { ...start.args, operation: 'stop' } }),
    )
    assert.deepEqual([busy.status, busy.code], [409, 'COMMAND_IN_PROGRESS'])
    for (const kind of ['selfUpdate']) {
        const reserved = await refusal(h.stack.commands.submit(h.user, node.nodeId, { kind, args: {} }))
        assert.deepEqual([reserved.status, reserved.code], [422, 'COMMAND_KIND_RESERVED'])
    }
    for (const kind of ['runBenchmark', 'cancelBenchmark', 'cleanup']) {
        const dedicated = await refusal(h.stack.commands.submit(h.user, node.nodeId, { kind, args: {} }))
        assert.deepEqual([dedicated.status, dedicated.code], [422, 'COMMAND_KIND_DEDICATED'])
    }
    const action = await client.nextOfType('command')
    assert.equal(action.id, running.id)
    client.result(action.id, 'failed', { error: { code: 'dockerDown', message: 'Docker is not running' } })
    assert.equal((await client.nextOfType('stored')).state, 'failed')
    assert.equal((await h.row(action.id)).failure_code, 'dockerDown')
    assert.equal((await h.monitor.workloadActions(h.user, node.nodeId, RUNTIME_TARGET)).job.status, 'failed')

    for (let index = 0; index < 8; index++) {
        await h.pool.query(
            `INSERT INTO monitor_command(id, user_id, node_id, kind, args, state, requested_by, created_at, expires_at)
             VALUES ($1, $2, $3, 'processForceQuit', $4, 'queued', $2, now(), now() + interval '1 minute')`,
            [randomUUID(), h.user, node.nodeId, { pid: 100 + index, started: '1' }],
        )
    }
    const full = await refusal(h.stack.commands.submit(h.user, node.nodeId, start))
    assert.deepEqual([full.status, full.code], [429, 'RATE_LIMITED'])
    console.log('PASS request id deduplication, one active command per family, reserved kinds and node queue bound')
}

/**
 * Checks that two accounts never see or touch each other's nodes, commands and results.
 *
 * @param {ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkAccountIsolation(h) {
    const mine = await h.pair(h.user)
    const theirs = await h.pair(h.otherUser)
    const [mineClient, theirClient] = [await h.connect(mine), await h.connect(theirs)]
    await Promise.all([h.report(mine), h.report(theirs)])

    await h.monitor.forceQuit(h.user, mine.nodeId, PROCESS_TARGET)
    const command = await mineClient.nextOfType('command')
    assert.equal(await theirClient.quietFor('command'), true)

    assert.equal((await refusal(h.monitor.forceQuit(h.otherUser, mine.nodeId, PROCESS_TARGET))).status, 404)
    assert.equal((await refusal(h.stack.commands.status(h.otherUser, mine.nodeId, command.id))).status, 404)
    assert.equal((await refusal(h.stack.commands.status(h.otherUser, theirs.nodeId, command.id))).status, 404)
    assert.equal((await refusal(h.stack.commands.nodeStatus(h.otherUser, mine.nodeId))).status, 404)
    assert.equal(
        (
            await refusal(
                h.stack.commands.submit(h.user, theirs.nodeId, { kind: 'processForceQuit', args: PROCESS_TARGET }),
            )
        ).status,
        404,
    )

    theirClient.result(command.id, 'succeeded')
    theirClient.ack(command.id, 'running')
    assert.equal((await theirClient.nextOfType('error')).code, 'unknownCommand')
    assert.equal((await theirClient.nextOfType('error')).code, 'unknownCommand')
    assert.equal((await h.stack.commands.status(h.user, mine.nodeId, command.id)).state, 'sent')

    await h.monitor.forceQuit(h.otherUser, theirs.nodeId, PROCESS_TARGET)
    const theirCommand = await theirClient.nextOfType('command')
    assert.notEqual(theirCommand.id, command.id)
    assert.equal(await mineClient.quietFor('command'), true)
    const tree = await h.monitor.tree(h.user)
    assert.equal(
        tree.nodes.some(({ id }) => id === theirs.nodeId),
        false,
    )
    console.log('PASS two accounts stay isolated across API, delivery and results')
}

/**
 * Checks reconnect behavior: redelivery of unacknowledged commands, resume of running ones, lost commands.
 *
 * @param {ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkReconnect(h) {
    const node = await h.pair(h.user)
    const first = await h.connect(node)
    await h.report(node)
    await h.monitor.forceQuit(h.user, node.nodeId, PROCESS_TARGET)
    const command = await first.nextOfType('command')
    await first.close()
    await h.untilState(command.id, 'queued')

    const second = await h.connect(node)
    const redelivered = await second.nextOfType('command')
    assert.deepEqual([redelivered.id, redelivered.attempt], [command.id, 2])
    second.ack(command.id, 'accepted')
    second.ack(command.id, 'running')
    await h.untilState(command.id, 'running')

    const third = await h.connect(node, { resume: { inflight: [command.id] } })
    assert.equal((await second.closed()).code, 4409)
    assert.equal(await third.quietFor('command'), true)
    assert.equal((await h.row(command.id)).state, 'running')
    third.result(command.id, 'succeeded')
    assert.equal((await third.nextOfType('stored')).state, 'succeeded')

    await h.report(node)
    await h.monitor.forceQuit(h.user, node.nodeId, PROCESS_TARGET)
    const lost = await third.nextOfType('command')
    third.ack(lost.id, 'running')
    await h.untilState(lost.id, 'running')
    await third.close()
    const fourth = await h.connect(node, { resume: { unconfirmed: [command.id] } })
    assert.deepEqual(await fourth.nextOfType('stored'), {
        v: 1,
        type: 'stored',
        commandId: command.id,
        state: 'succeeded',
    })
    const abandoned = await h.row(lost.id)
    assert.deepEqual([abandoned.state, abandoned.failure_code], ['failed', 'agentRestarted'])
    console.log('PASS reconnect redelivers unacknowledged commands, resumes running ones and fails lost ones')
}

/**
 * Checks that a command that expired while the agent was offline never reaches the agent.
 *
 * @param {ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkExpiryWhileOffline(h) {
    const node = await h.pair(h.user)
    await (await h.connect(node)).close()
    await h.report(node)
    await h.monitor.forceQuit(h.user, node.nodeId, PROCESS_TARGET)
    const { rows } = await h.pool.query(
        "UPDATE monitor_command SET expires_at = now() - interval '1 second' WHERE node_id = $1 RETURNING id",
        [node.nodeId],
    )
    const returning = await h.connect(node)
    assert.equal(await returning.quietFor('command', 800), true)
    await h.stack.dispatcher.sweep()
    assert.equal((await h.row(rows[0].id)).state, 'expired')
    assert.equal((await h.monitor.tasks(h.user, node.nodeId)).job.status, 'expired')
    assert.equal((await h.report(node)).task, undefined)
    console.log('PASS a command that expired while the agent was offline does not run after reconnect')
}

/**
 * Checks that late results correct a timed out command and that the sweep times out silent agents.
 *
 * @param {ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkTimeout(h) {
    const node = await h.pair(h.user)
    const client = await h.connect(node)
    await h.report(node)
    const { id } = await h.stack.commands.submit(h.user, node.nodeId, {
        kind: 'workloadLogs',
        args: { target: LOGS_TARGET },
    })
    await client.nextOfType('command')
    client.ack(id, 'running')
    await h.untilState(id, 'running')
    await h.pool.query("UPDATE monitor_command SET timeout_at = now() - interval '1 second' WHERE id = $1", [id])
    await h.stack.dispatcher.sweep()
    const timedOut = await h.row(id)
    assert.deepEqual([timedOut.state, timedOut.failure_code], ['failed', 'timeout'])
    assert.equal((await h.monitor.workloadActions(h.user, node.nodeId, LOGS_TARGET)).job.status, 'unknown')
    client.result(id, 'succeeded')
    assert.equal((await client.nextOfType('stored')).state, 'succeeded')
    assert.equal((await h.row(id)).failure_code, null)
    console.log('PASS silent agents time out and a late result corrects the command once')
}

/**
 * Runs every control channel check against the disposable test database and real WebSockets.
 *
 * @param {import('pg').Pool} pool The pool of the test database.
 * @param {string} user The first account.
 * @param {string} otherUser The second account.
 * @returns {Promise<void>} Resolves when every check passed.
 */
export async function checkControlChannel(pool, user, otherUser) {
    const harness = new ControlHarness({ pool, user, otherUser })
    await harness.start()
    try {
        await checkHandshake(harness)
        await checkWebSocketDelivery(harness)
        await checkDeduplicationAndRefusals(harness)
        await checkAccountIsolation(harness)
        await checkReconnect(harness)
        await checkExpiryWhileOffline(harness)
        await checkTimeout(harness)
        await checkCapabilities(harness)
        await checkSections(harness)
        await checkLimits(harness)
    } finally {
        await harness.shutdown()
    }
}
