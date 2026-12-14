import test from 'node:test'
import assert from 'node:assert/strict'
import { COMPARE_MAX_TARGETS } from '@fullstack-starter/shared'
import { loadTsModule } from './ts-graph.mjs'
import {
    BOUNDS,
    inventory,
    NODE_A,
    NODE_B,
    NODE_FOREIGN,
    NOW,
    nodeTarget,
    point,
    series,
    WINDOW,
    WORKLOAD_A,
    workloadTarget,
} from './compare-fixtures.mjs'

const dir = new URL('../src/components/monitor/compare/', import.meta.url)
const link = loadTsModule(new URL('compare-link.ts', dir))
const channels = loadTsModule(new URL('compare-channels.ts', dir))
const selection = loadTsModule(new URL('compare-selection.ts', dir))
const traces = loadTsModule(new URL('compare-series.ts', dir))
const chart = loadTsModule(new URL('compare-chart-model.ts', dir))

const state = (overrides = {}) => ({
    account: 'user-alice',
    targets: [{ nodeId: NODE_A }, { nodeId: NODE_A, workloadId: WORKLOAD_A }, { nodeId: NODE_B }],
    window: WINDOW,
    channel: 'memory',
    ...overrides,
})

test('deep link round trips selection, fixed window, channel and account', () => {
    const query = link.encodeCompareQuery(state())
    const decoded = link.decodeCompareQuery(query, NOW)
    assert.equal(decoded.ok, true)
    assert.equal(decoded.fresh, false)
    assert.deepEqual(decoded.state, state())
    assert.equal(link.encodeCompareQuery(decoded.state), query)
    assert.match(link.compareHref(state()), /^\/compare\?t=/)
})

test('deep link keeps the window fixed instead of resolving it against the current time', () => {
    const later = NOW + 86_400_000 * 3
    const decoded = link.decodeCompareQuery(link.encodeCompareQuery(state()), later)
    assert.deepEqual(decoded.state.window, WINDOW)
})

test('a link without comparison parameters opens a fresh default comparison', () => {
    const decoded = link.decodeCompareQuery('', NOW)
    assert.equal(decoded.ok, true)
    assert.equal(decoded.fresh, true)
    assert.deepEqual(decoded.state.targets, [])
    assert.equal(decoded.state.channel, 'cpu')
    assert.equal(Date.parse(decoded.state.window.to), NOW)
    assert.equal(
        Date.parse(decoded.state.window.to) - Date.parse(decoded.state.window.from),
        link.COMPARE_DEFAULT_WINDOW_MS,
    )
})

test('malformed links are reported instead of opening another comparison', () => {
    const params = (patch) => {
        const base = new URLSearchParams(link.encodeCompareQuery(state()))
        for (const [key, value] of Object.entries(patch)) {
            if (value === null) base.delete(key)
            else base.set(key, value)
        }
        return base
    }
    const reject = (patch) => assert.equal(link.decodeCompareQuery(params(patch), NOW).ok, false, JSON.stringify(patch))
    reject({ t: 'not-a-uuid' })
    reject({ t: `${NODE_A}~workload.docker.NOTHEX` })
    reject({ t: `${NODE_A},${NODE_A}` })
    reject({
        t: Array.from(
            { length: COMPARE_MAX_TARGETS + 1 },
            (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        ).join(','),
    })
    reject({ from: null })
    reject({ from: 'yesterday' })
    reject({ from: WINDOW.to, to: WINDOW.from })
    reject({ from: new Date(NOW - 91 * 86_400_000).toISOString() })
    reject({ to: new Date(NOW + 3_600_000).toISOString() })
    reject({ ch: 'gpu' })
    reject({ u: 'bad account!' })
    assert.equal(link.decodeCompareQuery('t=' + 'a'.repeat(link.COMPARE_MAX_QUERY_LENGTH), NOW).ok, false)
})

test('an entry link that names items but no window gets the default window and is marked fresh', () => {
    const decoded = link.decodeCompareQuery(`t=${NODE_A}`, NOW)
    assert.equal(decoded.ok, true)
    assert.equal(decoded.fresh, true)
    assert.deepEqual(decoded.state.targets, [{ nodeId: NODE_A }])
    assert.equal(Date.parse(decoded.state.window.to), NOW)
    assert.equal(link.decodeCompareQuery(`t=${NODE_A}&from=${WINDOW.from}`, NOW).ok, false)
})

test('a link may name no targets but still fixes the window', () => {
    const decoded = link.decodeCompareQuery(link.encodeCompareQuery(state({ targets: [] })), NOW)
    assert.equal(decoded.ok, true)
    assert.deepEqual(decoded.state.targets, [])
})

test('channel keys differ for nodes and workloads and stay unique', () => {
    assert.deepEqual(channels.channelKeys(['cpu', 'memory']), ['cpu.usage', 'memory.usage', 'memory.used'])
    assert.deepEqual(channels.channelKeys(['cpu', 'memory', 'network'], WORKLOAD_A), [
        `${WORKLOAD_A}.cpu.used`,
        `${WORKLOAD_A}.memory.used`,
    ])
    assert.equal(channels.isCompareChannelId('cpu'), true)
    assert.equal(channels.isCompareChannelId('disk'), false)
})

test('selection toggles, enforces the limit and keeps foreign items out of the resolved set', () => {
    const added = selection.toggleTarget([], { nodeId: NODE_A })
    assert.deepEqual(added, { targets: [{ nodeId: NODE_A }], full: false })
    assert.deepEqual(selection.toggleTarget(added.targets, { nodeId: NODE_A }).targets, [])
    const full = Array.from({ length: COMPARE_MAX_TARGETS }, (_, index) => ({
        nodeId: `00000000-0000-4000-8000-${String(index + 100).padStart(12, '0')}`,
    }))
    assert.equal(selection.toggleTarget(full, { nodeId: NODE_A }).full, true)
    assert.equal(selection.toggleTarget(full, { nodeId: NODE_A }).targets.length, COMPARE_MAX_TARGETS)

    const { resolved, unavailable } = selection.resolveTargets(
        [
            { nodeId: NODE_A },
            { nodeId: NODE_FOREIGN },
            { nodeId: NODE_A, workloadId: WORKLOAD_A },
            { nodeId: NODE_B, workloadId: WORKLOAD_A },
        ],
        inventory,
    )
    assert.deepEqual(
        resolved.map(({ id, kind, name }) => [id, kind, name]),
        [
            [NODE_A, 'node', 'web-1'],
            [`${NODE_A}~${WORKLOAD_A}`, 'workload', 'shop / nginx'],
        ],
    )
    assert.deepEqual(unavailable, [{ nodeId: NODE_FOREIGN }, { nodeId: NODE_B, workloadId: WORKLOAD_A }])
})

const traceOf = (target, key, unit, points, extra = {}) =>
    traces.buildTrace({
        target,
        key,
        label: key,
        unit,
        window: BOUNDS,
        series: series({ [key]: points }, extra),
    })

test('server gaps split a trace and no line crosses them', () => {
    const points = [point(0, 10), point(60_000, 12), point(120_000, 11), point(1_200_000, 40), point(1_260_000, 41)]
    const gap = {
        from: new Date(BOUNDS.start + 180_000).toISOString(),
        to: new Date(BOUNDS.start + 1_200_000).toISOString(),
    }
    const trace = traceOf(nodeTarget(), 'cpu.usage', '%', points, { gaps: { 'cpu.usage': [gap] } })
    assert.equal(trace.gapOrigin, 'server')
    assert.equal(trace.gaps.length, 1)
    const segments = traces.traceSegments(trace)
    assert.deepEqual(
        segments.map((segment) => segment.length),
        [3, 2],
    )
    const x = chart.linearScale([BOUNDS.start, BOUNDS.end], [0, 1000])
    const y = chart.linearScale([0, 100], [100, 0])
    assert.equal(chart.tracePath(trace, x, y).split('M').length - 1, 2)
})

test('gaps are detected on the client when the server reports none', () => {
    const points = [point(0, 5), point(60_000, 6), point(600_000, 7)]
    const trace = traceOf(nodeTarget(), 'cpu.usage', '%', points)
    assert.equal(trace.gapOrigin, 'detected')
    assert.deepEqual(
        trace.gaps.map(({ from, to }) => [from - BOUNDS.start, to - BOUNDS.start]),
        [
            [120_000, 600_000],
            [660_000, BOUNDS.end - BOUNDS.start],
        ],
    )
    assert.equal(traces.traceSegments(trace).length, 2)
})

test('a window without points is one gap and a trace with data at a different resolution keeps its own', () => {
    const empty = traceOf(nodeTarget(), 'cpu.usage', '%', [])
    assert.deepEqual(empty.gaps, [{ from: BOUNDS.start, to: BOUNDS.end }])
    assert.deepEqual(traces.summarizeTrace(empty), { latest: null, peak: null, low: null, points: 0, gaps: 1 })
    const coarse = traceOf(workloadTarget(), `${WORKLOAD_A}.cpu.used`, 'cores', [point(0, 0.2)], {
        resolutionSeconds: 600,
        tier: 'minute',
    })
    assert.equal(coarse.resolutionSeconds, 600)
    assert.equal(coarse.tier, 'minute')
})

test('a real zero stays a value and is distinct from missing data', () => {
    const zero = traceOf(nodeTarget(), 'cpu.usage', '%', [point(0, 0), point(60_000, 0)])
    assert.equal(traces.summarizeTrace(zero).latest, 0)
    assert.equal(traces.summarizeTrace(zero).peak, 0)
    assert.equal(chart.laneRuns(zero, BOUNDS).filter(({ kind }) => kind === 'gap').length, 1)
})

test('unit grouping merges identical units only and keeps unknown units apart', () => {
    const percent = traceOf(nodeTarget(), 'cpu.usage', '%', [point(0, 1)])
    const bytes = traceOf(nodeTarget(), 'memory.used', 'B', [point(0, 1e9)])
    const percentOther = traceOf(nodeTarget(NODE_B, 'nas'), 'memory.usage', '%', [point(0, 40)])
    const cores = traceOf(workloadTarget(), `${WORKLOAD_A}.cpu.used`, 'cores', [point(0, 0.5)])
    const unknown = traceOf(nodeTarget(NODE_B, 'nas'), 'mystery', null, [point(0, 3)])
    const groups = traces.groupTracesByUnit([unknown, percent, bytes, percentOther, cores])
    assert.deepEqual(
        groups.map(({ unit, traces: members }) => [unit, members.length]),
        [
            ['%', 2],
            ['B', 1],
            ['cores', 1],
            [null, 1],
        ],
    )
    assert.deepEqual(
        groups.map(({ title }) => title),
        ['Percent', 'Bytes', 'CPU cores', 'Unknown unit'],
    )
})

test('the percent axis keeps the full scale and other axes start at zero', () => {
    const percent = traceOf(nodeTarget(), 'cpu.usage', '%', [point(0, 5), point(60_000, 20)])
    assert.deepEqual(chart.valueAxis('%', [percent]), { min: 0, max: 100, ticks: [0, 25, 50, 75, 100] })
    const bytes = traceOf(nodeTarget(), 'memory.used', 'B', [point(0, 2e9), point(60_000, 8e9)])
    const axis = chart.valueAxis('B', [bytes])
    assert.equal(axis.min, 0)
    assert.ok(axis.max > 8e9)
    assert.ok(axis.ticks.every((tick) => tick >= 0 && tick <= axis.max))
    const negative = traceOf(nodeTarget(), 'temperature.cpu', '°C', [point(0, -10), point(60_000, 30)])
    assert.equal(chart.valueAxis('°C', [negative]).min, -10)
})

test('coverage lanes alternate data and gaps over the whole window', () => {
    const gap = {
        from: new Date(BOUNDS.start + 600_000).toISOString(),
        to: new Date(BOUNDS.start + 900_000).toISOString(),
    }
    const trace = traceOf(nodeTarget(), 'cpu.usage', '%', [point(0, 1), point(60_000, 2)], {
        gaps: { 'cpu.usage': [gap] },
    })
    assert.deepEqual(chart.laneRuns(trace, BOUNDS), [
        { from: BOUNDS.start, to: BOUNDS.start + 600_000, kind: 'data' },
        { from: BOUNDS.start + 600_000, to: BOUNDS.start + 900_000, kind: 'gap' },
        { from: BOUNDS.start + 900_000, to: BOUNDS.end, kind: 'data' },
    ])
})

test('the pointer finds a point only within one resolution step and never inside a gap', () => {
    const trace = traceOf(nodeTarget(), 'cpu.usage', '%', [point(0, 1), point(60_000, 2)])
    assert.equal(chart.pointNear(trace, BOUNDS.start + 55_000).value, 2)
    assert.equal(chart.pointNear(trace, BOUNDS.start + 1_800_000), null)
})

test('a single point renders as a dot instead of vanishing', () => {
    const trace = traceOf(nodeTarget(), 'cpu.usage', '%', [point(1_800_000, 30)])
    const x = chart.linearScale([BOUNDS.start, BOUNDS.end], [0, 1000])
    const y = chart.linearScale([0, 100], [100, 0])
    assert.match(chart.tracePath(trace, x, y), /^M500\.00 70\.00 h0$/)
})

test('a target keeps its color in every chart and its extra traces get a dash', () => {
    const traces = [
        { id: 'a|cpu', targetId: 'A' },
        { id: 'a|memory', targetId: 'A' },
        { id: 'b|cpu', targetId: 'B' },
    ]
    const looks = chart.traceAppearances(traces, ['A', 'B'])
    assert.equal(looks.get('a|cpu').color, chart.targetColor(0))
    assert.equal(looks.get('a|memory').color, chart.targetColor(0))
    assert.equal(looks.get('b|cpu').color, chart.targetColor(1))
    assert.deepEqual(
        traces.map(({ id }) => looks.get(id).dash),
        ['', '7 4', ''],
    )
    const reordered = chart.traceAppearances([traces[2]], ['B', 'A'])
    assert.equal(reordered.get('b|cpu').color, chart.targetColor(0))
    assert.equal(chart.targetColor(-3), chart.targetColor(0))
    assert.equal(chart.targetColor(chart.TARGET_COLORS.length), chart.targetColor(0))
})
