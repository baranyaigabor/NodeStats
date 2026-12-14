import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { LogStreamQuerySchema } from '@fullstack-starter/shared'
import { capabilityReport } from '../support/control-client.mjs'
import { LOGS_TARGET, refusal, until } from './control-harness.mjs'
import { checkLogHttp } from './control-log-http-checks.mjs'

const OTHER_TARGET = 'workload.docker.ffffffffffff'

/** A browser connection that records what the stream sends it. */
export class FakeBrowser {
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

    /** The lines and the skipped markers, in delivery order. */
    get sequenced() {
        return this.events.filter(({ type }) => type === 'log' || type === 'dropped')
    }

    /** Total number of lines the markers say were skipped. */
    get skipped() {
        return this.ofType('dropped').reduce((sum, { data }) => sum + data.count, 0)
    }

    get end() {
        return this.ofType('end').at(-1)?.data
    }
}

/**
 * A line as an agent reports it.
 *
 * @param {string} source The source name.
 * @param {number} offsetMs Milliseconds after the base time.
 * @param {string} text The text.
 * @param {object} [extra] Further record fields.
 * @returns {object} The record.
 */
function line(source, offsetMs, text, extra = {}) {
    return { source, timestamp: new Date(Date.UTC(2026, 0, 1) + offsetMs).toISOString(), text, ...extra }
}

/**
 * Pairs a node, connects its agent and reports the inventory the log stream needs.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @param {string} owner The account.
 * @param {object} [options] Connect options of the harness.
 * @returns {Promise<{ node: object, agent: import('../support/control-client.mjs').ControlTestClient }>} The pair.
 */
async function agentFor(h, owner, options) {
    const node = await h.pair(owner)
    const agent = await h.connect(node, options)
    await h.report(node)
    return { node, agent }
}

/** Collects the streams a scenario opens so that it can end them all. */
class Scenario {
    constructor(h) {
        this.h = h
        this.opened = []
    }

    /**
     * Connects a browser to a new or held stream.
     *
     * @param {string} owner The account.
     * @param {{ nodeId: string }} node The node.
     * @param {object} [query] The browser query, `target` defaults to the workload of the fixture.
     * @param {number} [lastEventId] The last event the browser saw.
     * @returns {Promise<{ browser: FakeBrowser, subscription: { streamId: string, unsubscribe: () => void } }>} The connection.
     */
    async attach(owner, node, query = {}, lastEventId) {
        const browser = new FakeBrowser()
        const parsed = LogStreamQuerySchema.parse(query.streamId ? query : { target: LOGS_TARGET, ...query })
        const subscription = await this.h.stack.logStreams.attach(
            { userId: owner, nodeId: node.nodeId, query: parsed, lastEventId },
            browser,
        )
        this.opened.push({ owner, node, streamId: subscription.streamId })
        return { browser, subscription }
    }

    /**
     * Opens a stream and waits for the agent to receive its subscription.
     *
     * @returns {Promise<{ browser: FakeBrowser, streamId: string, subscribe: object }>} The stream.
     */
    async open(owner, node, agent, query, lastEventId) {
        const { browser, subscription } = await this.attach(owner, node, query, lastEventId)
        const subscribe = await agent.next((message) => message.type === 'logSubscribe')
        return { browser, subscription, streamId: subscription.streamId, subscribe }
    }

    /** Ends every stream of the scenario and waits until the manager forgot them. */
    async finish() {
        this.h.stack.logPolicy.resumeGraceMs = 0
        for (const { owner, node, streamId } of this.opened) {
            try {
                this.h.stack.logStreams.cancel(owner, node.nodeId, streamId)
            } catch {
                continue
            }
        }
        await until(() => this.h.stack.logStreams.size === 0, 4000)
    }
}

/**
 * Runs a scenario with changed log stream limits and cleans up afterwards.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @param {object} overrides The policy fields to change.
 * @param {(scenario: Scenario) => Promise<void>} work The scenario.
 * @returns {Promise<void>} Resolves when the scenario and its cleanup finished.
 */
async function scenario(h, overrides, work) {
    const saved = { ...h.stack.logPolicy }
    Object.assign(h.stack.logPolicy, overrides)
    const run = new Scenario(h)
    try {
        await work(run)
    } finally {
        await run.finish()
        Object.assign(h.stack.logPolicy, saved)
    }
}

/**
 * Waits until the browser has seen the number of events of a type.
 *
 * @param {FakeBrowser} browser The browser.
 * @param {string} type The event type.
 * @param {number} count The wanted number of events.
 * @returns {Promise<void>} Resolves once the browser has them.
 */
function untilEvents(browser, type, count) {
    return until(() => browser.ofType(type).length >= count, 4000)
}

/**
 * Checks the happy path: subscription to the agent, merged and numbered lines, malformed chunks.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkStreamFlow(h) {
    await scenario(h, {}, async (run) => {
        const { node, agent } = await agentFor(h, h.user)
        const { browser, streamId, subscribe } = await run.open(h.user, node, agent, { tail: 5 })
        assert.deepEqual([subscribe.v, subscribe.target, subscribe.tail], [1, LOGS_TARGET, 5])
        assert.equal(subscribe.streamId, streamId)
        assert.deepEqual(subscribe.limits, {
            maxLinesPerSecond: 300,
            maxBytesPerSecond: 131_072,
            maxChunkRecords: 200,
            maxLineChars: 4096,
        })
        const expiresIn = Date.parse(subscribe.expiresAt) - Date.now()
        assert.ok(expiresIn > 290_000 && expiresIn <= 300_000)
        assert.deepEqual(
            [browser.events[0].type, browser.events[0].data.resumed, browser.events[0].data.target],
            ['open', false, LOGS_TARGET],
        )

        agent.logChunk(streamId, [line('web', 30, 'web late'), line('db', 10, 'db first'), line('web', 10, 'web tie')])
        agent.logChunk(streamId, [line('api', 20, 'api middle', { stream: 'stderr', seq: 4 })])
        await untilEvents(browser, 'log', 4)
        assert.deepEqual(
            browser.ofType('log').map(({ id, data }) => [id, data.source, data.text, data.stream]),
            [
                [1, 'db', 'db first', undefined],
                [2, 'web', 'web tie', undefined],
                [3, 'api', 'api middle', 'stderr'],
                [4, 'web', 'web late', undefined],
            ],
        )
        assert.equal(browser.ofType('log')[0].data.timestamp, '2026-01-01T00:00:00.010Z')
        assert.deepEqual(h.stack.logStreams.statsOf(h.user, node.nodeId, streamId), {
            received: 4,
            delivered: 4,
            dropped: {},
        })

        agent.send({ type: 'logChunk', streamId, records: Array.from({ length: 201 }, (_, i) => line('web', i, 'x')) })
        assert.equal((await agent.nextOfType('error')).code, 'invalidMessage')
        agent.send({ type: 'logChunk', streamId, records: [{ source: '', timestamp: 'now', text: 1 }] })
        assert.equal((await agent.nextOfType('error')).code, 'invalidMessage')

        agent.logChunk(randomUUID(), [line('web', 1, 'nobody listens')])
        const unknown = await agent.nextOfType('logEnd')
        assert.equal(unknown.reason, 'cancelled')
        assert.equal(browser.ofType('log').length, 4)
    })
    console.log('PASS log stream: subscription, merge order with stable tie-break, sequence numbers, malformed chunks')
}

/**
 * Checks that an agent which floods the stream cannot flood the browser, and that skipped lines are reported.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkFlood(h) {
    const variants = [
        { name: 'rateLimit', limits: { linesPerSecond: 20, lineBurst: 100 }, accepted: 100 },
        { name: 'byteLimit', limits: { byteBurst: 20_000, bytesPerSecond: 1_024 }, accepted: 20_000 / 52 },
        { name: 'accountLimit', limits: { accountLineBurst: 60, accountLinesPerSecond: 1 }, accepted: 60 },
    ]
    for (const { name, limits, accepted } of variants) {
        await scenario(h, { linesPerSecond: 5_000, lineBurst: 5_000, ...limits }, async (run) => {
            const { node, agent } = await agentFor(h, h.user)
            const { browser, streamId } = await run.open(h.user, node, agent)
            const total = 1_200
            for (let chunk = 0; chunk < 6; chunk++) {
                const records = Array.from({ length: 200 }, (_, index) => line('web', chunk * 200 + index, 'x'))
                agent.logChunk(streamId, records)
            }
            await until(() => h.stack.logStreams.statsOf(h.user, node.nodeId, streamId)?.received === total)
            await until(() => browser.ofType('log').length + browser.skipped === total)

            const delivered = browser.ofType('log').length
            assert.ok(delivered >= Math.floor(accepted) - 1 && delivered < total / 2, `${name} delivered ${delivered}`)
            assert.ok(browser.ofType('dropped').length >= 1)
            assert.deepEqual([...new Set(browser.ofType('dropped').map(({ data }) => data.reason))], [name])
            assert.deepEqual([...new Set(browser.ofType('dropped').map(({ data }) => data.source))], ['web'])
            assert.deepEqual(
                browser.sequenced.map(({ id }) => id),
                browser.sequenced.map((_, index) => index + 1),
            )
            const stats = h.stack.logStreams.statsOf(h.user, node.nodeId, streamId)
            assert.equal(stats.dropped[name], browser.skipped)
            assert.equal(stats.delivered, delivered)
        })
    }

    await scenario(h, { mergeWindowMs: 5_000, maxMergeRecords: 50 }, async (run) => {
        const { node, agent } = await agentFor(h, h.user)
        const { browser, streamId } = await run.open(h.user, node, agent)
        agent.logChunk(
            streamId,
            Array.from({ length: 80 }, (_, index) => line('web', index, 'held')),
        )
        await until(() => h.stack.logStreams.statsOf(h.user, node.nodeId, streamId)?.received === 80)
        run.h.stack.logStreams.cancel(h.user, node.nodeId, streamId)
        assert.equal(browser.ofType('log').length, 50)
        assert.deepEqual(
            browser.ofType('dropped').map(({ data }) => [data.reason, data.count]),
            [['overflow', 30]],
        )
        assert.equal(browser.end.reason, 'cancelled')
    })
    console.log('PASS log flood: rate, byte, account and merge window limits become client visible skipped markers')
}

/**
 * Checks that the window, an agent side end and a cancellation close the stream for everybody.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkEnds(h) {
    await scenario(h, {}, async (run) => {
        const { node, agent } = await agentFor(h, h.user)
        const { browser, streamId } = await run.open(h.user, node, agent, { windowSeconds: 1 })
        assert.ok(Date.parse(browser.events[0].data.windowEndsAt) - Date.now() <= 1000)
        agent.logChunk(streamId, [line('web', 1, 'before the end')])
        await untilEvents(browser, 'end', 1)
        assert.deepEqual(
            [browser.end.reason, browser.end.reconnect, browser.closed, browser.ofType('log').length],
            ['windowEnded', false, true, 1],
        )
        assert.deepEqual([browser.events.at(-1).type, browser.end.sequence], ['end', browser.sequenced.length + 1])
        const told = await agent.nextOfType('logEnd')
        assert.deepEqual([told.streamId, told.reason], [streamId, 'windowEnded'])
        agent.logChunk(streamId, [line('web', 2, 'after the end')])
        assert.equal((await agent.nextOfType('logEnd')).reason, 'cancelled')
        assert.equal(browser.ofType('log').length, 1)

        const late = await run.attach(h.user, node, { streamId }, 0)
        assert.equal(late.browser.ofType('end').length, 1)
        await until(() => h.stack.logStreams.size === 0, 4000)
        const gone = await refusal(run.attach(h.user, node, { streamId }))
        assert.deepEqual([gone.status, gone.code], [410, 'LOG_STREAM_GONE'])
    })

    await scenario(h, {}, async (run) => {
        const { node, agent } = await agentFor(h, h.user)
        const { browser, streamId } = await run.open(h.user, node, agent)
        agent.logEnd(streamId, 'sourceGone', 'The container stopped')
        await untilEvents(browser, 'end', 1)
        assert.deepEqual(
            [browser.end.reason, browser.end.message, browser.end.reconnect],
            ['sourceGone', 'The container stopped', false],
        )
        assert.equal(await agent.quietFor('logEnd'), true)
    })

    await scenario(h, {}, async (run) => {
        const { node, agent } = await agentFor(h, h.user)
        const { browser, streamId } = await run.open(h.user, node, agent)
        h.stack.logStreams.cancel(h.user, node.nodeId, streamId)
        assert.equal(browser.end.reason, 'cancelled')
        assert.deepEqual(await agent.nextOfType('logEnd').then(({ reason, streamId: ended }) => [reason, ended]), [
            'cancelled',
            streamId,
        ])
        h.stack.logStreams.cancel(h.user, node.nodeId, streamId)
    })
    console.log('PASS log stream ends: window end, agent side end and cancellation reach browser and agent')
}

/**
 * Checks that withdrawing the permission mid-stream, deleting the node or moving it ends the stream at once.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkRevocation(h) {
    await scenario(h, {}, async (run) => {
        const { node, agent } = await agentFor(h, h.user)
        const { browser, streamId } = await run.open(h.user, node, agent)
        agent.logChunk(streamId, [line('web', 1, 'allowed'), line('web', 2, 'still allowed')])
        await untilEvents(browser, 'log', 2)

        agent.send({ type: 'capabilities', capabilities: capabilityReport({ policy: { logRead: false } }) })
        await untilEvents(browser, 'end', 1)
        assert.deepEqual(
            [browser.end.reason, browser.end.reconnect, browser.closed],
            ['permissionRevoked', false, true],
        )
        const told = await agent.nextOfType('logEnd')
        assert.deepEqual([told.streamId, told.reason], [streamId, 'permissionRevoked'])
        agent.logChunk(streamId, [line('web', 3, 'must not arrive')])
        assert.equal((await agent.nextOfType('logEnd')).reason, 'cancelled')
        assert.deepEqual(
            browser.ofType('log').map(({ data }) => data.text),
            ['allowed', 'still allowed'],
        )

        const denied = await refusal(run.attach(h.user, node))
        assert.deepEqual([denied.status, denied.code], [403, 'CAPABILITY_MISSING'])
        agent.send({ type: 'capabilities', capabilities: capabilityReport() })
        await until(async () => {
            try {
                await run.open(h.user, node, agent)
                return true
            } catch {
                return false
            }
        })
    })

    await scenario(h, {}, async (run) => {
        const { node, agent } = await agentFor(h, h.user)
        const { browser } = await run.open(h.user, node, agent)
        await h.pool.query('DELETE FROM monitor_node WHERE id = $1', [node.nodeId])
        await untilEvents(browser, 'end', 1)
        assert.equal(browser.end.reason, 'credentialRevoked')
    })

    await scenario(h, {}, async (run) => {
        const { node, agent } = await agentFor(h, h.user)
        const { browser } = await run.open(h.user, node, agent)
        await h.pool.query('UPDATE monitor_node SET user_id = $1 WHERE id = $2', [h.otherUser, node.nodeId])
        await untilEvents(browser, 'end', 1)
        assert.equal(browser.end.reason, 'permissionRevoked')
        await h.pool.query('UPDATE monitor_node SET user_id = $1 WHERE id = $2', [h.user, node.nodeId])
    })

    await scenario(h, {}, async (run) => {
        const { node, agent } = await agentFor(h, h.user)
        const { browser } = await run.open(h.user, node, agent)
        await h.pool.query("UPDATE monitor_node SET capabilities_seen_at = now() - interval '4 hours' WHERE id = $1", [
            node.nodeId,
        ])
        await untilEvents(browser, 'end', 1)
        assert.equal(browser.end.reason, 'permissionRevoked')
    })
    console.log(
        'PASS log stream is closed mid-stream by a revoked permission, a deleted node, a move and stale reports',
    )
}

/**
 * Checks that a node that goes offline closes its streams and that stale stream ids are not accepted afterwards.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkOffline(h) {
    await scenario(h, {}, async (run) => {
        const { node, agent } = await agentFor(h, h.user)
        const { browser, streamId } = await run.open(h.user, node, agent)
        await agent.close()
        await untilEvents(browser, 'end', 1)
        assert.deepEqual([browser.end.reason, browser.end.reconnect, browser.closed], ['nodeOffline', false, true])

        const offline = await refusal(run.attach(h.user, node))
        assert.deepEqual([offline.status, offline.code], [409, 'AGENT_OFFLINE'])

        const returning = await h.connect(node)
        returning.logChunk(streamId, [line('web', 1, 'from the previous connection')])
        assert.equal((await returning.nextOfType('logEnd')).reason, 'cancelled')
        assert.equal(browser.ofType('log').length, 0)
    })

    await scenario(h, {}, async (run) => {
        const { node, agent } = await agentFor(h, h.user)
        const { browser } = await run.open(h.user, node, agent)
        const replacement = await h.connect(node)
        assert.equal((await agent.closed()).code, 4409)
        await untilEvents(browser, 'end', 1)
        assert.equal(browser.end.reason, 'nodeOffline')
        assert.equal(await replacement.quietFor('logSubscribe'), true)
    })
    console.log('PASS log stream ends when the node goes offline or the connection is replaced')
}

/**
 * Checks the refusals before a stream opens.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkAdmission(h) {
    await scenario(h, {}, async (run) => {
        const { node, agent } = await agentFor(h, h.user)
        assert.equal((await refusal(run.attach(h.user, { nodeId: randomUUID() }))).status, 404)
        const target = await refusal(run.attach(h.user, node, { target: OTHER_TARGET }))
        assert.deepEqual([target.status, target.code], [409, 'TARGET_UNAVAILABLE'])
        assert.equal((await refusal(run.attach(h.user, node, { streamId: randomUUID() }))).status, 410)
        assert.equal(await agent.quietFor('logSubscribe'), true)

        const old = await agentFor(h, h.user, { features: null })
        const unsupported = await refusal(run.attach(h.user, old.node))
        assert.deepEqual([unsupported.status, unsupported.code], [409, 'LOG_STREAM_UNSUPPORTED'])
        assert.equal(await old.agent.quietFor('logSubscribe'), true)

        const silent = await h.pair(h.user)
        await h.report(silent)
        assert.equal((await refusal(run.attach(h.user, silent))).status, 409)

        const readOnly = await agentFor(h, h.user, { capabilities: capabilityReport({ policy: { logRead: false } }) })
        const denied = await refusal(run.attach(h.user, readOnly.node))
        assert.deepEqual([denied.status, denied.code], [403, 'CAPABILITY_MISSING'])
        const noEngine = await agentFor(h, h.user, {
            capabilities: capabilityReport({ engines: { docker: 'unavailable', kubernetes: 'unavailable' } }),
        })
        assert.equal((await refusal(run.attach(h.user, noEngine.node))).code, 'ENGINE_UNAVAILABLE')
        const inspect = await agentFor(h, h.user, { capabilities: capabilityReport({ readOnly: true }) })
        const reading = await run.open(h.user, inspect.node, inspect.agent)
        assert.equal(reading.browser.events[0].type, 'open')
    })
    console.log('PASS log stream admission: unknown node, target, old agent, permission and read only mode')
}

/**
 * Checks the per node, per account and per stream limits and the resume path.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkLimitsAndResume(h) {
    await scenario(h, { maxStreamsPerAccount: 3, maxStreamsPerNode: 2 }, async (run) => {
        const first = await agentFor(h, h.user)
        const second = await agentFor(h, h.user)
        const third = await agentFor(h, h.user)
        await run.open(h.user, first.node, first.agent)
        await run.open(h.user, first.node, first.agent)
        const node = await refusal(run.attach(h.user, first.node))
        assert.deepEqual([node.status, node.code], [429, 'LOG_STREAM_LIMIT'])
        assert.match(node.message, /node/)
        await run.open(h.user, second.node, second.agent)
        const account = await refusal(run.attach(h.user, third.node))
        assert.deepEqual([account.status, account.code], [429, 'LOG_STREAM_LIMIT'])
        assert.match(account.message, /account/)
        const mine = await run.attach(h.otherUser, (await agentFor(h, h.otherUser)).node)
        assert.equal(mine.browser.events[0].type, 'open')
    })

    await scenario(h, { maxSubscribersPerStream: 2 }, async (run) => {
        const { node, agent } = await agentFor(h, h.user)
        const first = await run.open(h.user, node, agent)
        const second = await run.attach(h.user, node, { streamId: first.streamId })
        const crowded = await refusal(run.attach(h.user, node, { streamId: first.streamId }))
        assert.deepEqual([crowded.status, crowded.code], [429, 'LOG_STREAM_LIMIT'])
        first.subscription.unsubscribe()
        const third = await run.attach(h.user, node, { streamId: first.streamId })
        agent.logChunk(first.streamId, [line('web', 1, 'both see it')])
        await untilEvents(second.browser, 'log', 1)
        await untilEvents(third.browser, 'log', 1)
        assert.equal(first.browser.ofType('log').length, 0)
    })

    await scenario(h, { ringEvents: 50 }, async (run) => {
        const { node, agent } = await agentFor(h, h.user)
        const first = await run.open(h.user, node, agent)
        agent.logChunk(first.streamId, [line('web', 1, 'one'), line('web', 2, 'two'), line('web', 3, 'three')])
        await untilEvents(first.browser, 'log', 3)
        first.subscription.unsubscribe()
        agent.logChunk(first.streamId, [line('web', 4, 'four'), line('web', 5, 'five')])
        await until(() => h.stack.logStreams.statsOf(h.user, node.nodeId, first.streamId)?.delivered === 5)

        const resumed = await run.attach(h.user, node, { streamId: first.streamId }, 3)
        assert.deepEqual(
            resumed.browser.events.map(({ type, id }) => [type, id]),
            [
                ['open', 3],
                ['log', 4],
                ['log', 5],
            ],
        )
        assert.deepEqual([resumed.browser.events[0].data.resumed, resumed.browser.events[0].data.sequence], [true, 5])
        assert.equal(first.browser.ofType('end').length, 0)
        resumed.subscription.unsubscribe()
        const told = await agent.nextOfType('logEnd')
        assert.deepEqual([told.streamId, told.reason], [first.streamId, 'idle'])
        const closed = await run.attach(h.user, node, { streamId: first.streamId }, 5)
        assert.deepEqual(
            closed.browser.events.map(({ type }) => type),
            ['open', 'end'],
        )
        assert.equal(closed.browser.end.reason, 'idle')
    })
    console.log('PASS log stream limits per node, account and stream, and resume with the last event id')
}

/**
 * Checks that two accounts never see, resume, cancel or feed each other's streams or share a budget.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when all assertions held.
 */
async function checkIsolation(h) {
    await scenario(h, { accountLineBurst: 30, accountLinesPerSecond: 1 }, async (run) => {
        const mine = await agentFor(h, h.user)
        const theirs = await agentFor(h, h.otherUser)
        const own = await run.open(h.user, mine.node, mine.agent)
        const foreign = await run.open(h.otherUser, theirs.node, theirs.agent)

        assert.equal((await refusal(run.attach(h.otherUser, mine.node))).status, 404)
        for (const [account, node] of [
            [h.otherUser, theirs.node],
            [h.otherUser, mine.node],
            [h.user, theirs.node],
        ]) {
            const resume = await refusal(run.attach(account, node, { streamId: own.streamId }))
            assert.deepEqual([resume.status, resume.code], [410, 'LOG_STREAM_GONE'])
        }
        for (const [account, node] of [
            [h.otherUser, mine.node],
            [h.otherUser, theirs.node],
        ]) {
            assert.throws(() => h.stack.logStreams.cancel(account, node.nodeId, own.streamId), { status: 404 })
        }
        assert.equal(h.stack.logStreams.statsOf(h.otherUser, theirs.node.nodeId, own.streamId), undefined)

        theirs.agent.logChunk(own.streamId, [line('web', 1, 'injected by another agent')])
        assert.equal((await theirs.agent.nextOfType('logEnd')).reason, 'cancelled')
        await sleep(150)
        assert.equal(own.browser.ofType('log').length, 0)

        mine.agent.logChunk(
            own.streamId,
            Array.from({ length: 100 }, (_, index) => line('web', index, 'mine ' + index)),
        )
        await until(() => own.browser.ofType('log').length + own.browser.skipped === 100)
        assert.equal(own.browser.ofType('log').length, 30)
        assert.equal(own.browser.ofType('dropped')[0].data.reason, 'accountLimit')

        theirs.agent.logChunk(
            foreign.streamId,
            Array.from({ length: 5 }, (_, i) => line('web', i, 'theirs ' + i)),
        )
        await untilEvents(foreign.browser, 'log', 5)
        assert.equal(foreign.browser.ofType('dropped').length, 0)
        assert.ok(foreign.browser.ofType('log').every(({ data }) => data.text.startsWith('theirs')))
        assert.ok(own.browser.ofType('log').every(({ data }) => data.text.startsWith('mine')))
    })
    console.log('PASS two accounts stay isolated: no foreign attach, resume, cancel, injection or shared budget')
}

/**
 * Runs the log stream checks against the real control channel and the real database.
 *
 * @param {import('./control-harness.mjs').ControlHarness} h The harness.
 * @returns {Promise<void>} Resolves when every check passed.
 */
export async function checkLogStreams(h) {
    await checkStreamFlow(h)
    await checkFlood(h)
    await checkEnds(h)
    await checkRevocation(h)
    await checkOffline(h)
    await checkAdmission(h)
    await checkLimitsAndResume(h)
    await checkIsolation(h)
    await checkLogHttp(h)
}
