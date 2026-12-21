import assert from 'node:assert/strict'
import test from 'node:test'
import {
    BENCHMARK_DISPATCH_GRACE_MS,
    canCorrect,
    isActive,
    leaseFor,
    requestCancel,
    settleFromCommand,
    settleFromReport,
    usesHeartbeat,
} from '../dist/monitor/benchmark/benchmark-lifecycle.js'

const RUN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const NODE = '11111111-1111-4111-8111-111111111111'
const start = new Date('2026-01-01T00:00:00.000Z')
const after = (ms) => new Date(start.getTime() + ms)

const run = (overrides = {}) => ({
    id: RUN,
    userId: 'user',
    nodeId: NODE,
    status: 'queued',
    testVersion: null,
    requestedSettings: {},
    maxDurationMs: 60_000,
    report: null,
    failure: null,
    cancelRequestedAt: null,
    createdAt: start,
    startedAt: null,
    finishedAt: null,
    leaseUntil: null,
    ...overrides,
})

const command = (state, overrides = {}) => ({
    state,
    failureCode: null,
    errorMessage: null,
    startedAt: null,
    ackedAt: null,
    finishedAt: null,
    reportRejected: false,
    ...overrides,
})

const report = (overrides = {}) => ({
    version: 1,
    runId: RUN,
    testVersion: '1',
    status: 'completed',
    startedAt: after(1000).toISOString(),
    finishedAt: after(20_000).toISOString(),
    host: { os: 'linux', arch: 'x86_64', logicalCores: 4 },
    settings: { cases: ['cpu'] },
    cases: [
        { case: 'cpu', status: 'ok', durationMs: 5000, metrics: [{ name: 'throughput', value: 10, unit: 'Mops/s' }] },
    ],
    ...overrides,
})

const merged = (record, patch) => ({ ...record, ...patch })

test('a delivered command keeps the run queued, a running one starts it with a lease', () => {
    assert.equal(settleFromCommand(run(), command('queued'), after(500)), null)
    assert.equal(settleFromCommand(run(), command('sent'), after(500)), null)
    const patch = settleFromCommand(run(), command('running', { startedAt: after(2000) }), after(3000))
    assert.equal(patch.status, 'running')
    assert.deepEqual(patch.startedAt, after(2000))
    assert.deepEqual(patch.leaseUntil, leaseFor(after(2000), 60_000))
    assert.equal(settleFromCommand(merged(run(), patch), command('running'), after(4000)), null)
})

test('the report of the agent settles the run once and keeps the partial results', () => {
    const running = run({ status: 'running', startedAt: after(2000), leaseUntil: after(100_000) })
    const done = settleFromReport(running, report(), after(25_000))
    assert.equal(done.status, 'succeeded')
    assert.equal(done.failure, null)
    assert.equal(done.testVersion, '1')
    assert.deepEqual(done.finishedAt, after(20_000))
    assert.equal(done.leaseUntil, null)
    assert.equal(settleFromReport(merged(running, done), report(), after(26_000)), null)
})

test('a report of another run changes nothing', () => {
    const other = report({ runId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' })
    assert.equal(settleFromReport(run({ status: 'running' }), other, after(1000)), null)
})

test('a failed report names the case and reason the agent gave, such as a full disk', () => {
    const failed = report({
        status: 'failed',
        cases: [{ case: 'disk', status: 'failed', reason: 'not enough free space', durationMs: 5, metrics: [] }],
    })
    const patch = settleFromReport(run({ status: 'running' }), failed, after(5000))
    assert.equal(patch.status, 'failed')
    assert.deepEqual(patch.failure, { code: 'benchmarkFailed', message: 'disk: not enough free space' })
    assert.equal(patch.report.cases[0].reason, 'not enough free space')
})

test('a cancelled report is a cancellation only when the user asked for it', () => {
    const cancelled = report({
        status: 'cancelled',
        cases: [{ case: 'cpu', status: 'cancelled', reason: 'cancelled by request', durationMs: 5, metrics: [] }],
    })
    const asked = settleFromReport(run({ status: 'running', cancelRequestedAt: after(3000) }), cancelled, after(4000))
    assert.equal(asked.status, 'cancelled')
    assert.equal(asked.failure.code, 'cancelledByUser')
    const budget = settleFromReport(run({ status: 'running' }), cancelled, after(4000))
    assert.equal(budget.status, 'failed')
    assert.equal(budget.failure.code, 'timeBudget')
})

test('commands that ended without a report map to the reason of the failure', () => {
    const running = run({ status: 'running', startedAt: after(1000), leaseUntil: after(200_000) })
    const cases = [
        [command('failed', { failureCode: 'timeout', finishedAt: after(9000) }), 'failed', 'timeout'],
        [command('failed', { failureCode: 'agentRestarted', finishedAt: after(9000) }), 'failed', 'agentRestarted'],
        [
            command('failed', { failureCode: 'policyDenied', errorMessage: 'Disabled locally' }),
            'failed',
            'policyDenied',
        ],
        [command('failed', { failureCode: 'diskFull', errorMessage: 'The disk is full' }), 'failed', 'diskFull'],
        [command('failed', { failureCode: 'commandExpired' }), 'expired', 'commandExpired'],
        [command('expired'), 'expired', 'commandExpired'],
        [command('cancelled', { failureCode: 'capabilityMissing' }), 'cancelled', 'capabilityRevoked'],
        [command('cancelled', { failureCode: 'cancelledByUser' }), 'cancelled', 'cancelledByUser'],
        [command('succeeded', { reportRejected: true }), 'failed', 'invalidReport'],
        [command('failed', { failureCode: 'benchmarkCancelled', errorMessage: 'Stopped' }), 'failed', 'timeBudget'],
    ]
    for (const [state, status, code] of cases) {
        const patch = settleFromCommand(running, state, after(10_000))
        assert.equal(patch.status, status, `${state.state} ${state.failureCode}`)
        assert.equal(patch.failure.code, code, `${state.state} ${state.failureCode}`)
        assert.equal(patch.leaseUntil, null)
    }
    const message = settleFromCommand(
        running,
        command('failed', { failureCode: 'diskFull', errorMessage: 'The disk is full' }),
        after(1),
    )
    assert.equal(message.failure.message, 'The disk is full')
})

test('a final run never changes through its command again', () => {
    const final = run({ status: 'succeeded' })
    assert.equal(settleFromCommand(final, command('failed', { failureCode: 'timeout' }), after(1000)), null)
    assert.equal(isActive('succeeded'), false)
})

test('a run without a command is lost only after the dispatch grace', () => {
    assert.equal(settleFromCommand(run(), null, after(BENCHMARK_DISPATCH_GRACE_MS)), null)
    const patch = settleFromCommand(run(), null, after(BENCHMARK_DISPATCH_GRACE_MS + 1))
    assert.equal(patch.status, 'failed')
    assert.equal(patch.failure.code, 'dispatchLost')
})

test('the lease ends a run whose command never finished', () => {
    const running = run({ status: 'running', startedAt: after(0), leaseUntil: after(120_000) })
    assert.equal(settleFromCommand(running, command('running'), after(119_999)), null)
    const patch = settleFromCommand(running, command('running'), after(120_000))
    assert.equal(patch.failure.code, 'leaseExpired')
})

test('an unconfirmed cancellation settles after the grace period and can still be corrected by a report', () => {
    const asked = run({
        status: 'running',
        startedAt: after(0),
        leaseUntil: after(200_000),
        cancelRequestedAt: after(10_000),
    })
    assert.equal(settleFromCommand(asked, command('running'), after(39_999)), null)
    const patch = settleFromCommand(asked, command('running'), after(40_000))
    assert.equal(patch.status, 'cancelled')
    assert.equal(patch.failure.code, 'cancelUnconfirmed')
    const settled = merged(asked, patch)
    assert.equal(canCorrect(settled), true)
    assert.equal(settleFromReport(settled, report(), after(60_000)).status, 'succeeded')
})

test('only failures caused by missing news can be corrected by a late report', () => {
    const failed = (code) => run({ status: 'failed', failure: { code, message: '' } })
    for (const code of ['timeout', 'leaseExpired', 'agentRestarted', 'invalidReport']) {
        assert.equal(canCorrect(failed(code)), true, code)
        assert.equal(settleFromReport(failed(code), report(), after(30_000)).status, 'succeeded', code)
    }
    for (const code of ['policyDenied', 'benchmarkFailed', 'dispatchLost']) {
        assert.equal(canCorrect(failed(code)), false, code)
        assert.equal(settleFromReport(failed(code), report(), after(30_000)), null, code)
    }
    assert.equal(canCorrect(run({ status: 'succeeded', report: report() })), false)
})

test('a command that succeeded without numbers finishes the run and the section report completes it later', () => {
    const running = run({ status: 'running', startedAt: after(1000), leaseUntil: after(200_000) })
    const patch = settleFromCommand(running, command('succeeded', { finishedAt: after(20_000) }), after(21_000))
    assert.equal(patch.status, 'succeeded')
    assert.equal(patch.failure, null)
    assert.equal(patch.leaseUntil, null)
    assert.deepEqual(patch.finishedAt, after(20_000))
    const finished = merged(running, patch)
    assert.equal(canCorrect(finished), true)
    const completed = settleFromReport(finished, report(), after(400_000))
    assert.equal(completed.status, 'succeeded')
    assert.equal(completed.report.runId, RUN)
    assert.equal(settleFromReport(merged(finished, completed), report(), after(500_000)), null)
})

test('a run that was never seen running takes the start of its command when it succeeds', () => {
    const patch = settleFromCommand(
        run(),
        command('succeeded', { startedAt: after(2000), finishedAt: after(9000) }),
        after(10_000),
    )
    assert.equal(patch.status, 'succeeded')
    assert.deepEqual(patch.startedAt, after(2000))
})

test('a stop request on a run the agent ends by its own budget settles as cancelled', () => {
    const asked = run({
        status: 'running',
        startedAt: after(0),
        leaseUntil: after(200_000),
        cancelRequestedAt: after(5000),
    })
    const patch = settleFromCommand(asked, command('failed', { failureCode: 'benchmarkCancelled' }), after(60_000))
    assert.equal(patch.status, 'cancelled')
    assert.equal(patch.failure.code, 'cancelledByUser')
})

test('a cancellation is noted once and only on active runs', () => {
    const patch = requestCancel(run({ status: 'running' }), after(1000))
    assert.deepEqual(patch, { cancelRequestedAt: after(1000) })
    assert.equal(requestCancel(run({ status: 'running', cancelRequestedAt: after(500) }), after(1000)), null)
    assert.equal(requestCancel(run({ status: 'succeeded' }), after(1000)), null)
})

const STRESS_BUDGET_MS = 360_000
const stressRun = (overrides = {}) =>
    run({
        requestedSettings: { mode: 'stress', durationSeconds: 30 },
        maxDurationMs: STRESS_BUDGET_MS,
        ...overrides,
    })

const alive = (at) => ({ nodeSeenAt: at })

const stressReport = (stress, status = 'completed') =>
    report({
        status,
        testVersion: 'stress-1',
        settings: { mode: 'stress', cases: ['cpu'], durationSeconds: 30, workloads: ['cpu'] },
        stress,
    })

const stressPart = (overrides = {}) => ({
    loadSeconds: 30,
    coolDownSeconds: 0,
    figures: { workloads: [], temperatures: [] },
    series: {
        intervalSeconds: 1,
        points: 0,
        loadPoints: 0,
        throughput: [],
        temperatureCelsius: [],
        thermalLevel: [],
        fanRpm: [],
        otherCpuPercent: [],
    },
    verdict: 'Did not throttle',
    ...overrides,
})

test('only the load modes hold their lease open with a heartbeat', () => {
    assert.equal(usesHeartbeat(run()), false)
    assert.equal(usesHeartbeat(run({ requestedSettings: { mode: 'standard' } })), false)
    assert.equal(usesHeartbeat(stressRun()), true)
    assert.equal(usesHeartbeat(run({ requestedSettings: { mode: 'stability' } })), true)
})

test('a load run starts with a short lease that never exceeds its hard limit', () => {
    const patch = settleFromCommand(stressRun(), command('running', { startedAt: after(2000) }), after(3000))
    assert.deepEqual(patch.leaseUntil, after(2000 + 90_000))
    const short = stressRun({ maxDurationMs: 10_000 })
    const capped = settleFromCommand(short, command('running', { startedAt: after(2000) }), after(3000))
    assert.deepEqual(capped.leaseUntil, leaseFor(after(2000), 10_000))
})

test('the lease of a load run is renewed every thirty seconds while the agent is connected', () => {
    const running = stressRun({ status: 'running', startedAt: after(2000), leaseUntil: after(92_000) })
    assert.equal(settleFromCommand(running, command('running', alive(after(10_000))), after(10_000)), null)
    const renewed = settleFromCommand(running, command('running', alive(after(40_000))), after(40_000))
    assert.deepEqual(renewed.leaseUntil, after(130_000))
    const next = merged(running, renewed)
    assert.equal(settleFromCommand(next, command('running', alive(after(50_000))), after(50_000)), null)
})

test('the renewed lease stops at the hard limit of the run', () => {
    const hardLimit = leaseFor(after(2000), STRESS_BUDGET_MS)
    const running = stressRun({
        status: 'running',
        startedAt: after(2000),
        leaseUntil: new Date(hardLimit.getTime() - 40_000),
    })
    const now = new Date(hardLimit.getTime() - 20_000)
    const renewed = settleFromCommand(running, command('running', alive(now)), now)
    assert.deepEqual(renewed.leaseUntil, hardLimit)
    const late = new Date(hardLimit.getTime() + 1000)
    assert.equal(
        settleFromCommand(merged(running, renewed), command('running', alive(late)), late).failure.code,
        'leaseExpired',
    )
})

test('a load run whose agent went silent ends when its lease runs out', () => {
    const running = stressRun({ status: 'running', startedAt: after(2000), leaseUntil: after(92_000) })
    assert.equal(
        settleFromCommand(running, command('running', alive(after(85_000))), after(91_000)).leaseUntil !== undefined,
        true,
    )
    const lost = settleFromCommand(running, command('running', alive(after(20_000))), after(200_000))
    assert.equal(lost.status, 'failed')
    assert.equal(lost.failure.code, 'leaseExpired')
    const never = settleFromCommand(running, command('running'), after(93_000))
    assert.equal(never.failure.code, 'leaseExpired')
})

test('a standard run keeps its single lease whatever the agent does', () => {
    const running = run({ status: 'running', startedAt: after(2000), leaseUntil: after(122_000) })
    assert.equal(settleFromCommand(running, command('running', alive(after(60_000))), after(60_000)), null)
})

test('a safety stop of the agent becomes the failure code of its reason', () => {
    const running = stressRun({ status: 'running', startedAt: after(2000), leaseUntil: after(100_000) })
    const reasons = {
        temperature: 'benchmarkTemperature',
        thermalCritical: 'benchmarkThermal',
        speedLimit: 'benchmarkSpeedLimit',
        onBattery: 'benchmarkBattery',
        lowMemory: 'benchmarkMemory',
        lowDisk: 'benchmarkDisk',
        channelLost: 'benchmarkChannelLost',
    }
    for (const [reason, code] of Object.entries(reasons)) {
        const patch = settleFromReport(
            running,
            stressReport(stressPart({ stopReason: reason }), 'cancelled'),
            after(40_000),
        )
        assert.equal(patch.status, 'failed', reason)
        assert.equal(patch.failure.code, code, reason)
        assert.equal(patch.testVersion, 'stress-1')
        assert.ok(patch.report.stress, reason)
    }
})

test('a run stopped by its time budget or by the user keeps the earlier codes', () => {
    const running = stressRun({ status: 'running', startedAt: after(2000), leaseUntil: after(100_000) })
    const budget = settleFromReport(
        running,
        stressReport(stressPart({ stopReason: 'timeBudget' }), 'cancelled'),
        after(40_000),
    )
    assert.equal(budget.failure.code, 'timeBudget')
    const requested = merged(running, { cancelRequestedAt: after(10_000) })
    const cancelled = settleFromReport(
        requested,
        stressReport(stressPart({ stopReason: 'cancelled' }), 'cancelled'),
        after(40_000),
    )
    assert.equal(cancelled.status, 'cancelled')
    assert.equal(cancelled.failure.code, 'cancelledByUser')
})

test('a wrong result fails the run with the verification code and keeps the report', () => {
    const running = run({
        status: 'running',
        startedAt: after(2000),
        leaseUntil: after(100_000),
        requestedSettings: { mode: 'stability' },
    })
    const stability = {
        durationSeconds: 10,
        verification: { passed: false, totalMismatches: 2, cases: [{ case: 'memory', mismatches: 2 }], recorded: [] },
        pinning: 'unsupported',
        cpuWorkers: 4,
        memoryBytes: 1024,
        diskBytes: 1024,
        patterns: [],
        verdict: 'Unstable',
    }
    const patch = settleFromReport(
        running,
        report({ status: 'failed', testVersion: 'stability-1', stability }),
        after(30_000),
    )
    assert.equal(patch.status, 'failed')
    assert.equal(patch.failure.code, 'benchmarkVerificationFailed')
    assert.equal(patch.report.stability.verification.totalMismatches, 2)
})

test('a failed command passes the refusal code of the agent through', () => {
    const queued = stressRun()
    for (const code of ['benchmarkResting', 'benchmarkBattery', 'benchmarkMemory']) {
        const patch = settleFromCommand(queued, command('failed', { failureCode: code }), after(5000))
        assert.equal(patch.status, 'failed')
        assert.equal(patch.failure.code, code)
        assert.notEqual(patch.failure.message, 'The agent reported an error.')
    }
})
