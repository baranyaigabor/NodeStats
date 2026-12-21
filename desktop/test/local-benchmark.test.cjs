/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { PassThrough, Writable } = require('node:stream')
const { test } = require('node:test')
const {
    createLocalBenchmark,
    parseSettings,
    maxDurationMs,
    confirmation,
    formatDuration,
} = require('../src/local-benchmark.cjs')
const { createLocalCollector } = require('../src/local-collector.cjs')
const { openLocalHistory, BENCHMARK_RUNS_KEPT } = require('../src/local-history.cjs')

const report = { version: 1, runId: 'x', testVersion: '1', status: 'completed', cases: [] }
const succeeded = { status: 'succeeded', output: { benchmark: report } }

function fakeCollector(options = {}) {
    const calls = []
    const stops = []
    const saved = new Map()
    let finish
    return {
        calls,
        stops,
        saved,
        finish: (outcome) => finish(outcome),
        benchmark: (id, settings, timeoutMs) => {
            calls.push({ id, settings, timeoutMs })
            if (options.answer) return Promise.resolve(options.answer(id, settings))
            return new Promise((resolve, reject) => {
                finish = (outcome) => (outcome instanceof Error ? reject(outcome) : resolve(outcome))
            })
        },
        cancelBenchmark: async (runId) => {
            stops.push(runId)
            finish?.({
                status: 'failed',
                failure: { code: 'benchmarkCancelled', message: 'stopped' },
                output: { benchmark: { ...report, status: 'cancelled' } },
            })
            return { status: 'succeeded' }
        },
        saveBenchmarkRun: (run) => saved.set(run.id, JSON.parse(JSON.stringify(run))),
        benchmarkRuns: () => [...saved.values()].reverse(),
    }
}

function setup(options = {}) {
    let clock = 1_800_000_000_000
    let counter = 0
    const collector = options.collector ?? fakeCollector(options)
    const dialogs = []
    const local = createLocalBenchmark({
        collector,
        confirm: async (request) => {
            dialogs.push(request)
            return options.confirmed ?? true
        },
        now: () => (clock += 1000),
        newId: () => `run-${++counter}`,
        cores: () => 4,
    })
    return { local, collector, dialogs }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

test('a start asks natively with the longest duration and the load, and keeps nothing before it ends', async () => {
    const { local, collector, dialogs } = setup()
    const answer = await local.start({ settings: { cases: ['cpu', 'disk'], threads: 2 } })
    assert.equal(answer.status, 'started')
    assert.equal(answer.run.status, 'running')
    assert.equal(answer.run.maxDurationMs, 120_000)
    assert.equal(dialogs.length, 1)
    assert.match(dialogs[0].message, /at most 2 minutes/)
    assert.match(dialogs[0].detail, /Processor: 2 threads/)
    assert.match(dialogs[0].detail, /Disk:/)
    assert.doesNotMatch(dialogs[0].detail, /Memory:/)
    assert.match(dialogs[0].detail, /Stop ends the run/)
    assert.deepEqual(collector.calls, [
        { id: 'run-1', settings: { cases: ['cpu', 'disk'], threads: 2 }, timeoutMs: 180_000 },
    ])
    assert.equal(collector.saved.size, 0)
    assert.deepEqual(
        local.runs().map(({ id, status }) => [id, status]),
        [['run-1', 'running']],
    )
})

test('a declined confirmation starts nothing', async () => {
    const { local, collector } = setup({ confirmed: false })
    assert.deepEqual(await local.start({}), { status: 'declined' })
    assert.equal(collector.calls.length, 0)
    assert.equal(local.isBusy(), false)
})

test('only one run at a time, also while the confirmation is open', async () => {
    const { local } = setup()
    await local.start({})
    await assert.rejects(local.start({}), /Another benchmark is in progress/)

    let release
    const waiting = createLocalBenchmark({
        collector: fakeCollector(),
        confirm: () => new Promise((resolve) => (release = resolve)),
    })
    const pending = waiting.start({})
    assert.equal(waiting.isBusy(), true)
    await assert.rejects(waiting.start({}), /Another benchmark is in progress/)
    release(false)
    assert.deepEqual(await pending, { status: 'declined' })
    assert.equal(waiting.isBusy(), false)
})

test('a finished run keeps its report in the history and frees the slot', async () => {
    const { local, collector } = setup()
    const { run } = await local.start({})
    collector.finish(succeeded)
    await settle()
    assert.equal(local.isBusy(), false)
    const [kept] = local.runs()
    assert.equal(kept.id, run.id)
    assert.equal(kept.status, 'succeeded')
    assert.equal(kept.trigger, 'manual')
    assert.deepEqual(kept.report, report)
    assert.equal(kept.failure, null)
    assert.ok(Date.parse(kept.finishedAt) > Date.parse(kept.startedAt))
})

test('a stop is confirmed by the collector and the run ends as cancelled with what it measured', async () => {
    const { local, collector } = setup()
    const { run } = await local.start({})
    const marked = await local.cancel(run.id)
    assert.equal(marked.cancelRequested, true)
    assert.deepEqual(collector.stops, [run.id])
    await settle()
    const [kept] = local.runs()
    assert.equal(kept.status, 'cancelled')
    assert.equal(kept.cancelRequested, true)
    assert.equal(kept.failure.code, 'benchmarkCancelled')
    assert.equal(kept.report.status, 'cancelled')
    await assert.rejects(local.cancel(run.id), /not running/)
    await assert.rejects(local.cancel(42), /not running/)
})

test('a denied or unavailable collector ends the run as failed with the reason', async () => {
    const { local, collector } = setup()
    await local.start({})
    collector.finish({ status: 'denied', failure: { code: 'capabilityMissing', message: 'x'.repeat(900) } })
    await settle()
    const [kept] = local.runs()
    assert.equal(kept.status, 'failed')
    assert.equal(kept.failure.code, 'capabilityMissing')
    assert.equal(kept.failure.message.length, 400)
    assert.equal(kept.report, null)

    const lost = setup()
    await lost.local.start({})
    lost.collector.finish(new Error('The local collector is not running.'))
    await settle()
    assert.equal(lost.local.runs()[0].failure.code, 'collectorUnavailable')
    assert.equal(lost.local.runs()[0].status, 'failed')
})

test('malformed settings are refused before the dialog opens', async () => {
    const { local, dialogs } = setup()
    for (const settings of [
        [],
        'cpu',
        7,
        { 'bad key': 1 },
        { '': 1 },
        { big: 'x'.repeat(5000) },
        Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`k${index}`, 1])),
    ]) {
        await assert.rejects(
            local.start({ settings }),
            /Invalid benchmark settings/,
            JSON.stringify(settings).slice(0, 40),
        )
    }
    assert.equal(dialogs.length, 0)
})

test('settings pass through untouched so a later mode needs no change here', async () => {
    const { local, collector, dialogs } = setup()
    const settings = { mode: 'stress', durationSeconds: 900, workloads: ['cpu', 'memory'], verify: true }
    await local.start({ settings })
    assert.deepEqual(collector.calls[0].settings, settings)
    assert.equal(collector.calls[0].timeoutMs, 1_200_000 + 60_000)
    assert.match(dialogs[0].message, /at most 20 minutes/)
    assert.match(dialogs[0].detail, /Mode: stress/)
})

test('duration and load statements follow the settings', () => {
    assert.equal(maxDurationMs({}), 120_000)
    assert.equal(maxDurationMs({ durationSeconds: 300 }), 300_000)
    assert.equal(maxDurationMs({ durationSeconds: 300, mode: 'stress' }), 600_000)
    assert.equal(maxDurationMs({ durationSeconds: 1e9 }), 7_200_000)
    assert.equal(maxDurationMs({ durationSeconds: -5 }), 120_000)
    assert.equal(maxDurationMs({ durationSeconds: 'soon' }), 120_000)
    assert.equal(formatDuration(1000), '1 second')
    assert.equal(formatDuration(90_000), '1 minute 30 seconds')
    assert.equal(formatDuration(120_000), '2 minutes')
    assert.deepEqual(parseSettings(undefined), {})
    assert.deepEqual(parseSettings(null), {})
    const standard = confirmation({}, 16)
    assert.match(standard.detail, /Processor: 8 threads/)
    assert.match(standard.detail, /Memory:/)
    assert.match(standard.detail, /Disk:/)
    assert.match(confirmation({ cases: ['cpu'], threads: 1 }, 4).detail, /Processor: 1 thread run/)
})

test('a scheduled run asks nothing and drops a result that has no report', async () => {
    const { local, collector, dialogs } = setup()
    const first = local.startScheduled()
    await settle()
    assert.equal(local.isBusy(), true)
    assert.equal(await local.startScheduled(), undefined, 'a run in progress blocks the next')
    collector.finish({ status: 'denied', failure: { code: 'capabilityMissing', message: 'off' } })
    const denied = await first
    assert.equal(denied.status, 'failed')
    assert.equal(dialogs.length, 0)
    assert.equal(collector.saved.size, 0, 'an attempt that measured nothing leaves no history')

    const done = local.startScheduled()
    await settle()
    collector.finish(succeeded)
    const record = await done
    assert.equal(record.trigger, 'schedule')
    assert.equal(collector.saved.get(record.id).status, 'succeeded')
})

test('the local history keeps the newest 100 runs and replaces a run that ended', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-benchmark-history-'))
    const history = openLocalHistory(join(dir, 'history.sqlite'))
    try {
        for (let index = 0; index < BENCHMARK_RUNS_KEPT + 5; index += 1) {
            history.saveBenchmarkRun({
                id: `run-${String(index).padStart(3, '0')}`,
                status: 'succeeded',
                createdAt: new Date(1_700_000_000_000 + index * 1000).toISOString(),
            })
        }
        const runs = history.benchmarkRuns()
        assert.equal(runs.length, BENCHMARK_RUNS_KEPT)
        assert.equal(runs[0].id, 'run-104')
        assert.equal(runs.at(-1).id, 'run-005')
        history.saveBenchmarkRun({ ...runs[0], status: 'cancelled' })
        assert.equal(history.benchmarkRuns().length, BENCHMARK_RUNS_KEPT)
        assert.equal(history.benchmarkRuns()[0].status, 'cancelled')
        history.saveBenchmarkRun({ id: 'undated', status: 'failed', createdAt: 'never' })
        assert.ok(history.benchmarkRuns().some(({ id }) => id === 'undated'))
    } finally {
        history.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

function fakeSpawn() {
    const spawnProcess = () => {
        const child = new EventEmitter()
        child.writes = []
        child.killed = false
        child.stdout = new PassThrough()
        child.stdin = new Writable({
            write(chunk, _encoding, callback) {
                const message = JSON.parse(chunk.toString())
                child.writes.push(message)
                callback()
                if (message.type === 'benchmark') {
                    child.stdout.write(`${JSON.stringify({ id: message.id, ...succeeded })}\n`)
                }
                if (message.type === 'cancelBenchmark') {
                    child.stdout.write(`${JSON.stringify({ id: message.id, status: 'succeeded' })}\n`)
                }
            },
        })
        child.kill = () => {
            child.killed = true
            child.stdout.end()
            setImmediate(() => child.emit('close', null, 'SIGTERM'))
            return true
        }
        fakeSpawn.last = child
        return child
    }
    return spawnProcess
}

test('the collector carries a benchmark and a stop over its command channel and keeps the runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-benchmark-collector-'))
    const collector = createLocalCollector({
        executable: '/collector',
        stateDirectory: () => dir,
        forward: () => undefined,
        spawnProcess: fakeSpawn(),
    })
    try {
        await assert.rejects(collector.benchmark('b1', {}, 1000), /not running/)
        collector.setEnabled(true)
        const outcome = await collector.benchmark('b1', { threads: 1 }, 1000)
        assert.deepEqual(outcome.output.benchmark, report)
        const stop = await collector.cancelBenchmark('b1')
        assert.equal(stop.status, 'succeeded')
        const [benchmark, cancel] = fakeSpawn.last.writes
        assert.deepEqual(benchmark, { type: 'benchmark', id: 'b1', settings: { threads: 1 } })
        assert.equal(cancel.type, 'cancelBenchmark')
        assert.equal(cancel.runId, 'b1')
        assert.notEqual(cancel.id, 'b1')

        collector.saveBenchmarkRun({ id: 'b1', status: 'succeeded', createdAt: new Date().toISOString() })
        assert.deepEqual(
            collector.benchmarkRuns().map(({ id }) => id),
            ['b1'],
        )
    } finally {
        collector.close()
        rmSync(dir, { recursive: true, force: true })
    }
})
