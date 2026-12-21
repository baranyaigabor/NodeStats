import assert from 'node:assert/strict'
import test from 'node:test'
import {
    BenchmarkRunReportSchema,
    BenchmarkSectionSchema,
    BenchmarkStartInputSchema,
    RunBenchmarkArgsSchema,
    benchmarkFailureReason,
    compareBenchmarkRuns,
    metricDirection,
} from '@fullstack-starter/shared'
import { executionTimeoutMs } from '../dist/monitor/control/control.constants.js'

const RUN_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RUN_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const RUN_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const NODE_A = '11111111-1111-4111-8111-111111111111'
const NODE_B = '22222222-2222-4222-8222-222222222222'

const report = (runId, overrides = {}) => ({
    version: 1,
    runId,
    testVersion: '1',
    status: 'completed',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:30.000Z',
    host: { os: 'linux', arch: 'x86_64', logicalCores: 8 },
    settings: { cases: ['cpu', 'disk'], threads: 4, diskBytes: 134217728 },
    cases: [
        {
            case: 'cpu',
            status: 'ok',
            durationMs: 9000,
            metrics: [
                { name: 'throughput', value: 120.5, unit: 'Mops/s' },
                { name: 'elapsed', value: 9.2, unit: 's' },
            ],
        },
        {
            case: 'disk',
            status: 'ok',
            durationMs: 15000,
            metrics: [{ name: 'sequentialRead', value: 900, unit: 'MiB/s' }],
            ioMode: { directIo: true, method: 'o_direct' },
        },
    ],
    ...overrides,
})

const run = (id, nodeId, nodeName, overrides = {}) => {
    const body = overrides.report === undefined ? report(id) : overrides.report
    return {
        id,
        nodeId,
        nodeName,
        status: 'succeeded',
        finishedAt: '2026-01-01T00:00:30.000Z',
        ...overrides,
        report: body,
    }
}

test('start input is strict and takes only an optional run id and settings', () => {
    assert.equal(BenchmarkStartInputSchema.safeParse({}).success, true)
    assert.equal(BenchmarkStartInputSchema.safeParse({ runId: RUN_A }).success, true)
    assert.equal(BenchmarkStartInputSchema.safeParse({ maxDurationMs: 60_000 }).success, false)
    assert.equal(BenchmarkStartInputSchema.safeParse({ command: 'rm -rf /' }).success, false)
    assert.equal(BenchmarkStartInputSchema.safeParse({ settings: { cases: ['cpu', 'cpu'] } }).success, false)
    assert.equal(BenchmarkStartInputSchema.safeParse({ settings: { cases: [] } }).success, false)
    assert.equal(BenchmarkStartInputSchema.safeParse({ settings: { cases: ['network'] } }).success, false)
})

test('the command arguments are flat as the agent reads them and carry no budget', () => {
    assert.equal(RunBenchmarkArgsSchema.safeParse({ runId: RUN_A }).success, true)
    assert.equal(
        RunBenchmarkArgsSchema.safeParse({
            runId: RUN_A,
            cases: ['cpu', 'disk'],
            threads: 2,
            diskBytes: 8_388_608,
            blockBytes: 8192,
        }).success,
        true,
    )
    assert.equal(RunBenchmarkArgsSchema.safeParse({ cases: ['cpu'] }).success, false)
    assert.equal(RunBenchmarkArgsSchema.safeParse({ runId: RUN_A, maxDurationMs: 30_000 }).success, false)
    assert.equal(RunBenchmarkArgsSchema.safeParse({ runId: RUN_A, settings: {} }).success, false)
    assert.equal(RunBenchmarkArgsSchema.safeParse({ runId: RUN_A, shell: 'x' }).success, false)
    assert.equal(RunBenchmarkArgsSchema.safeParse({ runId: RUN_A, diskBytes: 5000, blockBytes: 4096 }).success, false)
})

const AGENT_SETTINGS = {
    cases: ['cpu', 'memory', 'disk'],
    cpuIterations: 150_000_000,
    threads: 4,
    memoryBytes: 134_217_728,
    diskBytes: 134_217_728,
    blockBytes: 1_048_576,
    randomReads: 2048,
}

const agentReport = (runId) => ({
    version: 1,
    runId,
    testVersion: '1',
    status: 'completed',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:01:10.500Z',
    host: { os: 'linux', arch: 'aarch64', logicalCores: 8 },
    settings: AGENT_SETTINGS,
    cases: [
        {
            case: 'cpu',
            status: 'ok',
            durationMs: 21_300,
            metrics: [
                { name: 'singleThread', value: 118.412, unit: 'Mops/s' },
                { name: 'multiThread', value: 402.991, unit: 'Mops/s' },
            ],
            checksum: '9f2c1d7a4b3e5f60',
        },
        { case: 'memory', status: 'skipped', reason: 'Not enough free memory', durationMs: 0 },
        {
            case: 'disk',
            status: 'ok',
            durationMs: 30_000,
            metrics: [
                { name: 'sequentialWrite', value: 812.5, unit: 'MiB/s' },
                { name: 'randomRead', value: 41_200.25, unit: 'IOPS' },
            ],
            ioMode: { directIo: false, method: 'buffered', fallbackReason: 'The file system refuses direct I/O' },
        },
    ],
})

test('the report parses the real agent report and tolerates a case without metrics', () => {
    const parsed = BenchmarkRunReportSchema.parse(agentReport(RUN_A))
    assert.equal(parsed.cases[1].metrics, undefined)
    assert.equal(parsed.settings.threads, 4)
    assert.equal(BenchmarkSectionSchema.parse({ version: 1, lastResult: agentReport(RUN_A) }).lastResult.runId, RUN_A)
    assert.equal(BenchmarkSectionSchema.parse({ version: 1, lastResult: null }).lastResult, null)
})

test('the report accepts the run ids of the command line and refuses malformed ones', () => {
    assert.equal(BenchmarkRunReportSchema.safeParse(agentReport('cli_run-01')).success, true)
    assert.equal(BenchmarkRunReportSchema.safeParse(agentReport('not a valid id!')).success, false)
    assert.equal(BenchmarkRunReportSchema.safeParse({ ...agentReport(RUN_A), status: 'done' }).success, false)
})

test('requested settings stay inside the limits the agent enforces', () => {
    const accepted = (settings) => BenchmarkStartInputSchema.safeParse({ settings }).success
    assert.equal(accepted({ cases: ['cpu'], threads: 8, memoryBytes: 536_870_912, diskBytes: 1_073_741_824 }), true)
    assert.equal(accepted({ threads: 9 }), false)
    assert.equal(accepted({ memoryBytes: 536_870_913 }), false)
    assert.equal(accepted({ diskBytes: 2_147_483_648 }), false)
    assert.equal(accepted({ blockBytes: 5000 }), false)
    assert.equal(accepted({ diskBytes: 1_572_864 }), false)
    assert.equal(accepted({ diskBytes: 1_572_864, blockBytes: 524_288 }), true)
    assert.equal(accepted({ diskBytes: 4096 }), false)
})

test('metric direction follows the unit and leaves unknown units unranked', () => {
    assert.equal(metricDirection('MiB/s'), 'higherIsBetter')
    assert.equal(metricDirection('IOPS'), 'higherIsBetter')
    assert.equal(metricDirection('ms'), 'lowerIsBetter')
    assert.equal(metricDirection('widgets'), 'neutral')
})

test('runs of one test version compare per metric and mark the best run', () => {
    const faster = report(RUN_B, {
        cases: report(RUN_B).cases.map((result) => ({
            ...result,
            metrics: result.metrics.map((metric) => ({ ...metric, value: metric.value * 2 })),
        })),
    })
    const comparison = compareBenchmarkRuns([
        run(RUN_A, NODE_A, 'alpha'),
        run(RUN_B, NODE_B, 'beta', { report: faster }),
    ])
    assert.equal(comparison.comparable, true)
    assert.equal(comparison.reason, null)
    assert.equal(comparison.testVersion, '1')
    const throughput = comparison.metrics.find((metric) => metric.name === 'throughput')
    assert.equal(throughput.bestRunId, RUN_B)
    assert.deepEqual(
        throughput.values.map((entry) => entry.value),
        [120.5, 241],
    )
    const elapsed = comparison.metrics.find((metric) => metric.name === 'elapsed')
    assert.equal(elapsed.bestRunId, RUN_A)
    assert.deepEqual(comparison.differingSettings, [])
    assert.equal(comparison.mixedIoModes, false)
})

test('different test versions are not comparable and carry no metrics', () => {
    const comparison = compareBenchmarkRuns([
        run(RUN_A, NODE_A, 'alpha'),
        run(RUN_B, NODE_B, 'beta', { report: report(RUN_B, { testVersion: '2' }) }),
    ])
    assert.equal(comparison.comparable, false)
    assert.equal(comparison.reason, 'testVersion')
    assert.deepEqual(comparison.versions, ['1', '2'])
    assert.equal(comparison.testVersion, null)
    assert.deepEqual(comparison.metrics, [])
    assert.equal(comparison.runs.length, 2)
})

test('settings and I/O mode differences are reported without blocking the comparison', () => {
    const buffered = report(RUN_B, {
        settings: { cases: ['cpu', 'disk'], threads: 8, diskBytes: 134217728 },
        cases: [
            report(RUN_B).cases[0],
            {
                ...report(RUN_B).cases[1],
                ioMode: { directIo: false, method: 'buffered', fallbackReason: 'direct I/O is not supported' },
            },
        ],
    })
    const comparison = compareBenchmarkRuns([
        run(RUN_A, NODE_A, 'alpha'),
        run(RUN_B, NODE_A, 'alpha', { report: buffered }),
    ])
    assert.equal(comparison.comparable, true)
    assert.deepEqual(comparison.differingSettings, ['threads'])
    assert.equal(comparison.mixedIoModes, true)
})

test('runs without a result are listed with a note and a single result is not comparable', () => {
    const comparison = compareBenchmarkRuns([
        run(RUN_A, NODE_A, 'alpha'),
        run(RUN_B, NODE_A, 'alpha', { status: 'failed', report: null }),
    ])
    assert.equal(comparison.comparable, false)
    assert.equal(comparison.reason, 'tooFewRuns')
    assert.equal(comparison.runs[1].hasResult, false)
    assert.match(comparison.runs[1].note, /failed/)
    assert.equal(comparison.metrics.length > 0, true)
    const empty = compareBenchmarkRuns([run(RUN_C, NODE_A, 'alpha', { status: 'cancelled', report: null })])
    assert.equal(empty.reason, 'noResults')
    assert.deepEqual(empty.metrics, [])
})

test('a case that did not finish contributes no value', () => {
    const partial = report(RUN_B, {
        cases: [
            report(RUN_B).cases[0],
            { case: 'disk', status: 'failed', reason: 'not enough free space', durationMs: 10, metrics: [] },
        ],
    })
    const comparison = compareBenchmarkRuns([
        run(RUN_A, NODE_A, 'alpha'),
        run(RUN_B, NODE_B, 'beta', { report: partial }),
    ])
    const read = comparison.metrics.find((metric) => metric.name === 'sequentialRead')
    assert.deepEqual(
        read.values.map((entry) => entry.value),
        [900, null],
    )
    assert.equal(read.bestRunId, null)
})

test('the failure reason names the first case that did not finish', () => {
    const failed = report(RUN_A, {
        status: 'failed',
        cases: [{ case: 'disk', status: 'failed', reason: 'not enough free space', durationMs: 0, metrics: [] }],
    })
    assert.equal(benchmarkFailureReason(failed), 'disk: not enough free space')
    assert.equal(benchmarkFailureReason(report(RUN_A, { status: 'cancelled', cases: [] })), 'The run was cancelled')
})

test('a load run gets the budget of its mode as its execution time', () => {
    const run = (args) => ({ kind: 'runBenchmark', args: { runId: RUN_A, ...args } })
    const standard = executionTimeoutMs(run({}))
    const stress = executionTimeoutMs(run({ mode: 'stress', durationSeconds: 600 }))
    const stability = executionTimeoutMs(run({ mode: 'stability', durationSeconds: 600 }))
    assert.equal(executionTimeoutMs(run({ mode: 'standard' })), standard)
    assert.equal(stress - stability, 300_000)
    assert.equal(stability - standard, 600_000 + 30_000 - 120_000)
    assert.equal(executionTimeoutMs({ kind: 'cancelBenchmark', args: { runId: RUN_A } }), 15_000)
})
