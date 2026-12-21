import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/benchmark/', import.meta.url)
const replacements = {
    '../data': { monitor: async () => ({}) },
    '@/lib/native/desktop': { desktopPlatform: () => undefined },
    '../operation-gate': { operationGate: (_status, feature) => ({ enabled: false, reason: `server ${feature}` }) },
}

const local = loadTsModule(new URL('benchmark-local.ts', dir), replacements)
const client = loadTsModule(new URL('benchmark-client.ts', dir), replacements)
const gate = loadTsModule(new URL('benchmark-gate.ts', dir), replacements)

const ID = (digit) => `${digit}`.repeat(8) + '-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const report = (id, cpu) => ({
    version: 1,
    runId: id,
    testVersion: '1',
    status: 'completed',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:30.000Z',
    host: { os: 'macos', arch: 'aarch64', logicalCores: 8 },
    settings: { cases: ['cpu'], threads: 4 },
    cases: [
        { case: 'cpu', status: 'ok', durationMs: 9000, metrics: [{ name: 'throughput', value: cpu, unit: 'Mops/s' }] },
    ],
})

const record = (id, overrides = {}) => ({
    id,
    status: 'succeeded',
    trigger: 'manual',
    settings: { cases: ['cpu'] },
    maxDurationMs: 120_000,
    cancelRequested: false,
    failure: null,
    report: report(id, 100),
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:30.000Z',
    ...overrides,
})

function shell(runs = [], options = {}) {
    const calls = []
    return {
        calls,
        localBenchmarkRuns: async () => runs,
        localBenchmarkStart: async (input) => {
            calls.push(['start', input])
            return options.declined
                ? { status: 'declined' }
                : { status: 'started', run: record(ID(9), { status: 'running', report: null, finishedAt: null }) }
        },
        localBenchmarkCancel: async (runId) => {
            calls.push(['cancel', runId])
            return record(runId, { status: 'running', cancelRequested: true, report: null, finishedAt: null })
        },
    }
}

test('a record of the shell becomes a run of the local machine with its report and test version', () => {
    const run = local.localRunOf(record(ID(1)))
    assert.equal(run.id, ID(1))
    assert.equal(run.nodeId, local.LOCAL_BENCHMARK_NODE_ID)
    assert.equal(run.status, 'succeeded')
    assert.equal(run.testVersion, '1')
    assert.equal(run.report.cases[0].metrics[0].value, 100)
    assert.deepEqual(run.requestedSettings, { cases: ['cpu'] })
    assert.equal(run.leaseUntil, null)
})

test('a report or setting the contract does not accept leaves the run without numbers instead of failing', () => {
    const run = local.localRunOf(record(ID(1), { report: { nonsense: true }, settings: { threads: 'many' } }))
    assert.equal(run.report, null)
    assert.equal(run.testVersion, null)
    assert.deepEqual(run.requestedSettings, {})
    const active = local.localRunOf(record(ID(2), { status: 'running', report: null, finishedAt: null }))
    assert.equal(active.status, 'running')
    const failed = local.localRunOf(
        record(ID(3), { status: 'failed', failure: { code: 'capabilityMissing', message: 'off' }, report: null }),
    )
    assert.equal(failed.failure.code, 'capabilityMissing')
})

test('the history is the kept runs of the shell and has no peers', async () => {
    const transport = local.createLocalBenchmarkTransport({ platform: shell([record(ID(1)), record(ID(2))]) })
    const history = await transport.readHistory()
    assert.deepEqual(
        history.runs.map(({ id }) => id),
        [ID(1), ID(2)],
    )
    assert.deepEqual(await transport.readPeers(), [])
    assert.deepEqual((await transport.readPeerHistory(ID(5))).runs, [])
})

test('a start hands the settings to the shell and reports a declined dialog as no run', async () => {
    const platform = shell()
    const transport = local.createLocalBenchmarkTransport({ platform })
    const started = await transport.start({ settings: { cases: ['cpu', 'disk'] } })
    assert.equal(started.status, 'running')
    await transport.start({})
    assert.deepEqual(platform.calls, [
        ['start', { settings: { cases: ['cpu', 'disk'] } }],
        ['start', {}],
    ])
    const declined = local.createLocalBenchmarkTransport({ platform: shell([], { declined: true }) })
    assert.equal(await declined.start({}), undefined)
})

test('a stop goes to the shell and answers with the run that was asked to stop', async () => {
    const platform = shell()
    const stopped = await local.createLocalBenchmarkTransport({ platform }).cancel(ID(4))
    assert.deepEqual(platform.calls, [['cancel', ID(4)]])
    assert.equal(stopped.cancelRequested, true)
})

test('the comparison is computed from the kept runs with the shared function', async () => {
    const runs = [record(ID(1)), record(ID(2), { report: report(ID(2), 150) })]
    const transport = local.createLocalBenchmarkTransport({ platform: shell(runs) })
    const comparison = await transport.compare([ID(1), ID(2)])
    assert.equal(comparison.comparable, true)
    assert.equal(comparison.testVersion, '1')
    assert.deepEqual(
        comparison.runs.map(({ nodeName }) => nodeName),
        ['This machine', 'This machine'],
    )
    assert.deepEqual(
        comparison.metrics[0].values.map(({ value }) => value),
        [100, 150],
    )
    assert.equal((await transport.compare([ID(1)])).reason, 'tooFewRuns')
})

test('a shell that predates the local benchmark says so instead of failing silently', async () => {
    for (const platform of [undefined, {}]) {
        const transport = local.createLocalBenchmarkTransport({ platform })
        await assert.rejects(transport.readHistory(), /Update the app/)
        await assert.rejects(transport.start({}), /Update the app/)
        await assert.rejects(transport.cancel(ID(1)), /Update the app/)
    }
})

test('a local node is benchmarked through the shell and a server node through the server', () => {
    assert.equal(typeof client.benchmarkTransportFor(ID(1), true).start, 'function')
    const server = client.benchmarkTransportFor(ID(1), false)
    assert.notEqual(server, client.benchmarkTransportFor(ID(1), true))
})

test('the controls of the local machine stay usable until the collector reports the capability as denied', () => {
    assert.deepEqual(gate.benchmarkGate(true, undefined), { enabled: true, reason: null })
    assert.deepEqual(gate.benchmarkGate(false, undefined), { enabled: false, reason: 'server benchmark' })
})
