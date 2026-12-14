import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/heatmap/', import.meta.url)
const color = loadTsModule(new URL('heatmap-color.ts', dir))
const topology = loadTsModule(new URL('core-topology.ts', dir))
const plan = loadTsModule(new URL('heatmap-plan.ts', dir))
const model = loadTsModule(new URL('heatmap-model.ts', dir))
const view = loadTsModule(new URL('heatmap-view-model.ts', dir))
const history = loadTsModule(new URL('core-history.ts', dir))
const layout = loadTsModule(new URL('heatmap-layout.ts', dir))
const rangeKey = loadTsModule(new URL('range-key.ts', dir))

const START = Date.parse('2026-12-14T10:00:00.000Z')
const SECOND = 1000
const WINDOW = { start: START, end: START + 10 * SECOND }
const at = (seconds) => new Date(START + seconds * SECOND).toISOString()
const bucket = (seconds, value) => ({ at: at(seconds), value })
const key = (id) => `cpu.core.${id}`

const luminance = ([red, green, blue]) => 0.2126 * red + 0.7152 * green + 0.0722 * blue

test('color scale hits the stops, interpolates between them and clamps outside 0-100', () => {
    assert.deepEqual(color.heatRgb(0), color.HEAT_STOPS[0].rgb)
    assert.deepEqual(color.heatRgb(100), color.HEAT_STOPS.at(-1).rgb)
    assert.deepEqual(color.heatRgb(10), [55, 45, 47])
    assert.deepEqual(color.heatRgb(-30), color.heatRgb(0))
    assert.deepEqual(color.heatRgb(250), color.heatRgb(100))
    assert.equal(color.heatColor(60), 'rgb(208 98 45)')
})

test('color scale gives no color to missing or invalid data and keeps 0 percent distinct from no data', () => {
    for (const value of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.equal(color.heatRgb(value), null)
        assert.equal(color.heatColor(value), null)
    }
    assert.notEqual(color.heatColor(0), null)
    assert.notEqual(color.heatColor(0), color.NO_DATA_BACKGROUND)
})

test('color scale gets lighter with every step so it survives grayscale', () => {
    const lightness = Array.from({ length: 101 }, (_, value) => luminance(color.heatRgb(value)))
    lightness.slice(1).forEach((current, index) => assert.ok(current >= lightness[index], `step ${index + 1}`))
    assert.ok(lightness[100] - lightness[0] > 100)
})

test('legend gradient lists every stop in order', () => {
    const gradient = color.heatGradient()
    const positions = color.HEAT_STOPS.map((stop) => gradient.indexOf(`${color.cssColor(stop.rgb)} ${stop.at}%`))
    assert.ok(positions.every((position) => position >= 0))
    assert.deepEqual(
        positions,
        [...positions].sort((left, right) => left - right),
    )
})

test('core keys round trip and reject other metrics', () => {
    assert.equal(topology.coreIndex('cpu.core.12'), 12)
    assert.equal(topology.coreKey(12), 'cpu.core.12')
    for (const other of ['cpu.core.', 'cpu.core.1.freq', 'cpu.total', 'cpu.core.-1', 'xcpu.core.3']) {
        assert.equal(topology.coreIndex(other), null, other)
    }
    assert.equal(topology.coreNumber(0), 1)
})

test('cores stay in index order in one unlabeled group without a topology', () => {
    assert.deepEqual(topology.groupCores([3, 1, 2, 1, 0]), [{ id: 'all', label: null, cores: [0, 1, 2, 3] }])
    assert.deepEqual(topology.groupCores([2, 0], []), [{ id: 'all', label: null, cores: [0, 2] }])
    assert.deepEqual(topology.groupCores([1, 0], [{ id: 0 }, { id: 1 }]), [{ id: 'all', label: null, cores: [0, 1] }])
})

test('performance cores come before efficiency cores and each group keeps index order', () => {
    const info = [
        { id: 0, class: 'efficiency' },
        { id: 1, class: 'performance' },
        { id: 2, class: 'efficiency' },
        { id: 3, class: 'performance' },
    ]
    const groups = topology.groupCores([3, 2, 1, 0], info)
    assert.deepEqual(
        groups.map(({ label, cores }) => [label, cores]),
        [
            ['P-cores', [1, 3]],
            ['E-cores', [0, 2]],
        ],
    )
})

test('cores without a class follow the classified groups and unknown classes sort by name', () => {
    const info = [
        { id: 0, class: 'performance' },
        { id: 1, class: 'low-power' },
        { id: 2, class: 'ai' },
        { id: 9, class: 'efficiency' },
    ]
    const groups = topology.groupCores([0, 1, 2, 3], info)
    assert.deepEqual(
        groups.map(({ label, cores }) => [label, cores]),
        [
            ['P-cores', [0]],
            ['Ai cores', [2]],
            ['Low-power cores', [1]],
            ['Other cores', [3]],
        ],
    )
})

test('a uniform class collapses into one unlabeled group unless some cores are unclassified', () => {
    const uniform = [0, 1, 2].map((id) => ({ id, class: 'performance' }))
    assert.deepEqual(topology.groupCores([0, 1, 2], uniform), [{ id: 'all', label: null, cores: [0, 1, 2] }])
    assert.deepEqual(
        topology.groupCores([0, 1, 2, 3], uniform).map(({ label }) => label),
        ['P-cores', 'Other cores'],
    )
})

test('grouping handles hundreds of cores without reordering them', () => {
    const ids = Array.from({ length: 512 }, (_, id) => 511 - id)
    const [group] = topology.groupCores(ids)
    assert.equal(group.cores.length, 512)
    assert.deepEqual(group.cores.slice(0, 3), [0, 1, 2])
    const split = topology.groupCores(
        ids,
        ids.map((id) => ({ id, class: id < 256 ? 'performance' : 'efficiency' })),
    )
    assert.deepEqual(
        split.map(({ cores }) => cores.length),
        [256, 256],
    )
})

test('history asks for the whole contiguous range so an offlined core keeps its past', () => {
    assert.deepEqual(topology.historyCoreIds([0, 1, 3]), [0, 1, 2, 3])
    assert.deepEqual(topology.historyCoreIds([]), [])
    assert.deepEqual(topology.historyCoreIds([5000, 7]), [7, 5000])
})

test('a page is a whole number of requests and stays inside the cell budget', () => {
    assert.equal(plan.pageSizeFor(), 48)
    assert.ok(plan.pageSizeFor() * plan.SERVER_TARGET_POINTS <= plan.HEATMAP_MAX_CELLS)
    assert.equal(plan.pageSizeFor(10_000), 24)
    assert.equal(plan.pageSizeFor(100, 100_000), 984)
})

test('planning splits hundreds of cores into pages and request batches', () => {
    const ids = Array.from({ length: 130 }, (_, id) => 129 - id)
    const sizes = [0, 1, 2].map((page) => plan.planHeatmap(ids, page))
    assert.deepEqual(
        sizes.map(({ ids: pageIds }) => pageIds.length),
        [48, 48, 34],
    )
    assert.ok(sizes.every(({ pages }) => pages === 3))
    assert.deepEqual(
        sizes.map(({ batches }) => batches.map((batch) => batch.length)),
        [
            [24, 24],
            [24, 24],
            [24, 10],
        ],
    )
    assert.deepEqual(sizes[0].ids.slice(0, 3), [0, 1, 2])
    assert.ok(sizes.every(({ expectedCells }) => expectedCells <= plan.HEATMAP_MAX_CELLS))
    assert.equal(plan.planHeatmap(ids, 99).page, 2)
    assert.equal(plan.planHeatmap(ids, -4).page, 0)
})

test('planning an empty or small host still yields one page', () => {
    assert.deepEqual(
        {
            pages: plan.planHeatmap([]).pages,
            batches: plan.planHeatmap([]).batches,
            cells: plan.planHeatmap([]).expectedCells,
        },
        { pages: 1, batches: [], cells: 0 },
    )
    assert.equal(plan.planHeatmap([0, 1, 1]).batches.length, 1)
    assert.deepEqual(
        plan.requestBatches(Array.from({ length: 50 }, (_, id) => id)).map((batch) => batch.length),
        [24, 24, 2],
    )
})

test('column count follows the server buckets and never exceeds the drawable width', () => {
    const hour = 3_600_000
    assert.equal(plan.columnCount(hour, 3, 5000), plan.MAX_COLUMNS)
    assert.equal(plan.columnCount(hour, 3, 600), 300)
    assert.equal(plan.columnCount(24 * hour, 3600, 5000), 24)
    assert.equal(plan.columnCount(hour, 3, 1), 1)
    assert.equal(plan.columnCount(0, 3, 600), 1)
})

test('every bucket lands in its column and the values are kept', () => {
    const series = { [key(0)]: Array.from({ length: 10 }, (_, second) => bucket(second, second * 10)) }
    const heatmap = model.buildHeatmap({ ids: [0], series, window: WINDOW, columns: 10, resolutionSeconds: 1 })
    assert.deepEqual(heatmap.rows[0].cells, [0, 10, 20, 30, 40, 50, 60, 70, 80, 90])
    assert.equal(heatmap.rows[0].firstColumn, 0)
    assert.equal(heatmap.rows[0].lastColumn, 9)
    assert.equal(model.rowCoverage(heatmap.rows[0]), 'complete')
})

test('buckets that share a column are averaged', () => {
    const series = { [key(0)]: [bucket(0, 10), bucket(1, 30), bucket(2, 50), bucket(3, 70)] }
    const heatmap = model.buildHeatmap({ ids: [0], series, window: WINDOW, columns: 5, resolutionSeconds: 1 })
    assert.deepEqual(heatmap.rows[0].cells.slice(0, 3), [20, 60, null])
})

test('a coarse bucket fills every column it covers instead of leaving holes', () => {
    const series = { [key(0)]: [bucket(0, 40), bucket(5, 80)] }
    const heatmap = model.buildHeatmap({ ids: [0], series, window: WINDOW, columns: 10, resolutionSeconds: 5 })
    assert.deepEqual(heatmap.rows[0].cells, [40, 40, 40, 40, 40, 80, 80, 80, 80, 80])
})

test('missing buckets stay null and zero stays zero', () => {
    const series = { [key(0)]: [bucket(0, 0), bucket(1, 0), bucket(5, 55), bucket(6, 0)] }
    const [row] = model.buildHeatmap({ ids: [0], series, window: WINDOW, columns: 10, resolutionSeconds: 1 }).rows
    assert.deepEqual(row.cells, [0, 0, null, null, null, 55, 0, null, null, null])
    assert.equal(row.firstColumn, 0)
    assert.equal(row.lastColumn, 6)
    assert.equal(model.rowCoverage(row), 'partial')
})

test('a core without any data is empty and never zero', () => {
    const heatmap = model.buildHeatmap({ ids: [4], series: {}, window: WINDOW, columns: 4, resolutionSeconds: 1 })
    assert.deepEqual(heatmap.rows[0].cells, [null, null, null, null])
    assert.equal(heatmap.rows[0].firstColumn, null)
    assert.equal(model.rowCoverage(heatmap.rows[0]), 'empty')
})

test('buckets outside the window and invalid values are ignored', () => {
    const series = {
        [key(0)]: [
            bucket(-5, 90),
            bucket(2, Number.NaN),
            bucket(3, 25),
            { at: 'not a date', value: 70 },
            bucket(12, 99),
        ],
    }
    const [row] = model.buildHeatmap({ ids: [0], series, window: WINDOW, columns: 10, resolutionSeconds: 1 }).rows
    assert.deepEqual(row.cells, [null, null, null, 25, null, null, null, null, null, null])
})

test('a degenerate window and a zero column request do not throw', () => {
    const series = { [key(0)]: [bucket(0, 10)] }
    const empty = model.buildHeatmap({
        ids: [0],
        series,
        window: { start: START, end: START },
        columns: 0,
        resolutionSeconds: 1,
    })
    assert.equal(empty.columns, 1)
    assert.equal(empty.rows[0].cells.length, 1)
})

test('cells and pointer positions map to each other', () => {
    const series = { [key(0)]: [bucket(2, 45)], [key(1)]: [bucket(2, 15)] }
    const heatmap = model.buildHeatmap({ ids: [0, 1], series, window: WINDOW, columns: 10, resolutionSeconds: 1 })
    const cell = model.cellAt(heatmap, 1, 2)
    assert.deepEqual(cell, { id: 1, column: 2, from: START + 2 * SECOND, to: START + 3 * SECOND, value: 15 })
    assert.equal(model.cellAt(heatmap, 2, 0), null)
    assert.equal(model.cellAt(heatmap, 0, 10), null)
    const layout = { left: 40, width: 200, rowHeight: 10, rows: 2, columns: 10 }
    assert.deepEqual(model.cellFromPoint(40, 0, layout), { row: 0, column: 0 })
    assert.deepEqual(model.cellFromPoint(79, 19, layout), { row: 1, column: 1 })
    assert.deepEqual(model.cellFromPoint(239, 5, layout), { row: 0, column: 9 })
    for (const [x, y] of [
        [39, 5],
        [240, 5],
        [100, 20],
        [100, -1],
    ]) {
        assert.equal(model.cellFromPoint(x, y, layout), null, `${x},${y}`)
    }
})

const historyOf = (series, overrides = {}) => ({
    window: WINDOW,
    resolutionSeconds: 1,
    series,
    failedIds: [],
    ...overrides,
})
const fullSeries = (value) => Array.from({ length: 10 }, (_, second) => bucket(second, value))

test('a hotplugged core keeps its past, a joined core shows its start and a never seen index is dropped', () => {
    const series = {
        [key(0)]: fullSeries(30),
        [key(1)]: fullSeries(40).slice(0, 5),
        [key(2)]: fullSeries(50).slice(4),
        [key(3)]: [],
    }
    const groups = view.buildHeatmapGroups({ history: historyOf(series), liveIds: [0, 2], plotWidth: 100 })
    assert.equal(groups.length, 1)
    const rows = groups[0].heatmap.rows
    assert.deepEqual(
        rows.map((row) => row.id),
        [0, 1, 2],
    )
    assert.equal(view.describeCore(rows[0], true, false), null)
    assert.equal(view.describeCore(rows[1], false, false), 'offline')
    assert.equal(view.describeCore(rows[2], true, false), 'joined')
    assert.equal(rows[1].cells[5], null)
})

test('a live core without history reads as no data and a failed request reads as unavailable', () => {
    const groups = view.buildHeatmapGroups({
        history: historyOf({ [key(0)]: fullSeries(10) }, { failedIds: [2] }),
        liveIds: [0, 1],
        plotWidth: 100,
    })
    const rows = groups[0].heatmap.rows
    assert.deepEqual(
        rows.map((row) => row.id),
        [0, 1, 2],
    )
    assert.equal(view.describeCore(rows[1], true, false), 'no-data')
    assert.equal(view.describeCore(rows[2], false, true), 'unavailable')
    assert.ok(rows[1].cells.every((cell) => cell === null))
})

test('heatmap groups follow the topology and fall back to one group', () => {
    const series = Object.fromEntries([0, 1, 2, 3].map((id) => [key(id), fullSeries(id * 20)]))
    const input = { history: historyOf(series), liveIds: [0, 1, 2, 3], plotWidth: 100 }
    const flat = view.buildHeatmapGroups(input)
    assert.deepEqual(
        flat.map(({ group }) => group.label),
        [null],
    )
    const info = [0, 1, 2, 3].map((id) => ({ id, class: id % 2 === 0 ? 'efficiency' : 'performance' }))
    const grouped = view.buildHeatmapGroups({ ...input, topology: info })
    assert.deepEqual(
        grouped.map(({ group, heatmap }) => [group.label, heatmap.rows.map((row) => row.id)]),
        [
            ['P-cores', [1, 3]],
            ['E-cores', [0, 2]],
        ],
    )
})

test('a uniform load keeps one color per row and the fixed scale', () => {
    const series = { [key(0)]: fullSeries(100), [key(1)]: fullSeries(0) }
    const [{ heatmap }] = view.buildHeatmapGroups({ history: historyOf(series), liveIds: [0, 1], plotWidth: 100 })
    assert.deepEqual(new Set(heatmap.rows[0].cells), new Set([100]))
    assert.deepEqual(new Set(heatmap.rows[1].cells), new Set([0]))
    assert.notDeepEqual(color.heatRgb(100), color.heatRgb(0))
})

test('hundreds of cores produce one row each without losing order', () => {
    const ids = Array.from({ length: 300 }, (_, id) => id)
    const series = Object.fromEntries(ids.map((id) => [key(id), [bucket(0, id % 100)]]))
    const [{ heatmap }] = view.buildHeatmapGroups({ history: historyOf(series), liveIds: ids, plotWidth: 100 })
    assert.equal(heatmap.rows.length, 300)
    assert.equal(heatmap.rows[299].id, 299)
})

test('live groups keep a missing reading as no data and ignore other metrics', () => {
    const readings = [
        { key: key(1), value: 70 },
        { key: key(0), value: null },
        { key: 'cpu.total', value: 12 },
    ]
    const [group] = view.buildLiveGroups(readings)
    assert.deepEqual(group.tiles, [
        { id: 0, value: null },
        { id: 1, value: 70 },
    ])
    const info = [
        { id: 0, class: 'efficiency' },
        { id: 1, class: 'performance' },
    ]
    assert.deepEqual(
        view
            .buildLiveGroups(readings, info)
            .map(({ group: { label }, tiles }) => [label, tiles.map((tile) => tile.id)]),
        [
            ['P-cores', [1]],
            ['E-cores', [0]],
        ],
    )
})

const reply = (ids, overrides = {}) => ({
    from: at(0),
    to: at(10),
    resolutionSeconds: 1,
    tier: 'raw',
    series: Object.fromEntries(ids.map((id) => [key(id), [bucket(0, id)]])),
    ...overrides,
})

test('loading runs the batches in a bounded pool and merges the series', async () => {
    const ids = Array.from({ length: 60 }, (_, id) => id)
    const pageOne = plan.planHeatmap(ids, 0)
    let running = 0
    let peak = 0
    const calls = []
    const io = {
        async batch(keys) {
            calls.push(keys.length)
            running += 1
            peak = Math.max(peak, running)
            await new Promise((resolve) => setTimeout(resolve, 5))
            running -= 1
            return reply(keys.map(topology.coreIndex))
        },
    }
    const loaded = await history.loadCoreHistory(pageOne, io, new AbortController().signal, 1)
    assert.equal(peak, 1)
    assert.deepEqual(calls, [24, 24])
    assert.equal(Object.keys(loaded.series).length, 48)
    assert.deepEqual(loaded.failedIds, [])
    assert.deepEqual(loaded.window, WINDOW)
    assert.equal(loaded.resolutionSeconds, 1)
    peak = 0
    await history.loadCoreHistory(plan.planHeatmap(ids, 0), io, new AbortController().signal, 2)
    assert.equal(peak, 2)
})

test('a failed batch is reported as unavailable cores and the other batch still shows', async () => {
    const pageOne = plan.planHeatmap(
        Array.from({ length: 48 }, (_, id) => id),
        0,
    )
    const io = {
        async batch(keys) {
            if (keys.includes(key(0))) throw new Error('boom')
            return reply(keys.map(topology.coreIndex), { resolutionSeconds: 5 })
        },
    }
    const loaded = await history.loadCoreHistory(pageOne, io, new AbortController().signal)
    assert.deepEqual(
        loaded.failedIds,
        Array.from({ length: 24 }, (_, id) => id),
    )
    assert.equal(Object.keys(loaded.series).length, 24)
    assert.equal(loaded.resolutionSeconds, 5)
})

test('loading fails when every batch fails and propagates cancellation', async () => {
    const pageOne = plan.planHeatmap([0, 1, 2], 0)
    const failing = {
        async batch() {
            throw new Error('offline')
        },
    }
    await assert.rejects(history.loadCoreHistory(pageOne, failing, new AbortController().signal), /offline/)
    const controller = new AbortController()
    const aborting = {
        async batch() {
            controller.abort()
            throw new Error('aborted')
        },
    }
    await assert.rejects(history.loadCoreHistory(pageOne, aborting, controller.signal), /aborted/)
})

test('labels stay readable on the whole scale', () => {
    assert.equal(color.heatTextColor(0), '#f5f5f6')
    assert.equal(color.heatTextColor(100), '#17181c')
    assert.equal(color.heatTextColor(null), '#f5f5f6')
})

test('core ids survive the dependency key round trip', () => {
    assert.equal(topology.joinCoreIds([3, 1, 3, 2]), '1,2,3')
    assert.deepEqual(topology.parseCoreIds('1,2,3'), [1, 2, 3])
    assert.deepEqual(topology.parseCoreIds(''), [])
})

test('every core note has words except none', () => {
    assert.equal(view.noteText(null), null)
    for (const note of ['offline', 'joined', 'no-data', 'unavailable']) {
        assert.ok(view.noteText(note).length > 0, note)
    }
})

test('rows shrink with the core count and labels thin out', () => {
    assert.equal(layout.rowHeightFor(8), layout.MAX_ROW_HEIGHT)
    assert.equal(layout.rowHeightFor(48), 10)
    assert.equal(layout.rowHeightFor(2000), layout.MIN_ROW_HEIGHT)
    assert.equal(layout.labelStride(14), 1)
    assert.equal(layout.labelStride(3), 3)
    assert.equal(layout.rowGapFor(10), 1)
    assert.equal(layout.rowGapFor(4), 0)
    assert.equal(layout.plotWidthFor(10), 1)
})

test('drawn column edges and pointer positions agree for every pixel', () => {
    for (const [columns, width] of [
        [7, 100],
        [480, 333],
        [1, 50],
        [24, 24],
    ]) {
        const geometry = layout.layoutFor(3, columns, width + layout.LABEL_WIDTH + layout.RIGHT_PADDING)
        assert.equal(geometry.width, width)
        const covered = []
        for (let column = 0; column < columns; column += 1) {
            const span = layout.columnSpan(column, geometry)
            assert.ok(span.width >= 0)
            for (let x = span.x; x < span.x + span.width; x += 1) {
                assert.deepEqual(model.cellFromPoint(x, 1, geometry), { row: 0, column }, `${columns}:${x}`)
                covered.push(x)
            }
        }
        assert.equal(covered.length, width)
    }
    const geometry = layout.layoutFor(5, 4, 200)
    assert.equal(layout.canvasHeight(geometry), 5 * geometry.rowHeight)
})

test('equal ranges give equal keys and decode back to the same range', () => {
    const absolute = { from: '2026-12-14T10:00:00.000Z', to: 'now' }
    assert.equal(rangeKey.encodeRange({ ...absolute }), rangeKey.encodeRange({ ...absolute }))
    assert.deepEqual(rangeKey.decodeRange(rangeKey.encodeRange(absolute)), absolute)
    assert.equal(rangeKey.decodeRange(rangeKey.encodeRange('15m')), '15m')
    assert.notEqual(rangeKey.encodeRange('15m'), rangeKey.encodeRange('1h'))
})
