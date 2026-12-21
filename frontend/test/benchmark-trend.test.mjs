import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/benchmark/', import.meta.url)
const trend = loadTsModule(new URL('benchmark-trend.ts', dir))
const chart = loadTsModule(new URL('benchmark-trend-chart.ts', dir))
const context = loadTsModule(new URL('benchmark-run-context.ts', dir))

const NODE = '11111111-1111-4111-8111-111111111111'
const DAY = 86_400_000
const START = Date.parse('2026-01-01T03:00:00.000Z')
const ID = (index) => `${String(index).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`

const report = (index, { cpu = 100, disk = 900, version = '1', settings, direct = true } = {}) => {
    const startedAt = new Date(START + index * DAY).toISOString()
    return {
        version: 1,
        runId: ID(index),
        testVersion: version,
        status: 'completed',
        startedAt,
        finishedAt: new Date(START + index * DAY + 30_000).toISOString(),
        host: { os: 'linux', arch: 'x86_64', logicalCores: 8 },
        settings: settings ?? { cases: ['cpu', 'disk'], threads: 4 },
        cases: [
            {
                case: 'cpu',
                status: 'ok',
                durationMs: 9000,
                metrics: [{ name: 'throughput', value: cpu, unit: 'Mops/s' }],
            },
            {
                case: 'disk',
                status: 'ok',
                durationMs: 9000,
                metrics: [{ name: 'sequentialRead', value: disk, unit: 'MiB/s' }],
                ioMode: { directIo: direct, method: direct ? 'o_direct' : 'buffered' },
            },
        ],
    }
}

const run = (index, figures = {}, overrides = {}) => {
    const body = report(index, figures)
    return {
        id: ID(index),
        nodeId: NODE,
        status: 'succeeded',
        testVersion: body.testVersion,
        requestedSettings: {},
        maxDurationMs: 120_000,
        cancelRequested: false,
        failure: null,
        report: body,
        createdAt: body.startedAt,
        startedAt: body.startedAt,
        finishedAt: body.finishedAt,
        leaseUntil: null,
        ...overrides,
    }
}

const steady = [100, 102, 98, 101, 99]
const history = (extra = []) => [...steady.map((cpu, index) => run(index, { cpu })), ...extra]

test('without a successful run there is no trend', () => {
    assert.equal(trend.analyzeTrend([]).state, 'empty')
    const failed = run(1, {}, { status: 'failed', report: null })
    assert.equal(trend.analyzeTrend([failed]).state, 'empty')
})

test('a baseline of fewer than four runs builds up and gives no verdict', () => {
    const analysis = trend.analyzeTrend([run(0), run(1), run(2, { cpu: 10 })])
    assert.equal(analysis.state, 'building')
    assert.equal(analysis.slowdown, null)
    assert.match(analysis.notes.join(' '), /at least 4 runs/)
})

test('a result within ten percent of the median of the earlier runs is steady', () => {
    const analysis = trend.analyzeTrend(history([run(5, { cpu: 91 })]))
    assert.equal(analysis.state, 'steady')
    assert.equal(analysis.slowdown, null)
    const cpu = analysis.metrics.find(({ key }) => key === 'cpu:throughput:Mops/s')
    assert.equal(cpu.median, 100)
    assert.equal(Math.round(cpu.degradationPercent), 9)
})

test('a result more than ten percent below the median is a slowdown with the figure and its size', () => {
    const analysis = trend.analyzeTrend(history([run(5, { cpu: 80 })]))
    assert.equal(analysis.state, 'slowdown')
    assert.equal(analysis.latestRunId, ID(5))
    assert.equal(analysis.slowdown.worst.key, 'cpu:throughput:Mops/s')
    assert.equal(Math.round(analysis.slowdown.worst.degradationPercent), 20)
    assert.equal(analysis.slowdown.earlierRuns, 5)
    assert.match(analysis.slowdown.summary, /1 figure is more than 10% below the median of 5 earlier runs/)
    assert.deepEqual(
        analysis.slowdown.metrics.map(({ key }) => key),
        ['cpu:throughput:Mops/s'],
    )
})

test('exactly ten percent is not yet a slowdown and a faster run never is', () => {
    assert.equal(trend.analyzeTrend(history([run(5, { cpu: 90 })])).state, 'steady')
    assert.equal(trend.analyzeTrend(history([run(5, { cpu: 150 })])).state, 'steady')
})

test('the direction of a metric decides what slower means', () => {
    assert.equal(trend.degradationPercent('higherIsBetter', 80, 100), 20)
    assert.equal(trend.degradationPercent('lowerIsBetter', 120, 100), 20)
    assert.equal(trend.degradationPercent('lowerIsBetter', 80, 100), -20)
    assert.equal(trend.degradationPercent('neutral', 80, 100), null)
    assert.equal(trend.degradationPercent('higherIsBetter', 80, 0), null)
})

test('the noise band is measured from the first five runs only', () => {
    const analysis = trend.analyzeTrend([...history(), run(5, { cpu: 50 }), run(6, { cpu: 200 })])
    const cpu = analysis.metrics.find(({ key }) => key === 'cpu:throughput:Mops/s')
    assert.deepEqual(cpu.noise, { low: 98, high: 102, runs: 5 })
    assert.equal(cpu.points.length, 7)
    assert.equal(trend.analyzeTrend([run(0)]).metrics[0].noise, null)
    assert.deepEqual(trend.analyzeTrend([run(0), run(1, { cpu: 104 })]).metrics[0].noise, {
        low: 100,
        high: 104,
        runs: 2,
    })
})

test('only runs of the test version of the newest run take part, and the rest is named', () => {
    const analysis = trend.analyzeTrend([run(0, { version: '0', cpu: 1 }), ...history(), run(7, { cpu: 99 })])
    assert.equal(analysis.testVersion, '1')
    assert.equal(analysis.runs, 6)
    assert.equal(analysis.state, 'steady')
    assert.match(analysis.notes.join(' '), /1 run of another test version is not part of this trend/)
})

test('a host whose first runs already differ by more than the threshold gets an uncertainty note', () => {
    const noisy = [100, 130, 100, 100, 100].map((cpu, index) => run(index, { cpu }))
    assert.match(trend.analyzeTrend(noisy).notes.join(' '), /differ by up to \d+% on their own/)
    assert.doesNotMatch(trend.analyzeTrend(history()).notes.join(' '), /on their own/)
})

test('differing settings of the runs are noted', () => {
    const analysis = trend.analyzeTrend([...history(), run(5, { settings: { cases: ['cpu'], threads: 1 } })])
    assert.match(analysis.notes.join(' '), /different settings/)
})

test('causes follow which tests slowed down, even without more data', () => {
    const only = (figures) => {
        const runs = history([run(5, figures)])
        return trend.likelyCauses(runs, trend.analyzeTrend(runs))
    }
    assert.match(only({ cpu: 70 })[0].text, /Only the processor test/)
    assert.match(only({ disk: 600 })[0].text, /Only the disk test/)
    assert.match(only({ cpu: 70, disk: 600 })[0].text, /Every test slowed down together/)
    assert.equal(only({ cpu: 70 })[0].evidence, 'pattern')
    const steadyRuns = history([run(5)])
    assert.deepEqual(trend.likelyCauses(steadyRuns, trend.analyzeTrend(steadyRuns)), [])
})

test('a changed disk mode and changed settings are measured causes', () => {
    const runs = history([run(5, { disk: 500, direct: false, settings: { cases: ['cpu', 'disk'], threads: 2 } })])
    const causes = trend.likelyCauses(runs, trend.analyzeTrend(runs))
    assert.deepEqual(
        causes.map(({ id }) => id),
        ['settings', 'io-mode', 'pattern'],
    )
})

const quiet = { preRunCpuPercent: 5, peakTemperatureC: 70, thermalLevel: 0, powerLimited: false }

test('higher temperatures, throttling, a busy machine and a power limit are named from the history around the runs', () => {
    const runs = history([run(5, { cpu: 70 })])
    const analysis = trend.analyzeTrend(runs)
    const contexts = new Map(steady.map((_, index) => [ID(index), quiet]))
    contexts.set(ID(5), { preRunCpuPercent: 45, peakTemperatureC: 92, thermalLevel: 2, powerLimited: true })
    const ids = trend.likelyCauses(runs, analysis, contexts).map(({ id }) => id)
    assert.deepEqual(ids, ['temperature', 'throttling', 'background', 'power-profile', 'pattern'])
    const text = trend.likelyCauses(runs, analysis, contexts)[0].text
    assert.match(text, /peak was 92 °C, against 70 °C/)
})

test('a machine that behaved as before has no measured cause, and a small rise is not one', () => {
    const runs = history([run(5, { cpu: 70 })])
    const analysis = trend.analyzeTrend(runs)
    const contexts = new Map(steady.map((_, index) => [ID(index), quiet]))
    contexts.set(ID(5), { ...quiet, peakTemperatureC: 74, preRunCpuPercent: 15 })
    assert.deepEqual(
        trend.likelyCauses(runs, analysis, contexts).map(({ id }) => id),
        ['pattern'],
    )
    const usually = new Map(steady.map((_, index) => [ID(index), { ...quiet, powerLimited: true, thermalLevel: 1 }]))
    usually.set(ID(5), { ...quiet, powerLimited: true, thermalLevel: 1 })
    assert.deepEqual(
        trend.likelyCauses(runs, analysis, usually).map(({ id }) => id),
        ['pattern'],
    )
})

test('only a slowdown reads the history of the newest runs, bounded', () => {
    const steadyRuns = history([run(5)])
    assert.deepEqual(trend.runsToInspect(trend.analyzeTrend(steadyRuns), steadyRuns), [])
    const many = Array.from({ length: 30 }, (_, index) => run(index, { cpu: index === 29 ? 50 : 100 }))
    const analysis = trend.analyzeTrend(many)
    const picked = trend.runsToInspect(analysis, many)
    assert.equal(picked.length, 8)
    assert.equal(picked[0].id, ID(29))
    assert.equal(trend.runsToInspect(analysis, many, 3).length, 3)
})

test('the median of an even and an odd count', () => {
    assert.equal(trend.median([]), null)
    assert.equal(trend.median([3, 1, 2]), 2)
    assert.equal(trend.median([4, 1, 3, 2]), 2.5)
})

test('the chart keeps every point, the band and the median inside its box', () => {
    const runs = history([run(5, { cpu: 80 })])
    const metric = trend.analyzeTrend(runs).metrics.find(({ key }) => key === 'cpu:throughput:Mops/s')
    const box = { width: 600, height: 200, left: 10, right: 10, top: 10, bottom: 20 }
    const geometry = chart.trendGeometry(metric, box)
    assert.equal(geometry.points.length, 6)
    for (const point of geometry.points) {
        assert.ok(point.x >= 10 && point.x <= 590, `x ${point.x}`)
        assert.ok(point.y >= 10 && point.y <= 180, `y ${point.y}`)
    }
    assert.equal(geometry.points[0].x, 10)
    assert.equal(geometry.points.at(-1).x, 590)
    assert.ok(geometry.points.at(-1).y > geometry.medianY, 'a slower run is drawn below the median')
    assert.ok(geometry.band.height > 0)
    assert.ok(geometry.path.startsWith('M10.0 '))
    assert.ok(geometry.floor < 80 && geometry.ceiling > 102)
})

test('a single run is drawn in the middle and a flat line gets room', () => {
    const metric = trend.analyzeTrend([run(0)]).metrics[0]
    const box = { width: 600, height: 200, left: 10, right: 10, top: 10, bottom: 20 }
    const geometry = chart.trendGeometry(metric, box)
    assert.equal(geometry.points[0].x, 300)
    assert.equal(geometry.band, null)
    assert.equal(geometry.medianY, null)
    assert.ok(geometry.floor < 100 && geometry.ceiling > 100)
})

const point = (at, value, max = value) => ({ at: new Date(at).toISOString(), value, min: value, max })

test('the run context condenses load before the run and temperature, throttling and power during it', () => {
    const started = START
    const finished = START + 30_000
    const series = {
        'cpu.usage': [point(started - 90_000, 10), point(started - 30_000, 30), point(started + 5000, 100)],
        'temperature.cpu': [point(started + 1000, 60, 62), point(started + 20_000, 80, 91)],
        'temperature.gpu': [point(started + 1000, 50, 55)],
        'throttle.thermal': [point(started + 1000, 0), point(started + 10_000, 1, 2)],
        'throttle.power': [point(started + 1000, 0)],
    }
    const summary = context.summarizeRunContext(
        series,
        { startedAt: new Date(started).toISOString(), finishedAt: new Date(finished).toISOString() },
        ['temperature.cpu', 'temperature.gpu'],
    )
    assert.deepEqual(summary, { preRunCpuPercent: 20, peakTemperatureC: 91, thermalLevel: 2, powerLimited: false })
    const empty = context.summarizeRunContext(
        {},
        { startedAt: new Date(started).toISOString(), finishedAt: new Date(finished).toISOString() },
        [],
    )
    assert.deepEqual(empty, { preRunCpuPercent: null, peakTemperatureC: null, thermalLevel: null, powerLimited: null })
})

test('reading the contexts leaves out a run whose history cannot be read', async () => {
    const calls = []
    const read = async (start, end, keys) => {
        calls.push({ start, end, keys })
        if (calls.length === 2) throw new Error('offline')
        return { from: '', to: '', resolutionSeconds: 1, series: { 'cpu.usage': [point(start + 1000, 12)] } }
    }
    const runs = [run(0), run(1), { ...run(2), report: null }]
    const contexts = await context.readRunContexts(read, runs, ['temperature.cpu'])
    assert.deepEqual([...contexts.keys()], [ID(0)])
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[0].keys, ['cpu.usage', 'throttle.thermal', 'throttle.power', 'temperature.cpu'])
    assert.equal(calls[0].start, START - context.PRE_RUN_WINDOW_MS)
    assert.equal(calls[0].end, START + 30_000)
})
