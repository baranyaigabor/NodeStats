import assert from 'node:assert/strict'
import test from 'node:test'
import { EventRing } from '../dist/monitor/log-streams/event-ring.js'
import { LogStream } from '../dist/monitor/log-streams/log-stream.js'
import {
    DEFAULT_LOG_STREAM_POLICY,
    agentLimits,
    logStreamPolicyFromEnvironment,
} from '../dist/monitor/log-streams/log-stream-policy.js'
import { MergeWindow, compareRecords } from '../dist/monitor/log-streams/merge-window.js'
import { TokenBucket } from '../dist/monitor/log-streams/token-bucket.js'

const START = Date.parse('2026-01-01T00:00:00.000Z')
const STREAM_ID = '33333333-3333-4333-8333-333333333333'

const policyWith = (overrides = {}) => ({ ...DEFAULT_LOG_STREAM_POLICY, ...overrides })

const held = (source, offsetMs, text, extra = {}) => ({
    source,
    timestamp: new Date(START + offsetMs).toISOString(),
    timestampMs: START + offsetMs,
    text,
    truncated: false,
    arrivedAt: START,
    order: held.counter++,
    ...extra,
})
held.counter = 0

const input = (source, offsetMs, text, extra = {}) => ({
    source,
    timestamp: new Date(START + offsetMs).toISOString(),
    text,
    ...extra,
})

const chunk = (records, dropped) => ({
    v: 1,
    type: 'logChunk',
    streamId: STREAM_ID,
    records,
    ...(dropped ? { dropped } : {}),
})

class FakeBrowser {
    events = []
    backlog = 0
    closed = false
    deliver(event) {
        this.events.push(event)
    }
    backlogBytes() {
        return this.backlog
    }
    close() {
        this.closed = true
    }
    ofType(type) {
        return this.events.filter((event) => event.type === type)
    }
}

const openStream = ({ policy = policyWith(), windowMs = 60_000, accountLines = () => true } = {}) =>
    new LogStream(
        {
            id: STREAM_ID,
            userId: 'user',
            nodeId: 'node',
            connectionId: 'connection',
            target: 'workload.docker.012345abcdef',
        },
        { policy, takeAccountLine: accountLines },
        START,
        windowMs,
    )

test('token bucket allows the burst, refills over time and never refills backwards', () => {
    const bucket = new TokenBucket(10, 20, START)
    assert.equal(bucket.take(20, START), true)
    assert.equal(bucket.take(1, START), false)
    assert.equal(bucket.take(1, START - 5_000), false)
    assert.equal(bucket.take(1, START + 100), true)
    assert.equal(bucket.take(5, START + 200), false)
    assert.equal(bucket.take(20, START + 10_000), true)
})

test('merge order is timestamp, source name, source counter, arrival, whatever the arrival order', () => {
    const lines = [
        held('web', 10, 'web late', { seq: 2 }),
        held('db', 10, 'db', { seq: 9 }),
        held('web', 10, 'web early', { seq: 1 }),
        held('api', 20, 'api'),
        held('web', 5, 'first'),
    ]
    const expected = ['first', 'db', 'web early', 'web late', 'api']
    for (const arrival of [lines, [...lines].reverse(), [lines[2], lines[4], lines[0], lines[3], lines[1]]]) {
        const window = new MergeWindow(0, 100)
        for (const line of arrival) assert.equal(window.push({ ...line }), true)
        assert.deepEqual(
            window.release(START).records.map(({ text }) => text),
            expected,
        )
    }
    const a = held('same', 1, 'a')
    const b = held('same', 1, 'b')
    assert.ok(compareRecords(a, b) < 0)
})

test('merge window keeps a line for the window, places slow sources before and counts late lines', () => {
    const window = new MergeWindow(100, 10)
    window.push(held('fast', 30, 'fast', { arrivedAt: START }))
    assert.deepEqual(window.release(START + 50).records, [])
    window.push(held('slow', 10, 'slow', { arrivedAt: START + 60 }))
    const first = window.release(START + 110)
    assert.deepEqual(
        first.records.map(({ text }) => text),
        ['slow', 'fast'],
    )
    window.push(held('slow', 20, 'too late', { arrivedAt: START + 120 }))
    const second = window.release(START + 300)
    assert.deepEqual(second.records, [])
    assert.deepEqual([...second.late], [['slow', 1]])
})

test('merge window is bounded and flushes everything on request', () => {
    const window = new MergeWindow(10_000, 2)
    assert.equal(window.push(held('a', 1, 'one')), true)
    assert.equal(window.push(held('a', 2, 'two')), true)
    assert.equal(window.push(held('a', 3, 'three')), false)
    assert.equal(window.size, 2)
    assert.deepEqual(
        window.flush().records.map(({ text }) => text),
        ['one', 'two'],
    )
    assert.equal(window.size, 0)
})

test('event ring is bounded by count and by bytes and reports what a reconnect missed', () => {
    const ring = new EventRing(3, 1_000)
    for (let id = 1; id <= 5; id++) ring.push({ type: 'keepalive', id, data: {} }, 10)
    assert.deepEqual(
        ring.since(0).events.map(({ id }) => id),
        [3, 4, 5],
    )
    assert.equal(ring.since(0).missed, 2)
    assert.deepEqual([ring.since(3).events.length, ring.since(3).missed], [2, 0])
    assert.deepEqual([ring.since(5).events.length, ring.since(5).missed], [0, 0])
    const heavy = new EventRing(100, 25)
    for (let id = 1; id <= 4; id++) heavy.push({ type: 'keepalive', id, data: {} }, 10)
    assert.deepEqual(
        heavy.since(0).events.map(({ id }) => id),
        [3, 4],
    )
})

test('a stream numbers lines and markers in one gap free sequence', () => {
    const stream = openStream({ policy: policyWith({ mergeWindowMs: 0, linesPerSecond: 1, lineBurst: 2 }) })
    const browser = new FakeBrowser()
    stream.subscribe(browser, undefined)
    stream.ingest(
        chunk([input('web', 1, 'a'), input('web', 2, 'b'), input('web', 3, 'c'), input('web', 4, 'd')]),
        START,
    )
    stream.tick(START + 1)
    const sequences = browser.events.filter(({ type }) => type === 'log' || type === 'dropped').map(({ id }) => id)
    assert.deepEqual(sequences, [1, 2, 3])
    const [marker] = browser.ofType('dropped')
    assert.deepEqual(marker.data, { sequence: 3, count: 2, reason: 'rateLimit', source: 'web' })
    assert.deepEqual(stream.stats(), { received: 4, delivered: 2, dropped: { rateLimit: 2 } })
})

test('byte, account and merge window limits each produce their own marker', () => {
    const bytes = openStream({ policy: policyWith({ mergeWindowMs: 0, byteBurst: 120, bytesPerSecond: 1_000 }) })
    const bytesBrowser = new FakeBrowser()
    bytes.subscribe(bytesBrowser, undefined)
    bytes.ingest(chunk([input('web', 1, 'x'.repeat(40)), input('web', 2, 'y'.repeat(40))]), START)
    bytes.tick(START)
    assert.deepEqual(
        bytesBrowser.ofType('dropped').map(({ data }) => [data.reason, data.count]),
        [['byteLimit', 1]],
    )

    const account = openStream({ policy: policyWith({ mergeWindowMs: 0 }), accountLines: () => false })
    const accountBrowser = new FakeBrowser()
    account.subscribe(accountBrowser, undefined)
    account.ingest(chunk([input('web', 1, 'a'), input('db', 1, 'b')]), START)
    account.tick(START)
    assert.deepEqual(
        accountBrowser.ofType('dropped').map(({ data }) => [data.reason, data.source, data.count]),
        [
            ['accountLimit', 'web', 1],
            ['accountLimit', 'db', 1],
        ],
    )

    const overflow = openStream({ policy: policyWith({ maxMergeRecords: 2 }) })
    const overflowBrowser = new FakeBrowser()
    overflow.subscribe(overflowBrowser, undefined)
    overflow.ingest(chunk([input('web', 1, 'a'), input('web', 2, 'b'), input('web', 3, 'c')]), START)
    overflow.tick(START + 1_000)
    assert.equal(overflowBrowser.ofType('log').length, 2)
    assert.equal(overflowBrowser.ofType('dropped')[0].data.reason, 'overflow')
})

test('lines the agent skipped and lines too late to place are reported', () => {
    const stream = openStream({ policy: policyWith({ mergeWindowMs: 10 }) })
    const browser = new FakeBrowser()
    stream.subscribe(browser, undefined)
    stream.ingest(chunk([input('web', 100, 'now')], { count: 7, source: 'web' }), START)
    stream.tick(START + 20)
    stream.ingest(chunk([input('web', 50, 'older')]), START + 30)
    stream.tick(START + 60)
    assert.deepEqual(
        browser.ofType('dropped').map(({ data }) => [data.reason, data.count]),
        [
            ['agent', 7],
            ['late', 1],
        ],
    )
})

test('long lines are cut and marked as truncated', () => {
    const stream = openStream({ policy: policyWith({ mergeWindowMs: 0, maxLineChars: 8 }) })
    const browser = new FakeBrowser()
    stream.subscribe(browser, undefined)
    stream.ingest(chunk([input('web', 1, '0123456789', { stream: 'stderr' })]), START)
    stream.tick(START)
    assert.deepEqual(browser.ofType('log')[0].data, {
        sequence: 1,
        source: 'web',
        timestamp: new Date(START + 1).toISOString(),
        text: '01234567',
        stream: 'stderr',
        truncated: true,
    })
})

test('a closing stream delivers pending lines, except after the permission was withdrawn', () => {
    const polite = openStream({ policy: policyWith({ mergeWindowMs: 10_000 }) })
    const politeBrowser = new FakeBrowser()
    polite.subscribe(politeBrowser, undefined)
    polite.ingest(chunk([input('web', 1, 'last words')]), START)
    polite.close('windowEnded', START + 1)
    assert.deepEqual(
        politeBrowser.events.map(({ type }) => type),
        ['open', 'log', 'end'],
    )
    assert.deepEqual(politeBrowser.ofType('end')[0].data, { sequence: 2, reason: 'windowEnded', reconnect: false })
    assert.equal(politeBrowser.closed, true)

    const revoked = openStream({ policy: policyWith({ mergeWindowMs: 10_000 }) })
    const revokedBrowser = new FakeBrowser()
    revoked.subscribe(revokedBrowser, undefined)
    revoked.ingest(chunk([input('web', 1, 'secret')], { count: 3 }), START)
    revoked.close('permissionRevoked', START + 1, 'The log permission was withdrawn')
    assert.deepEqual(
        revokedBrowser.events.map(({ type }) => type),
        ['open', 'end'],
    )
    assert.equal(revokedBrowser.ofType('end')[0].data.reason, 'permissionRevoked')
    revoked.ingest(chunk([input('web', 2, 'after')]), START + 2)
    revoked.tick(START + 20_000)
    assert.equal(revokedBrowser.ofType('log').length, 0)
    assert.equal(revoked.isClosed, true)
})

test('a reconnecting browser gets the missed events and one marker for what the buffer lost', () => {
    const stream = openStream({ policy: policyWith({ mergeWindowMs: 0, ringEvents: 3 }) })
    const first = new FakeBrowser()
    stream.subscribe(first, undefined)
    for (let index = 1; index <= 6; index++) stream.ingest(chunk([input('web', index, `line ${index}`)]), START)
    stream.tick(START)
    assert.equal(first.ofType('log').length, 6)
    stream.unsubscribe(first, START + 5)

    const resumed = new FakeBrowser()
    stream.subscribe(resumed, 2)
    assert.deepEqual(
        resumed.events.map(({ type, id }) => [type, id]),
        [
            ['open', 2],
            ['dropped', 3],
            ['log', 4],
            ['log', 5],
            ['log', 6],
        ],
    )
    assert.deepEqual(resumed.ofType('dropped')[0].data, { sequence: 3, count: 1, reason: 'resumeGap' })
    assert.equal(resumed.events[0].data.resumed, true)

    const current = new FakeBrowser()
    stream.subscribe(current, 6)
    assert.deepEqual(
        current.events.map(({ type }) => type),
        ['open'],
    )
    const ahead = new FakeBrowser()
    stream.subscribe(ahead, 999)
    assert.equal(ahead.events[0].id, 6)
})

test('a browser that connects to a closed stream still learns why it ended', () => {
    const stream = openStream({ policy: policyWith({ mergeWindowMs: 0 }) })
    stream.close('cancelled', START + 1)
    const late = new FakeBrowser()
    stream.subscribe(late, undefined)
    assert.deepEqual(
        late.events.map(({ type }) => type),
        ['open', 'end'],
    )
    assert.equal(late.closed, true)
    const resumed = new FakeBrowser()
    stream.subscribe(resumed, 0)
    assert.equal(resumed.ofType('end').length, 1)
})

test('a browser that does not read is dropped without ending the stream', () => {
    const stream = openStream({ policy: policyWith({ mergeWindowMs: 0, subscriberBacklogBytes: 100 }) })
    const slow = new FakeBrowser()
    const quick = new FakeBrowser()
    stream.subscribe(slow, undefined)
    stream.subscribe(quick, undefined)
    stream.ingest(chunk([input('web', 1, 'one')]), START)
    stream.tick(START)
    slow.backlog = 500
    stream.ingest(chunk([input('web', 2, 'two')]), START)
    stream.tick(START)
    assert.equal(slow.ofType('log').length, 1)
    assert.equal(quick.ofType('log').length, 2)
    assert.deepEqual(slow.ofType('end')[0].data.reason, 'slowConsumer')
    assert.equal(slow.ofType('end')[0].data.reconnect, true)
    assert.deepEqual([slow.ofType('end')[0].id, slow.ofType('end')[0].data.sequence], [1, 1])
    assert.equal(slow.closed, true)
    assert.equal(stream.isClosed, false)
    assert.equal(stream.subscriberCount, 1)
})

test('a throwing browser connection cannot stop the others', () => {
    const stream = openStream({ policy: policyWith({ mergeWindowMs: 0 }) })
    const broken = new FakeBrowser()
    broken.deliver = () => {
        throw new Error('socket gone')
    }
    const working = new FakeBrowser()
    stream.subscribe(working, undefined)
    stream.subscribe(broken, undefined)
    stream.ingest(chunk([input('web', 1, 'one')]), START)
    stream.tick(START)
    assert.equal(working.ofType('log').length, 1)
})

test('the window, a missing browser and a silent source end the stream', () => {
    const stream = openStream({ windowMs: 10_000, policy: policyWith({ resumeGraceMs: 1_000, idleMs: 2_000 }) })
    const browser = new FakeBrowser()
    stream.subscribe(browser, undefined)
    assert.equal(stream.expiry(START + 1_999), undefined)
    assert.equal(stream.expiry(START + 2_000), 'idle')
    stream.ingest(chunk([input('web', 1, 'alive')]), START + 1_500)
    assert.equal(stream.expiry(START + 3_000), undefined)
    assert.equal(stream.expiry(START + 10_000), 'windowEnded')

    const abandoned = openStream({ windowMs: 10_000, policy: policyWith({ resumeGraceMs: 1_000 }) })
    const gone = new FakeBrowser()
    abandoned.subscribe(gone, undefined)
    abandoned.unsubscribe(gone, START + 100)
    assert.equal(abandoned.expiry(START + 1_099), undefined)
    assert.equal(abandoned.expiry(START + 1_100), 'idle')
})

test('quiet streams send a keep alive that carries the last sequence', () => {
    const stream = openStream({ policy: policyWith({ mergeWindowMs: 0, keepAliveMs: 1_000 }) })
    const browser = new FakeBrowser()
    stream.subscribe(browser, undefined)
    stream.tick(START + 999)
    assert.equal(browser.ofType('keepalive').length, 0)
    stream.tick(START + 1_000)
    stream.tick(START + 1_500)
    assert.equal(browser.ofType('keepalive').length, 1)
    stream.tick(START + 2_000)
    assert.equal(browser.ofType('keepalive').length, 2)
})

test('the limits told to the agent follow the policy and the environment can lower them', () => {
    assert.deepEqual(agentLimits(DEFAULT_LOG_STREAM_POLICY), {
        maxLinesPerSecond: 300,
        maxBytesPerSecond: 131_072,
        maxChunkRecords: 200,
        maxLineChars: 4_096,
    })
    const lowered = logStreamPolicyFromEnvironment({
        NODESTATS_LOG_STREAM_MAX_WINDOW_SECONDS: '120',
        NODESTATS_LOG_STREAM_PER_ACCOUNT: '2',
        NODESTATS_LOG_STREAM_LINES_PER_SECOND: '50',
        NODESTATS_LOG_STREAM_BYTES_PER_SECOND: '4096',
    })
    assert.deepEqual(
        [lowered.maxWindowMs, lowered.defaultWindowMs, lowered.maxStreamsPerAccount, lowered.linesPerSecond],
        [120_000, 120_000, 2, 50],
    )
    assert.deepEqual([lowered.lineBurst, lowered.bytesPerSecond, lowered.byteBurst], [100, 4_096, 8_192])
    assert.deepEqual(logStreamPolicyFromEnvironment({}), DEFAULT_LOG_STREAM_POLICY)
    assert.throws(() => logStreamPolicyFromEnvironment({ NODESTATS_LOG_STREAM_MAX_WINDOW_SECONDS: '100000' }))
    assert.throws(() => logStreamPolicyFromEnvironment({ NODESTATS_LOG_STREAM_LINES_PER_SECOND: '0' }))
})
