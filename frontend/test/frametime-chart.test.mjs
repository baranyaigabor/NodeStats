import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTs, plain } from './support/load-ts.mjs'

const markers = loadTs(new URL('../src/components/monitor/chart-markers.ts', import.meta.url), {})
const chart = loadTs(new URL('../src/components/desktop/frame-chart-data.ts', import.meta.url), {
    '../monitor/chart-markers': markers,
})

const base = Date.parse('2026-12-14T12:00:00.000Z')
const at = (seconds) => new Date(base + seconds * 1000).toISOString()
const point = (seconds, value) => ({ t: base + seconds * 1000, value })
const source = { key: 'throttle.thermal', label: 'Thermal throttling', color: '#ed9b94' }
const bounds = (end, gapMs = 1800) => ({ gapMs, end: base + end * 1000, minSpanMs: 1000 })
const spans = (intervals) => plain(intervals.map(({ from, to }) => [(from - base) / 1000, (to - base) / 1000]))

test('throttling intervals follow the readings from the first active sample to the first zero', () => {
    const points = [0, 1, 2, 3, 4, 5, 6, 7].map((second) => point(second, [0, 0, 1, 1, 2, 0, 0, 1][second]))
    assert.deepEqual(spans(markers.activeIntervals(points, source, bounds(7))), [
        [2, 5],
        [7, 8],
    ])
})

test('an interval that is still active reaches the live edge only while the data is fresh', () => {
    const points = [point(0, 0), point(1, 1), point(2, 1)]
    assert.deepEqual(spans(markers.activeIntervals(points, source, bounds(3))), [[1, 3]])
    assert.deepEqual(spans(markers.activeIntervals(points, source, bounds(60))), [[1, 2]])
    assert.deepEqual(spans(markers.activeIntervals(points, source, bounds(2))), [[1, 2]])
})

test('a gap in the data closes the interval at the last active reading', () => {
    const points = [point(0, 1), point(1, 1), point(30, 1), point(31, 0)]
    assert.deepEqual(spans(markers.activeIntervals(points, source, bounds(31))), [
        [0, 1],
        [30, 31],
    ])
})

test('missing and invalid readings never create an interval', () => {
    const points = [
        { t: base, value: null },
        { t: base + 1000, value: undefined },
        { t: Number.NaN, value: 1 },
        { t: base + 2000, value: Number.NaN },
    ]
    assert.deepEqual(plain(markers.activeIntervals(points, source, bounds(3))), [])
    assert.deepEqual(plain(markers.activeIntervals([], source, bounds(3))), [])
})

test('a single active sample stays visible at the minimum width and carries its source', () => {
    const [interval] = plain(markers.activeIntervals([point(5, 1), point(6, 0)], source, bounds(6)))
    assert.deepEqual(interval, { ...source, from: base + 5000, to: base + 6000 })
    const [short] = markers.activeIntervals([point(5, 1), point(5.2, 0)], source, bounds(6))
    assert.equal(short.to - short.from, 1000)
})

test('throttling markers cover the thermal and power readings', () => {
    assert.deepEqual(plain(markers.throttleMarkers.map(({ key }) => key)), ['throttle.thermal', 'throttle.power'])
})

test('history and live points merge into one ordered series without duplicates', () => {
    const history = [
        { at: at(0), value: 0 },
        { at: at(1), value: 1 },
        { at: 'invalid', value: 1 },
    ]
    const live = [
        { t: base + 1000, values: { 'throttle.thermal': 9 } },
        { t: base + 2000, values: { 'throttle.thermal': 1 } },
        { t: base + 3000, values: {} },
        { t: base + 4000, values: { 'throttle.thermal': 0 } },
    ]
    assert.deepEqual(plain(markers.mergeMarkerPoints(history, live, 'throttle.thermal', base)), [
        { t: base, value: 0 },
        { t: base + 1000, value: 1 },
        { t: base + 2000, value: 1 },
        { t: base + 4000, value: 0 },
    ])
    assert.deepEqual(plain(markers.mergeMarkerPoints(history, live, 'throttle.thermal', base + 1500)), [
        { t: base + 2000, value: 1 },
        { t: base + 4000, value: 0 },
    ])
    assert.deepEqual(plain(markers.mergeMarkerPoints(undefined, [], 'throttle.thermal', base)), [])
})

test('frame rows exist only where a measured frame trace has a value', () => {
    const series = {
        'frame.time.avg': [
            { at: at(0), value: 16 },
            { at: at(1), value: 17 },
        ],
        'frame.fps.low1': [{ at: at(1), value: 48 }],
        'throttle.thermal': [{ at: at(0), value: 1 }],
        'frame.time.p99': [],
    }
    assert.deepEqual(plain(chart.frameChartRows(series, [], base, 5000)), [
        { t: base, 'frame.time.avg': 16 },
        { t: base + 1000, 'frame.time.avg': 17, 'frame.fps.low1': 48 },
    ])
    assert.deepEqual(
        plain(chart.frameChartRows({ 'throttle.thermal': series['throttle.thermal'] }, [], base, 5000)),
        [],
    )
    assert.deepEqual(plain(chart.frameChartRows({}, [], base, 5000)), [], 'no distribution means no curve')
})

test('live points extend the rows after history and long gaps break the lines', () => {
    const series = { 'frame.time.avg': [{ at: at(0), value: 16 }] }
    const live = [
        { t: base, values: { 'frame.time.avg': 99 } },
        { t: base + 1000, values: { 'frame.time.avg': 17, 'frame.fps.low01': 30 } },
        { t: base + 60_000, values: { 'frame.time.avg': 18 } },
        { t: base + 61_000, values: { 'throttle.thermal': 1 } },
    ]
    const rows = plain(chart.frameChartRows(series, live, base, 1800))
    assert.deepEqual(rows, [
        { t: base, 'frame.time.avg': 16 },
        { t: base + 1000, 'frame.time.avg': 17, 'frame.fps.low01': 30 },
        { t: base + 30_500 },
        { t: base + 60_000, 'frame.time.avg': 18 },
    ])
})

test('chart keys cover every trace and throttling reading, and values are formatted with units', () => {
    assert.deepEqual(plain(chart.frameChartKeys), [
        'frame.time.avg',
        'frame.time.p99',
        'frame.fps.low1',
        'frame.fps.low01',
        'throttle.thermal',
        'throttle.power',
    ])
    assert.equal(chart.formatFrameValue('time', 16.666), '16.7 ms')
    assert.equal(chart.formatFrameValue('fps', 47.6), '48 FPS')
    assert.equal(chart.formatFrameValue('fps', undefined), '—')
    assert.equal(chart.formatFrameValue('time', Number.NaN), '—')
})

test('an empty frame time chart explains which setting is missing, in the order a person can fix them', () => {
    const hint = (overrides) =>
        chart.frameCaptureHint({
            platform: 'win32',
            overlay: { running: true, supported: true },
            metrics: ['cpu', 'low1'],
            ...overrides,
        })
    assert.equal(hint({ overlay: { running: false, supported: true } }), 'Enable the HUD to record frame times.')
    assert.equal(
        hint({ overlay: { running: true, supported: true }, metrics: ['cpu', 'gpu'] }),
        'Add FPS or Frame time to the HUD to record frame times.',
    )
    assert.equal(hint({}), 'Waiting for frames from the foreground application.')
    for (const metric of ['fps', 'frametime', 'low1', 'low01']) assert.equal(hint({ metrics: [metric] }) !== null, true)
    assert.match(hint({ overlay: { running: false, supported: false } }), /not available in this build/)
})

test('the frame capture hint stays silent where nothing can be done or the state is unknown', () => {
    const base = { overlay: { running: false, supported: true }, metrics: [] }
    assert.equal(chart.frameCaptureHint({ ...base, platform: 'darwin' }), null)
    assert.equal(chart.frameCaptureHint({ ...base, platform: undefined }), null)
    assert.equal(chart.frameCaptureHint({ ...base, platform: 'linux', overlay: undefined }), null)
})
