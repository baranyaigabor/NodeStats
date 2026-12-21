import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTsModule } from './ts-graph.mjs'

const axis = loadTsModule(new URL('../src/components/monitor/chart-axis.ts', import.meta.url))
const data = loadTsModule(new URL('../src/components/monitor/data.ts', import.meta.url), {
    '@/lib/api/errors': {},
    '@/lib/api/fetch': {},
    '@/lib/api/url': {},
    '@/lib/native/platform': { isDesktop: false },
})

const MIB = 1024 ** 2

test('the axis is as wide as its longest label and stays within the limits', () => {
    const wide = axis.buildAxis({ min: 0, max: 362.4 * MIB }, { unit: 'B/s' })
    const labels = wide.ticks.map(wide.format)
    const longest = Math.max(...labels.map((label) => label.length))
    assert.ok(wide.width >= longest * axis.AXIS_CHAR_PX, labels.join(' | '))
    const narrow = axis.buildAxis({ min: 0, max: 4 }, { unit: '' })
    assert.ok(narrow.width < wide.width)
    assert.equal(axis.axisWidth([]), axis.AXIS_MIN_WIDTH_PX)
    assert.equal(axis.axisWidth(['x'.repeat(100)]), axis.AXIS_MAX_WIDTH_PX)
    assert.ok(axis.axisWidth(['362.4 MiB/s']) > 56, 'the former fixed width of 56 px cut a label of this length')
})

test('the ticks of a small range read differently from each other', () => {
    const cores = axis.buildAxis({ min: 0.0061, max: 0.0092 }, { unit: 'cores', includeZero: true })
    const labels = cores.ticks.map(cores.format)
    assert.equal(new Set(labels).size, labels.length, labels.join(' | '))
    assert.ok(labels.every((label) => label !== '0 cores' || label === labels[0]))
    const share = axis.buildAxis({ min: 0.00016, max: 0.00031 }, { unit: '%', factor: 100, includeZero: true })
    const shares = share.ticks.map(share.format)
    assert.equal(new Set(shares).size, shares.length, shares.join(' | '))
    const flat = axis.buildAxis({ min: 1.001, max: 1.003 }, { unit: 'V' })
    assert.equal(new Set(flat.ticks.map(flat.format)).size, flat.ticks.length)
})

test('a fixed range gives round ticks and a flat series still gets an axis', () => {
    const percent = axis.buildAxis({ min: 3, max: 9 }, { unit: '%', range: [0, 100] })
    assert.deepEqual(percent.ticks, [0, 25, 50, 75, 100])
    assert.deepEqual(percent.domain, [0, 100])
    assert.equal(percent.format(25), '25%')
    const flat = axis.buildAxis({ min: 7, max: 7 }, { unit: 'W' })
    assert.ok(flat.ticks.length >= 2 && flat.domain[0] < flat.domain[1])
    const empty = axis.buildAxis(undefined, { unit: 'W' })
    assert.ok(empty.ticks.length >= 2)
    assert.equal(axis.extentOf([null, undefined, Number.NaN]), undefined)
    assert.deepEqual(axis.extentOf([3, null, -1, 8]), { min: -1, max: 8 })
})

test('byte ticks are labelled in the unit of their own size', () => {
    const bytes = axis.buildAxis({ min: 0, max: 900 * MIB }, { unit: 'B' })
    const labels = bytes.ticks.map(bytes.format)
    assert.equal(labels[0], '0 B')
    assert.ok(
        labels.slice(1).every((label) => label.endsWith('MiB') || label.endsWith('GiB')),
        labels.join(' | '),
    )
    assert.equal(new Set(labels).size, labels.length)
})

test('a reading below one keeps two significant digits and a larger one keeps one decimal', () => {
    assert.equal(data.fmt(0.0061, 'cores'), '0.0061 cores')
    assert.equal(data.fmt(0.016, '%'), '0.016%')
    assert.equal(data.fmt(0.5, 'W'), '0.5 W')
    assert.equal(data.fmt(12.34, 'W'), '12.3 W')
    assert.equal(data.fmt(0, 'W'), '0 W')
    assert.equal(data.fmt(null, 'W'), '—')
    assert.equal(data.fmt(362.4 * MIB, 'B/s'), '362.4 MiB/s')
    assert.equal(data.fmt(0.25, 'B'), '0.25 B')
})

test('the memory used reading of a Mac says it is not the Memory Used of Activity Monitor', () => {
    assert.match(data.readingDefinition('memory.used', 'darwin'), /Activity Monitor/)
    assert.match(data.readingDefinition('memory.used', 'macOS'), /app, wired and compressed/)
    assert.equal(data.readingDefinition('memory.used', 'linux'), undefined)
    assert.equal(data.readingDefinition('memory.used', undefined), undefined)
    assert.equal(data.readingDefinition('memory.total', 'darwin'), undefined)
})
