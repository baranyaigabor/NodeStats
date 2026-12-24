import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTs, plain } from './support/load-ts.mjs'

const taskModel = loadTs(new URL('../src/components/monitor/tasks/task-model.ts', import.meta.url), {})
const liveHistory = loadTs(new URL('../src/components/monitor/tasks/task-live-history.ts', import.meta.url), {
    './task-model': taskModel,
})

const makeProcess = (pid, started, cpu, memory) => ({
    pid,
    started,
    name: `p-${pid}`,
    cpu,
    memory,
    canQuit: false,
})

test('recordLiveSamples keeps samples per pid:started and evicts entries older than 5 minutes', () => {
    const history = liveHistory.createLiveHistory()
    const t0 = 1_000_000

    liveHistory.recordLiveSamples(history, [makeProcess(10, '100', 12, 1024), makeProcess(20, '200', 5, 2048)], t0)
    liveHistory.recordLiveSamples(history, [makeProcess(10, '100', 25, 4096)], t0 + 60_000)
    // Reused PID 10 with a different `started` identity gets its own series.
    liveHistory.recordLiveSamples(history, [makeProcess(10, '999', 8, 512)], t0 + 60_000)

    assert.equal(liveHistory.getProcessLiveSamples(history, '10:100').length, 2)
    assert.equal(liveHistory.getProcessLiveSamples(history, '10:999').length, 1)
    assert.equal(liveHistory.getProcessLiveSamples(history, '20:200').length, 1)
    assert.deepEqual(plain(liveHistory.getProcessLiveSamples(history, null)), [])

    // Advance past 5-minute window: t0 samples must be evicted, pid 20 removed completely.
    const tLater = t0 + liveHistory.LIVE_HISTORY_WINDOW_MS + 1
    liveHistory.recordLiveSamples(history, [makeProcess(10, '100', 30, 8192)], tLater)

    const p10 = liveHistory.getProcessLiveSamples(history, '10:100')
    assert.equal(p10.length, 2)
    assert.equal(p10[0].at, t0 + 60_000)
    assert.equal(p10[1].at, tLater)
    assert.deepEqual(plain(liveHistory.getProcessLiveSamples(history, '20:200')), [])
    assert.equal(history.byProcess.has('20:200'), false)
})

test('recordLiveSamples respects maxSamples cap and replaces duplicate/out-of-order timestamps', () => {
    const history = liveHistory.createLiveHistory(300_000, 3)
    const t0 = 10_000

    liveHistory.recordLiveSamples(history, [makeProcess(1, '1', 10, 100)], t0)
    liveHistory.recordLiveSamples(history, [makeProcess(1, '1', 99, 999)], t0)
    assert.equal(liveHistory.getProcessLiveSamples(history, '1:1').length, 1)
    assert.equal(liveHistory.getProcessLiveSamples(history, '1:1')[0].cpu, 99)

    liveHistory.recordLiveSamples(history, [makeProcess(1, '1', 20, 200)], t0 + 1000)
    liveHistory.recordLiveSamples(history, [makeProcess(1, '1', 30, 300)], t0 + 2000)
    liveHistory.recordLiveSamples(history, [makeProcess(1, '1', 40, 400)], t0 + 3000)

    const samples = liveHistory.getProcessLiveSamples(history, '1:1')
    assert.deepEqual(plain(samples.map((s) => s.cpu)), [20, 30, 40])

    liveHistory.clearLiveHistory(history)
    assert.equal(history.byProcess.size, 0)
})

test('buildSparklineGeometry and formatHistorySpan generate valid SVG paths and labels', () => {
    const empty = liveHistory.buildSparklineGeometry([])
    assert.equal(empty.cpuPath, '')
    assert.equal(empty.memPath, '')
    assert.equal(empty.spanMs, 0)

    const geo = liveHistory.buildSparklineGeometry(
        [
            { at: 1000, cpu: 10, memory: 100 },
            { at: 6000, cpu: 50, memory: 300 },
            { at: 11000, cpu: 25, memory: 200 },
        ],
        200,
        40,
    )
    assert.ok(geo.cpuPath.startsWith('M '))
    assert.ok(geo.cpuAreaPath.endsWith(' Z'))
    assert.ok(geo.memPath.startsWith('M '))
    assert.ok(geo.memAreaPath.endsWith(' Z'))
    assert.equal(geo.cpuMax, 50)
    assert.equal(geo.memMax, 300)
    assert.equal(geo.latestCpu, 25)
    assert.equal(geo.latestMem, 200)
    assert.equal(geo.spanMs, 10_000)

    assert.equal(liveHistory.formatHistorySpan(15_000), '15s')
    assert.equal(liveHistory.formatHistorySpan(60_000), '1m')
    assert.equal(liveHistory.formatHistorySpan(135_000), '2m 15s')
})
