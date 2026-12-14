import assert from 'node:assert/strict'
import test from 'node:test'
import * as shared from '@fullstack-starter/shared'
import { loadTs, plain } from './support/load-ts.mjs'

const plainResult = (value) => (value === undefined ? undefined : plain(value))
const unwrapped = (exports) =>
    Object.fromEntries(
        Object.entries(exports).map(([name, value]) => [
            name,
            typeof value === 'function' ? (...args) => plainResult(value(...args)) : value,
        ]),
    )

const format = unwrapped(loadTs(new URL('../src/components/monitor/operation-format.ts', import.meta.url), {}))
const model = unwrapped(
    loadTs(new URL('../src/components/monitor/benchmark/benchmark-model.ts', import.meta.url), {
        '@fullstack-starter/shared': shared,
        '../operation-format': format,
    }),
)

const NODE = '11111111-1111-4111-8111-111111111111'
const ID = (digit) => `${digit}`.repeat(8) + '-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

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
            metrics: [{ name: 'throughput', value: 120.5, unit: 'Mops/s' }],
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

const run = (id, overrides = {}) => ({
    id,
    nodeId: NODE,
    status: 'succeeded',
    testVersion: '1',
    requestedSettings: {},
    maxDurationMs: 120_000,
    cancelRequested: false,
    failure: null,
    report: report(id),
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:30.000Z',
    leaseUntil: null,
    ...overrides,
})

const pending = (id, overrides = {}) =>
    run(id, { status: 'queued', report: null, testVersion: null, startedAt: null, finishedAt: null, ...overrides })

test('durations and sizes are written the way people read them', () => {
    assert.equal(format.formatDuration(45_000), '45 s')
    assert.equal(format.formatDuration(120_000), '2 min')
    assert.equal(format.formatDuration(125_000), '2 min 5 s')
    assert.equal(format.formatDuration(-5), '0 s')
    assert.equal(format.formatBytes(512), '512 B')
    assert.equal(format.formatBytes(134_217_728), '128 MiB')
    assert.equal(format.formatBytes(1_610_612_736), '1.5 GiB')
    assert.equal(model.formatMetric(1234.5, 'MiB/s'), '1,235 MiB/s')
    assert.equal(model.formatMetric(0.5, 's'), '0.5 s')
})

test('the history is read faster while a run is active and not at all in a hidden tab', () => {
    const idle = [run(ID(1))]
    const busy = [pending(ID(2)), run(ID(1))]
    assert.equal(model.pollDelayMs(idle, false), model.IDLE_POLL_MS)
    assert.equal(model.pollDelayMs(busy, false), model.ACTIVE_POLL_MS)
    assert.equal(model.pollDelayMs(busy, true), null)
    assert.equal(model.activeRunOf(busy).id, ID(2))
    assert.equal(model.activeRunOf(idle), undefined)
})

test('progress follows the time budget of a running run and never exceeds it', () => {
    const running = run(ID(1), { status: 'running', report: null, finishedAt: null })
    const start = Date.parse(running.startedAt)
    const half = model.runProgress(running, start + 60_000)
    assert.equal(half.phase, 'running')
    assert.equal(half.fraction, 0.5)
    assert.match(half.label, /1 min of at most 2 min/)
    assert.equal(model.runProgress(running, start + 600_000).fraction, 1)
    assert.equal(model.runProgress(running, start - 5_000).fraction, 0)
})

test('a queued run has no fraction and a cancelled one says it is stopping', () => {
    const queued = model.runProgress(pending(ID(1)), Date.now())
    assert.equal(queued.phase, 'queued')
    assert.equal(queued.fraction, null)
    const cancelling = model.runProgress(
        run(ID(1), { status: 'running', cancelRequested: true, report: null }),
        Date.now(),
    )
    assert.equal(cancelling.phase, 'cancelling')
    assert.equal(cancelling.fraction, null)
    assert.match(cancelling.label, /waiting for the agent to confirm that the run has stopped, at most 30 s/)
})

test('a failed run shows its reason and a successful one how many tests completed', () => {
    const failed = run(ID(1), {
        status: 'failed',
        report: null,
        failure: { code: 'diskFull', message: 'There is not enough free disk space for the test file.' },
    })
    assert.equal(model.outcomeText(failed), 'There is not enough free disk space for the test file.')
    assert.equal(model.outcomeText(run(ID(2))), '2 of 2 tests completed')
    assert.equal(model.outcomeText(pending(ID(3))), 'In progress')
    assert.equal(model.outcomeText(run(ID(4), { status: 'cancelled', report: null })), 'No result reported')
})

test('a cancelled run says whether the agent confirmed the stop and keeps the tests it completed', () => {
    const stopped = report(ID(8), {
        status: 'cancelled',
        cases: [
            {
                case: 'cpu',
                status: 'ok',
                durationMs: 900,
                metrics: [{ name: 'throughput', value: 90, unit: 'Mops/s' }],
            },
            { case: 'disk', status: 'cancelled', durationMs: 5, metrics: [] },
        ],
    })
    const confirmed = run(ID(8), {
        status: 'cancelled',
        report: stopped,
        failure: { code: 'cancelledByUser', message: 'The run was cancelled.' },
    })
    assert.equal(
        model.outcomeText(confirmed),
        'Cancelled, the agent confirmed that the run stopped (1 of 2 tests completed)',
    )
    const unconfirmed = run(ID(9), {
        status: 'cancelled',
        report: null,
        failure: {
            code: 'cancelUnconfirmed',
            message: 'The cancellation was requested but the agent never confirmed it.',
        },
    })
    assert.equal(model.outcomeText(unconfirmed), 'The cancellation was requested but the agent never confirmed it.')
    const queued = run(ID(10), {
        status: 'cancelled',
        report: null,
        failure: { code: 'cancelledByUser', message: 'The run was cancelled.' },
    })
    assert.equal(model.outcomeText(queued), 'The run was cancelled.')
})

test('a finished run without numbers says that the agent delivers them with its next report', () => {
    const finished = run(ID(5), { status: 'succeeded', report: null })
    assert.match(model.outcomeText(finished), /^Finished, the numbers follow/)
    assert.equal(model.canCompare(finished), false)
    assert.equal(model.compareBlockedReason(finished), 'The numbers of this run have not arrived yet')
    assert.equal(
        model.compareBlockedReason(run(ID(6), { status: 'failed', report: null })),
        'Only successful runs can be compared',
    )
    assert.equal(model.compareBlockedReason(run(ID(7))), undefined)
})

test('the headline figures take the first metric of each completed test', () => {
    assert.deepEqual(model.headlineMetrics(run(ID(1))), ['cpu throughput 121 Mops/s', 'disk sequentialRead 900 MiB/s'])
    assert.deepEqual(model.headlineMetrics(pending(ID(2))), [])
    assert.equal(model.headlineMetrics(run(ID(1)), 1).length, 1)
})

test('settings and the disk I/O mode are visible in plain words', () => {
    assert.equal(
        model.settingsSummary({ cases: ['cpu', 'disk'], threads: 4, diskBytes: 134_217_728 }),
        'cpu, disk · 4 threads · 128 MiB disk file',
    )
    assert.equal(model.settingsSummary({ threads: 1 }), '1 thread')
    assert.equal(model.settingsSummary({}), 'Standard settings')
    assert.equal(model.ioModeLabel(run(ID(1))), 'direct I/O (o_direct)')
    const buffered = run(ID(2), {
        report: report(ID(2), {
            cases: [
                {
                    case: 'disk',
                    status: 'ok',
                    durationMs: 1,
                    metrics: [],
                    ioMode: { directIo: false, method: 'buffered', fallbackReason: 'filesystem refuses O_DIRECT' },
                },
            ],
        }),
    })
    assert.equal(model.ioModeLabel(buffered), 'buffered (filesystem refuses O_DIRECT)')
    assert.equal(model.ioModeLabel(run(ID(3), { report: report(ID(3), { cases: [] }) })), null)
})

test('the confirmation states the time budget, the load of each test and what a cancel does', () => {
    const lines = model.loadStatement('Build box', ['cpu', 'disk'])
    assert.match(lines[0], /on Build box that runs for at most 2 min/)
    assert.ok(lines.some((line) => line.startsWith('CPU:')))
    assert.ok(lines.some((line) => line.startsWith('Disk:')))
    assert.ok(!lines.some((line) => line.startsWith('Memory:')))
    assert.ok(lines.some((line) => /cancelled at once.*stops a run it already started and confirms it/.test(line)))
    assert.ok(lines.some((line) => /cancelled, unconfirmed, after 30 s/.test(line)))
})

test('the selection grows to the comparison limit and shrinks when a run is unticked', () => {
    assert.deepEqual(model.toggleRun([], 'a'), ['a'])
    assert.deepEqual(model.toggleRun(['a', 'b'], 'a'), ['b'])
    assert.deepEqual(model.toggleRun(['a', 'b'], 'c', 2), ['a', 'b'])
    const full = Array.from({ length: shared.BENCHMARK_COMPARE_MAX_RUNS }, (_, index) => `r${index}`)
    assert.equal(model.toggleRun(full, 'extra').length, shared.BENCHMARK_COMPARE_MAX_RUNS)
})

test('only successful runs with a result can be compared', () => {
    assert.equal(model.canCompare(run(ID(1))), true)
    assert.equal(model.canCompare(run(ID(2), { status: 'failed', report: null })), false)
    assert.equal(model.canCompare(run(ID(3), { status: 'cancelled' })), false)
    assert.equal(model.canCompare(pending(ID(4))), false)
})

test('the default comparison is the newest two successful runs that share a test version', () => {
    const history = [
        pending(ID(5)),
        run(ID(4), { testVersion: '2', report: report(ID(4), { testVersion: '2' }) }),
        run(ID(3), { testVersion: '1' }),
        run(ID(2), { testVersion: '2', report: report(ID(2), { testVersion: '2' }) }),
        run(ID(1)),
    ]
    assert.deepEqual(model.latestComparablePair(history), [ID(4), ID(2)])
    assert.deepEqual(model.latestComparablePair([run(ID(1))]), [])
    const lonely = run(ID(5), { testVersion: '2', report: report(ID(5), { testVersion: '2' }) })
    assert.deepEqual(model.latestComparablePair([lonely, run(ID(4)), run(ID(3))]), [ID(4), ID(3)])
    assert.deepEqual(
        model.latestComparablePair([run(ID(1), { testVersion: '1' }), run(ID(2), { testVersion: '2' })]),
        [],
    )
})

const compared = (runs) => shared.compareBenchmarkRuns(runs.map((entry) => ({ ...entry, nodeName: 'Build box' })))

test('runs of different test versions are explained as not comparable and no bars are drawn', () => {
    const comparison = compared([
        run(ID(1)),
        run(ID(2), { testVersion: '2', report: report(ID(2), { testVersion: '2' }) }),
    ])
    const message = model.incomparableMessage(comparison)
    assert.match(message, /different test versions \(1, 2\)/)
    assert.match(message, /not comparable/)
    assert.deepEqual(model.comparisonGroups(comparison), [])
})

test('a single successful run asks for another one and a comparable pair has no message', () => {
    assert.match(model.incomparableMessage(compared([run(ID(1))])), /at least two successful runs/)
    assert.match(
        model.incomparableMessage(compared([run(ID(1), { status: 'failed', report: null })])),
        /None of the selected runs/,
    )
    assert.equal(model.incomparableMessage(compared([run(ID(1)), run(ID(2))])), null)
})

test('bars are scaled to the largest value of a metric and the best run is marked by direction', () => {
    const slower = report(ID(2), {
        cases: [
            {
                case: 'cpu',
                status: 'ok',
                durationMs: 9000,
                metrics: [{ name: 'throughput', value: 60.25, unit: 'Mops/s' }],
            },
        ],
    })
    const groups = model.comparisonGroups(compared([run(ID(1)), run(ID(2), { report: slower })]))
    const cpu = groups.find((group) => group.title === 'cpu · throughput')
    assert.equal(cpu.direction, 'higherIsBetter')
    assert.deepEqual(
        cpu.bars.map((bar) => [bar.runId, Math.round(bar.widthPercent), bar.best]),
        [
            [ID(1), 100, true],
            [ID(2), 50, false],
        ],
    )
    const disk = groups.find((group) => group.title === 'disk · sequentialRead')
    assert.equal(disk.bars[1].value, null)
    assert.equal(disk.bars[1].text, 'no figure')
    assert.equal(disk.bars[1].widthPercent, 0)
})

test('differences in settings and I/O mode are named so a reader can judge the comparison', () => {
    const buffered = report(ID(2), {
        settings: { cases: ['cpu', 'disk'], threads: 8, diskBytes: 134_217_728 },
        cases: [
            {
                case: 'disk',
                status: 'ok',
                durationMs: 1,
                metrics: [{ name: 'sequentialRead', value: 4000, unit: 'MiB/s' }],
                ioMode: { directIo: false, method: 'buffered', fallbackReason: 'tmpfs' },
            },
        ],
    })
    const notes = model.differenceNotes(compared([run(ID(1)), run(ID(2), { report: buffered })]))
    assert.equal(notes.length, 2)
    assert.match(notes[0], /Settings differ.*threads/)
    assert.match(notes[1], /page cache/)
    assert.deepEqual(model.differenceNotes(compared([run(ID(1)), run(ID(3))])), [])
})

test('every run status has a label and a finished status is not active', () => {
    for (const status of ['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired']) {
        assert.ok(model.statusLabel(status).length > 0)
    }
    assert.equal(model.isRunActive('queued'), true)
    assert.equal(model.isRunActive('running'), true)
    assert.equal(model.isRunActive('expired'), false)
})
