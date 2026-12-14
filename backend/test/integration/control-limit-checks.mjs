import assert from 'node:assert/strict'
import { ControlTestClient } from '../support/control-client.mjs'
import { PROCESS_TARGET, until } from './control-harness.mjs'

/**
 * Opens a socket the server accepted but that has not said hello.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @param {{ token: string }} node The node.
 * @returns {Promise<ControlTestClient>} The silent client.
 */
async function connectSilently(h, node) {
    const client = await ControlTestClient.connect({ url: h.url, token: node.token })
    h.clients.push(client)
    return client
}

/**
 * Checks protocol violations, rate limits, oversized frames, heartbeat and replacement of connections.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkProtocolLimits(h) {
    const node = await h.pair(h.user)
    const silent = await connectSilently(h, node)
    const helloTimeout = silent.closed()

    const early = await connectSilently(h, node)
    early.send({ type: 'ping' })
    assert.equal((await early.nextOfType('error')).code, 'notReady')
    await early.close()

    const client = await h.connect(node)
    client.send({ type: 'hello', agentVersion: '1.0.0' })
    assert.equal((await client.nextOfType('error')).code, 'duplicateHello')
    client.sendRaw(Buffer.from([1, 2, 3]))
    assert.equal((await client.nextOfType('error')).code, 'invalidMessage')
    client.send({ type: 'exec', command: 'id' })
    assert.equal((await client.nextOfType('error')).code, 'invalidMessage')
    client.sendRaw('{')
    assert.equal((await client.closed()).code, 4400)

    const oversized = await h.connect(node)
    oversized.sendRaw('x'.repeat(70_000))
    assert.equal((await oversized.closed()).code, 1009)

    const versioned = await h.connect(node)
    versioned.sendRaw(JSON.stringify({ v: 2, type: 'ping' }))
    assert.equal((await versioned.nextOfType('error')).code, 'unsupportedVersion')
    assert.equal((await versioned.closed()).code, 4426)

    const flooding = await h.connect(node)
    for (let index = 0; index < 200; index++) flooding.send({ type: 'ping' })
    assert.equal((await flooding.closed()).code, 4429)

    const first = await h.connect(node)
    const second = await h.connect(node)
    assert.equal((await first.closed()).code, 4409)
    second.send({ type: 'ping' })
    await second.nextOfType('pong')

    await h.stack.maintenance.run(new Date(Date.now() + 120_000))
    const closed = await second.closed()
    assert.equal(closed.code, 4410)
    await until(async () => h.stack.registry.get(node.nodeId) === undefined)

    assert.equal((await helloTimeout).code, 4408)
    console.log(
        'PASS protocol limits: violations, frame size, rate limit, version, replacement, heartbeat, hello timeout',
    )
}

/**
 * Checks that rotating or deleting the credential cuts the connection while keeping running commands.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkCredentialRevocation(h) {
    const node = await h.pair(h.user)
    const client = await h.connect(node)
    await h.report(node)
    await h.monitor.forceQuit(h.user, node.nodeId, PROCESS_TARGET)
    const command = await client.nextOfType('command')
    client.ack(command.id, 'running')
    await h.untilState(command.id, 'running')

    await h.pool.query('UPDATE monitor_node SET token_hash = $2 WHERE id = $1', [node.nodeId, 'f'.repeat(64)])
    await h.stack.maintenance.run()
    assert.equal((await client.closed()).code, 4401)
    assert.equal(await ControlTestClient.refused({ url: h.url, token: node.token }), 401)
    assert.equal((await h.row(command.id)).state, 'running')

    const doomed = await h.pair(h.user)
    const doomedClient = await h.connect(doomed)
    await h.monitor.remove(h.user, doomed.nodeId, 'monitor_node')
    await h.stack.maintenance.run()
    assert.equal((await doomedClient.closed()).code, 4401)
    console.log('PASS revoked or deleted credentials close the connection and keep running commands intact')
}

/**
 * Runs all limit and revocation checks.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
export async function checkLimits(h) {
    await checkProtocolLimits(h)
    await checkCredentialRevocation(h)
}
