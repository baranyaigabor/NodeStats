import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/lib/monitor/sections/', import.meta.url)
const wire = loadTsModule(new URL('section-wire.ts', dir))
const freshness = loadTsModule(new URL('section-freshness.ts', dir))
const poller = loadTsModule(new URL('section-poller.ts', dir))
const resource = loadTsModule(new URL('section-resource.ts', dir))
const fixtures = loadTsModule(new URL('section-fixtures.ts', dir))
const payload = loadTsModule(new URL('section-payload.ts', dir))
const { ApiError } = loadTsModule(new URL('../../api/errors.ts', dir))
const { z } = await import('zod')

const SECOND = 1000
const NOW = Date.parse('2026-12-14T12:00:00.000Z')
const ago = (ms) => new Date(NOW - ms).toISOString()
const plain = (value) => JSON.parse(JSON.stringify(value))
const parseList = (body) => wire.SectionListResponseSchema.parse(body)
const parseOne = (name, body) => wire.sectionResponseSchema(name).parse(body)
const section = (overrides = {}) => ({ name: 'memoryBreakdown', freshness: 'current', partial: false, ...overrides })

test('list response reads the array, the sections array and the record shape the same way', () => {
    const envelope = { freshness: 'current', collectedAt: ago(SECOND), payload: { used: 0 } }
    const expected = [section({ collectedAt: ago(SECOND), payload: { used: 0 } })]
    const array = parseList([{ name: 'memoryBreakdown', ...envelope }])
    const wrapped = parseList({ sections: [{ name: 'memoryBreakdown', ...envelope }] })
    const record = parseList({ sections: { memoryBreakdown: envelope } })
    for (const result of [array, wrapped, record]) assert.deepEqual(plain(result), plain(expected))
})

test('the agent status vocabulary maps onto the server freshness and keeps a real zero in the payload', () => {
    const [ok] = parseList([{ name: 'diskQueue', status: 'ok', payload: { depth: 0, inflight: 0 } }])
    assert.equal(ok.freshness, 'current')
    assert.deepEqual(plain(ok.payload), { depth: 0, inflight: 0 })
    const [fromFreshness] = parseList([{ name: 'diskQueue', freshness: 'stale', payload: { depth: 0 } }])
    assert.equal(fromFreshness.freshness, 'stale')
    assert.deepEqual(plain(fromFreshness.payload), { depth: 0 })
})

test('a section without data never carries a payload, whatever the response holds', () => {
    for (const state of ['unknown', 'denied', 'unsupported']) {
        const [item] = parseList([{ name: 'gpuPower', freshness: state, payload: { watts: 0 }, watts: 0 }])
        assert.equal(item.freshness, state)
        assert.equal(item.payload, undefined, state)
    }
})

test('an unknown status reads as unknown and an unusable metadata field is dropped, not fatal', () => {
    const [item] = parseList([
        {
            name: 'gpuPower',
            freshness: 'weird',
            collectedAt: 'yesterday',
            intervalMs: -3,
            tier: 'turbo',
            partial: 'yes',
        },
    ])
    assert.equal(item.freshness, 'unknown')
    assert.equal(item.collectedAt, undefined)
    assert.equal(item.intervalMs, undefined)
    assert.equal(item.tier, undefined)
    assert.equal(item.partial, false)
})

test('a flat section carries its payload fields next to the metadata like the agent sends them', () => {
    const [item] = parseList([{ name: 'osLimits', status: 'ok', collectedAt: ago(SECOND), fdUsed: 0, fdLimit: 1024 }])
    assert.deepEqual(plain(item.payload), { fdUsed: 0, fdLimit: 1024 })
    const [metaOnly] = parseList([{ name: 'osLimits', status: 'ok', collectedAt: ago(SECOND) }])
    assert.equal(metaOnly.payload, undefined)
})

test('entries without a valid or unique name are skipped and the list is bounded', () => {
    const items = parseList([
        { freshness: 'current', payload: { a: 1 } },
        { name: 'Bad-Name', freshness: 'current', payload: { a: 1 } },
        { name: 'reserved', freshness: 'current', payload: { first: true } },
        { name: 'reserved', freshness: 'current', payload: { first: false } },
    ])
    assert.deepEqual(
        items.map(({ name }) => name),
        ['reserved'],
    )
    assert.deepEqual(plain(items[0].payload), { first: true })
    const many = Array.from({ length: 200 }, (_, index) => ({ name: `section${index}`, freshness: 'unknown' }))
    assert.equal(parseList(many).length, 64)
})

test('a response that is not a section list is rejected', () => {
    for (const body of [null, 'x', 5, { sections: 'no' }, { other: [] }]) {
        assert.equal(wire.SectionListResponseSchema.safeParse(body).success, false, JSON.stringify(body))
    }
})

test('a single section response is read with or without a wrapper and takes the requested name', () => {
    const body = { freshness: 'stale', collectedAt: ago(60 * SECOND), payload: { rows: [] } }
    for (const response of [body, { section: body }]) {
        const item = parseOne('failedServices', response)
        assert.equal(item.name, 'failedServices')
        assert.equal(item.freshness, 'stale')
        assert.deepEqual(plain(item.payload), { rows: [] })
    }
})

test('freshnessAt keeps every server state and only demotes a current section that missed its schedule', () => {
    const at = (overrides) => freshness.freshnessAt(section(overrides), NOW)
    assert.equal(at({ freshness: 'unknown' }), 'unknown')
    assert.equal(at({ freshness: 'denied' }), 'denied')
    assert.equal(at({ freshness: 'unsupported' }), 'unsupported')
    assert.equal(at({ freshness: 'stale' }), 'stale')
    assert.equal(at({ collectedAt: ago(5 * SECOND), intervalMs: 10 * SECOND }), 'current')
    assert.equal(at({ collectedAt: ago(30 * SECOND), intervalMs: 10 * SECOND }), 'current')
    assert.equal(at({ collectedAt: ago(31 * SECOND), intervalMs: 10 * SECOND }), 'stale')
    assert.equal(at({ collectedAt: ago(3_600 * SECOND) }), 'current')
})

test('freshnessAt demotes a current section whose refresh failed once the last answer is past its validity', () => {
    const observation = (failure, validUntil) => ({ fetchedAt: NOW - 90 * SECOND, validUntil, failure })
    const current = section()
    assert.equal(freshness.freshnessAt(current, NOW, observation(undefined, NOW - SECOND)), 'current')
    assert.equal(freshness.freshnessAt(current, NOW, observation('offline', NOW + SECOND)), 'current')
    assert.equal(freshness.freshnessAt(current, NOW, observation('offline', NOW - SECOND)), 'stale')
})

test('sectionAgeMs is undefined without a collection time and never negative', () => {
    assert.equal(freshness.sectionAgeMs(section(), NOW), undefined)
    assert.equal(freshness.sectionAgeMs(section({ collectedAt: ago(4 * SECOND) }), NOW), 4 * SECOND)
    assert.equal(freshness.sectionAgeMs(section({ collectedAt: new Date(NOW + 5 * SECOND).toISOString() }), NOW), 0)
})

test('poll delay follows the node refresh, idles without data and relaxes to the section cadence', () => {
    const { pollDelayMs, MIN_SECTION_POLL_MS, IDLE_SECTION_POLL_MS, MAX_CADENCE_POLL_MS } = freshness
    const data = (intervalMs) => section({ intervalMs })
    assert.equal(pollDelayMs(100, [data()]), MIN_SECTION_POLL_MS)
    assert.equal(pollDelayMs(2 * SECOND, [data()]), 2 * SECOND)
    assert.equal(pollDelayMs(2 * SECOND, [data(10 * SECOND)]), 10 * SECOND)
    assert.equal(pollDelayMs(2 * SECOND, [data(10 * SECOND), data(5 * SECOND)]), 5 * SECOND)
    assert.equal(pollDelayMs(2 * SECOND, [data(3_600 * SECOND)]), MAX_CADENCE_POLL_MS)
    assert.equal(pollDelayMs(60 * SECOND, [data(5 * SECOND)]), 60 * SECOND)
    for (const state of ['unknown', 'denied', 'unsupported']) {
        assert.equal(pollDelayMs(2 * SECOND, [section({ freshness: state })]), IDLE_SECTION_POLL_MS)
    }
    assert.equal(pollDelayMs(2 * SECOND, []), IDLE_SECTION_POLL_MS)
    assert.equal(pollDelayMs(2 * SECOND, [section({ freshness: 'stale' })]), 2 * SECOND)
})

test('backoff doubles per failure and stops at the cap', () => {
    const { backoffDelayMs, MAX_BACKOFF_POLL_MS } = freshness
    assert.deepEqual(
        [1, 2, 3, 4].map((failures) => backoffDelayMs(2 * SECOND, failures)),
        [2 * SECOND, 4 * SECOND, 8 * SECOND, 16 * SECOND],
    )
    assert.equal(backoffDelayMs(2 * SECOND, 40), MAX_BACKOFF_POLL_MS)
    assert.equal(freshness.validityWindowMs(10 * SECOND), 30 * SECOND)
})

function fakeEnvironment() {
    let clock = NOW
    let nextId = 0
    const scheduled = new Map()
    return {
        timers: {
            setTimer: (callback, delayMs) => {
                const id = ++nextId
                scheduled.set(id, { callback, delayMs })
                return id
            },
            clearTimer: (id) => scheduled.delete(id),
        },
        now: () => clock,
        scheduled: () => [...scheduled.values()],
        async fire() {
            const [id, entry] = [...scheduled.entries()][0]
            scheduled.delete(id)
            clock += entry.delayMs
            entry.callback()
            await settle()
            return entry.delayMs
        },
    }
}

const settle = async () => {
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve))
}

function scriptedLoader(steps) {
    const calls = []
    const load = (signal) => {
        calls.push(signal)
        const step = steps[Math.min(calls.length - 1, steps.length - 1)]
        return step instanceof Error ? Promise.reject(step) : Promise.resolve(step)
    }
    return { load, calls }
}

function pollerFor(environment, loader, delayMs = 2 * SECOND) {
    return poller.createPoller({
        load: loader.load,
        nextDelayMs: () => delayMs,
        baseDelayMs: () => delayMs,
        timers: environment.timers,
        now: environment.now,
    })
}

test('a poller does nothing until it is started, reads at once and then on the scheduled cadence', async () => {
    const environment = fakeEnvironment()
    const loader = scriptedLoader(['a', 'b'])
    const instance = pollerFor(environment, loader)
    assert.equal(instance.getSnapshot().status, 'loading')
    await settle()
    assert.equal(loader.calls.length, 0)
    instance.start()
    instance.start()
    await settle()
    assert.equal(loader.calls.length, 1)
    assert.equal(instance.getSnapshot().last.value, 'a')
    assert.deepEqual(
        environment.scheduled().map(({ delayMs }) => delayMs),
        [2 * SECOND],
    )
    await environment.fire()
    assert.equal(instance.getSnapshot().last.value, 'b')
    assert.equal(instance.getSnapshot().last.fetchedAt, NOW + 2 * SECOND)
})

test('stopping cancels the read and the timer, so a hidden workspace costs no request', async () => {
    const environment = fakeEnvironment()
    const loader = scriptedLoader(['a'])
    const instance = pollerFor(environment, loader)
    instance.start()
    await settle()
    instance.stop()
    assert.equal(environment.scheduled().length, 0)
    const before = loader.calls.length
    await settle()
    assert.equal(loader.calls.length, before)
    instance.start()
    await settle()
    assert.equal(loader.calls.length, before + 1)
    assert.equal(instance.getSnapshot().last.value, 'a')
})

test('an answer that arrives after stop is dropped', async () => {
    const environment = fakeEnvironment()
    let release
    const instance = poller.createPoller({
        load: () => new Promise((resolve) => (release = resolve)),
        nextDelayMs: () => SECOND,
        baseDelayMs: () => SECOND,
        timers: environment.timers,
        now: environment.now,
    })
    instance.start()
    instance.stop()
    release('late')
    await settle()
    assert.equal(instance.getSnapshot().status, 'loading')
    assert.equal(environment.scheduled().length, 0)
})

test('a failed refresh keeps the last answer, backs off and recovers', async () => {
    const environment = fakeEnvironment()
    const loader = scriptedLoader(['a', new Error('offline'), new Error('offline'), 'b'])
    const instance = pollerFor(environment, loader)
    instance.start()
    await settle()
    await environment.fire()
    const failed = instance.getSnapshot()
    assert.equal(failed.status, 'ready')
    assert.equal(failed.last.value, 'a')
    assert.equal(failed.failure, 'offline')
    assert.equal(await environment.fire(), 2 * SECOND)
    assert.equal(instance.getSnapshot().failure, 'offline')
    assert.equal(await environment.fire(), 4 * SECOND)
    const recovered = instance.getSnapshot()
    assert.equal(recovered.last.value, 'b')
    assert.equal(recovered.failure, undefined)
    assert.equal(environment.scheduled()[0].delayMs, 2 * SECOND)
})

test('a first read that fails is an error with a message and keeps retrying', async () => {
    const environment = fakeEnvironment()
    const loader = scriptedLoader([new Error('Could not reach the server'), 'a'])
    const instance = pollerFor(environment, loader)
    instance.start()
    await settle()
    assert.deepEqual(plain(instance.getSnapshot()), { status: 'error', message: 'Could not reach the server' })
    assert.equal(environment.scheduled().length, 1)
    await environment.fire()
    assert.equal(instance.getSnapshot().status, 'ready')
    assert.equal(poller.failureMessage('not an error'), 'Could not load this section.')
})

test('subscribers are notified on every state change and can unsubscribe', async () => {
    const environment = fakeEnvironment()
    const instance = pollerFor(environment, scriptedLoader(['a', 'b']))
    let notifications = 0
    const unsubscribe = instance.subscribe(() => (notifications += 1))
    instance.start()
    await settle()
    assert.equal(notifications, 1)
    unsubscribe()
    await environment.fire()
    assert.equal(notifications, 1)
})

test('a different account, node or transport is a different scope and starts from an empty poller', async () => {
    const transport = {}
    const scope = (account, node) => [transport, account, node]
    assert.equal(poller.sameScope(scope('alice', 'n1'), scope('alice', 'n1')), true)
    assert.equal(poller.sameScope(scope('alice', 'n1'), scope('bob', 'n1')), false)
    assert.equal(poller.sameScope(scope('alice', 'n1'), scope('alice', 'n2')), false)
    assert.equal(poller.sameScope(scope('alice', 'n1'), [{}, 'alice', 'n1']), false)
    assert.equal(poller.sameScope([transport, 'a'], [transport, 'a', 'b']), false)

    const environment = fakeEnvironment()
    const alice = pollerFor(environment, scriptedLoader(['alice data']))
    const bob = pollerFor(environment, scriptedLoader(['bob data']))
    alice.start()
    await settle()
    alice.stop()
    assert.equal(alice.getSnapshot().last.value, 'alice data')
    assert.equal(bob.getSnapshot().status, 'loading')
})

test('resources expose the last answer with its validity and the message of a refresh that failed', () => {
    const value = section({ collectedAt: ago(SECOND) })
    const ready = { status: 'ready', last: { value, fetchedAt: NOW, delayMs: 10 * SECOND } }
    assert.deepEqual(plain(resource.toSectionResource({ status: 'loading' })), { status: 'loading' })
    assert.deepEqual(plain(resource.toSectionResource({ status: 'error', message: 'down' })), {
        status: 'error',
        error: 'down',
    })
    const mapped = resource.toSectionResource({ ...ready, failure: 'down' })
    assert.equal(mapped.section, value)
    assert.deepEqual(plain(mapped.observation), { fetchedAt: NOW, validUntil: NOW + 30 * SECOND, failure: 'down' })
    const list = resource.toSectionsResource({ ...ready, last: { ...ready.last, value: [value] } })
    assert.deepEqual(list.sections, [value])
    assert.deepEqual(plain(resource.toSectionsResource({ status: 'loading' })), { status: 'loading', sections: [] })
})

test('a section the node did not report reads as never reported, not as missing and not as zero', () => {
    const reported = section({ name: 'a' })
    assert.equal(resource.sectionByName([reported], 'a'), reported)
    assert.deepEqual(plain(resource.sectionByName([reported], 'b')), {
        name: 'b',
        freshness: 'unknown',
        partial: false,
    })
})

test('the fixture transport serves fixtures per node, reports unknown sections and counts reads', async () => {
    const reads = []
    const transport = fixtures.createFixtureTransport(
        { n1: { memoryBreakdown: { freshness: 'current', partial: false, payload: { used: 0 } } } },
        { onRead: (nodeId, name) => reads.push([nodeId, name]) },
    )
    const controller = new AbortController()
    assert.deepEqual(plain(await transport.list('n1', controller.signal)), [
        { freshness: 'current', partial: false, payload: { used: 0 }, name: 'memoryBreakdown' },
    ])
    assert.deepEqual(await transport.list('other', controller.signal), [])
    assert.equal((await transport.read('n1', 'memoryBreakdown', controller.signal)).payload.used, 0)
    assert.equal((await transport.read('n1', 'osLimits', controller.signal)).freshness, 'unknown')
    assert.deepEqual(reads, [
        ['n1', undefined],
        ['other', undefined],
        ['n1', 'memoryBreakdown'],
        ['n1', 'osLimits'],
    ])
    const failing = fixtures.createFixtureTransport({}, { failWith: 'boom' })
    await assert.rejects(failing.list('n1', controller.signal), /boom/)
})

test('a payload is read with the schema of its panel and malformed or missing data reads as no data', () => {
    const schema = z.object({ used: z.number() })
    const parse = (candidate) => payload.parseSectionPayload(candidate, schema)
    assert.deepEqual(parse(section({ payload: { used: 0 } })), { used: 0 })
    assert.deepEqual(parse(section({ freshness: 'stale', payload: { used: 3 } })), { used: 3 })
    assert.equal(parse(section({ payload: { used: 'x' } })), undefined)
    assert.equal(parse(section({ freshness: 'denied', payload: { used: 1 } })), undefined)
    assert.equal(parse(section()), undefined)
    assert.equal(parse(undefined), undefined)
})

const serverSection = (overrides = {}) => ({
    name: 'memoryBreakdown',
    state: 'current',
    reportedStatus: 'ok',
    validation: 'typed',
    payload: { used: 0 },
    tier: 'medium',
    collectedAt: ago(SECOND),
    intervalMs: 10_000,
    partial: false,
    receivedAt: ago(SECOND),
    sectionVersion: 1,
    ...overrides,
})

test('a server section reads its computed state and keeps the transport fields out of the payload', () => {
    const [current] = parseList({ sections: [serverSection()] })
    assert.equal(current.freshness, 'current')
    assert.deepEqual(plain(current.payload), { used: 0 })
    assert.equal(current.tier, 'medium')
    assert.equal(current.intervalMs, 10_000)
    const [flat] = parseList({ sections: [{ ...serverSection(), payload: undefined, used: 5 }] })
    assert.deepEqual(plain(flat.payload), { used: 5 })
})

test('the computed state of the server wins over the status the agent reported', () => {
    const [stale] = parseList({ sections: [serverSection({ state: 'stale', reportedStatus: 'ok' })] })
    assert.equal(stale.freshness, 'stale')
    const [denied] = parseList({
        sections: [serverSection({ state: 'denied', reportedStatus: 'denied', payload: undefined })],
    })
    assert.equal(denied.freshness, 'denied')
    assert.equal(denied.payload, undefined)
    const unknown = parseOne(
        'osLimits',
        serverSection({ name: 'osLimits', state: 'unknown', reportedStatus: 'unknown', payload: undefined }),
    )
    assert.equal(unknown.freshness, 'unknown')
    assert.equal(unknown.payload, undefined)
})

const generated = (overrides) => ({
    '@/lib/api/errors': { ApiError },
    '@/lib/api/generated/client': {
        listNodeSections: async () => ({ sections: [] }),
        getNodeSection: async (_id, name) => serverSection({ name, state: 'unknown', payload: undefined }),
        ...overrides,
    },
})
const loadHttp = (overrides) => loadTsModule(new URL('section-http.ts', dir), generated(overrides)).httpSectionTransport
const notFound = () => new ApiError({ kind: 'http', message: 'Not found', status: 404 })

test('the HTTP transport reads the list through the generated client and passes the signal along', async () => {
    const calls = []
    const transport = loadHttp({
        listNodeSections: async (id, options) => {
            calls.push([id, options.signal])
            return {
                sections: [
                    serverSection(),
                    serverSection({ name: 'osLimits', state: 'unsupported', payload: undefined }),
                ],
            }
        },
    })
    const controller = new AbortController()
    const list = await transport.list('node/1', controller.signal)
    assert.deepEqual(
        list.map(({ name, freshness }) => [name, freshness]),
        [
            ['memoryBreakdown', 'current'],
            ['osLimits', 'unsupported'],
        ],
    )
    assert.deepEqual(calls, [['node%2F1', controller.signal]])
})

test('the HTTP transport reads one section and rejects a name that is not a section name', async () => {
    const transport = loadHttp({ getNodeSection: async (_id, name) => serverSection({ name, payload: { used: 7 } }) })
    const controller = new AbortController()
    assert.deepEqual(plain((await transport.read('n1', 'memoryBreakdown', controller.signal)).payload), { used: 7 })
    await assert.rejects(transport.read('n1', '../secret', controller.signal), /Invalid section name/)
})

test('the HTTP transport reads a node the server does not know as never reported and keeps other failures', async () => {
    const missing = loadHttp({
        listNodeSections: async () => Promise.reject(notFound()),
        getNodeSection: async () => Promise.reject(notFound()),
    })
    const controller = new AbortController()
    assert.deepEqual(await missing.list('gone', controller.signal), [])
    assert.equal((await missing.read('gone', 'osLimits', controller.signal)).freshness, 'unknown')
    const failing = loadHttp({
        listNodeSections: async () => Promise.reject(new ApiError({ kind: 'server', message: 'down', status: 500 })),
    })
    await assert.rejects(failing.list('n1', controller.signal), /down/)
})
