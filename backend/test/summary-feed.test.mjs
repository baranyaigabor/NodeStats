import assert from 'node:assert/strict'
import test from 'node:test'
import { applySummaryFeedEvent, summaryFeedEventSchema, summaryFeedQuerySchema } from '@fullstack-starter/shared'
import {
    SUMMARY_FEED_ACCOUNT_LIMIT,
    SUMMARY_FEED_STALL_MS,
} from '../dist/monitor/summary-feed/summary-feed.constants.js'
import { SummaryFeedConnection, formatFrame } from '../dist/monitor/summary-feed/summary-feed-connection.js'
import { SummaryFeedHub } from '../dist/monitor/summary-feed/summary-feed-hub.js'
import { FeedProjection } from '../dist/monitor/summary-feed/summary-feed-projection.js'
import { SummaryFeedService } from '../dist/monitor/summary-feed/summary-feed.service.js'

const now = Date.parse('2026-03-01T12:00:00.000Z')
const nodeId = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const everything = summaryFeedQuerySchema.parse({ workloads: 'true' })
const cpuOnly = summaryFeedQuerySchema.parse({ metrics: 'cpu' })

const node = (n, overrides = {}) => ({
    id: nodeId(n),
    name: `node-${n}`,
    platform: 'linux',
    folderId: null,
    position: n,
    lastSeen: new Date(now - 1_000).toISOString(),
    utilization: { cpu: 10, gpu: 20, memory: 30 },
    readings: {
        power: { value: 50, unit: 'W' },
        temperature: null,
        storage: null,
        network: null,
        system: null,
    },
    workloads: [{ id: 'w1', kind: 'docker', name: 'web', running: true }],
    ...overrides,
})
const reading = (nodes, alerts = [], at = now) => ({ at, nodes, alerts })

function recordingSink({ accept = true } = {}) {
    const chunks = []
    const drains = []
    return {
        chunks,
        ended: false,
        accept,
        write(chunk) {
            chunks.push(chunk)
            return this.accept
        },
        end() {
            this.ended = true
        },
        onDrain(listener) {
            drains.push(listener)
        },
        drain() {
            this.accept = true
            for (const listener of drains) listener()
        },
        events() {
            return chunks
                .filter((chunk) => chunk.includes('data: '))
                .map((chunk) => JSON.parse(chunk.split('data: ')[1].split('\n')[0]))
        },
    }
}

test('projection sends a snapshot first and then only what changed', () => {
    const projection = new FeedProjection(everything)
    const snapshot = projection.snapshot(reading([node(1), node(2)], [{ nodeId: nodeId(1), rule: 'cpu' }]))
    assert.equal(snapshot.seq, 0)
    assert.equal(snapshot.nodes.length, 2)
    assert.equal(snapshot.nodes[0].state, 'live')
    assert.equal(projection.change(reading([node(1), node(2)], [{ nodeId: nodeId(1), rule: 'cpu' }])), null)

    const moved = node(2, { utilization: { cpu: 90, gpu: 20, memory: 30 } })
    const change = projection.change(reading([node(1), moved], [{ nodeId: nodeId(1), rule: 'cpu' }]))
    assert.equal(change.seq, 1)
    assert.deepEqual(
        change.nodes.map((entry) => entry.id),
        [nodeId(2)],
    )
    assert.equal(change.removed, undefined)
    assert.equal(change.alerts, undefined)
})

test('projection reports removed nodes, alert changes and state transitions', () => {
    const projection = new FeedProjection(everything)
    projection.snapshot(reading([node(1), node(2)]))
    const later = now + 60_000
    const change = projection.change(reading([node(1)], [{ nodeId: nodeId(1), rule: 'offline' }], later))
    assert.deepEqual(change.removed, [nodeId(2)])
    assert.deepEqual(change.alerts, [{ nodeId: nodeId(1), rule: 'offline' }])
    assert.equal(change.nodes[0].state, 'offline')
})

test('projection honours the selected metrics and workloads of each subscriber', () => {
    const projection = new FeedProjection(cpuOnly)
    const [projected] = projection.snapshot(reading([node(1)])).nodes
    assert.deepEqual(projected.utilization, { cpu: 10, gpu: null, memory: null })
    assert.equal(projected.readings, undefined)
    assert.equal(projected.workloads, undefined)
})

test('a client that rebuilds the feed with the shared reducer matches the server state', () => {
    const projection = new FeedProjection(everything)
    let mirror = null
    const frames = [
        projection.snapshot(reading([node(1), node(2)])),
        projection.change(reading([node(1), node(2, { name: 'renamed' })])),
        projection.change(reading([node(2, { name: 'renamed' }), node(3)], [{ nodeId: null, rule: 'quota' }])),
    ]
    for (const frame of frames) {
        const result = applySummaryFeedEvent(mirror, summaryFeedEventSchema.parse(frame))
        assert.equal(result.status, 'applied')
        mirror = result.mirror
    }
    assert.deepEqual([...mirror.nodes.keys()].sort(), [nodeId(2), nodeId(3)])
    assert.equal(mirror.nodes.get(nodeId(2)).name, 'renamed')
    assert.deepEqual(mirror.alerts, [{ nodeId: null, rule: 'quota' }])
})

test('skipped readings lose nothing because changes are computed against what was sent', () => {
    const sink = recordingSink()
    const connection = new SummaryFeedConnection(sink, everything, () => now)
    connection.open(reading([node(1)]))
    sink.accept = false
    connection.update(reading([node(1, { name: 'a' })]))
    connection.update(reading([node(1, { name: 'b' })]))
    sink.drain()
    connection.update(reading([node(1, { name: 'c' })]))
    const events = sink.events()
    assert.deepEqual(
        events.map((event) => [event.type, event.seq]),
        [
            ['snapshot', 0],
            ['change', 1],
            ['change', 2],
        ],
    )
    assert.equal(events[1].nodes[0].name, 'a')
    assert.equal(events[2].nodes[0].name, 'c')
})

test('a client that stops reading is closed with overflow instead of buffered for', () => {
    let clock = now
    const sink = recordingSink({ accept: false })
    const connection = new SummaryFeedConnection(sink, everything, () => clock)
    connection.open(reading([node(1)]))
    clock += SUMMARY_FEED_STALL_MS - 1
    connection.update(reading([node(1, { name: 'x' })]))
    assert.equal(connection.isClosed, false)
    clock += 1
    connection.update(reading([node(1, { name: 'y' })]))
    assert.equal(connection.isClosed, true)
    assert.equal(sink.ended, true)
    assert.equal(sink.events().at(-1).reason, 'overflow')
    assert.equal(sink.chunks.filter((chunk) => chunk.startsWith('event: change')).length, 0)
})

test('frames are Server-Sent Events with the sequence as id and the end carries a reason', () => {
    const sink = recordingSink()
    const connection = new SummaryFeedConnection(sink, everything, () => now)
    connection.open(reading([node(1)]))
    connection.keepAlive()
    connection.end('lifetime')
    connection.end('shutdown')
    assert.match(sink.chunks[0], /^retry: \d+\n\n$/)
    assert.match(sink.chunks[1], /^event: snapshot\nid: 0\ndata: \{.*\}\n\n$/)
    assert.equal(sink.chunks[2], ': keepalive\n\n')
    assert.match(sink.chunks[3], /^event: end\ndata: \{.*"reason":"lifetime".*\}\n\n$/)
    assert.equal(sink.chunks.length, 4)
    assert.equal(sink.ended, true)
    assert.equal(formatFrame(summaryFeedEventSchema.parse(sink.events()[1])).startsWith('event: end'), true)
})

function fakeSource(readings) {
    const calls = []
    return {
        calls,
        failing: false,
        async read(accountId) {
            calls.push(accountId)
            if (this.failing) throw new Error('database down')
            return { ...(readings[accountId] ?? reading([])), at: Date.now() }
        },
    }
}
const listener = (log) => ({
    update: (value) => log.push(['update', value]),
    end: (reason) => log.push(['end', reason]),
})

test('hub keeps accounts isolated and shares one read per account', async () => {
    const source = fakeSource({ a: reading([node(1)]), b: reading([node(2)]) })
    const hub = new SummaryFeedHub(source)
    const logA = []
    const logB = []
    const first = await hub.subscribe('a', listener(logA))
    const second = await hub.subscribe('a', listener([]))
    const other = await hub.subscribe('b', listener(logB))
    assert.deepEqual(
        first.initial.nodes.map((entry) => entry.id),
        [nodeId(1)],
    )
    assert.deepEqual(
        other.initial.nodes.map((entry) => entry.id),
        [nodeId(2)],
    )
    assert.deepEqual(source.calls, ['a', 'b'])
    await hub.refresh('a')
    assert.equal(logA.length, 1)
    assert.equal(logB.length, 0)
    for (const subscription of [first, second, other]) subscription.unsubscribe()
    assert.equal(hub.listenerCount, 0)
})

test('hub limits streams per account and releases the slot when one closes', async () => {
    const hub = new SummaryFeedHub(fakeSource({}))
    const subscriptions = []
    for (let index = 0; index < SUMMARY_FEED_ACCOUNT_LIMIT; index += 1)
        subscriptions.push(await hub.subscribe('a', listener([])))
    await assert.rejects(hub.subscribe('a', listener([])), (error) => error.getStatus() === 429)
    await hub.subscribe('b', listener([])).then((entry) => entry.unsubscribe())
    subscriptions[0].unsubscribe()
    const replacement = await hub.subscribe('a', listener([]))
    replacement.unsubscribe()
    subscriptions.slice(1).forEach((entry) => entry.unsubscribe())
    assert.equal(hub.listenerCount, 0)
})

test('hub does not keep a listener or a loop when the first read fails', async () => {
    const source = fakeSource({})
    source.failing = true
    const hub = new SummaryFeedHub(source)
    await assert.rejects(hub.subscribe('a', listener([])), /database down/)
    assert.equal(hub.listenerCount, 0)
})

test('hub ends the streams of an account that cannot be read repeatedly', async () => {
    const source = fakeSource({})
    const hub = new SummaryFeedHub(source)
    const log = []
    const subscription = await hub.subscribe('a', listener(log))
    source.failing = true
    for (let index = 0; index < 5; index += 1) await hub.refresh('a')
    assert.deepEqual(log, [['end', 'unavailable']])
    subscription.unsubscribe()
    await hub.refresh('a')
})

test('hub tells every stream about the shutdown', async () => {
    const hub = new SummaryFeedHub(fakeSource({}))
    const log = []
    await hub.subscribe('a', listener(log))
    hub.onModuleDestroy()
    assert.deepEqual(log, [['end', 'shutdown']])
})

test('service closes the stream when the session expires and releases the hub slot', async () => {
    const hub = new SummaryFeedHub(fakeSource({ a: reading([node(1)]) }))
    const service = new SummaryFeedService(hub)
    const sink = recordingSink()
    const connection = await service.attach({
        accountId: 'a',
        selection: everything,
        sessionExpiresAt: Date.now() + 20,
        sink,
    })
    assert.equal(hub.listenerCount, 1)
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(connection.isClosed, true)
    assert.equal(sink.events().at(-1).reason, 'expired')
    assert.equal(hub.listenerCount, 0)
})

test('service does not write anything when the account has too many streams', async () => {
    const hub = new SummaryFeedHub(fakeSource({}))
    const service = new SummaryFeedService(hub)
    const open = []
    for (let index = 0; index < SUMMARY_FEED_ACCOUNT_LIMIT; index += 1)
        open.push(
            await service.attach({
                accountId: 'a',
                selection: everything,
                sessionExpiresAt: Date.now() + 10_000,
                sink: recordingSink(),
            }),
        )
    const refused = recordingSink()
    await assert.rejects(
        service.attach({ accountId: 'a', selection: everything, sink: refused }),
        (error) => error.getStatus() === 429,
    )
    assert.deepEqual(refused.chunks, [])
    for (const connection of open) connection.close()
    assert.equal(hub.listenerCount, 0)
})

test('query defaults to every metric group and rejects unknown ones', () => {
    assert.equal(summaryFeedQuerySchema.parse({}).metrics.length, 8)
    assert.equal(summaryFeedQuerySchema.parse({}).workloads, false)
    assert.deepEqual(summaryFeedQuerySchema.parse({ metrics: 'cpu,network' }).metrics, ['cpu', 'network'])
    assert.equal(summaryFeedQuerySchema.safeParse({ metrics: 'cpu,nope' }).success, false)
})
