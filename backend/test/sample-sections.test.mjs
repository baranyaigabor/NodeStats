import assert from 'node:assert/strict'
import test from 'node:test'
import { Logger } from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import {
    MonitorSampleSchema,
    SAMPLE_SECTION_SCHEMAS,
    SECTION_MAX_BYTES,
    SectionMetaSchema,
    computeSectionState,
    omitSectionMeta,
    sectionIsCurrent,
} from '@fullstack-starter/shared'
import { z } from 'zod'
import { CapabilitiesSink } from '../dist/monitor/sections/capabilities-sink.js'
import { SectionDrops } from '../dist/monitor/sections/section-drops.js'
import { sectionPolicyFromEnvironment } from '../dist/monitor/sections/section-policy.js'
import { SampleSectionDiscovery, SampleSectionRegistry, SectionSink } from '../dist/monitor/sections/section-sink.js'
import { toNodeSection, unreportedSection } from '../dist/monitor/sections/section-view.js'
import { capabilityReport } from './support/control-client.mjs'
import { benchmarkReport, workloadSectionPayloads } from './support/workload-section-payloads.mjs'

const metric = { key: 'cpu.usage', label: 'CPU', unit: '%', value: 1, group: 'cpu' }
const at = '2026-01-01T00:00:00Z'
const worker = { pid: 5, started: '1', name: 'worker', cpu: 1, memory: 1, canQuit: false }
const LOG_LEVELS = ['log', 'error', 'warn', 'debug', 'verbose', 'fatal']

const sampleOf = (extra = {}) => MonitorSampleSchema.parse({ at, metrics: [metric], ...extra })
const roundTrip = (value) => JSON.parse(JSON.stringify(value))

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

function fakeStore(outcome = { outcome: 'stored' }) {
    const writes = []
    return {
        writes,
        upsert: async (_client, write) => {
            writes.push(write)
            return outcome
        },
    }
}

function setup(outcome) {
    const store = fakeStore(outcome)
    const drops = new SectionDrops()
    return { store, drops, registry: new SampleSectionRegistry(store, drops) }
}

function sink(section, schema = z.object({ value: z.string() }), hooks = {}) {
    const calls = { ingest: [], changes: [] }
    return {
        calls,
        section,
        schema,
        ingest: async (context) => void calls.ingest.push(context),
        stateChanged: async (change) => void calls.changes.push(change),
        ...hooks,
    }
}

const ingestInput = (sample, client = recordingClient()) => ({
    client,
    node: { id: 'node-1', user_id: 'user-1' },
    sample,
    receivedAt: new Date('2026-01-01T00:00:05Z'),
})

test('the sample schema composes the registered sections and keeps their metadata', () => {
    assert.deepEqual(Object.keys(SAMPLE_SECTION_SCHEMAS), [
        'capabilities',
        'processSample',
        'watchedProcesses',
        'cpuTopology',
        'osLimits',
        'failedServices',
        'memoryBreakdown',
        'powerSources',
        'appleSilicon',
        'gpuDetails',
        'power',
        'listeners',
        'meshVpn',
        'authEvents',
        'uptimeChecks',
        'inventory',
        'workloadDeep',
        'cleanupInventory',
        'imageFreshness',
        'benchmark',
        'hardwareHealth',
        'startupItems',
    ])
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

test('a typed section may be metadata only while its status is not ok', () => {
    const sample = sampleOf({
        processSample: { status: 'denied', tier: 'medium', partial: true, surplus: 1 },
        capabilities: { status: 'unsupported' },
    })
    assert.deepEqual(roundTrip(sample.processSample), { tier: 'medium', status: 'denied', partial: true })
    assert.deepEqual(roundTrip(sample.capabilities), { status: 'unsupported' })
    assert.equal(sampleOf({ processSample: { status: 'ok', tier: 'medium' } }).processSample, undefined)
    assert.equal(sampleOf({ processSample: { tier: 'medium' } }).processSample, undefined)
})

test('the host sections are typed: values stay, unsupported ones keep only metadata, malformed ones vanish', () => {
    const topology = { source: 'sysfs', heterogeneous: false, cpus: [{ osId: 0, online: true }] }
    const sample = sampleOf({
        cpuTopology: { tier: 'slow', status: 'ok', collectedAt: at, ...topology, surplus: 1 },
        powerSources: { tier: 'medium', status: 'unsupported' },
        failedServices: { tier: 'slow', status: 'denied', services: 'nonsense' },
        memoryBreakdown: { tier: 'medium', status: 'ok', parts: 'nonsense' },
        osLimits: { tier: 'slow', status: 'ok', inodes: 'nonsense' },
    })
    assert.deepEqual(roundTrip(sample.cpuTopology), { tier: 'slow', status: 'ok', collectedAt: at, ...topology })
    assert.deepEqual(roundTrip(sample.powerSources), { tier: 'medium', status: 'unsupported' })
    assert.equal(sample.failedServices.status, 'denied')
    assert.equal('services' in sample.failedServices, false)
    assert.equal(sample.memoryBreakdown, undefined)
    assert.equal(sample.osLimits, undefined)
})

test('the hardware sections are typed: a bad field is dropped alone and unsupported ones keep only metadata', () => {
    const sample = sampleOf({
        power: { tier: 'medium', status: 'ok', collectedAt: at, powerSource: 'battery', devices: [] },
        gpuDetails: { tier: 'medium', status: 'ok', partial: true, adapters: 'nonsense', surplus: 1 },
        appleSilicon: { tier: 'fast', status: 'unsupported' },
    })
    assert.deepEqual(roundTrip(sample.power), {
        tier: 'medium',
        status: 'ok',
        collectedAt: at,
        powerSource: 'battery',
        devices: [],
    })
    assert.deepEqual(roundTrip(sample.gpuDetails), { tier: 'medium', status: 'ok', partial: true })
    assert.deepEqual(roundTrip(sample.appleSilicon), { tier: 'fast', status: 'unsupported' })
})

test('the network sections are typed, strip unknown keys and drop a malformed section alone', () => {
    const listeners = {
        tier: 'slow',
        status: 'ok',
        collectedAt: at,
        coverage: 'partial',
        partialReasons: ['permission'],
        listeners: [{ protocol: 'tcp', family: 'ipv4', address: '0.0.0.0', port: 22, surplus: true }],
    }
    const sample = sampleOf({
        listeners,
        meshVpn: { tier: 'medium', status: 'denied' },
        inventory: { tier: 'slow', status: 'ok', collectedAt: at, host: { hostname: 'h' }, surplus: 1 },
        authEvents: { tier: 'medium', status: 'ok', events: 'nonsense' },
        uptimeChecks: { tier: 'medium', status: 'unsupported' },
    })
    assert.equal(roundTrip(sample.listeners).coverage, 'partial')
    assert.equal(Object.hasOwn(roundTrip(sample.listeners).listeners[0], 'surplus'), false)
    assert.deepEqual(roundTrip(sample.meshVpn), { tier: 'medium', status: 'denied' })
    assert.deepEqual(roundTrip(sample.inventory), {
        tier: 'slow',
        status: 'ok',
        collectedAt: at,
        host: { hostname: 'h' },
    })
    assert.equal(sample.authEvents, undefined)
    assert.deepEqual(roundTrip(sample.uptimeChecks), { tier: 'medium', status: 'unsupported' })
})

test('the workload sections are typed: values stay, a bad field is dropped alone and unsupported ones keep only metadata', () => {
    const payloads = workloadSectionPayloads()
    payloads.workloadDeep.containers[0].surplus = true
    payloads.imageFreshness.images[1].reason = 'madeUpReason'
    const sample = sampleOf(payloads)
    assert.equal(Object.hasOwn(roundTrip(sample.workloadDeep).containers[0], 'surplus'), false)
    assert.equal(sample.workloadDeep.containers[0].lastExit.oomKilled, true)
    assert.equal(sample.workloadDeep.engines.kubernetes, 'unsupported')
    assert.equal(sample.cleanupInventory.resources[0].kind, 'image')
    assert.equal(sample.imageFreshness.images[0].state, 'outdated')
    assert.equal(sample.imageFreshness.images[1].reason, 'notChecked')
    assert.equal(sample.benchmark.lastResult.cases[1].status, 'skipped')
    assert.deepEqual(roundTrip(sample.benchmark.lastResult), benchmarkReport())

    const partial = sampleOf({
        workloadDeep: { tier: 'medium', status: 'denied', engines: { docker: 'denied' } },
        cleanupInventory: { tier: 'slow', status: 'unsupported' },
        imageFreshness: { tier: 'slow', status: 'ok', enabled: true, images: 'nonsense' },
        benchmark: { tier: 'slow', status: 'ok', lastResult: { runId: 'bad id with spaces' } },
    })
    assert.deepEqual(roundTrip(partial.workloadDeep), {
        tier: 'medium',
        status: 'denied',
        engines: { docker: 'denied' },
    })
    assert.deepEqual(roundTrip(partial.cleanupInventory), { tier: 'slow', status: 'unsupported' })
    assert.equal(partial.imageFreshness, undefined)
    assert.equal(partial.benchmark, undefined)
    assert.equal(sampleOf({ benchmark: { tier: 'slow', status: 'ok', lastResult: null } }).benchmark.lastResult, null)
})

test('serviceMap and workloadInventory stay with their sinks and pass through the sample untouched', () => {
    const serviceMap = { tier: 'slow', status: 'ok', collectedAt: at, nodes: [], edges: [], unrecognized: 1 }
    const sample = sampleOf({ serviceMap, workloadInventory: { tier: 'slow', status: 'ok' } })
    assert.equal(Object.hasOwn(SAMPLE_SECTION_SCHEMAS, 'serviceMap'), false)
    assert.equal(Object.hasOwn(SAMPLE_SECTION_SCHEMAS, 'workloadInventory'), false)
    assert.deepEqual(roundTrip(sample.serviceMap), serviceMap)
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

test('a sample with invalid metrics still fails whatever its sections are', () => {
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
    assert.deepEqual(roundTrip(SectionMetaSchema.parse({})), {})
    const meta = SectionMetaSchema.parse({
        tier: 'weird',
        status: 'degraded',
        collectedAt: 'x',
        partial: 'yes',
        intervalMs: -1,
    })
    assert.deepEqual(roundTrip(meta), { status: 'unknown' })
    for (const status of ['ok', 'stale', 'unknown', 'denied', 'unsupported'])
        assert.equal(SectionMetaSchema.parse({ status }).status, status)
    assert.equal(SectionMetaSchema.safeParse('text').success, false)
    assert.deepEqual(omitSectionMeta({ status: 'ok', tier: 'fast', value: 1, nested: { status: 2 } }), {
        value: 1,
        nested: { status: 2 },
    })
})

test('only an absent or ok status counts as a current section', () => {
    assert.equal(sectionIsCurrent({}), true)
    assert.equal(sectionIsCurrent({ status: 'ok' }), true)
    for (const status of ['stale', 'unknown', 'denied', 'unsupported'])
        assert.equal(sectionIsCurrent({ status }), false)
})

test('freshness follows the 3x rule and keeps unknown, denied and unsupported apart from a value', () => {
    const base = new Date('2026-01-01T00:00:00Z')
    const later = (ms) => base.getTime() + ms
    const input = { status: 'ok', collectedAt: base, intervalMs: 10_000 }
    assert.equal(computeSectionState(input, later(30_000)), 'current')
    assert.equal(computeSectionState(input, later(30_001)), 'stale')
    assert.equal(computeSectionState({ status: 'ok', collectedAt: base, tier: 'slow' }, later(900_000)), 'current')
    assert.equal(computeSectionState({ status: 'ok', collectedAt: base, tier: 'slow' }, later(900_001)), 'stale')
    assert.equal(computeSectionState({ status: 'ok', collectedAt: base }, later(10 ** 9)), 'current')
    assert.equal(computeSectionState({ status: 'ok', intervalMs: 10_000 }, later(0)), 'unknown')
    for (const status of ['stale', 'unknown', 'denied', 'unsupported'])
        assert.equal(computeSectionState({ status, collectedAt: base, intervalMs: 10_000 }, later(0)), status)
})

test('the section policy reads its knobs from the environment and refuses bad values', () => {
    const defaults = sectionPolicyFromEnvironment({})
    assert.deepEqual(
        [
            defaults.retentionMs,
            defaults.nodeBudgetBytes,
            defaults.maxSectionsPerNode,
            defaults.overridesMs.get('processSample'),
        ],
        [168 * 3_600_000, 2_097_152, 64, 900_000],
    )
    const custom = sectionPolicyFromEnvironment({
        NODESTATS_SECTION_RETENTION_HOURS: '24',
        NODESTATS_SECTION_RETENTION_OVERRIDES: 'smart=720, processSample=2',
        NODESTATS_SECTION_NODE_BUDGET_BYTES: '1048576',
        NODESTATS_SECTION_MAX_PER_NODE: '8',
    })
    assert.deepEqual(
        [
            custom.retentionMs,
            custom.overridesMs.get('smart'),
            custom.overridesMs.get('processSample'),
            custom.nodeBudgetBytes,
            custom.maxSectionsPerNode,
        ],
        [86_400_000, 2_592_000_000, 7_200_000, 1_048_576, 8],
    )
    for (const bad of [
        { NODESTATS_SECTION_RETENTION_HOURS: '0' },
        { NODESTATS_SECTION_RETENTION_OVERRIDES: 'Bad Name=1' },
        { NODESTATS_SECTION_RETENTION_OVERRIDES: 'smart=abc' },
        { NODESTATS_SECTION_NODE_BUDGET_BYTES: '10' },
        { NODESTATS_SECTION_MAX_PER_NODE: '9999' },
    ])
        assert.throws(() => sectionPolicyFromEnvironment(bad))
})

test('the registry refuses invalid, reserved and duplicate section names', () => {
    const { registry } = setup()
    for (const name of ['', 'Upper', 'with-dash', 'a'.repeat(33), '1abc', 'ünï'])
        assert.throws(() => registry.register(sink(name)), /Invalid sample section name/)
    for (const name of ['at', 'metrics', 'sections', 'tasks', 'workloadControl', 'sample', 'metalFps', 'desktopApp'])
        assert.throws(() => registry.register(sink(name)), /reserved/)
    registry.register(sink('uptime'))
    assert.throws(() => registry.register(sink('uptime')), /already has a sink/)
    assert.deepEqual(registry.sections(), ['uptime'])
    assert.deepEqual(
        [registry.validation('uptime'), registry.validation('processSample'), registry.validation('other')],
        ['typed', 'typed', 'unvalidated'],
    )
})

test('a section with a shared schema is stored typed without its metadata', async () => {
    const { registry, store } = setup()
    const sample = sampleOf({
        processSample: {
            tier: 'medium',
            status: 'ok',
            partial: true,
            intervalMs: 10_000,
            collectedAt: at,
            limit: 25,
            processes: [worker],
        },
    })
    await registry.ingest(ingestInput(sample))
    assert.equal(store.writes.length, 1)
    const [write] = store.writes
    assert.deepEqual(
        [write.name, write.kind, write.status, write.tier, write.partial, write.intervalMs, write.sectionVersion],
        ['processSample', 'typed', 'ok', 'medium', true, 10_000, 1],
    )
    assert.deepEqual(
        [write.nodeId, write.userId, write.collectedAt.toISOString()],
        ['node-1', 'user-1', '2026-01-01T00:00:00.000Z'],
    )
    assert.deepEqual(Object.keys(write.payload).sort(), ['limit', 'processes'])
})

test('a metadata only or non current typed section records its status and no payload', async () => {
    const { registry, store } = setup()
    await registry.ingest(ingestInput(sampleOf({ processSample: { status: 'denied', tier: 'medium', partial: true } })))
    await registry.ingest(ingestInput(sampleOf({ processSample: { status: 'stale', limit: 5, processes: [worker] } })))
    assert.deepEqual(
        store.writes.map(({ name, kind, status, payload }) => [name, kind, status, payload]),
        [
            ['processSample', 'typed', 'denied', undefined],
            ['processSample', 'typed', 'stale', undefined],
        ],
    )
})

test('a section without a validator is stored unvalidated when it follows the generic rules', async () => {
    const { registry, store, drops } = setup()
    await quietly(() =>
        registry.ingest(
            ingestInput(
                sampleOf({
                    uptime: { status: 'ok', tier: 'slow', version: 3, bootedAt: 'x' },
                    noStatus: { value: 1 },
                    Bad_Name: { status: 'ok' },
                    huge: { status: 'ok', blob: 'x'.repeat(SECTION_MAX_BYTES) },
                    scalar: 5,
                    list: [1],
                }),
            ),
        ),
    )
    assert.deepEqual(
        store.writes.map(({ name, kind, sectionVersion }) => [name, kind, sectionVersion]),
        [['uptime', 'unvalidated', 3]],
    )
    assert.deepEqual(store.writes[0].payload, { version: 3, bootedAt: 'x' })
    assert.deepEqual(drops.snapshot(), { 'noStatus:status': 1, 'Bad_Name:name': 1, 'huge:size': 1 })
})

test('an invalid current section is dropped and counted while a non current one records its status only', async () => {
    const { registry, store, drops } = setup()
    registry.register(sink('uptime'))
    await quietly(() => registry.ingest(ingestInput(sampleOf({ uptime: { status: 'ok', value: 5 } }))))
    assert.deepEqual(drops.snapshot(), { 'uptime:invalid': 1 })
    assert.equal(store.writes.length, 0)
    await registry.ingest(ingestInput(sampleOf({ uptime: { status: 'denied', value: 5 } })))
    assert.deepEqual(
        store.writes.map(({ name, kind, status, payload }) => [name, kind, status, payload]),
        [['uptime', 'typed', 'denied', undefined]],
    )
})

test('the registry hands a valid section to the upsert hook and reports a status change', async () => {
    const { registry, store } = setup({ outcome: 'stored', previousStatus: 'stale' })
    const uptime = sink('uptime')
    registry.register(uptime)
    const client = recordingClient()
    await registry.ingest(
        ingestInput(sampleOf({ uptime: { value: 'up', status: 'ok', tier: 'slow', surplus: 1 } }), client),
    )
    assert.equal(store.writes.length, 1)
    const [call] = uptime.calls.ingest
    assert.deepEqual(call.payload, { value: 'up' })
    assert.deepEqual(
        [call.meta.status, call.meta.tier, call.previousStatus, call.node.id],
        ['ok', 'slow', 'stale', 'node-1'],
    )
    assert.deepEqual(
        uptime.calls.changes.map(({ from, to, section, userId }) => [from, to, section, userId]),
        [['stale', 'ok', 'uptime', 'user-1']],
    )
    assert.deepEqual(client.queries, ['SAVEPOINT ingest_section_uptime', 'RELEASE SAVEPOINT ingest_section_uptime'])
})

test('a non current value still reaches the upsert hook, a repeated status or an ignored or refused write stay quiet', async () => {
    const denied = setup({ outcome: 'stored', previousStatus: 'denied' })
    const deniedSink = sink('uptime')
    denied.registry.register(deniedSink)
    await denied.registry.ingest(ingestInput(sampleOf({ uptime: { status: 'denied', value: 'x' } })))
    assert.deepEqual([deniedSink.calls.ingest.length, deniedSink.calls.changes.length], [1, 0])
    assert.equal(deniedSink.calls.ingest[0].meta.status, 'denied')

    const same = setup({ outcome: 'stored', previousStatus: 'ok' })
    const sameSink = sink('uptime')
    same.registry.register(sameSink)
    await same.registry.ingest(ingestInput(sampleOf({ uptime: { status: 'ok', value: 'x' } })))
    assert.deepEqual([sameSink.calls.ingest.length, sameSink.calls.changes.length], [1, 0])

    for (const outcome of [{ outcome: 'ignored' }, { outcome: 'budget' }]) {
        const quiet = sink('uptime')
        const { registry, drops } = setup(outcome)
        registry.register(quiet)
        await quietly(() => registry.ingest(ingestInput(sampleOf({ uptime: { status: 'ok', value: 'x' } }))))
        assert.deepEqual([quiet.calls.ingest.length, quiet.calls.changes.length], [0, 0])
        assert.equal(drops.snapshot()['uptime:budget'], outcome.outcome === 'budget' ? 1 : undefined)
    }
})

test('a sink that opts out of the store is still called', async () => {
    const { registry, store } = setup()
    const own = sink('ownStore', z.object({ value: z.string() }), { persist: false })
    registry.register(own)
    await registry.ingest(ingestInput(sampleOf({ ownStore: { status: 'ok', value: 'x' } })))
    assert.deepEqual([store.writes.length, own.calls.ingest.length, own.calls.changes.length], [0, 1, 0])
})

test('a failing hook is rolled back to its savepoint and the other sections still run', async () => {
    const { registry, drops } = setup()
    const client = recordingClient()
    registry.register(
        sink('faulty', z.object({}), {
            ingest: async () => {
                throw new Error('boom')
            },
        }),
    )
    const after = sink('later', z.object({}))
    registry.register(after)
    await quietly(() =>
        registry.ingest(ingestInput(sampleOf({ faulty: { status: 'ok' }, later: { status: 'ok' } }), client)),
    )
    assert.equal(after.calls.ingest.length, 1)
    assert.equal(drops.snapshot()['faulty:failed'], 1)
    assert.deepEqual(client.queries, [
        'SAVEPOINT ingest_section_faulty',
        'ROLLBACK TO SAVEPOINT ingest_section_faulty',
        'SAVEPOINT ingest_section_later',
        'RELEASE SAVEPOINT ingest_section_later',
    ])
})

test('the drop counters stay bounded whatever section names arrive', () => {
    const drops = new SectionDrops()
    for (let index = 0; index < 1000; index++) drops.record(`name${index}`, 'status')
    const counters = drops.snapshot()
    assert.equal(Object.keys(counters).length, 129)
    assert.equal(counters['other:status'], 1000 - 128)
})

test('the capabilities sink keeps the report in the node row and skips the generic store', async () => {
    const stored = []
    const { registry, store } = setup()
    const capabilities = new CapabilitiesSink(
        { recordCapabilities: async (_client, nodeId, report) => void stored.push([nodeId, report.version]) },
        registry,
    )
    assert.equal(capabilities.persist, false)
    registry.register(capabilities)
    const base = { ...capabilityReport(), tier: 'fast', intervalMs: 2000 }
    await registry.ingest(ingestInput(sampleOf({ capabilities: { ...base, status: 'stale' } })))
    await registry.ingest(ingestInput(sampleOf({ capabilities: { status: 'denied' } })))
    assert.deepEqual(stored, [])
    await registry.ingest(ingestInput(sampleOf({ capabilities: base })))
    await registry.ingest(ingestInput(sampleOf({ capabilities: { ...base, status: 'ok' } })))
    assert.deepEqual(stored, [
        ['node-1', 1],
        ['node-1', 1],
    ])
    assert.equal(store.writes.length, 0)
})

test('the read model computes the state at read time and never invents a value', () => {
    const row = {
        name: 'uptime',
        payload: { up: 1 },
        payload_kind: 'typed',
        status: 'ok',
        tier: 'medium',
        collected_at: new Date('2026-01-01T00:00:00Z'),
        interval_ms: 10_000,
        partial: true,
        received_at: new Date('2026-01-01T00:00:01Z'),
        section_version: 2,
    }
    const view = toNodeSection(row, Date.parse('2026-01-01T00:00:20Z'))
    assert.deepEqual(
        [view.state, view.reportedStatus, view.validation, view.payload, view.partial, view.sectionVersion],
        ['current', 'ok', 'typed', { up: 1 }, true, 2],
    )
    assert.equal(toNodeSection(row, Date.parse('2026-01-01T00:01:00Z')).state, 'stale')
    const denied = toNodeSection(
        { ...row, status: 'denied', payload: null, collected_at: null, interval_ms: null, tier: null },
        0,
    )
    assert.deepEqual(
        [denied.state, 'payload' in denied, 'collectedAt' in denied, 'tier' in denied],
        ['denied', false, false, false],
    )
    for (const [status, shown] of [
        ['stale', true],
        ['denied', false],
        ['unsupported', false],
        ['unknown', false],
    ])
        assert.equal('payload' in toNodeSection({ ...row, status }, 0), shown, `${status} payload visibility`)
    assert.deepEqual(unreportedSection('smart', 'unvalidated'), {
        name: 'smart',
        state: 'unknown',
        reportedStatus: 'unknown',
        validation: 'unvalidated',
        partial: false,
        sectionVersion: 1,
    })
})

test('the discovery registers every marked provider and rejects a marked non-sink', () => {
    class Marked {
        section = 'marked'
        schema = z.object({})
    }
    SectionSink()(Marked)
    class Unmarked {
        section = 'unmarked'
        schema = z.object({})
    }
    const { registry } = setup()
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
        () => new SampleSectionDiscovery(broken, new Reflector(), setup().registry).onModuleInit(),
        /does not implement SampleSectionSink/,
    )
})
