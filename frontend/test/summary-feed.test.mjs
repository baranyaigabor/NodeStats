import assert from 'node:assert/strict'
import test from 'node:test'
import * as shared from '@fullstack-starter/shared'
import { loadTs, plain } from './support/load-ts.mjs'
import { createFakeClock, createFakeFeedServer } from './support/fake-feed-server.mjs'

const source = (name) => new URL(`../src/components/desktop/${name}`, import.meta.url)
const parser = loadTs(source('summary-feed-parser.ts'), {})
const client = loadTs(source('summary-feed-client.ts'), {
    '@fullstack-starter/shared': shared,
    './summary-feed-parser': parser,
})
const {
    createSummaryFeedClient,
    SummaryFeedUnavailableError,
    FEED_DENIED_RETRY_MS,
    FEED_RESYNC_DELAY_MS,
    FEED_RETRY_BASE_MS,
    FEED_STALE_AFTER_MS,
    FEED_UNSUPPORTED_RETRY_MS,
} = client

const nodeId = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const at = '2026-03-01T12:00:00.000Z'
const node = (n, extra = {}) => ({
    id: nodeId(n),
    name: `node-${n}`,
    platform: 'linux',
    folderId: null,
    position: n,
    lastSeen: at,
    state: 'live',
    utilization: { cpu: n, gpu: null, memory: null },
    ...extra,
})
const snapshot = (nodes, alerts = []) => ({ v: 1, type: 'snapshot', seq: 0, at, nodes, alerts })
const change = (seq, parts) => ({ v: 1, type: 'change', seq, at, ...parts })
const end = (reason) => ({ v: 1, type: 'end', at, reason })

function harness(options = {}) {
    const clock = createFakeClock()
    const server = createFakeFeedServer(SummaryFeedUnavailableError)
    const feed = createSummaryFeedClient({
        connect: (signal) => server.connect(signal),
        timers: clock.timers,
        random: () => 1,
        createDecoder: () => new TextDecoder(),
        ...options,
    })
    const notifications = []
    feed.subscribe(() => notifications.push(feed.status()))
    return { clock, server, feed, notifications }
}

test('parser rebuilds messages from arbitrary chunks, line endings and comments', () => {
    const messages = []
    const sse = parser.createSseParser((message) => messages.push(plain(message)))
    sse.push('retry: 3000\n\n: keepalive\n\nevent: snap')
    sse.push('shot\r\ndata: {"a":')
    sse.push('1}\r\n\r\nevent: change\ndata: one\ndata: two\n')
    sse.push('\n')
    assert.deepEqual(messages, [
        { event: 'snapshot', data: '{"a":1}' },
        { event: 'change', data: 'one\ntwo' },
    ])
})

test('parser keeps a carriage return that arrives before its line feed', () => {
    const messages = []
    const sse = parser.createSseParser((message) => messages.push(plain(message)))
    sse.push('data: x\r')
    sse.push('\n\r')
    sse.push('\n')
    assert.deepEqual(messages, [{ event: 'message', data: 'x' }])
})

test('parser refuses an unfinished message that grows without bound', () => {
    const sse = parser.createSseParser(() => undefined, 16)
    assert.throws(() => sse.push('data: ' + 'x'.repeat(32)), /too large/)
})

test('the feed is live after the snapshot and mirrors changes, removals and alerts in node order', async () => {
    const { feed, server, clock, notifications } = harness()
    assert.equal(feed.read(), undefined)
    feed.start()
    await clock.flush()
    assert.equal(feed.status(), 'connecting')
    server.connections[0].send(snapshot([node(2), node(1)], [{ nodeId: nodeId(1), rule: 'cpu' }]))
    await clock.flush()
    assert.equal(feed.status(), 'live')
    assert.deepEqual(plain(feed.read().nodes.map((entry) => entry.name)), ['node-1', 'node-2'])
    server.connections[0].send(
        change(1, { nodes: [node(2, { name: 'renamed' }), node(3)], removed: [nodeId(1)], alerts: [] }),
    )
    await clock.flush()
    assert.deepEqual(plain(feed.read().nodes.map((entry) => entry.name)), ['renamed', 'node-3'])
    assert.deepEqual(plain(feed.read().alerts), [])
    assert.deepEqual(notifications, ['live', 'live'])
    feed.stop()
})

test('a sequence gap drops the mirror and starts again with a fresh snapshot', async () => {
    const { feed, server, clock, notifications } = harness()
    feed.start()
    await clock.flush()
    server.connections[0].send(snapshot([node(1)]))
    await clock.flush()
    server.connections[0].send(change(2, { nodes: [node(1, { name: 'lost frame' })] }))
    await clock.flush()
    assert.equal(feed.read(), undefined)
    assert.equal(notifications.at(-1), 'waiting')
    assert.equal(server.connections.length, 1)
    assert.equal(server.connections[0].cancelled, true)
    await clock.advance(FEED_RESYNC_DELAY_MS)
    assert.equal(server.connections.length, 2)
    server.connections[1].send(snapshot([node(1, { name: 'fresh' })]))
    await clock.flush()
    assert.equal(feed.read().nodes[0].name, 'fresh')
    feed.stop()
})

test('a closed stream shows deleted and offline nodes after the reconnect', async () => {
    const { feed, server, clock } = harness()
    feed.start()
    await clock.flush()
    server.connections[0].send(snapshot([node(1), node(2)]))
    await clock.flush()
    server.connections[0].close()
    await clock.flush()
    assert.equal(feed.read(), undefined)
    await clock.advance(FEED_RETRY_BASE_MS)
    assert.equal(server.connections.length, 2)
    server.connections[1].send(snapshot([node(1, { state: 'offline' })]))
    await clock.flush()
    const view = feed.read()
    assert.deepEqual(plain(view.nodes.map((entry) => [entry.id, entry.state])), [[nodeId(1), 'offline']])
    feed.stop()
})

test('the planned end of a stream reconnects at once and other ends wait', async () => {
    const { feed, server, clock } = harness()
    feed.start()
    await clock.flush()
    server.connections[0].send(snapshot([node(1)]))
    server.connections[0].send(end('lifetime'))
    await clock.flush()
    assert.equal(server.connections.length, 2)
    server.connections[1].send(snapshot([node(1)]))
    server.connections[1].send(end('overflow'))
    await clock.flush()
    assert.equal(server.connections.length, 2)
    await clock.advance(FEED_RETRY_BASE_MS)
    assert.equal(server.connections.length, 3)
    feed.stop()
})

test('a silent stream is abandoned and reopened', async () => {
    const { feed, server, clock } = harness()
    feed.start()
    await clock.flush()
    server.connections[0].send(snapshot([node(1)]))
    await clock.flush()
    await clock.advance(FEED_STALE_AFTER_MS - 1)
    assert.equal(feed.status(), 'live')
    await clock.advance(1)
    assert.equal(feed.status(), 'waiting')
    assert.equal(feed.read(), undefined)
    assert.equal(server.connections[0].aborted, true)
    await clock.advance(FEED_RETRY_BASE_MS)
    assert.equal(server.connections.length, 2)
    feed.stop()
})

test('keepalive data keeps a quiet stream open', async () => {
    const { feed, server, clock } = harness()
    feed.start()
    await clock.flush()
    server.connections[0].send(snapshot([node(1)]))
    for (let beat = 0; beat < 5; beat += 1) {
        await clock.advance(FEED_STALE_AFTER_MS - 5_000)
        server.connections[0].raw(': keepalive\n\n')
        await clock.flush()
    }
    assert.equal(feed.status(), 'live')
    assert.equal(server.connections.length, 1)
    feed.stop()
})

test('a refusal keeps the panel polling and retries on the right schedule', async () => {
    const { feed, server, clock } = harness()
    server.script.push(server.refuse(401), server.refuse(404), server.refuse(429, 7_000), server.fail())
    feed.start()
    await clock.flush()
    assert.equal(feed.read(), undefined)
    assert.equal(feed.status(), 'waiting')
    await clock.advance(FEED_DENIED_RETRY_MS - 1)
    assert.equal(server.script.length, 3)
    await clock.advance(1)
    assert.equal(server.script.length, 2)
    await clock.advance(FEED_UNSUPPORTED_RETRY_MS - 1)
    assert.equal(server.script.length, 2)
    await clock.advance(1)
    assert.equal(server.script.length, 1)
    await clock.advance(6_999)
    assert.equal(server.script.length, 1)
    await clock.advance(1)
    assert.equal(server.script.length, 0)
    await clock.advance(FEED_RETRY_BASE_MS * 4)
    assert.equal(server.connections.length, 1)
    feed.stop()
})

test('an invalid frame is a protocol error and never reaches the mirror', async () => {
    const { feed, server, clock } = harness()
    feed.start()
    await clock.flush()
    server.connections[0].send(snapshot([node(1)]))
    server.connections[0].raw('event: change\ndata: {"v":2,"type":"change"}\n\n')
    await clock.flush()
    assert.equal(feed.read(), undefined)
    await clock.advance(FEED_RETRY_BASE_MS)
    assert.equal(server.connections.length, 2)
    feed.stop()
})

test('stop cancels the stream, silences listeners and a new start opens a new stream', async () => {
    const { feed, server, clock, notifications } = harness()
    feed.start()
    await clock.flush()
    server.connections[0].send(snapshot([node(1)]))
    await clock.flush()
    feed.stop()
    await clock.flush()
    assert.equal(server.connections[0].aborted, true)
    assert.equal(feed.status(), 'stopped')
    assert.equal(feed.read(), undefined)
    assert.equal(clock.pending(), 0)
    const before = notifications.length
    server.connections[0].send(snapshot([node(9)]))
    await clock.flush()
    assert.equal(notifications.length, before)
    feed.start()
    await clock.flush()
    assert.equal(server.connections.length, 2)
    feed.stop()
})

test('two accounts keep separate mirrors', async () => {
    const first = harness()
    const second = harness()
    first.feed.start()
    second.feed.start()
    await first.clock.flush()
    first.server.connections[0].send(snapshot([node(1)], [{ nodeId: nodeId(1), rule: 'cpu' }]))
    second.server.connections[0].send(snapshot([node(2)]))
    await first.clock.flush()
    assert.deepEqual(plain(first.feed.read().nodes.map((entry) => entry.id)), [nodeId(1)])
    assert.deepEqual(plain(second.feed.read().nodes.map((entry) => entry.id)), [nodeId(2)])
    assert.deepEqual(plain(second.feed.read().alerts), [])
    first.feed.stop()
    second.feed.stop()
})
