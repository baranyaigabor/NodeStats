import assert from 'node:assert/strict'
import test from 'node:test'
import {
    AgentCapabilitiesSchema,
    ControlCommandSubmitSchema,
    ServerMessageSchema,
    capabilityForCommand,
    computeEffectiveCapabilities,
} from '@fullstack-starter/shared'
import { capabilityReport } from './support/control-client.mjs'
import { AgentConnection } from '../dist/monitor/control/agent-connection.js'
import { AttemptLimiter } from '../dist/monitor/control/attempt-limiter.js'
import {
    commandMessage,
    decodeAgentMessage,
    errorMessage,
    welcomeMessage,
} from '../dist/monitor/control/control-codec.js'
import { ConnectionRegistry } from '../dist/monitor/control/connection-registry.js'

const frame = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))
const decode = (value, isBinary = false) => decodeAgentMessage(frame(value), isBinary)

const fakeSocket = () => ({
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    closed: undefined,
    send(data, callback) {
        this.sent.push(JSON.parse(data))
        callback?.()
    },
    close(code, reason) {
        this.closed = { code, reason }
        this.readyState = 2
    },
})
const identity = { nodeId: 'node-1', userId: 'user', tokenHash: 'hash', refreshIntervalMs: 2000 }

test('inbound frames are validated before they reach the session', () => {
    assert.equal(decode({ v: 1, type: 'ping' }).ok, true)
    assert.equal(decode({ v: 1, type: 'hello', agentVersion: '1.0.0' }).ok, true)
    assert.equal(decode({ v: 1, type: 'ack', commandId: crypto.randomUUID(), status: 'running' }).ok, true)
    assert.equal(decode({ v: 1, type: 'ping' }, true).code, 'invalidMessage')
    assert.equal(decode('{not json').code, 'invalidMessage')
    assert.equal(decode({ v: 1, type: 'exec', command: 'rm -rf /' }).code, 'invalidMessage')
    assert.equal(decode({ v: 1, type: 'ack', commandId: 'nope', status: 'running' }).code, 'invalidMessage')
    assert.equal(decode({ type: 'ping' }).code, 'invalidMessage')
    assert.equal(decode({ v: 2, type: 'ping' }).code, 'unsupportedVersion')
    assert.equal(decode([1, 2, 3]).code, 'invalidMessage')
})

test('messages the server builds satisfy the published schema', () => {
    const command = {
        id: crypto.randomUUID(),
        nodeId: 'node-1',
        kind: 'processForceQuit',
        args: { pid: 42, started: '100' },
        attempts: 2,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        expiresAt: new Date('2026-01-01T00:00:20Z'),
    }
    const message = commandMessage(command)
    assert.equal(ServerMessageSchema.safeParse(message).success, true)
    assert.deepEqual([message.attempt, message.timeoutMs, message.expiresAt], [2, 30_000, '2026-01-01T00:00:20.000Z'])
    const welcome = welcomeMessage(crypto.randomUUID(), new Date())
    assert.equal(ServerMessageSchema.safeParse(welcome).success, true)
    assert.deepEqual([welcome.heartbeatIntervalMs, welcome.heartbeatTimeoutMs], [20_000, 60_000])
    assert.equal(welcome.limits.maxMessageBytes, 65_536)
    assert.equal(
        ServerMessageSchema.safeParse(errorMessage('unknownCommand', 'Unknown command', crypto.randomUUID())).success,
        true,
    )
})

test('the command schema has no remote shell and rejects reserved kinds at the service, not the wire', () => {
    const submit = (value) => ControlCommandSubmitSchema.safeParse(value)
    assert.equal(submit({ kind: 'processForceQuit', args: { pid: 1, started: '5' } }).success, true)
    assert.equal(
        submit({ kind: 'workloadLogs', args: { target: 'workload.docker.012345abcdef', maxChars: 500 } }).success,
        true,
    )
    assert.equal(
        submit({ kind: 'workloadLogs', args: { target: 'workload.docker.012345abcdef', maxChars: 99999 } }).success,
        false,
    )
    assert.equal(submit({ kind: 'runBenchmark', args: {} }).success, true)
    assert.equal(submit({ kind: 'exec', args: { command: 'id' } }).success, false)
    assert.equal(submit({ kind: 'shell', args: {} }).success, false)
    assert.equal(
        submit({ kind: 'workloadAction', args: { target: 'workload.docker.012345abcdef', operation: 'logs' } }).success,
        false,
    )
    assert.equal(submit({ kind: 'processForceQuit', args: { pid: 1, started: '5', extra: true } }).success, false)
    assert.equal(
        capabilityForCommand({
            kind: 'workloadAction',
            args: { target: 'workload.kubernetes.012345abcdef', operation: 'stop' },
        }),
        'kubernetesControl',
    )
    assert.equal(
        capabilityForCommand({ kind: 'workloadLogs', args: { target: 'workload.docker.012345abcdef' } }),
        'logRead',
    )
})

test('capability reports fail closed and never accept remote exec', () => {
    const minimal = AgentCapabilitiesSchema.parse({
        version: 1,
        agentVersion: '1.0.0',
        policyRevision: 'a'.repeat(64),
        readOnly: false,
        policy: {},
        reportedAt: new Date().toISOString(),
    })
    assert.equal(Object.values(computeEffectiveCapabilities(minimal)).some(Boolean), false)
    assert.equal(AgentCapabilitiesSchema.safeParse(capabilityReport({ policy: { remoteExec: true } })).success, false)
    assert.equal(AgentCapabilitiesSchema.safeParse(capabilityReport({ version: 2 })).success, false)
    assert.equal(AgentCapabilitiesSchema.safeParse(capabilityReport({ policyRevision: 'short' })).success, false)
})

test('the attempt limiter counts per key and keeps its memory bounded', () => {
    let time = 0
    const limiter = new AttemptLimiter(3, 1000, 2, () => time)
    assert.deepEqual(
        [1, 2, 3, 4].map(() => limiter.allow('a')),
        [true, true, true, false],
    )
    assert.equal(limiter.allow('b'), true)
    assert.equal(limiter.allow('c'), true)
    assert.equal(limiter.windows.size, 2)
    time = 1500
    assert.equal(limiter.allow('a'), true)
})

test('an agent that sends too fast is cut off by the token bucket', () => {
    let time = 0
    const connection = new AgentConnection(fakeSocket(), identity, () => time)
    const burst = Array.from({ length: 60 }, () => connection.allowInbound())
    assert.equal(burst.every(Boolean), true)
    assert.equal(connection.allowInbound(), false)
    time += 1000
    assert.equal(connection.allowInbound(), true)
})

test('inbound work runs in order and the backlog is bounded', async () => {
    const connection = new AgentConnection(fakeSocket(), identity)
    const order = []
    let release
    const gate = new Promise((resolve) => (release = resolve))
    assert.equal(
        connection.enqueue(async () => {
            await gate
            order.push('first')
        }),
        true,
    )
    for (let index = 0; index < 63; index++)
        assert.equal(
            connection.enqueue(async () => {
                order.push('later')
            }),
            true,
        )
    assert.equal(
        connection.enqueue(async () => undefined),
        false,
    )
    release()
    await new Promise((resolve) => setImmediate(resolve))
    await connection.enqueue(async () => order.push('last'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(order[0], 'first')
    assert.equal(order.at(-1), 'last')
    assert.equal(order.length, 65)
})

test('a connection with a full outbound buffer is closed instead of queueing more', () => {
    const socket = fakeSocket()
    const connection = new AgentConnection(socket, identity)
    assert.equal(connection.send(errorMessage('internal', 'x')), true)
    socket.bufferedAmount = 256 * 1024 + 1
    assert.equal(connection.send(errorMessage('internal', 'y')), false)
    assert.deepEqual(socket.closed, { code: 4430, reason: 'Outbound buffer is full' })
    assert.equal(socket.sent.length, 1)
    assert.equal(connection.send(errorMessage('internal', 'z')), false)
})

test('close reasons stay within the WebSocket limit', () => {
    const socket = fakeSocket()
    new AgentConnection(socket, identity).close(4400, 'x'.repeat(500))
    assert.equal(Buffer.byteLength(socket.closed.reason) <= 123, true)
})

test('the registry keeps one connection per node and ignores stale detaches', () => {
    const registry = new ConnectionRegistry()
    const first = new AgentConnection(fakeSocket(), identity)
    const second = new AgentConnection(fakeSocket(), identity)
    assert.equal(registry.attach(first), undefined)
    assert.equal(registry.attach(second), first)
    assert.equal(registry.detach(first), false)
    assert.equal(registry.get('node-1'), second)
    assert.equal(registry.detach(second), true)
    assert.equal(registry.size, 0)
})
