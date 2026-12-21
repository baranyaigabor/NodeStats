import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
    BENCHMARK_COOL_DOWN_MS,
    BENCHMARK_LOAD_SLACK_MS,
    BENCHMARK_RUN_BUDGET_MS,
    BENCHMARK_STOP_FAILURE_CODES,
    BENCHMARK_STOP_REASONS,
    BenchmarkRequestSettingsSchema,
    BenchmarkRunReportSchema,
    RunBenchmarkArgsSchema,
    benchmarkBudgetMs,
    benchmarkStopReason,
    benchmarkVerificationFailed,
    capabilityForCommand,
    compareBenchmarkRuns,
    BENCHMARK_FAILURE_CODES,
} from '../dist/index.js'

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'src', 'benchmark', 'golden')
const golden = (name) => JSON.parse(readFileSync(join(GOLDEN, name), 'utf8'))
const RUN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

test('the stress and stability reports of the agent parse and the schema drops none of their fields', () => {
    for (const name of ['stress-macos.json', 'stability-macos.json']) {
        const report = golden(name)
        assert.deepEqual(JSON.parse(JSON.stringify(BenchmarkRunReportSchema.parse(report))), report, name)
    }
})

test('the stop reason and the verification of a report are read from its load part', () => {
    const stress = BenchmarkRunReportSchema.parse(golden('stress-macos.json'))
    assert.equal(benchmarkStopReason(stress), null)
    assert.equal(benchmarkVerificationFailed(stress), false)
    const stopped = { ...stress, stress: { ...stress.stress, stopReason: 'temperature' } }
    assert.equal(benchmarkStopReason(stopped), 'temperature')
    const stability = BenchmarkRunReportSchema.parse(golden('stability-macos.json'))
    const wrong = {
        ...stability,
        stability: { ...stability.stability, verification: { ...stability.stability.verification, passed: false } },
    }
    assert.equal(benchmarkVerificationFailed(wrong), true)
})

test('every stop reason of the agent maps to a failure code the server knows', () => {
    for (const reason of BENCHMARK_STOP_REASONS) {
        assert.ok(BENCHMARK_FAILURE_CODES.includes(BENCHMARK_STOP_FAILURE_CODES[reason]), reason)
    }
})

test('a request without a mode stays the standard test and rejects load settings', () => {
    assert.equal(BenchmarkRequestSettingsSchema.safeParse({ cases: ['cpu'], threads: 8 }).success, true)
    assert.equal(BenchmarkRequestSettingsSchema.safeParse({ threads: 9 }).success, false)
    assert.equal(BenchmarkRequestSettingsSchema.safeParse({ durationSeconds: 30 }).success, false)
    assert.equal(BenchmarkRequestSettingsSchema.safeParse({ mode: 'standard', verifyResults: true }).success, false)
})

test('the load modes accept load settings, more threads and no test selection', () => {
    const stress = { mode: 'stress', durationSeconds: 30, workloads: ['cpu', 'combined'], threads: 32 }
    assert.equal(BenchmarkRequestSettingsSchema.safeParse(stress).success, true)
    assert.equal(RunBenchmarkArgsSchema.safeParse({ runId: RUN, ...stress, allowOnBattery: true }).success, true)
    assert.equal(BenchmarkRequestSettingsSchema.safeParse({ ...stress, cases: ['cpu'] }).success, false)
    assert.equal(BenchmarkRequestSettingsSchema.safeParse({ ...stress, threads: 65 }).success, false)
    assert.equal(BenchmarkRequestSettingsSchema.safeParse({ mode: 'stability', durationSeconds: 9 }).success, false)
    assert.equal(BenchmarkRequestSettingsSchema.safeParse({ mode: 'stability', durationSeconds: 1801 }).success, false)
    assert.equal(BenchmarkRequestSettingsSchema.safeParse({ mode: 'stress', workloads: [] }).success, false)
    assert.equal(BenchmarkRequestSettingsSchema.safeParse({ mode: 'stress', workloads: ['cpu', 'cpu'] }).success, false)
    assert.equal(RunBenchmarkArgsSchema.safeParse({ runId: RUN, durationSeconds: 30 }).success, false)
})

test('the budget of a run is the load phase plus the cool-down and the slack of its mode', () => {
    assert.equal(benchmarkBudgetMs({}), BENCHMARK_RUN_BUDGET_MS)
    assert.equal(benchmarkBudgetMs({ mode: 'standard' }), BENCHMARK_RUN_BUDGET_MS)
    assert.equal(
        benchmarkBudgetMs({ mode: 'stress', durationSeconds: 60 }),
        60_000 + BENCHMARK_COOL_DOWN_MS + BENCHMARK_LOAD_SLACK_MS,
    )
    assert.equal(benchmarkBudgetMs({ mode: 'stability', durationSeconds: 60 }), 60_000 + BENCHMARK_LOAD_SLACK_MS)
    assert.equal(benchmarkBudgetMs({ mode: 'stress' }), 300_000 + BENCHMARK_COOL_DOWN_MS + BENCHMARK_LOAD_SLACK_MS)
})

test('a load run needs the stress capability and the standard test keeps the benchmark one', () => {
    const command = (args) => ({ kind: 'runBenchmark', args: { runId: RUN, ...args } })
    assert.equal(capabilityForCommand(command({})), 'benchmark')
    assert.equal(capabilityForCommand(command({ mode: 'standard' })), 'benchmark')
    assert.equal(capabilityForCommand(command({ mode: 'stress' })), 'stress')
    assert.equal(capabilityForCommand(command({ mode: 'stability' })), 'stress')
})

test('a stress run is never compared with a standard run', () => {
    const stress = BenchmarkRunReportSchema.parse(golden('stress-macos.json'))
    const standard = { ...stress, testVersion: '1', stress: undefined }
    const entry = (id, report) => ({
        id,
        nodeId: id,
        nodeName: id,
        status: 'succeeded',
        finishedAt: report.finishedAt,
        report,
    })
    const comparison = compareBenchmarkRuns([entry('a', stress), entry('b', standard)])
    assert.equal(comparison.comparable, false)
    assert.equal(comparison.reason, 'testVersion')
    assert.deepEqual(comparison.metrics, [])
})
