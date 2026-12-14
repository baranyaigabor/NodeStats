import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { NestFactory } from '@nestjs/core'
import { Module } from '@nestjs/common'
import { LogStreamManager } from '../../dist/monitor/log-streams/log-stream-manager.js'
import { LogsController } from '../../dist/monitor/log-streams/logs.controller.js'
import { LOGS_TARGET, until } from './control-harness.mjs'

/** Loopback port inside the range reserved for this work package. */
const LOG_HTTP_PORT = Number(process.env.LOG_HTTP_PORT ?? 41430)
const READ_TIMEOUT_MS = 4000

/**
 * Parses one server-sent event block.
 *
 * @param {string} block The text between two blank lines.
 * @returns {{ id?: string, event?: string, retry?: number, data?: unknown }} The fields of the event.
 */
function parseFrame(block) {
    const frame = {}
    for (const row of block.split('\n')) {
        const separator = row.indexOf(':')
        if (separator <= 0) continue
        const field = row.slice(0, separator)
        const value = row.slice(separator + 1).trimStart()
        if (field === 'id') frame.id = value
        else if (field === 'event') frame.event = value
        else if (field === 'retry') frame.retry = Number(value)
        else if (field === 'data') frame.data = JSON.parse(value)
    }
    return frame
}

/** Reads the events of a server-sent event response one by one. */
class EventSourceReader {
    constructor(response) {
        this.reader = response.body.getReader()
        this.decoder = new TextDecoder()
        this.buffer = ''
    }

    /**
     * Reads the next event, skipping keep alive events unless asked for them.
     *
     * @param {{ keepAlive?: boolean }} [options] Whether to return keep alive events.
     * @returns {Promise<object | undefined>} The event, or `undefined` once the server closed the response.
     */
    async next({ keepAlive = false } = {}) {
        for (;;) {
            const end = this.buffer.indexOf('\n\n')
            if (end < 0) {
                const chunk = await this.read()
                if (chunk === undefined) return undefined
                this.buffer += chunk
                continue
            }
            const frame = parseFrame(this.buffer.slice(0, end))
            this.buffer = this.buffer.slice(end + 2)
            if (keepAlive || frame.event !== 'keepalive') return frame
        }
    }

    async read() {
        const timer = sleep(READ_TIMEOUT_MS).then(() => {
            throw new Error('Timed out waiting for server-sent events')
        })
        const { value, done } = await Promise.race([this.reader.read(), timer])
        return done ? undefined : this.decoder.decode(value, { stream: true })
    }

    cancel() {
        return this.reader.cancel().catch(() => undefined)
    }
}

/**
 * Starts the browser endpoint on a small Nest application that trusts an `x-test-user` header as the session.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<{ url: string, close: () => Promise<void> }>} The running application.
 */
async function startApplication(h) {
    class LogsTestModule {}
    Module({
        controllers: [LogsController],
        providers: [{ provide: LogStreamManager, useValue: h.stack.logStreams }],
    })(LogsTestModule)
    const app = await NestFactory.create(LogsTestModule, { logger: false })
    app.use((request, _response, next) => {
        request.session = { user: { id: request.headers['x-test-user'] } }
        next()
    })
    await app.listen(LOG_HTTP_PORT, '127.0.0.1')
    return { url: `http://127.0.0.1:${LOG_HTTP_PORT}/monitor/nodes`, close: () => app.close() }
}

/**
 * Checks the browser endpoint over real HTTP: event framing, resume with `Last-Event-ID`, error statuses,
 * account isolation and release of the subscription when the browser leaves.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
export async function checkLogHttp(h) {
    const application = await startApplication(h)
    const savedGrace = h.stack.logPolicy.resumeGraceMs
    h.stack.logPolicy.resumeGraceMs = 5_000
    const open = new Set()
    const get = async (path, user, headers = {}) => {
        const controller = new AbortController()
        const response = await fetch(`${application.url}/${path}`, {
            headers: { 'x-test-user': user, accept: 'text/event-stream', ...headers },
            signal: controller.signal,
        })
        const reader = response.headers.get('content-type')?.startsWith('text/event-stream')
            ? new EventSourceReader(response)
            : undefined
        const connection = { response, reader, abort: () => controller.abort() }
        open.add(connection)
        return connection
    }
    try {
        const node = await h.pair(h.user)
        const agent = await h.connect(node)
        await h.report(node)
        const stream = `${node.nodeId}/logs/stream`

        const first = await get(`${stream}?target=${LOGS_TARGET}&tail=7`, h.user)
        assert.equal(first.response.status, 200)
        assert.match(first.response.headers.get('content-type'), /^text\/event-stream/)
        const subscribe = await agent.nextOfType('logSubscribe')
        assert.equal(subscribe.tail, 7)
        const opened = await first.reader.next()
        assert.deepEqual([opened.event, opened.retry, opened.data.resumed], ['open', 500, false])
        assert.equal(opened.data.streamId, subscribe.streamId)

        const at = new Date().toISOString()
        agent.logChunk(subscribe.streamId, [
            { source: 'web', timestamp: at, text: 'first line' },
            { source: 'web', timestamp: at, text: 'second line', stream: 'stderr' },
        ])
        const lines = [await first.reader.next(), await first.reader.next()]
        assert.deepEqual(
            lines.map(({ id, event, data }) => [id, event, data.sequence, data.text, data.stream]),
            [
                ['1', 'log', 1, 'first line', undefined],
                ['2', 'log', 2, 'second line', 'stderr'],
            ],
        )
        assert.equal((await first.reader.next({ keepAlive: true })).event, 'keepalive')

        first.abort()
        const held = h.stack.logStreams.streams.get(subscribe.streamId)
        await until(() => held.subscriberCount === 0)
        agent.logChunk(subscribe.streamId, [
            { source: 'web', timestamp: at, text: 'third line' },
            { source: 'web', timestamp: at, text: 'fourth line' },
        ])
        await until(() => held.lastSequence === 4)

        const ignored = await get(`${stream}?streamId=${subscribe.streamId}`, h.user, { 'last-event-id': 'abc' })
        assert.equal((await ignored.reader.next()).data.resumed, false)
        ignored.abort()
        await until(() => held.subscriberCount === 0)

        const resumed = await get(`${stream}?streamId=${subscribe.streamId}`, h.user, { 'last-event-id': '2' })
        const resumedOpen = await resumed.reader.next()
        assert.deepEqual([resumedOpen.event, resumedOpen.id, resumedOpen.data.resumed], ['open', '2', true])
        assert.deepEqual(
            [await resumed.reader.next(), await resumed.reader.next()].map(({ id, data }) => [id, data.text]),
            [
                ['3', 'third line'],
                ['4', 'fourth line'],
            ],
        )

        const foreignNode = await get(`${stream}?target=${LOGS_TARGET}`, h.otherUser)
        assert.equal(foreignNode.response.status, 404)
        const foreignStream = await get(`${stream}?streamId=${subscribe.streamId}`, h.otherUser)
        assert.deepEqual(
            [foreignStream.response.status, (await foreignStream.response.json()).code],
            [410, 'LOG_STREAM_GONE'],
        )
        const missing = await get(stream, h.user)
        assert.equal(missing.response.status, 400)
        const malformed = await get('not-a-uuid/logs/stream?target=x', h.user)
        assert.equal(malformed.response.status, 400)
        const foreignCancel = await fetch(`${application.url}/${node.nodeId}/logs/streams/${subscribe.streamId}`, {
            method: 'DELETE',
            headers: { 'x-test-user': h.otherUser },
        })
        assert.equal(foreignCancel.status, 404)
        assert.equal(held.isClosed, false)

        const cancel = await fetch(`${application.url}/${node.nodeId}/logs/streams/${subscribe.streamId}`, {
            method: 'DELETE',
            headers: { 'x-test-user': h.user },
        })
        assert.equal(cancel.status, 204)
        const ended = await resumed.reader.next()
        assert.deepEqual([ended.event, ended.data.reason, ended.data.reconnect], ['end', 'cancelled', false])
        assert.equal(await resumed.reader.next(), undefined)
        assert.equal((await agent.nextOfType('logEnd')).reason, 'cancelled')
    } finally {
        for (const connection of open) connection.abort()
        await application.close()
        h.stack.logPolicy.resumeGraceMs = 0
        await until(() => h.stack.logStreams.size === 0)
        h.stack.logPolicy.resumeGraceMs = savedGrace
    }
    console.log('PASS log stream over HTTP: event framing, resume by Last-Event-ID, statuses, isolation, release')
}
