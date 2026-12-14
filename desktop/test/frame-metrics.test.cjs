/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { test } = require('node:test')
const {
    createFrameStatsStore,
    createLineReader,
    frameStatsMetrics,
    parseFrameStatsLine,
} = require('../src/frame-metrics.cjs')

const stats = (generation, extra = {}) =>
    JSON.stringify({
        type: 'frameStats',
        generation,
        at: 1,
        samples: 600,
        avgMs: 16.67,
        p50Ms: 16.6,
        p95Ms: 17.1,
        p99Ms: 21.4,
        avgFps: 60,
        low1Fps: 46.7,
        ...extra,
    })

test('a statistics line becomes flat frame metrics and omits lows the helper did not report', () => {
    const message = parseFrameStatsLine(stats(3))
    assert.equal(message.type, 'stats')
    assert.equal(message.generation, 3)
    assert.deepEqual(
        frameStatsMetrics(message.stats).map(({ key, unit, value }) => [key, unit, value]),
        [
            ['frame.time.avg', 'ms', 16.67],
            ['frame.time.p50', 'ms', 16.6],
            ['frame.time.p95', 'ms', 17.1],
            ['frame.time.p99', 'ms', 21.4],
            ['frame.fps.avg', 'FPS', 60],
            ['frame.fps.low1', 'FPS', 46.7],
            ['frame.samples', 'frames', 600],
        ],
    )
    const full = parseFrameStatsLine(stats(3, { low01Fps: 31.2 }))
    assert.ok(frameStatsMetrics(full.stats).some(({ key, value }) => key === 'frame.fps.low01' && value === 31.2))
    assert.ok(frameStatsMetrics(message.stats).every(({ group }) => group === 'system'))
})

test('malformed, out of range or oversized statistics lines are rejected', () => {
    const rejected = [
        '',
        'not json',
        '[]',
        JSON.stringify({ type: 'other', generation: 1 }),
        stats(-1),
        stats(1.5),
        stats(1, { samples: 0 }),
        stats(1, { samples: 99_999 }),
        stats(1, { p99Ms: 0 }),
        stats(1, { p99Ms: 6000 }),
        stats(1, { avgMs: 'fast' }),
        stats(1, { avgFps: null }),
        stats(1, { low1Fps: -3 }),
        stats(1, { low01Fps: 'x' }),
        stats(1, { padding: 'x'.repeat(4000) }),
    ]
    for (const line of rejected) assert.equal(parseFrameStatsLine(line), undefined, line.slice(0, 60))
    assert.deepEqual(parseFrameStatsLine(JSON.stringify({ type: 'frameStats', generation: 4, reset: true })), {
        type: 'reset',
        generation: 4,
    })
})

test('the store keeps the newest generation and expires statistics that stop arriving', () => {
    let time = 1000
    const store = createFrameStatsStore({ now: () => time })
    assert.deepEqual(store.metrics(), [])

    store.accept(stats(1))
    assert.equal(store.metrics().find(({ key }) => key === 'frame.time.p99').value, 21.4)
    time += 3900
    assert.ok(store.metrics().length > 0)
    time += 200
    assert.deepEqual(store.metrics(), [], 'figures older than the reporting cadence are not shown')

    store.accept(stats(2, { p99Ms: 33.3 }))
    assert.equal(store.metrics().find(({ key }) => key === 'frame.time.p99').value, 33.3)
    store.accept(stats(1, { p99Ms: 99 }))
    assert.equal(
        store.metrics().find(({ key }) => key === 'frame.time.p99').value,
        33.3,
        'a late line of an older target generation is ignored',
    )
})

test('a reset or a switch to another target never carries the previous distribution', () => {
    const store = createFrameStatsStore({ now: () => 5000 })
    store.accept(stats(1))
    store.accept(JSON.stringify({ type: 'frameStats', generation: 1, reset: true }))
    assert.deepEqual(store.metrics(), [])

    store.accept(stats(2))
    assert.ok(store.metrics().length > 0)
    store.accept(JSON.stringify({ type: 'frameStats', generation: 2, reset: true }))
    assert.deepEqual(store.metrics(), [])

    store.accept(stats(3))
    store.clear()
    assert.deepEqual(store.metrics(), [])
    store.accept(stats(0))
    assert.ok(store.metrics().length > 0, 'a restarted helper starts counting generations again')
})

test('the line reader joins chunks, skips oversized lines and recovers on the next line', () => {
    const lines = []
    const read = createLineReader((line) => lines.push(line), 20)
    read('{"a":')
    read('1}\n{"b":2}\n{"c"')
    read(':3}\n')
    assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}'])

    lines.length = 0
    read('x'.repeat(15))
    read('y'.repeat(15))
    read('z'.repeat(15) + '\nok\n')
    assert.deepEqual(lines, ['ok'])

    lines.length = 0
    read('y'.repeat(30) + '\nnext\n')
    assert.deepEqual(lines, ['next'])
})
