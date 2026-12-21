import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsModule } from './ts-graph.mjs'
import { linuxMemoryBreakdown, section, windowsMemoryBreakdown } from './support/host-fixtures.mjs'

const dir = new URL('../src/components/monitor/memory/', import.meta.url)
const replacements = { './memory.css': {}, './sections.css': {} }
const load = (name) => loadTsModule(new URL(name, dir), replacements)

const layout = load('treemap-layout.ts')
const model = load('memory-model.ts')
const tiles = load('memory-tiles.ts')
const chart = load('TreemapChart.tsx')
const swatches = load('treemap-swatches.tsx')
const panel = load('MemoryBreakdownPanel.tsx').default

const BOUNDS = { x: 0, y: 0, width: 640, height: 230 }
const areaOf = (tile) => tile.width * tile.height
const render = (element) => renderToStaticMarkup(element)

function overlap(a, b) {
    const epsilon = 1e-6
    return (
        a.x < b.x + b.width - epsilon &&
        b.x < a.x + a.width - epsilon &&
        a.y < b.y + b.height - epsilon &&
        b.y < a.y + a.height - epsilon
    )
}

test('the layout fills the bounds exactly and gives every item an area in proportion to its weight', () => {
    const items = [6, 6, 4, 3, 2, 2, 1].map((value, index) => ({ key: `k${index}`, value }))
    const result = layout.squarify(items, BOUNDS)
    assert.equal(result.length, items.length)
    const total = result.reduce((sum, tile) => sum + areaOf(tile), 0)
    assert.ok(Math.abs(total - BOUNDS.width * BOUNDS.height) < 1e-6)
    const weight = items.reduce((sum, { value }) => sum + value, 0)
    for (const tile of result) {
        assert.ok(Math.abs(areaOf(tile) - (tile.value / weight) * BOUNDS.width * BOUNDS.height) < 1e-6, tile.key)
        assert.ok(Math.abs(tile.share - tile.value / weight) < 1e-12)
    }
})

test('no two tiles overlap and every tile stays inside the bounds', () => {
    const items = Array.from({ length: 17 }, (_, index) => ({ key: `k${index}`, value: (index % 5) + 1 + index / 7 }))
    const result = layout.squarify(items, BOUNDS)
    for (const tile of result) {
        assert.ok(tile.x >= -1e-9 && tile.y >= -1e-9)
        assert.ok(tile.x + tile.width <= BOUNDS.width + 1e-6)
        assert.ok(tile.y + tile.height <= BOUNDS.height + 1e-6)
    }
    for (let i = 0; i < result.length; i += 1) {
        for (let j = i + 1; j < result.length; j += 1) assert.equal(overlap(result[i], result[j]), false)
    }
})

test('the largest item comes first and the input order does not matter', () => {
    const forward = layout.squarify(
        [
            { key: 'small', value: 1 },
            { key: 'big', value: 9 },
            { key: 'medium', value: 4 },
        ],
        BOUNDS,
    )
    assert.deepEqual(
        forward.map(({ key }) => key),
        ['big', 'medium', 'small'],
    )
    const reversed = layout.squarify(
        [
            { key: 'medium', value: 4 },
            { key: 'big', value: 9 },
            { key: 'small', value: 1 },
        ],
        BOUNDS,
    )
    assert.deepEqual(reversed, forward)
})

test('a single item takes the whole bounds', () => {
    const [only] = layout.squarify([{ key: 'all', value: 42 }], BOUNDS)
    assert.deepEqual(only, { ...BOUNDS, key: 'all', value: 42, share: 1 })
})

test('items without a positive finite weight get no tile and the others still fill the bounds', () => {
    const result = layout.squarify(
        [
            { key: 'zero', value: 0 },
            { key: 'negative', value: -4 },
            { key: 'nan', value: Number.NaN },
            { key: 'infinite', value: Number.POSITIVE_INFINITY },
            { key: 'a', value: 3 },
            { key: 'b', value: 1 },
        ],
        BOUNDS,
    )
    assert.deepEqual(result.map(({ key }) => key).sort(), ['a', 'b'])
    assert.ok(Math.abs(result.reduce((sum, tile) => sum + areaOf(tile), 0) - BOUNDS.width * BOUNDS.height) < 1e-6)
})

test('nothing to lay out, or no area to lay out in, gives no tiles', () => {
    assert.deepEqual(layout.squarify([], BOUNDS), [])
    assert.deepEqual(layout.squarify([{ key: 'a', value: 1 }], { x: 0, y: 0, width: 0, height: 100 }), [])
    assert.deepEqual(layout.squarify([{ key: 'a', value: 1 }], { x: 0, y: 0, width: 100, height: -1 }), [])
})

test('the layout keeps tiles reasonably square for evenly weighted items', () => {
    const items = Array.from({ length: 12 }, (_, index) => ({ key: `k${index}`, value: 1 }))
    const result = layout.squarify(items, { x: 0, y: 0, width: 600, height: 400 })
    for (const tile of result) {
        const ratio = Math.max(tile.width / tile.height, tile.height / tile.width)
        assert.ok(ratio < 2.5, `${tile.key} ${ratio}`)
    }
})

test('the layout respects the origin of the bounds', () => {
    const result = layout.squarify(
        [
            { key: 'a', value: 1 },
            { key: 'b', value: 1 },
        ],
        { x: 50, y: 20, width: 100, height: 40 },
    )
    for (const tile of result) {
        assert.ok(
            tile.x >= 50 && tile.y >= 20 && tile.x + tile.width <= 150 + 1e-9 && tile.y + tile.height <= 60 + 1e-9,
        )
    }
})

test('a tile shows as much text as fits and none when the text would spill over', () => {
    assert.equal(layout.tileLabelMode({ x: 0, y: 0, width: 200, height: 60 }, 'Used'), 'full')
    assert.equal(layout.tileLabelMode({ x: 0, y: 0, width: 200, height: 25 }, 'Used'), 'label')
    assert.equal(layout.tileLabelMode({ x: 0, y: 0, width: 200, height: 10 }, 'Used'), 'none')
    assert.equal(layout.tileLabelMode({ x: 0, y: 0, width: 20, height: 100 }, 'Compressed'), 'none')
})

test('the top level parts add up to the physical memory when the host reports a full partition', () => {
    const view = model.buildMemoryView(linuxMemoryBreakdown)
    assert.equal(view.balance, 'exact')
    assert.equal(view.differenceBytes, 0)
    assert.equal(
        view.parts.reduce((sum, { bytes }) => sum + bytes, 0),
        view.physicalBytes,
    )
    assert.deepEqual(view.incompleteReasons, [])
    assert.equal(
        view.parts.some(({ key }) => key === model.UNACCOUNTED_KEY),
        false,
    )
})

test('memory the parts do not account for becomes an unaccounted tile so the top level still adds up', () => {
    const view = model.buildMemoryView({ ...linuxMemoryBreakdown, parts: linuxMemoryBreakdown.parts.slice(0, 2) })
    assert.equal(view.balance, 'short')
    const unaccounted = view.parts.at(-1)
    assert.equal(unaccounted.key, model.UNACCOUNTED_KEY)
    assert.equal(unaccounted.bytes, view.differenceBytes)
    assert.equal(
        view.parts.reduce((sum, { bytes }) => sum + bytes, 0),
        view.physicalBytes,
    )
    assert.match(view.incompleteReasons.join(' '), /less than the physical memory/)
})

test('parts that exceed the physical memory are flagged and nothing is subtracted to hide it', () => {
    const view = model.buildMemoryView({
        ...linuxMemoryBreakdown,
        parts: [{ key: 'used', bytes: linuxMemoryBreakdown.physicalBytes + 10 }],
    })
    assert.equal(view.balance, 'over')
    assert.equal(view.differenceBytes, -10)
    assert.equal(view.parts.length, 1)
    assert.match(view.incompleteReasons.join(' '), /more than the physical memory/)
})

test('a part the platform cannot state is listed as missing and never as zero', () => {
    const view = model.buildMemoryView(windowsMemoryBreakdown)
    assert.deepEqual(
        view.missing.map(({ key }) => key),
        ['cache', 'free', 'kernel'],
    )
    assert.equal(
        view.parts.some(({ key }) => ['cache', 'free', 'kernel'].includes(key) && key !== 'unaccounted'),
        false,
    )
    assert.match(view.incompleteReasons.join(' '), /does not report: cache, free, kernel/)
})

test('a partial section keeps its complete top level and says only that the drill-down lists are bounded', () => {
    const complete = model.buildMemoryView(linuxMemoryBreakdown, false)
    const partial = model.buildMemoryView(linuxMemoryBreakdown, true)
    assert.equal(complete.partialNote, undefined)
    assert.match(partial.partialNote, /largest entries only/)
    assert.deepEqual(partial.incompleteReasons, [])
})

test('every platform words its parts with its own semantics', () => {
    const linux = model.buildMemoryView(linuxMemoryBreakdown)
    const mac = model.buildMemoryView({
        basis: 'macosVmStatistics',
        physicalBytes: 100,
        parts: [
            { key: 'used', bytes: 40 },
            { key: 'compressed', bytes: 10 },
            { key: 'cache', bytes: 20 },
            { key: 'free', bytes: 30 },
        ],
    })
    const windows = model.buildMemoryView(windowsMemoryBreakdown)
    assert.match(linux.basisLabel, /Linux/)
    assert.match(mac.basisLabel, /macOS/)
    assert.match(windows.basisLabel, /Windows/)
    const noteOf = (view, key) => view.parts.find((part) => part.key === key)?.note
    assert.match(noteOf(linux, 'cache'), /page cache/)
    assert.match(noteOf(mac, 'compressed'), /compressed form/)
    assert.match(noteOf(windows, 'used'), /Physical memory in use/)
})

test('on macOS the used part is named app memory and says which parts a larger total adds', () => {
    const mac = model.buildMemoryView({
        basis: 'macosVmStatistics',
        physicalBytes: 100,
        parts: [
            { key: 'used', bytes: 40 },
            { key: 'kernel', bytes: 10 },
            { key: 'compressed', bytes: 10 },
            { key: 'free', bytes: 40 },
        ],
    })
    const used = mac.parts.find(({ key }) => key === 'used')
    assert.equal(used.label, 'App memory')
    assert.match(used.note, /Kernel \(wired\) and Compressed/)
    assert.equal(model.partLabel('used', 'macosVmStatistics'), 'App memory')
    assert.equal(model.partLabel('used', 'linuxMeminfo'), 'Used')
    assert.equal(model.partLabel('kernel', 'macosVmStatistics'), 'Kernel')
    assert.match(tiles.topLevelTiles(mac.parts).find(({ key }) => key === 'used').description, /^App memory, /)
})

test('containers drill into an additive list and processes into a list that is not additive', () => {
    const view = model.buildMemoryView(linuxMemoryBreakdown)
    const containers = view.drillGroups.find(({ id }) => id === 'containers')
    const processes = view.drillGroups.find(({ id }) => id === 'processes')
    assert.equal(containers.additive, true)
    assert.equal(containers.listedBytes, 268435456 + 134217728)
    assert.equal(containers.items[0].label, '4be1c0ffee00')
    assert.equal(processes.additive, false)
    assert.equal(processes.listedBytes, undefined)
    assert.equal(processes.excludedCount, 3)
    assert.equal(
        view.parts.find(({ key }) => key === 'used').drillable,
        true,
        'the used part is the one that drills down',
    )
    assert.equal(view.parts.filter(({ drillable }) => drillable).length, 1)
})

test('a drill-down list the host did not send says what it takes to get it', () => {
    const view = model.buildMemoryView({ ...linuxMemoryBreakdown, containers: undefined, processes: undefined })
    assert.deepEqual(view.drillGroups, [])
    assert.equal(view.drillUnavailable.length, 2)
    assert.match(view.drillUnavailable[0], /workload management/)
    assert.match(view.drillUnavailable[1], /task management/)
    assert.equal(
        view.parts.some(({ drillable }) => drillable),
        false,
    )
})

test('an agent that states why a list is missing gets that reason worded', () => {
    const base = { ...linuxMemoryBreakdown, containers: undefined, processes: undefined }
    const denied = model.buildMemoryView({ ...base, containersStatus: 'denied', processesStatus: 'denied' })
    assert.match(denied.drillUnavailable[0], /workload management/)
    assert.match(denied.drillUnavailable[1], /task management/)
    const unsupported = model.buildMemoryView({
        ...base,
        basis: 'macosVmStatistics',
        containersStatus: 'unsupported',
        processesStatus: 'denied',
    })
    assert.match(unsupported.drillUnavailable[0], /Docker virtual machine/)
    assert.doesNotMatch(unsupported.drillUnavailable[0], /capability/)
    assert.match(unsupported.drillUnavailable[1], /task management/)
    const processesUnsupported = model.buildMemoryView({ ...base, processesStatus: 'unsupported' })
    assert.match(processesUnsupported.drillUnavailable[1], /cannot list/)
})

test('an old agent without status fields gets the reason inferred from the platform', () => {
    const mac = model.buildMemoryView({
        basis: 'macosVmStatistics',
        physicalBytes: 100,
        parts: [{ key: 'used', bytes: 100 }],
    })
    assert.match(mac.drillUnavailable[0], /Docker virtual machine/)
    assert.match(mac.drillUnavailable[1], /task management/)
    const windows = model.buildMemoryView(windowsMemoryBreakdown)
    assert.match(windows.drillUnavailable[0], /Docker virtual machine/)
})

test('a list that is present never produces a missing-list note', () => {
    const view = model.buildMemoryView({
        ...linuxMemoryBreakdown,
        containersStatus: 'ok',
        processesStatus: 'ok',
    })
    assert.deepEqual(view.drillUnavailable, [])
})

test('a drill-down list is bounded even when the host sends more', () => {
    const items = Array.from({ length: model.MAX_DRILL_ITEMS + 30 }, (_, index) => ({
        id: `container-${index}`,
        runtime: 'docker',
        bytes: 1,
    }))
    const view = model.buildMemoryView({
        ...linuxMemoryBreakdown,
        containers: { accounting: 'cgroupWorkingSet', items },
    })
    assert.equal(view.drillGroups[0].items.length, model.MAX_DRILL_ITEMS)
})

test('percentages keep a real zero and never round a small share away to zero', () => {
    assert.equal(model.formatPercent(0), '0%')
    assert.equal(model.formatPercent(0.04), '<0.1%')
    assert.equal(model.formatPercent(0.5), '0.5%')
    assert.equal(model.formatPercent(33.333), '33%')
    assert.equal(model.formatPercent(100), '100%')
    assert.equal(model.shareOfPhysical(1, 0), 0)
    assert.equal(model.shareOfPhysical(25, 100), 25)
})

test('a tile is described with its name, its size and its share, and a drillable one says so', () => {
    const view = model.buildMemoryView(linuxMemoryBreakdown)
    const top = tiles.topLevelTiles(view.parts)
    const used = top.find(({ key }) => key === 'used')
    assert.match(used.description, /^Used, .*, 25%\. Select to drill down\.$/)
    assert.equal(used.activatable, true)
    assert.equal(top.find(({ key }) => key === 'cache').activatable, false)
    assert.equal(new Set(top.map(({ swatch }) => `${swatch.color}|${swatch.pattern}`)).size, top.length)
})

test('the shares of a process list are not shown because resident memory is not additive', () => {
    const view = model.buildMemoryView(linuxMemoryBreakdown)
    const [containers, processes] = view.drillGroups
    const containerTiles = tiles.drillTiles(containers, 4194304000)
    const processTiles = tiles.drillTiles(processes, 4194304000)
    assert.match(containerTiles[0].description, /of used/)
    assert.doesNotMatch(processTiles[0].description, /of used/)
    assert.equal(tiles.drillLegend(processes, 4194304000)[0].share, undefined)
    assert.ok(tiles.drillLegend(containers, 4194304000)[0].share)
})

test('every swatch differs by pattern as well as by color so color is never the only encoding', () => {
    const patterns = swatches.SWATCHES.map(({ pattern }) => pattern)
    assert.equal(new Set(patterns).size, patterns.length)
    assert.equal(swatches.swatchAt(swatches.SWATCHES.length), swatches.swatchAt(0))
})

test('the chart height follows the width within fixed limits', () => {
    assert.equal(chart.chartHeight(100), 150)
    assert.equal(chart.chartHeight(5000), 260)
    assert.ok(chart.chartHeight(500) > 150 && chart.chartHeight(500) < 260)
})

test('the panel draws the treemap, a legend row per part and the platform wording', () => {
    const html = render(
        createElement(panel, { sections: { memoryBreakdown: section('memoryBreakdown', linuxMemoryBreakdown) } }),
    )
    assert.match(html, /physical memory/)
    assert.match(html, /Linux, from \/proc\/meminfo/)
    assert.match(html, /aria-label="Memory parts"/)
    for (const label of ['Used', 'Cache', 'Kernel', 'Free']) assert.match(html, new RegExp(`>${label}<`))
    assert.match(html, /As of /)
    assert.doesNotMatch(html, /breakdown-incomplete/)
})

test('the used tile is a keyboard reachable button and the other tiles are plain images', () => {
    const html = render(
        createElement(panel, { sections: { memoryBreakdown: section('memoryBreakdown', linuxMemoryBreakdown) } }),
    )
    assert.equal(html.match(/role="button"/g).length, 1)
    assert.match(html, /role="button"[^>]*tabindex="0"|tabindex="0"[^>]*role="button"/)
    assert.ok(html.match(/role="img"/g).length >= 3)
})

test('an incomplete breakdown carries a visible badge with the reason and a note', () => {
    const html = render(
        createElement(panel, { sections: { memoryBreakdown: section('memoryBreakdown', windowsMemoryBreakdown) } }),
    )
    assert.match(html, /data-testid="breakdown-incomplete"/)
    assert.match(html, /Breakdown incomplete/)
    assert.match(html, /does not report: cache, free, kernel/)
    assert.match(html, /data-testid="memory-notes"/)
    assert.match(html, /Unaccounted/)
})

test('a partial section gets a note and no incomplete badge because its top level is complete', () => {
    const html = render(
        createElement(panel, {
            sections: { memoryBreakdown: section('memoryBreakdown', linuxMemoryBreakdown, { partial: true }) },
        }),
    )
    assert.doesNotMatch(html, /breakdown-incomplete/)
    assert.match(html, /data-testid="memory-notes"/)
    assert.match(html, /largest entries only/)
})

test('a payload the panel cannot read gives a notice and no chart', () => {
    const html = render(
        createElement(panel, { sections: { memoryBreakdown: section('memoryBreakdown', { basis: 'nope' }) } }),
    )
    assert.match(html, /could not be read/)
    assert.doesNotMatch(html, /memory-legend|role="img"/)
})
