import assert from 'node:assert/strict'
import test from 'node:test'
import { Logger } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import {
    MonitorSampleSchema,
    SAMPLE_SECTION_SCHEMAS,
    SECTION_MAX_BYTES,
    SectionMetaSchema,
    sectionIsCurrent,
} from '@fullstack-starter/shared'
import { z } from 'zod'
import { CapabilitiesSink } from '../dist/monitor/sections/capabilities-sink.js'
import { ProcessSampleSink } from '../dist/monitor/sections/process-sample-sink.js'
import { SampleSectionDiscovery, SampleSectionRegistry, SectionSink } from '../dist/monitor/sections/section-sink.js'
import { capabilityReport } from './support/control-client.mjs'

const metric = { key: 'cpu.usage', label: 'CPU', unit: '%', value: 1, group: 'cpu' }
const at = '2026-01-01T00:00:00Z'
const worker = { pid: 5, started: '1', name: 'worker', cpu: 1, memory: 1, canQuit: false }

const sampleOf = (extra = {}) => MonitorSampleSchema.parse({ at, metrics: [metric], ...extra })

const LOG_LEVELS = ['log', 'error', 'warn', 'debug', 'verbose', 'fatal']

async function quietly(work) {
    Logger.overrideLogger(false)
    try {
        return await work()
    } finally {
        Logger.overrideLogger(LOG_LEVELS)
    }
}

function recordingClient() {
    const queries = []
    return { queries, query: async (text) => void queries.push(text) }
}

function counting(section, schema = z.object({ value: z.string() })) {
    const calls = []
    return { calls, section, schema, ingest: async (context) => void calls.push(context) }
}

const ingestInput = (sample, client = recordingClient()) => ({
    client,
    node: { id: 'node-1' },
    sample,
    receivedAt: new Date('2026-01-01T00:00:05Z'),
})

test('the sample schema composes the registered sections and keeps their metadata', () => {
    assert.deepEqual(Object.keys(SAMPLE_SECTION_SCHEMAS), ['capabilities', 'processSample'])
    const sample = sampleOf({
        capabilities: { ...capabilityReport(), tier: 'fast', status: 'ok', partial: true, intervalMs: 2000 },
        processSample: { tier: 'medium', status: 'ok', limit: 25, processes: [worker] },
    })
    assert.deepEqual(
        [sample.capabilities.tier, sample.capabilities.status, sample.capabilities.partial],
        ['fast', 'ok', true],
    )
    assert.equal(sample.processSample.processes.length, 1)
})

test('the sample schema tolerates unknown sections, unknown keys and malformed typed sections', () => {
    const sample = sampleOf({
        futureSection: { anything: [1, 2] },
        sections: { workloads: { tier: 'medium', status: 'ok' }, 'not a name': { tier: 'fast' } },
        capabilities: { version: 2 },
        processSample: { processes: 'none' },
        extraTopLevel: 1,
    })
    assert.deepEqual(sample.futureSection, { anything: [1, 2] })
    assert.equal(sample.extraTopLevel, 1)
    assert.equal(sample.capabilities, undefined)
    assert.equal(sample.processSample, undefined)
    assert.equal(sample.sections, undefined)
    const known = sampleOf({ capabilities: { ...capabilityReport(), futureKey: true } })
    assert.equal('futureKey' in known.capabilities, false)
    assert.equal(sampleOf({ sections: { smart: { status: 'stale' } } }).sections.smart.status, 'stale')
})

test('a sample with only one invalid section still fails when its metrics are invalid', () => {
    assert.throws(() => MonitorSampleSchema.parse({ at, metrics: [], capabilities: { version: 2 } }))
    assert.throws(() => MonitorSampleSchema.parse({ at, metrics: [metric, metric] }))
})

test('a __proto__ key cannot replace the prototype of a parsed sample', () => {
    const body = JSON.parse(
        `{"at":"${at}","metrics":[${JSON.stringify(metric)}],"__proto__":{"tasks":{"processes":[]}}}`,
    )
    const sample = MonitorSampleSchema.parse(body)
    assert.equal(sample.tasks, undefined)
    assert.equal(Object.getPrototypeOf(sample), Object.prototype)
})

test('section metadata is tolerant and an unknown status reads as unknown', () => {
    assert.deepEqual(SectionMetaSchema.parse({}), {})
    const meta = SectionMetaSchema.parse({
        tier: 'weird',
        status: 'degraded',
        collectedAt: 'x',
        partial: 'yes',
        intervalMs: -1,
    })
    assert.deepEqual(JSON.parse(JSON.stringify(meta)), { status: 'unknown' })
    for (const status of ['ok', 'stale', 'unknown', 'denied', 'unsupported'])
        assert.equal(SectionMetaSchema.parse({ status }).status, status)
    assert.equal(SectionMetaSchema.safeParse('text').success, false)
})

test('only an absent or ok status counts as a current section', () => {
    assert.equal(sectionIsCurrent({}), true)
    assert.equal(sectionIsCurrent({ status: 'ok' }), true)
    for (const status of ['stale', 'unknown', 'denied', 'unsupported'])
        assert.equal(sectionIsCurrent({ status }), false)
})

test('the registry refuses invalid, reserved and duplicate section names', () => {
    const registry = new SampleSectionRegistry()
    for (const name of ['', 'Upper', 'with-dash', 'a'.repeat(33), '1abc', 'ünï'])
        assert.throws(() => registry.register(counting(name)), /Invalid sample section name/)
    for (const name of ['at', 'metrics', 'sections', 'tasks', 'workloadControl', 'sample', 'metalFps'])
        assert.throws(() => registry.register(counting(name)), /reserved/)
    registry.register(counting('uptime'))
    assert.throws(() => registry.register(counting('uptime')), /already has a sink/)
    assert.deepEqual(registry.sections(), ['uptime'])
})

test('the registry hands a valid section to its sink with the payload, the metadata and the context', async () => {
    const registry = new SampleSectionRegistry()
    const sink = counting('uptime')
    registry.register(sink)
    const client = recordingClient()
    const sample = sampleOf({
        uptime: { value: 'up', status: 'stale', tier: 'slow', surplus: 1 },
        other: { value: 'x' },
    })
    await registry.ingest(ingestInput(sample, client))
    assert.equal(sink.calls.length, 1)
    const [call] = sink.calls
    assert.deepEqual(call.payload, { value: 'up' })
    assert.deepEqual(call.meta, { status: 'stale', tier: 'slow' })
    assert.deepEqual(
        [call.node.id, call.receivedAt.toISOString(), call.sample === sample],
        ['node-1', '2026-01-01T00:00:05.000Z', true],
    )
    assert.deepEqual(client.queries, ['SAVEPOINT ingest_section_uptime', 'RELEASE SAVEPOINT ingest_section_uptime'])
})

test('absent, malformed and oversized sections never reach the sink', async () => {
    const registry = new SampleSectionRegistry()
    const sink = counting('uptime')
    registry.register(sink)
    const client = recordingClient()
    for (const section of [undefined, 'text', 5, [], { value: 1 }, { value: 'x'.repeat(SECTION_MAX_BYTES) }]) {
        const sample = sampleOf(section === undefined ? {} : { uptime: section })
        await quietly(() => registry.ingest(ingestInput(sample, client)))
    }
    assert.equal(sink.calls.length, 0)
    assert.deepEqual(client.queries, [])
})

test('a failing sink is rolled back to its savepoint and the other sections still run', async () => {
    const registry = new SampleSectionRegistry()
    const client = recordingClient()
    registry.register({
        section: 'faulty',
        schema: z.object({}),
        ingest: async () => {
            throw new Error('boom')
        },
    })
    const after = counting('later', z.object({}))
    registry.register(after)
    await quietly(() => registry.ingest(ingestInput(sampleOf({ faulty: {}, later: {} }), client)))
    assert.equal(after.calls.length, 1)
    assert.deepEqual(client.queries, [
        'SAVEPOINT ingest_section_faulty',
        'ROLLBACK TO SAVEPOINT ingest_section_faulty',
        'SAVEPOINT ingest_section_later',
        'RELEASE SAVEPOINT ingest_section_later',
    ])
})

test('the built-in sinks store only current sections', async () => {
    const stored = []
    const capabilities = new CapabilitiesSink({
        recordCapabilities: async (_client, nodeId, report, seenAt) =>
            void stored.push(['capabilities', nodeId, report, seenAt]),
    })
    const processes = new ProcessSampleSink({
        record: async (_client, nodeId, sample, seenAt) => void stored.push(['processes', nodeId, sample, seenAt]),
    })
    const base = { client: {}, node: { id: 'n1' }, sample: sampleOf(), receivedAt: new Date(at) }
    const report = capabilityReport()
    await capabilities.ingest({ ...base, payload: report, meta: { status: 'stale' } })
    await processes.ingest({ ...base, payload: { processes: [] }, meta: { status: 'denied' } })
    assert.deepEqual(stored, [])
    await capabilities.ingest({ ...base, payload: report, meta: {} })
    await processes.ingest({ ...base, payload: { processes: [] }, meta: { status: 'ok' } })
    assert.deepEqual(
        stored.map(([kind, nodeId]) => [kind, nodeId]),
        [
            ['capabilities', 'n1'],
            ['processes', 'n1'],
        ],
    )
    assert.equal(capabilities.section, 'capabilities')
    assert.equal(processes.section, 'processSample')
})

test('the discovery registers every marked provider and rejects a marked non-sink', () => {
    class Marked {
        section = 'marked'
        schema = z.object({})
        async ingest() {}
    }
    SectionSink()(Marked)
    class Unmarked {
        section = 'unmarked'
        schema = z.object({})
        async ingest() {}
    }
    const registry = new SampleSectionRegistry()
    const provider = (instance) => ({ instance, metatype: instance.constructor })
    const discovery = {
        getProviders: () => [provider(new Marked()), provider(new Unmarked()), { instance: null, metatype: null }],
    }
    new SampleSectionDiscovery(discovery, new Reflector(), registry).onModuleInit()
    assert.deepEqual(registry.sections(), ['marked'])

    class Broken {}
    SectionSink()(Broken)
    const broken = { getProviders: () => [provider(new Broken())] }
    assert.throws(
        () => new SampleSectionDiscovery(broken, new Reflector(), new SampleSectionRegistry()).onModuleInit(),
        /does not implement SampleSectionSink/,
    )
})
