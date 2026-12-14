import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/io/', import.meta.url)
const timelineStub = { __esModule: true, default: () => createElement('div', { 'data-testid': 'timeline' }) }
const replacements = { '../Timeline': timelineStub }
const load = (name) => loadTsModule(new URL(name, dir), replacements)

const model = load('io-model.ts')
const view = load('DiskQueueLatency.tsx').default

const PREFIX = 'storage.sda'
const reading = (field, value, extra = {}) => ({
    key: `${PREFIX}.${field}`,
    label: field,
    value,
    unit: field.startsWith('latency') ? 'ms' : 'ops',
    group: 'storage',
    ...extra,
})
const byKey = (readings) => new Map(readings.map((entry) => [entry.key, entry]))
const full = () =>
    byKey([
        reading('queue_depth', 1.4),
        reading('inflight', 3),
        reading('latency.read', 2.5),
        reading('latency.write', 0),
    ])

test('the four readings are worded as what they are: time average, now, and averages per operation', () => {
    const labels = model.IO_FIELDS.map(({ label }) => label)
    assert.deepEqual(labels, [
        'Queue depth (time average)',
        'In flight (now)',
        'Average read latency',
        'Average write latency',
    ])
    for (const spec of model.IO_FIELDS.filter(({ field }) => field.startsWith('latency'))) {
        assert.match(spec.caption, /not a percentile/)
    }
})

test('a reported zero stays a reading and only a missing value becomes a placeholder', () => {
    const views = model.ioReadings(full(), PREFIX)
    assert.equal(
        views.every(({ present }) => present),
        true,
    )
    const write = views.find(({ spec }) => spec.field === 'latency.write')
    assert.equal(write.reading.value, 0)
    assert.equal(write.present, true)
})

test('a latency the disk did not report explains that it completed no operation, and is not zero', () => {
    const views = model.ioReadings(byKey([reading('queue_depth', 0.5), reading('inflight', 1)]), PREFIX)
    const latency = views.find(({ spec }) => spec.field === 'latency.read')
    assert.equal(latency.present, false)
    assert.equal(latency.reading.value, null)
    assert.match(latency.reading.reason, /completed no operations/)
})

test('a missing queue depth next to an in flight value reads as a reset or a new disk', () => {
    const views = model.ioReadings(byKey([reading('inflight', 2)]), PREFIX)
    const queue = views.find(({ spec }) => spec.field === 'queue_depth')
    assert.equal(queue.present, false)
    assert.match(queue.reading.reason, /reset or appeared just now/)
    assert.match(queue.reading.reason, /interval was too long/)
})

test('a platform that reports none of the readings says it does not report them', () => {
    const views = model.ioReadings(new Map(), PREFIX)
    assert.equal(model.hasIoReadings(views), false)
    for (const { reading: placeholder } of views) assert.match(placeholder.reason, /does not report/)
})

test('a reason the host gave for a missing reading wins over the generic one', () => {
    const views = model.ioReadings(byKey([reading('queue_depth', null, { reason: 'The disk was reset.' })]), PREFIX)
    assert.equal(views[0].reading.reason, 'The disk was reset.')
})

test('a percentile of interval averages can never be worded as a percentile of operations', () => {
    const operations = model.percentileWording(95, 'read', 'operations')
    const averages = model.percentileWording(95, 'read', 'intervalAverages')
    assert.equal(operations.label, 'P95 read operation latency')
    assert.equal(averages.label, 'P95 read interval average latency')
    assert.notEqual(operations.label, averages.label)
    assert.match(averages.explanation, /not of individual operations/)
    assert.equal(model.percentileWording(99, 'write', 'operations').label, 'P99 write operation latency')
})

test('the latest percentile skips trailing buckets without data and keeps missing apart from absent', () => {
    assert.deepEqual(model.latestPercentile(undefined), { kind: 'absent' })
    assert.deepEqual(model.latestPercentile([{ at: 'a' }]), { kind: 'absent' })
    assert.deepEqual(
        model.latestPercentile([
            { at: 'a', p95: 4 },
            { at: 'b', p95: 9 },
        ]),
        { kind: 'value', value: 9, at: 'b' },
    )
    assert.deepEqual(
        model.latestPercentile([
            { at: 'a', p95: 4 },
            { at: 'b', p95Missing: true },
        ]),
        { kind: 'missing', at: 'b' },
    )
    assert.deepEqual(model.latestPercentile([{ at: 'a', p95: 0 }]), { kind: 'value', value: 0, at: 'a' })
    assert.deepEqual(model.latestPercentile([{ at: 'a', p95: Number.NaN }]), { kind: 'absent' })
})

test('operation percentiles appear only when the disk reports them', () => {
    assert.deepEqual(model.operationPercentiles(full(), PREFIX), [])
    const measured = byKey([reading('latency.read.p95', 7), reading('latency.write.p99', null)])
    const found = model.operationPercentiles(measured, PREFIX)
    assert.equal(found.length, 1)
    assert.equal(found[0].wording.label, 'P95 read operation latency')
})

test('the latency series of a disk are the keys read for the interval percentile', () => {
    assert.deepEqual(model.latencySeriesKeys(PREFIX), ['storage.sda.latency.read', 'storage.sda.latency.write'])
})

const props = (metrics, overrides = {}) => ({
    active: true,
    nodeId: 'node-1',
    local: true,
    prefix: PREFIX,
    metrics,
    current: true,
    range: '1h',
    onRangeChange() {},
    onZoom() {},
    ...overrides,
})
const render = (metrics, overrides) => renderToStaticMarkup(createElement(view, props(metrics, overrides)))

test('a disk without any queue or latency reading adds nothing to the storage view', () => {
    assert.equal(render([]), '')
})

test('the storage view shows the four readings with their labels, values and the gap note', () => {
    const html = render([...full().values()])
    assert.match(html, /aria-label="Queue and latency"/)
    for (const label of [
        'Queue depth \\(time average\\)',
        'In flight \\(now\\)',
        'Average read latency',
        'Average write latency',
    ]) {
        assert.match(html, new RegExp(label))
    }
    assert.match(html, /Latency is an average per completed operation/)
    assert.match(html, /Gaps are never drawn as zero/)
    assert.match(html, /data-testid="timeline"/)
    assert.equal(html.match(/data-field=/g).length, 4)
})

test('a reading without a value is disabled and gives its reason instead of a number', () => {
    const html = render([reading('inflight', 2)])
    assert.match(html, /data-field="queue_depth" disabled|disabled=""[^>]*data-field="queue_depth"/)
    assert.match(html, /reset or appeared just now/)
})

test('an operation percentile reported by the disk is shown with its basis in the label', () => {
    const html = render([...full().values(), reading('latency.read.p95', 7)])
    assert.match(html, /P95 read operation latency/)
    assert.match(html, /Measured over individual operations/)
    assert.doesNotMatch(html, /interval average latency/)
})

test('the readings of a stale node are not shown as current values', () => {
    const html = render([...full().values()], { current: false })
    assert.doesNotMatch(html, /<strong>1\.4/)
})
