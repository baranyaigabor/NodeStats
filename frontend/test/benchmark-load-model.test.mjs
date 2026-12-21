import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/benchmark/', import.meta.url)
const goldenDirectory = new URL('../../client/src/benchmark/golden/', import.meta.url)
const golden = (name) => JSON.parse(readFileSync(new URL(`${name}.json`, goldenDirectory), 'utf8'))

const modes = loadTsModule(new URL('benchmark-modes.ts', dir))
const choice = loadTsModule(new URL('load-choice.ts', dir))
const stress = loadTsModule(new URL('stress-report-model.ts', dir))
const stability = loadTsModule(new URL('stability-report-model.ts', dir))
const history = loadTsModule(new URL('load-history.ts', dir))
const live = loadTsModule(new URL('load-live.ts', dir))

const NODE = '11111111-1111-4111-8111-111111111111'
const ID = (digit) => `${digit}`.repeat(8) + '-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const MINUTE = 60_000

const stressReport = () => golden('stress-macos')
const stabilityReport = () => golden('stability-macos')

const runOf = (id, report, overrides = {}) => ({
    id,
    nodeId: NODE,
    status: 'succeeded',
    testVersion: report ? report.testVersion : null,
    requestedSettings: report ? { mode: report.settings.mode } : {},
    maxDurationMs: 120_000,
    cancelRequested: false,
    failure: null,
    report,
    createdAt: report ? report.startedAt : '2026-01-01T00:00:00.000Z',
    startedAt: report ? report.startedAt : '2026-01-01T00:00:00.000Z',
    finishedAt: report ? report.finishedAt : '2026-01-01T00:00:30.000Z',
    leaseUntil: null,
    ...overrides,
})

const standardReport = () => ({
    version: 1,
    runId: 'standard-1',
    testVersion: '1',
    status: 'completed',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:30.000Z',
    host: { os: 'linux', arch: 'x86_64', logicalCores: 8 },
    settings: {
        cases: ['cpu'],
        cpuIterations: 1,
        threads: 1,
        memoryBytes: 1,
        diskBytes: 1,
        blockBytes: 1,
        randomReads: 1,
    },
    cases: [
        { case: 'cpu', status: 'ok', durationMs: 1, metrics: [{ name: 'throughput', value: 100, unit: 'Mops/s' }] },
    ],
})

test('runs are sorted into standard, stress and stability by their report, version line and requested settings', () => {
    const standard = runOf(ID(1), standardReport())
    const stressRun = runOf(ID(2), stressReport())
    const stabilityRun = runOf(ID(3), stabilityReport())
    const queuedStress = runOf(ID(4), null, { status: 'queued', requestedSettings: { mode: 'stress' } })
    const versionOnly = runOf(ID(5), null, { testVersion: 'stability-1' })

    const groups = modes.partitionRuns([standard, stressRun, stabilityRun, queuedStress, versionOnly])

    assert.deepEqual(
        groups.standard.map(({ id }) => id),
        [ID(1)],
    )
    assert.deepEqual(
        groups.stress.map(({ id }) => id),
        [ID(2), ID(4)],
    )
    assert.deepEqual(
        groups.stability.map(({ id }) => id),
        [ID(3), ID(5)],
    )
    assert.equal(modes.isLoadRun(standard), false)
    assert.equal(modes.isLoadRun(stressRun), true)
    assert.deepEqual([...modes.BENCHMARK_TABS], ['standard', 'stress', 'stability'])
    assert.equal(modes.tabLabel('stress'), 'Stress')
})

test('the figures table follows the plan for the golden stress report', () => {
    const rows = stress.figureRows(stressReport().stress)
    const byKey = Object.fromEntries(rows.map((row) => [row.key, row]))

    assert.deepEqual(
        rows.map(({ key }) => key),
        ['burst', 'sustained', 'ratio', 'throttle', 'temperature', 'thermal', 'recovery', 'interference', 'verdict'],
    )
    assert.deepEqual(byKey.burst.values, [
        { label: 'CPU', text: '1,026 Mops/s' },
        { label: 'Memory', text: '27,131 MiB/s' },
    ])
    assert.deepEqual(
        byKey.sustained.values.map(({ text }) => text),
        ['883 Mops/s', '25,318 MiB/s'],
    )
    assert.deepEqual(
        byKey.ratio.values.map(({ text }) => text),
        ['86.1%', '93.3%'],
    )
    assert.deepEqual(
        byKey.throttle.values.map(({ text }) => text),
        ['After 22 s', 'After 28 s'],
    )
    assert.deepEqual(byKey.temperature.values, [{ label: 'CPU', text: 'peak 90.9 °C, steady 86.9 °C' }])
    assert.equal(byKey.thermal.values[0].text, 'serious thermal state')
    assert.equal(byKey.recovery.values[0].text, '1 s')
    assert.match(
        byKey.interference.values[0].text,
        /100% of the run, 43.5% on average\. They may distort the result\.$/,
    )
    assert.equal(byKey.verdict.values[0].text, stressReport().stress.verdict)
})

test('a workload that never throttled says so and a fan and an unrecovered machine get their own rows', () => {
    const report = stressReport().stress
    report.figures.workloads[0].timeToThrottleSeconds = undefined
    report.figures.fan = { idleRpm: 1200, peakRpm: 5400, steadyRpm: 4800 }
    report.figures.recovery = { seconds: 300, recovered: false }
    const byKey = Object.fromEntries(stress.figureRows(report).map((row) => [row.key, row]))

    assert.equal(byKey.throttle.values[0].text, 'Did not throttle')
    assert.equal(byKey.fan.values[0].text, 'idle 1,200 rpm, peak 5,400 rpm, steady 4,800 rpm')
    assert.equal(byKey.recovery.values[0].text, 'Not within 5 °C of the starting temperature after 5 min')
    assert.equal(stress.throttleText(200), 'After 3 min 20 s')
})

test('rows are left out for figures the agent did not measure', () => {
    const report = stressReport().stress
    report.figures = { workloads: [], temperatures: [] }
    assert.deepEqual(
        stress.figureRows(report).map(({ key }) => key),
        ['verdict'],
    )
})

test('every thermal source is worded in the terms of its platform', () => {
    assert.equal(stress.thermalStateLabel({ source: 'macosThermalState', level: 0 }), 'nominal thermal state')
    assert.equal(stress.thermalStateLabel({ source: 'macosThermalState', level: 3 }), 'critical thermal state')
    assert.equal(stress.thermalStateLabel({ source: 'linuxThrottleCounter', level: 0 }), 'no throttling')
    assert.equal(stress.thermalStateLabel({ source: 'linuxThrottleCounter', level: 1 }), 'throttle counters rose')
    assert.equal(stress.thermalStateLabel({ source: 'windowsSpeedLimit', level: 3 }), 'speed limited below 40%')
})

test('every stop reason has a human label and only the safety rules count as automatic stops', async () => {
    const shared = await import('@fullstack-starter/shared')
    for (const reason of shared.BENCHMARK_STOP_REASONS) {
        const label = stress.stopReasonLabel(reason)
        assert.ok(label.length > 10, reason)
        assert.equal(stress.isSafetyStop(reason), !['cancelled', 'timeBudget'].includes(reason), reason)
        assert.equal(label.startsWith('Stopped automatically'), stress.isSafetyStop(reason), reason)
    }
    assert.match(stress.stopReasonLabel('temperature'), /95 °C/)
})

test('every failure code of a stop and of a refusal maps to the label of its stop reason', async () => {
    const shared = await import('@fullstack-starter/shared')
    for (const [reason, code] of Object.entries(shared.BENCHMARK_STOP_FAILURE_CODES)) {
        assert.equal(stress.loadFailureLabel(code), stress.stopReasonLabel(reason), code)
    }
    assert.match(stress.loadFailureLabel('benchmarkResting'), /rested long enough/)
    assert.match(stress.loadFailureLabel('benchmarkVerificationFailed'), /wrongly/)
    assert.equal(stress.loadFailureLabel('agentError'), undefined)
})

test('the series become chart rows with throughput as a share of burst and the cool-down flagged', () => {
    const report = stressReport().stress
    const rows = stress.seriesToChartRows(report.series, report.figures)

    assert.equal(rows.length, 31)
    assert.equal(rows[0].second, 1)
    assert.equal(rows[29].coolDown, false)
    assert.equal(rows[30].second, 31)
    assert.equal(rows[30].coolDown, true)
    assert.equal(rows[0].throughput.cpu, report.series.throughput[0].values[0])
    assert.ok(
        Math.abs(
            rows[0].percentOfBurst.cpu -
                (report.series.throughput[0].values[0] / report.figures.workloads[0].burst) * 100,
        ) < 1e-9,
    )
    assert.equal(rows[0].temperature.cpu, 90.9014)
    assert.equal(rows[0].fanRpm, null)
    assert.equal(rows[0].thermalLevel, 2)
    assert.equal(stress.hasFanSeries(report.series), false)
    assert.equal(stress.hasTemperatureSeries(report.series), true)
})

test('the chart marks every throttle point and the start of the cool-down in time order', () => {
    const markers = stress.chartMarkers(stressReport().stress)
    assert.deepEqual(markers, [
        { second: 22, label: 'CPU throttles' },
        { second: 28, label: 'Memory throttles' },
        { second: 30, label: 'Cool-down' },
    ])
    const references = stress.burstReferences(stressReport().stress)
    assert.deepEqual(
        references.map(({ text }) => text),
        ['CPU burst 1,026 Mops/s', 'Memory burst 27,131 MiB/s'],
    )
})

test('a series with a different interval keeps its own time axis', () => {
    const report = stressReport().stress
    const series = { ...report.series, intervalSeconds: 2, points: 3, loadPoints: 2 }
    const rows = stress.seriesToChartRows(series, report.figures)
    assert.deepEqual(
        rows.map(({ second }) => second),
        [2, 4, 6],
    )
    assert.deepEqual(
        rows.map(({ coolDown }) => coolDown),
        [false, false, true],
    )
})

test('the stability view of the golden report passes and states the memory scope and the pinning limit', () => {
    const view = stability.stabilityView(stabilityReport().stability)

    assert.equal(view.outcome, 'passed')
    assert.equal(view.outcomeLabel, 'Passed')
    assert.equal(view.totalMismatches, 0)
    assert.deepEqual(
        view.parts.map(({ label, mismatches }) => [label, mismatches]),
        [
            ['CPU', 0],
            ['Memory', 0],
            ['Disk', 0],
        ],
    )
    assert.match(view.parts[0].detail, /13 workers, every checksum matched/)
    assert.match(view.parts[1].detail, /123 MiB tested, walking ones 698×/)
    assert.match(view.parts[2].detail, /128 MiB written and read back/)
    assert.equal(view.verdict, 'Stable: no wrong result in 10 seconds.')
    assert.ok(view.notes.some((note) => /memtest86/.test(note) && /not all installed RAM/.test(note)))
    assert.ok(view.notes.some((note) => /does not allow pinning/.test(note)))
    assert.deepEqual(view.facts, [
        '13 CPU workers',
        '123 MiB of memory tested',
        '128 MiB disk file',
        'peak temperature 89.1 °C',
    ])
})

test('a failed verification lists the count and the location per worker, pattern and disk', () => {
    const report = stabilityReport().stability
    report.verification = {
        passed: false,
        totalMismatches: 5,
        cases: [
            { case: 'cpu', mismatches: 2 },
            { case: 'memory', mismatches: 2 },
            { case: 'disk', mismatches: 1 },
        ],
        recorded: [
            { case: 'cpu', worker: 3, expected: '0xaa', actual: '0xab' },
            { case: 'cpu', worker: 3, expected: '0xaa', actual: '0xac' },
            { case: 'memory', offset: 4096, pattern: 'walking ones', expected: '0x01', actual: '0x03' },
            { case: 'memory', offset: 8192, pattern: 'seeded random', expected: '0x10', actual: '0x11' },
            { case: 'disk', offset: 1048576, expected: '0xff', actual: '0x00' },
        ],
    }
    report.pinning = 'pinned'
    const view = stability.stabilityView(report)

    assert.equal(view.outcome, 'failed')
    assert.equal(view.outcomeLabel, 'Failed')
    assert.deepEqual(view.parts[0].rows, [{ key: 'cpu:3', label: 'CPU worker 3', mismatches: 2 }])
    assert.deepEqual(
        view.parts[1].rows.map(({ label, mismatches }) => [label, mismatches]),
        [
            ['Memory pattern walking ones', 1],
            ['Memory pattern seeded random', 1],
        ],
    )
    assert.deepEqual(
        view.parts[2].rows.map(({ label }) => label),
        ['Disk'],
    )
    assert.equal(view.locations[0].text, 'CPU, worker 3: expected 0xaa, found 0xab')
    assert.equal(view.locations[2].text, 'Memory, pattern walking ones, offset 4,096: expected 0x01, found 0x03')
    assert.equal(view.locations[4].text, 'Disk, offset 1,048,576: expected 0xff, found 0x00')
    assert.equal(view.omitted, 0)
    assert.ok(view.notes.some((note) => /own core/.test(note)))
})

test('mismatches beyond the recorded locations are counted as omitted and a stopped clean run is not a plain pass', () => {
    const report = stabilityReport().stability
    report.verification = {
        passed: false,
        totalMismatches: 40,
        cases: [{ case: 'memory', mismatches: 40 }],
        recorded: [{ case: 'memory', offset: 0, pattern: 'walking ones', expected: '0x01', actual: '0x00' }],
    }
    assert.equal(stability.stabilityView(report).omitted, 39)

    const clean = stabilityReport().stability
    clean.stopReason = 'temperature'
    assert.equal(stability.stabilityView(clean).outcome, 'passedStopped')
})

test('a stress run with verification uses the same verification view', () => {
    const report = stressReport().stress
    report.verification = {
        passed: false,
        totalMismatches: 1,
        cases: [{ case: 'cpu', mismatches: 1 }],
        recorded: [{ case: 'cpu', worker: 0, expected: '0x1', actual: '0x2' }],
    }
    const view = stability.verificationView(report.verification, false)
    assert.equal(view.outcome, 'failed')
    assert.equal(view.parts[0].rows[0].label, 'CPU worker 0')
    assert.equal(view.parts[0].detail, 'A checksum differed')
})

test('the start choice builds the request settings of each mode', () => {
    const stressChoice = choice.defaultLoadChoice('stress')
    assert.deepEqual(stressChoice, {
        mode: 'stress',
        durationSeconds: 300,
        workloads: ['combined'],
        verifyResults: false,
        allowOnBattery: false,
    })
    assert.deepEqual(choice.loadRequestSettings(stressChoice), {
        mode: 'stress',
        durationSeconds: 300,
        workloads: ['combined'],
    })
    assert.deepEqual(
        choice.loadRequestSettings({
            ...stressChoice,
            durationSeconds: 1800,
            verifyResults: true,
            allowOnBattery: true,
        }),
        { mode: 'stress', durationSeconds: 1800, workloads: ['combined'], verifyResults: true, allowOnBattery: true },
    )
    assert.deepEqual(choice.loadRequestSettings(choice.defaultLoadChoice('stability')), {
        mode: 'stability',
        durationSeconds: 300,
        workloads: ['cpu', 'memory', 'disk'],
        verifyResults: true,
    })
})

test('the request settings of both modes pass the shared contract', async () => {
    const shared = await import('@fullstack-starter/shared')
    for (const mode of ['stress', 'stability']) {
        const settings = choice.loadRequestSettings(choice.defaultLoadChoice(mode))
        assert.equal(shared.BenchmarkRequestSettingsSchema.safeParse(settings).success, true, mode)
    }
})

test('combined replaces the single CPU and memory workloads and the other way round, in checkbox order', () => {
    assert.deepEqual(choice.toggleWorkload('stress', ['combined'], 'cpu'), ['cpu'])
    assert.deepEqual(choice.toggleWorkload('stress', ['cpu', 'memory', 'disk'], 'combined'), ['disk', 'combined'])
    assert.deepEqual(choice.toggleWorkload('stress', ['combined'], 'disk'), ['disk', 'combined'])
    assert.deepEqual(choice.toggleWorkload('stress', ['cpu', 'disk'], 'cpu'), ['disk'])
    assert.deepEqual(choice.toggleWorkload('stability', ['cpu'], 'combined'), ['cpu'])
    assert.deepEqual(choice.toggleWorkload('stability', ['cpu'], 'memory'), ['cpu', 'memory'])
})

test('the start statement gives the longest duration with the cool-down, the load, the heat and what Stop does', () => {
    const lines = choice.loadStartStatement(
        'Studio Mac',
        { ...choice.defaultLoadChoice('stress'), durationSeconds: 1800 },
        false,
    )
    const text = lines.join('\n')

    assert.match(lines[0], /30 min of load and up to 5 min of cool-down/)
    assert.match(lines[0], /up to 35 min 30 s in total/)
    assert.match(text, /Combined: CPU and memory together/)
    assert.match(text, /runs hot and its fans get loud/)
    assert.match(text, /Stop ends the load within a few seconds/)
    assert.match(text, /10 min before the next/)
    assert.match(text, /refused unless you allow it/)
    assert.match(text, /not on this one/)
    assert.doesNotMatch(
        choice.loadStartStatement('This machine', choice.defaultLoadChoice('stress'), true).join('\n'),
        /not on this one/,
    )
    assert.match(choice.loadStartStatement('Mac', choice.defaultLoadChoice('stability'), true).join('\n'), /memtest86/)
    assert.equal(choice.longestRunMs(choice.defaultLoadChoice('stability')), 330_000)
    assert.equal(choice.longestRunMs(choice.defaultLoadChoice('stress')), 630_000)
})

test('the resting time is counted from the newest load run that measured', () => {
    const finished = Date.parse(stressReport().finishedAt)
    const runs = [
        runOf(ID(1), standardReport()),
        runOf(ID(2), stressReport()),
        runOf(ID(3), null, { status: 'failed' }),
    ]

    assert.equal(history.restRemainingMs(runs, finished + 4 * MINUTE), 6 * MINUTE)
    assert.equal(history.restRemainingMs(runs, finished + 11 * MINUTE), 0)
    assert.equal(history.restRemainingMs([runOf(ID(1), standardReport())], finished), 0)
    assert.match(history.restingText(6 * MINUTE), /can start in 6 min\.$/)
})

test('a refusal for rest is recognised by its code or words and its wait is read from the message', () => {
    assert.equal(history.isRestingRefusal('BENCHMARK_RESTING', ''), true)
    assert.equal(history.isRestingRefusal('benchmarkResting', ''), true)
    assert.equal(
        history.isRestingRefusal(
            undefined,
            'The machine rests after its last stress or stability run. Try again in 7 min',
        ),
        true,
    )
    assert.equal(history.isRestingRefusal('BENCHMARK_IN_PROGRESS', 'A benchmark is already queued or running'), false)
    assert.equal(history.isRestingRefusal(undefined, 'The agent restarted'), false)
    assert.equal(history.restWaitInMessageMs('Try again in 7 min'), 7 * MINUTE)
    assert.equal(history.restWaitInMessageMs('Try later'), null)
})

test('the resting notice takes the longer wait and is absent when the machine rested', () => {
    const finished = Date.parse(stressReport().finishedAt)
    const runs = [runOf(ID(2), stressReport())]
    const refusal = {
        code: 'BENCHMARK_RESTING',
        message: 'The machine rests after its last stress or stability run. Try again in 9 min',
    }

    assert.match(history.restingNotice(runs, finished + 4 * MINUTE), /can start in 6 min\.$/)
    assert.match(history.restingNotice(runs, finished + 4 * MINUTE, refusal), /can start in 9 min\.$/)
    assert.equal(history.restingNotice(runs, finished + 20 * MINUTE), null)
    assert.match(
        history.restingNotice([], finished, { code: 'benchmarkResting', message: 'refused' }),
        /Try again in a few minutes/,
    )
    assert.equal(
        history.restingNotice(runs, finished + 20 * MINUTE, { code: 'BENCHMARK_IN_PROGRESS', message: 'busy' }),
        null,
    )
})

test('the history row of a load run says how it ended and its first figures', () => {
    const stressRun = runOf(ID(2), stressReport())
    const stabilityRun = runOf(ID(3), stabilityReport())

    assert.equal(history.loadOutcomeText(stressRun), stressReport().stress.verdict)
    assert.deepEqual(history.loadHeadlines(stressRun), [
        'CPU sustained 86.1% of burst',
        'Memory sustained 93.3% of burst',
    ])
    assert.equal(history.loadOutcomeText(stabilityRun), 'Stable: no wrong result in 10 seconds.')
    assert.deepEqual(history.loadHeadlines(stabilityRun), ['No wrong result'])
})

test('a run stopped by a safety rule or refused for rest is explained in human words', () => {
    const hot = stressReport()
    hot.stress.stopReason = 'temperature'
    assert.match(
        history.loadOutcomeText(runOf(ID(2), hot, { status: 'failed' })),
        /^Stopped automatically: a processor or SoC sensor reached/,
    )

    const cancelled = stressReport()
    cancelled.stress.stopReason = 'cancelled'
    assert.match(history.loadOutcomeText(runOf(ID(3), cancelled)), /^You stopped the run\. Throttles after 22 s/)

    const wrong = stabilityReport()
    wrong.stability.verification = {
        passed: false,
        totalMismatches: 2,
        cases: [{ case: 'cpu', mismatches: 2 }],
        recorded: [],
    }
    assert.match(
        history.loadOutcomeText(runOf(ID(4), wrong, { status: 'failed' })),
        /^The machine computed or stored a result wrongly\./,
    )
    assert.deepEqual(history.loadHeadlines(runOf(ID(4), wrong)), ['2 wrong results'])

    const resting = runOf(ID(5), null, {
        status: 'failed',
        failure: { code: 'benchmarkResting', message: 'The agent refused.' },
    })
    assert.match(history.loadOutcomeText(resting), /rested long enough/)
    const other = runOf(ID(6), null, {
        status: 'failed',
        failure: { code: 'agentError', message: 'The agent reported an error.' },
    })
    assert.equal(history.loadOutcomeText(other), 'The agent reported an error.')
})

const second = () => {
    const report = stressReport()
    report.runId = 'local-2'
    report.startedAt = '2026-12-22T11:04:19Z'
    report.finishedAt = '2026-12-22T11:04:50Z'
    report.stress.series.throughput[0].values = report.stress.series.throughput[0].values.map((value) => value * 0.9)
    return report
}

test('the newest two stress runs of one version start the overlay and a lone version has no pair', () => {
    const newer = runOf(ID(2), second())
    const older = runOf(ID(3), stressReport())
    const odd = runOf(ID(4), { ...stressReport(), testVersion: 'stress-2' })

    assert.deepEqual(history.latestOverlayPair([odd, newer, older]), [ID(2), ID(3)])
    assert.deepEqual(history.latestOverlayPair([newer]), [])
    assert.equal(history.canOverlay(runOf(ID(5), null, { status: 'queued' })), false)
    assert.match(history.overlayBlockedReason(runOf(ID(5), null, { status: 'queued' })), /Only finished stress runs/)
    assert.equal(history.overlayBlockedReason(newer), undefined)
})

test('the overlay selection is capped and a selection of different versions or fewer than two runs is blocked', () => {
    const base = ['a', 'b', 'c', 'd']
    assert.deepEqual(history.toggleOverlayRun(base, 'e'), base)
    assert.deepEqual(history.toggleOverlayRun(base, 'b'), ['a', 'c', 'd'])

    const first = runOf(ID(2), stressReport())
    const other = runOf(ID(3), { ...second(), testVersion: 'stress-2' })
    assert.match(history.overlayBlockedMessage([first]), /at least two/)
    assert.match(history.overlayBlockedMessage([first, other]), /stress-1, stress-2/)
    assert.equal(history.overlayBlockedMessage([first, runOf(ID(4), second())]), null)
})

test('two stress runs are aligned second by second and each run keeps its own line', () => {
    const first = runOf(ID(2), stressReport())
    const newer = runOf(ID(3), second())
    const runs = history.overlayRuns([first, newer], [ID(3), ID(2)])
    assert.deepEqual(
        runs.map(({ id }) => id),
        [ID(3), ID(2)],
    )

    const options = history.overlayOptions(runs)
    assert.deepEqual(
        options.map(({ id }) => id),
        ['throughput:cpu', 'throughput:memory', 'temperature:cpu'],
    )

    const chart = history.overlayChart(runs, { kind: 'throughput', key: 'cpu' })
    assert.equal(chart.unit, 'Mops/s')
    assert.equal(chart.rows.length, 31)
    assert.deepEqual(chart.runIds, [ID(3), ID(2)])
    assert.equal(chart.rows[0].second, 1)
    const original = stressReport().stress.series.throughput[0].values
    assert.equal(chart.rows[4].values[ID(2)], original[4])
    assert.ok(Math.abs(chart.rows[4].values[ID(3)] - original[4] * 0.9) < 1e-9)

    const heat = history.overlayChart(runs, { kind: 'temperature', key: 'cpu' })
    assert.equal(heat.unit, '°C')
    assert.equal(heat.rows[0].values[ID(2)], 90.9014)
})

test('runs with a different interval share the union of their seconds and leave gaps as null', () => {
    const coarse = stressReport()
    coarse.stress.series = {
        ...coarse.stress.series,
        intervalSeconds: 2,
        points: 2,
        loadPoints: 2,
        throughput: [{ case: 'cpu', unit: 'Mops/s', values: [10, 20] }],
        temperatureCelsius: [],
    }
    const fine = stressReport()
    fine.stress.series = {
        ...fine.stress.series,
        intervalSeconds: 1,
        points: 3,
        loadPoints: 3,
        throughput: [{ case: 'cpu', unit: 'Mops/s', values: [1, 2, 3] }],
    }
    const runs = history.overlayRuns([runOf(ID(2), coarse), runOf(ID(3), fine)], [ID(2), ID(3)])
    const chart = history.overlayChart(runs, { kind: 'throughput', key: 'cpu' })

    assert.deepEqual(chart.rows, [
        { second: 1, values: { [ID(2)]: null, [ID(3)]: 1 } },
        { second: 2, values: { [ID(2)]: 10, [ID(3)]: 2 } },
        { second: 3, values: { [ID(2)]: null, [ID(3)]: 3 } },
        { second: 4, values: { [ID(2)]: 20, [ID(3)]: null } },
    ])
    assert.deepEqual(
        history.overlayOptions(runs).map(({ id }) => id),
        ['throughput:cpu', 'temperature:cpu'],
    )
    const heat = history.overlayChart(runs, { kind: 'temperature', key: 'cpu' })
    assert.deepEqual(heat.runIds, [ID(3)])
})

test('a running stress run moves through its load phase, its cool-down and the report', () => {
    const start = Date.parse('2026-12-21T11:00:00Z')
    const running = runOf(ID(2), null, {
        status: 'running',
        startedAt: new Date(start).toISOString(),
        requestedSettings: { mode: 'stress', durationSeconds: 900 },
    })

    const load = live.liveProgress(running, start + 5 * MINUTE)
    assert.equal(load.phase, 'load')
    assert.equal(load.remainingMs, 10 * MINUTE)
    assert.equal(load.label, '5 min elapsed, 10 min of load left')
    assert.ok(Math.abs(load.fraction - 300_000 / 1_200_000) < 1e-9)

    const cool = live.liveProgress(running, start + 17 * MINUTE)
    assert.equal(cool.phase, 'coolDown')
    assert.equal(cool.label, '17 min elapsed, at most 3 min of cool-down left')

    assert.equal(live.liveProgress(running, start + 21 * MINUTE).phase, 'finishing')
})

test('a stability run has no cool-down, a queued run has no progress and a stop request shows as stopping', () => {
    const start = Date.parse('2026-12-21T11:00:00Z')
    const stable = runOf(ID(2), null, {
        status: 'running',
        startedAt: new Date(start).toISOString(),
        requestedSettings: { mode: 'stability', durationSeconds: 300 },
    })
    assert.equal(live.liveProgress(stable, start + 299_000).phase, 'load')
    assert.equal(live.liveProgress(stable, start + 301_000).phase, 'finishing')

    const queued = runOf(ID(3), null, { status: 'queued', startedAt: null, requestedSettings: { mode: 'stress' } })
    assert.equal(live.liveProgress(queued, start).phase, 'queued')
    assert.equal(live.liveProgress(queued, start).fraction, null)

    const stopping = live.liveProgress({ ...stable, cancelRequested: true }, start + 10_000)
    assert.equal(stopping.phase, 'stopping')
    assert.equal(stopping.elapsedMs, 10_000)
})

test('the live chart reads the temperature and fan keys of the host and ignores the sensor list and fan limits', () => {
    const keys = live.liveKeysOf([
        { key: 'temperature.sensor', value: 1 },
        { key: 'temperature.cpu', value: 50 },
        { key: 'temperature.gpu', value: null },
        { key: 'fan.0.rpm', value: 1200 },
        { key: 'fan.0.max', value: 6000 },
        { key: 'fan.count', value: 1 },
        { key: 'cpu.usage', value: 3 },
    ])
    assert.deepEqual(keys, { temperature: ['temperature.cpu'], fan: ['fan.0.rpm'] })
})

test('live rows take the hottest sensor and the fastest fan per moment in seconds since the run started', () => {
    const start = Date.parse('2026-12-21T11:00:00Z')
    const at = (seconds) => new Date(start + seconds * 1000).toISOString()
    const point = (seconds, max) => ({ at: at(seconds), value: max, min: max, max })
    const rows = live.liveRows(
        {
            'temperature.cpu': [point(-5, 40), point(1, 60), point(2, 70)],
            'temperature.soc': [point(1, 65)],
            'fan.0.rpm': [point(2, 3000)],
            'fan.1.rpm': [point(2, 3500)],
        },
        { temperature: ['temperature.cpu', 'temperature.soc'], fan: ['fan.0.rpm', 'fan.1.rpm'] },
        start,
    )
    assert.deepEqual(rows, [
        { second: 1, temperature: 65, fanRpm: null },
        { second: 2, temperature: 70, fanRpm: 3500 },
    ])
})
