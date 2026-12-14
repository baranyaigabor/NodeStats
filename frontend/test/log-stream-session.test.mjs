import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/logs/', import.meta.url)
const load = (name) => loadTsModule(new URL(name, dir))

const limits = load('log-limits.ts')
const { createEventParser } = load('event-parser.ts')
const { createLogStreamSession } = load('log-stream-session.ts')
const { LogStreamRefusal } = load('log-stream-types.ts')
const { LogViewerController } = load('log-viewer-controller.ts')
const { EMPTY_LOG_FILTER } = load('log-filter.ts')
const messages = load('log-messages.ts')

const NODE_ID = '22222222-2222-4222-8222-222222222222'
const STREAM_ID = '11111111-1111-4111-8111-111111111111'
const TARGET = 'workload.docker.abcdef123456'
const START = Date.parse('2026-12-14T12:00:00.000Z')
const encoder = new TextEncoder()

const settle = async () => {
    for (let round = 0; round < 8; round++) await new Promise((resolve) => setImmediate(resolve))
}

function createClock() {
    let now = START
    let seed = 0
    const timers = new Map()
    return {
        now: () => now,
        setTimeout(callback, ms) {
            const id = ++seed
            timers.set(id, { at: now + ms, callback })
            return id
        },
        clearTimeout(id) {
            timers.delete(id)
        },
        get pending() {
            return timers.size
        },
        async advance(ms) {
            const target = now + ms
            for (;;) {
                await settle()
                const due = [...timers.entries()]
                    .filter(([, timer]) => timer.at <= target)
                    .sort((a, b) => a[1].at - b[1].at)[0]
                if (!due) break
                timers.delete(due[0])
                now = Math.max(now, due[1].at)
                due[1].callback()
            }
            now = target
            await settle()
        },
    }
}

function createBody() {
    const queue = []
    let waiting
    const deliver = () => {
        if (!waiting || queue.length === 0) return
        const item = queue.shift()
        const current = waiting
        waiting = undefined
        if (item.error) current.reject(item.error)
        else current.resolve(item)
    }
    const reader = {
        read: () =>
            new Promise((resolve, reject) => {
                waiting = { resolve, reject }
                deliver()
            }),
        cancel: async () => undefined,
    }
    return {
        body: { getReader: () => reader },
        push(text) {
            queue.push({ done: false, value: encoder.encode(text) })
            deliver()
        },
        close() {
            queue.push({ done: true })
            deliver()
        },
        fail(error) {
            queue.push({ error })
            deliver()
        },
    }
}

function createTransport(script) {
    const opens = []
    const cancels = []
    return {
        opens,
        cancels,
        transport: {
            async open(request) {
                opens.push(request)
                const step = script.shift()
                assert.ok(step, 'the script has a step for this request')
                if (step.refuse) throw step.refuse
                request.signal.addEventListener('abort', () => step.body?.fail(new Error('aborted')))
                return step.body.body
            },
            async cancel(nodeId, streamId) {
                cancels.push({ nodeId, streamId })
            },
        },
    }
}

const frame = (event, id, data) => `event: ${event}\nid: ${id}\ndata: ${JSON.stringify(data)}\n\n`
const openFrame = (sequence = 0, extra = {}) =>
    frame('open', sequence, {
        streamId: STREAM_ID,
        nodeId: NODE_ID,
        target: TARGET,
        startedAt: new Date(START).toISOString(),
        windowEndsAt: new Date(START + 300_000).toISOString(),
        sequence,
        resumed: false,
        retryMs: 500,
        limits: { maxLinesPerSecond: 300, maxBytesPerSecond: 131_072, maxChunkRecords: 200, maxLineChars: 4096 },
        ...extra,
    })
const logFrame = (sequence, text, source = 'web') =>
    frame('log', sequence, { sequence, source, timestamp: new Date(START).toISOString(), text })
const droppedFrame = (sequence, count, reason = 'rateLimit') => frame('dropped', sequence, { sequence, count, reason })
const endFrame = (sequence, reason, reconnect = false, message) =>
    frame('end', sequence, { sequence, reason, reconnect, message })

function createSession(script, overrides = {}) {
    const clock = createClock()
    const wire = createTransport(script)
    const seen = { statuses: [], records: [], markers: [] }
    const session = createLogStreamSession({
        transport: wire.transport,
        nodeId: NODE_ID,
        target: TARGET,
        windowSeconds: 300,
        timers: clock,
        now: clock.now,
        random: () => 0.5,
        onStatus: (status) => seen.statuses.push(status),
        onRecord: (record) => seen.records.push(record),
        onDropped: (dropped) => seen.markers.push(dropped),
        ...overrides,
    })
    return { session, clock, wire, seen }
}

const phases = (seen) => seen.statuses.map((status) => status.phase)

test('the event parser keeps ids and retry hints, joins data lines and bounds what it holds', () => {
    const frames = []
    const parser = createEventParser((next) => frames.push(next))
    parser.push(': comment\r\nevent: log\r\nid: 7\r\nretry: 3000\r\ndata: {"a":\r\n')
    parser.push('data: 1}\r\n\r\nid: 8\n')
    parser.push('data: second\n\ndata: no event name\n\nevent: empty\n\n')
    assert.deepEqual(frames, [
        { event: 'log', data: '{"a":\n1}', id: '7', retry: 3000 },
        { event: 'message', data: 'second', id: '8', retry: undefined },
        { event: 'message', data: 'no event name', id: undefined, retry: undefined },
    ])
    const strict = createEventParser(() => undefined, 32)
    assert.throws(() => strict.push('data: ' + 'x'.repeat(100)), /too large/)
    const odd = []
    createEventParser((next) => odd.push(next)).push('event: x\nretry: soon\nid: a\0b\ndata: y\n\n')
    assert.deepEqual(odd, [{ event: 'x', data: 'y', id: undefined, retry: undefined }])
})

test('a new stream carries the target and the window and hands lines and markers to the view', async () => {
    const body = createBody()
    const { session, wire, seen } = createSession([{ body }])
    session.start()
    await settle()
    assert.equal(wire.opens.length, 1)
    assert.equal(wire.opens[0].nodeId, NODE_ID)
    assert.equal(wire.opens[0].query.target, TARGET)
    assert.equal(wire.opens[0].query.windowSeconds, 300)
    assert.equal(wire.opens[0].query.streamId, undefined)
    assert.equal(wire.opens[0].lastEventId, undefined)
    body.push(openFrame())
    body.push(logFrame(1, 'first') + logFrame(2, 'second') + droppedFrame(3, 12) + logFrame(2, 'duplicate'))
    body.push(logFrame(4, 'after'))
    await settle()
    assert.deepEqual(
        seen.records.map((record) => record.text),
        ['first', 'second', 'after'],
    )
    assert.deepEqual(seen.markers, [{ sequence: 3, count: 12, reason: 'rateLimit' }])
    assert.equal(session.status().phase, 'live')
    body.push(endFrame(5, 'windowEnded'))
    await settle()
    assert.deepEqual(phases(seen), ['connecting', 'live', 'ended'])
    assert.equal(session.status().end.reason, 'windowEnded')
    assert.equal(wire.opens.length, 1, 'a stream the server ended is not opened again')
})

test('a lost connection resumes the same stream with the last event id and keeps the order', async () => {
    const first = createBody()
    const second = createBody()
    const { session, clock, wire, seen } = createSession([{ body: first }, { body: second }])
    session.start()
    await settle()
    first.push(openFrame() + logFrame(1, 'one') + logFrame(2, 'two'))
    await settle()
    first.close()
    await settle()
    const waiting = session.status()
    assert.equal(waiting.phase, 'reconnecting')
    assert.equal(waiting.attempt, 1)
    assert.equal(waiting.streamId, STREAM_ID)
    assert.equal(waiting.retryAt, START + 500)
    assert.equal(wire.opens.length, 1)
    await clock.advance(499)
    assert.equal(wire.opens.length, 1, 'it waits for the retry hint of the server')
    await clock.advance(2)
    assert.equal(wire.opens.length, 2)
    assert.deepEqual(wire.opens[1].query, { streamId: STREAM_ID })
    assert.equal(wire.opens[1].lastEventId, 2)
    second.push(openFrame(2, { resumed: true }) + droppedFrame(3, 4, 'resumeGap') + logFrame(4, 'three'))
    await settle()
    assert.equal(session.status().phase, 'live')
    assert.equal(session.status().resumed, true)
    second.push(endFrame(5, 'finished'))
    await settle()
    assert.deepEqual(
        seen.records.map((record) => record.text),
        ['one', 'two', 'three'],
    )
    assert.equal(seen.markers[0].reason, 'resumeGap')
    assert.equal(session.status().end.reason, 'finished')
    assert.deepEqual(phases(seen), ['connecting', 'live', 'reconnecting', 'live', 'ended'])
})

test('an end event that asks to reconnect resumes without user action', async () => {
    const first = createBody()
    const second = createBody()
    const { session, clock, wire } = createSession([{ body: first }, { body: second }])
    session.start()
    await settle()
    first.push(openFrame() + logFrame(1, 'one') + endFrame(2, 'slowConsumer', true))
    await settle()
    assert.equal(session.status().phase, 'reconnecting')
    await clock.advance(600)
    assert.equal(wire.opens.length, 2)
    assert.equal(wire.opens[1].lastEventId, 2)
    second.push(openFrame(2, { resumed: true }) + endFrame(3, 'permissionRevoked'))
    await settle()
    assert.equal(session.status().phase, 'ended')
    assert.equal(session.status().end.reason, 'permissionRevoked')
})

test('a revoked permission ends the stream and the notice says so', async () => {
    const body = createBody()
    const { session, seen } = createSession([{ body }])
    session.start()
    await settle()
    body.push(openFrame() + logFrame(1, 'one') + endFrame(2, 'permissionRevoked', false, 'logRead was revoked'))
    await settle()
    const status = session.status()
    assert.equal(status.phase, 'ended')
    assert.equal(seen.records.length, 1)
    const notice = messages.describeEnd(status.end)
    assert.equal(notice.title, 'Log access was revoked')
    assert.match(notice.detail, /logRead was revoked/)
})

test('a stream the server dropped while the connection was down ends as gone', async () => {
    const first = createBody()
    const { session, clock, wire } = createSession([
        { body: first },
        { refuse: new LogStreamRefusal('gone', 410, 'LOG_STREAM_GONE') },
    ])
    session.start()
    await settle()
    first.push(openFrame() + logFrame(1, 'one'))
    await settle()
    first.close()
    await settle()
    await clock.advance(600)
    assert.equal(wire.opens.length, 2)
    assert.equal(session.status().phase, 'ended')
    assert.equal(session.status().end.reason, 'gone')
})

test('a refusal fails once with the code of the server and is not retried', async () => {
    const { session, wire } = createSession([
        { refuse: new LogStreamRefusal('The agent is not connected', 409, 'AGENT_OFFLINE') },
    ])
    session.start()
    await settle()
    assert.equal(wire.opens.length, 1)
    assert.deepEqual(session.status(), {
        phase: 'failed',
        failure: { code: 'AGENT_OFFLINE', message: 'The agent is not connected', status: 409 },
    })
    const body = createBody()
    wire.opens.length = 0
    const again = createSession([{ body }])
    again.session.start()
    await settle()
    body.push(openFrame())
    await settle()
    assert.equal(again.session.status().phase, 'live')
})

test('a failed stream can be started again on the same session', async () => {
    const body = createBody()
    const { session, wire } = createSession([
        { refuse: new LogStreamRefusal('old agent', 409, 'LOG_STREAM_UNSUPPORTED') },
        { body },
    ])
    session.start()
    await settle()
    assert.equal(session.status().phase, 'failed')
    session.start()
    await settle()
    body.push(openFrame())
    await settle()
    assert.equal(wire.opens.length, 2)
    assert.equal(session.status().phase, 'live')
})

test('server errors back off with growing delays and then give up', async () => {
    const script = Array.from({ length: 10 }, () => ({ refuse: new LogStreamRefusal('down', 503) }))
    const { session, clock, wire, seen } = createSession(script)
    session.start()
    await settle()
    for (let round = 0; round < limits.LOG_RECONNECT_MAX_ATTEMPTS; round++)
        await clock.advance(limits.LOG_RECONNECT_MAX_DELAY_MS + 1)
    const waits = seen.statuses.filter((status) => status.phase === 'reconnecting')
    assert.deepEqual(
        waits.map((status) => status.attempt),
        [1, 2, 3, 4, 5, 6],
    )
    const delays = waits.map((status, index) => status.retryAt - (index === 0 ? START : waits[index - 1].retryAt))
    assert.deepEqual(delays, [3_000, 6_000, 12_000, 24_000, 30_000, 30_000])
    assert.equal(wire.opens.length, limits.LOG_RECONNECT_MAX_ATTEMPTS + 1)
    assert.equal(session.status().phase, 'failed')
    assert.equal(session.status().failure.code, 'CONNECTION_LOST')
})

test('a network error counts like a lost connection', async () => {
    const body = createBody()
    const wire = createTransport([{ body }])
    const original = wire.transport.open
    let calls = 0
    wire.transport.open = async (request) => {
        if (calls++ === 0) throw new TypeError('fetch failed')
        return original(request)
    }
    const { session, clock } = createSession([], { transport: wire.transport })
    session.start()
    await settle()
    assert.equal(session.status().phase, 'reconnecting')
    await clock.advance(limits.LOG_RECONNECT_DEFAULT_DELAY_MS + 100)
    body.push(openFrame())
    await settle()
    assert.equal(session.status().phase, 'live')
})

test('stopping ends the stream on the server and ignores whatever arrives afterwards', async () => {
    const body = createBody()
    const { session, wire, seen } = createSession([{ body }])
    session.start()
    await settle()
    body.push(openFrame() + logFrame(1, 'one'))
    await settle()
    session.stop()
    await settle()
    body.push(logFrame(2, 'late'))
    await settle()
    assert.deepEqual(wire.cancels, [{ nodeId: NODE_ID, streamId: STREAM_ID }])
    assert.equal(session.status().phase, 'ended')
    assert.equal(session.status().end.reason, 'stopped')
    assert.deepEqual(
        seen.records.map((record) => record.text),
        ['one'],
    )
})

test('stopping while a reconnect waits cancels the wait and the stream', async () => {
    const body = createBody()
    const { session, clock, wire } = createSession([{ body }])
    session.start()
    await settle()
    body.push(openFrame() + logFrame(1, 'one'))
    await settle()
    body.close()
    await settle()
    assert.equal(session.status().phase, 'reconnecting')
    session.stop()
    await clock.advance(60_000)
    assert.equal(wire.opens.length, 1)
    assert.equal(wire.cancels.length, 1)
    assert.equal(clock.pending, 0)
})

test('a connection that goes silent is treated as lost and resumed', async () => {
    const first = createBody()
    const second = createBody()
    const { session, clock, wire } = createSession([{ body: first }, { body: second }])
    session.start()
    await settle()
    first.push(openFrame() + logFrame(1, 'one'))
    await settle()
    await clock.advance(limits.LOG_SILENCE_TIMEOUT_MS - 1)
    assert.equal(session.status().phase, 'live')
    await clock.advance(2)
    assert.equal(session.status().phase, 'reconnecting')
    await clock.advance(600)
    assert.equal(wire.opens.length, 2)
    assert.deepEqual(wire.opens[1].query, { streamId: STREAM_ID })
})

test('keep alive events keep the connection from counting as silent', async () => {
    const body = createBody()
    const { session, clock, wire } = createSession([{ body }])
    session.start()
    await settle()
    body.push(openFrame())
    await settle()
    for (let beat = 0; beat < 4; beat++) {
        await clock.advance(15_000)
        body.push(frame('keepalive', 1, {}))
        await settle()
    }
    assert.equal(session.status().phase, 'live')
    assert.equal(wire.opens.length, 1)
})

test('an unexpected open answer fails the stream and malformed events are skipped', async () => {
    const body = createBody()
    const { session, seen } = createSession([{ body }])
    session.start()
    await settle()
    body.push('event: open\ndata: {"streamId":"nope"}\n\n')
    await settle()
    assert.equal(session.status().failure.code, 'INVALID_RESPONSE')
    const ok = createBody()
    const second = createSession([{ body: ok }])
    second.session.start()
    await settle()
    ok.push(openFrame())
    ok.push('event: log\ndata: not json\n\nevent: log\ndata: {"sequence":1}\n\nevent: mystery\ndata: {}\n\n')
    ok.push(logFrame(1, 'still works'))
    await settle()
    assert.deepEqual(
        second.seen.records.map((record) => record.text),
        ['still works'],
    )
    assert.equal(seen.records.length, 0)
})

test('a window that is over locally ends the stream instead of reconnecting', async () => {
    const body = createBody()
    const { session, wire } = createSession([{ body }])
    session.start()
    await settle()
    body.push(openFrame(0, { windowEndsAt: new Date(START - 1).toISOString() }) + logFrame(1, 'one'))
    await settle()
    body.close()
    await settle()
    assert.equal(wire.opens.length, 1)
    assert.equal(session.status().phase, 'ended')
    assert.equal(session.status().end.reason, 'windowEnded')
})

const record = (sequence, text, source = 'web') => ({ sequence, source, text })

function createController(script) {
    const clock = createClock()
    const wire = createTransport(script)
    const controller = new LogViewerController({
        transport: wire.transport,
        nodeId: NODE_ID,
        target: TARGET,
        timers: clock,
        now: clock.now,
        random: () => 0.5,
    })
    let notifications = 0
    controller.subscribe(() => notifications++)
    return { controller, clock, wire, notifications: () => notifications }
}

test('a flood of lines stays bounded and publishes at a bounded rate', async () => {
    const body = createBody()
    const { controller, clock, notifications } = createController([{ body }])
    controller.start()
    await settle()
    body.push(openFrame())
    await settle()
    const before = notifications()
    const total = 20_000
    let text = ''
    for (let index = 1; index <= total; index++) {
        text += logFrame(index, `line ${index}`)
        if (index % 500 === 0) {
            body.push(text)
            text = ''
        }
    }
    await settle()
    await clock.advance(1_000)
    const { buffer } = controller.getSnapshot()
    assert.equal(buffer.lines, limits.LOG_BUFFER_MAX_ENTRIES)
    assert.equal(buffer.evicted, total - limits.LOG_BUFFER_MAX_ENTRIES)
    assert.equal(buffer.visible.at(-1).text, `line ${total}`)
    assert.ok(notifications() - before < 60, `publishes ${notifications() - before} times for ${total} lines`)
    assert.equal(controller.getSnapshot(), controller.getSnapshot())
    controller.destroy()
})

test('dropped events appear as a skipped marker with the count', async () => {
    const body = createBody()
    const { controller, clock } = createController([{ body }])
    controller.start()
    await settle()
    body.push(openFrame() + logFrame(1, 'before') + droppedFrame(2, 1234, 'rateLimit') + logFrame(3, 'after'))
    await settle()
    await clock.advance(200)
    const { visible, skippedLines } = controller.getSnapshot().buffer
    assert.deepEqual(
        visible.map((entry) => (entry.kind === 'line' ? entry.text : messages.describeSkipped(entry))),
        ['before', '1234 lines skipped · the log was faster than the line limit', 'after'],
    )
    assert.equal(skippedLines, 1234)
    controller.destroy()
})

test('pausing holds lines back while the stream keeps running, and resuming shows them', async () => {
    const body = createBody()
    const { controller, clock } = createController([{ body }])
    controller.start()
    await settle()
    body.push(openFrame() + logFrame(1, 'one'))
    await settle()
    await clock.advance(200)
    controller.pause()
    body.push(logFrame(2, 'two') + logFrame(3, 'three'))
    await settle()
    await clock.advance(200)
    let snapshot = controller.getSnapshot()
    assert.equal(snapshot.status.phase, 'live')
    assert.equal(snapshot.buffer.paused, true)
    assert.equal(snapshot.buffer.held, 2)
    assert.equal(snapshot.buffer.visible.length, 1)
    controller.resume()
    snapshot = controller.getSnapshot()
    assert.equal(snapshot.buffer.paused, false)
    assert.deepEqual(
        snapshot.buffer.visible.map((entry) => entry.text),
        ['one', 'two', 'three'],
    )
    controller.destroy()
})

test('a refused pattern keeps the previous filter and explains the problem', async () => {
    const body = createBody()
    const { controller, clock } = createController([{ body }])
    controller.start()
    await settle()
    body.push(openFrame() + logFrame(1, 'alpha') + logFrame(2, 'beta') + logFrame(3, 'alpha two'))
    await settle()
    await clock.advance(200)
    controller.setFilter({ ...EMPTY_LOG_FILTER, query: 'alpha' })
    let snapshot = controller.getSnapshot()
    assert.deepEqual(
        snapshot.buffer.visible.map((entry) => entry.text),
        ['alpha', 'alpha two'],
    )
    controller.setFilter({ ...EMPTY_LOG_FILTER, mode: 'regex', query: '(alpha' })
    snapshot = controller.getSnapshot()
    assert.match(snapshot.filterError, /Unterminated group/)
    assert.equal(snapshot.filter.query, '(alpha')
    assert.equal(snapshot.buffer.visible.length, 2)
    controller.setFilter({ ...EMPTY_LOG_FILTER, mode: 'regex', query: '^beta$' })
    snapshot = controller.getSnapshot()
    assert.equal(snapshot.filterError, undefined)
    assert.deepEqual(
        snapshot.buffer.visible.map((entry) => entry.text),
        ['beta'],
    )
    controller.destroy()
})

test('starting again clears the view and a running stream is not started twice', async () => {
    const first = createBody()
    const second = createBody()
    const { controller, clock, wire } = createController([{ body: first }, { body: second }])
    controller.start()
    controller.start()
    await settle()
    assert.equal(wire.opens.length, 1)
    first.push(openFrame() + logFrame(1, 'old') + endFrame(2, 'windowEnded'))
    await settle()
    await clock.advance(200)
    assert.equal(controller.getSnapshot().status.phase, 'ended')
    assert.equal(controller.getSnapshot().buffer.lines, 1)
    controller.start(60)
    await settle()
    assert.equal(wire.opens[1].query.windowSeconds, 60)
    assert.equal(controller.getSnapshot().buffer.lines, 0)
    second.push(openFrame() + logFrame(1, 'new'))
    await settle()
    await clock.advance(200)
    assert.deepEqual(
        controller.getSnapshot().buffer.visible.map((entry) => entry.text),
        ['new'],
    )
    controller.destroy()
})

test('destroying the controller ends the stream and silences every timer and listener', async () => {
    const body = createBody()
    const { controller, clock, wire, notifications } = createController([{ body }])
    controller.start()
    await settle()
    body.push(openFrame() + logFrame(1, 'one'))
    await settle()
    controller.destroy()
    const after = notifications()
    body.push(logFrame(2, 'late'))
    await settle()
    await clock.advance(10_000)
    assert.equal(notifications(), after)
    assert.equal(clock.pending, 0)
    assert.equal(wire.cancels.length, 1)
})

test('clearing empties the view and keeps the stream running', async () => {
    const body = createBody()
    const { controller, clock } = createController([{ body }])
    controller.start()
    await settle()
    body.push(openFrame() + logFrame(1, 'one'))
    await settle()
    await clock.advance(200)
    controller.clear()
    assert.equal(controller.getSnapshot().buffer.lines, 0)
    body.push(logFrame(2, 'two'))
    await settle()
    await clock.advance(200)
    assert.equal(controller.getSnapshot().buffer.visible[0].text, 'two')
    assert.equal(controller.getSnapshot().status.phase, 'live')
    controller.destroy()
})
