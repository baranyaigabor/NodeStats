import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTsModule } from './ts-graph.mjs'

const consumers = loadTsModule(new URL('../src/components/monitor/top-consumers.ts', import.meta.url))
const series = (label, last) => ({ label, color: '#fff', last })

test('series without a reading or without usage get no bar', () => {
    const rows = consumers.topConsumerRows(
        [
            series('busy', 0.5),
            series('idle', 0),
            series('unknown', null),
            series('negative', -1),
            series('tiny', 0.00004),
        ],
        'cpu',
    )
    assert.deepEqual(
        rows.map(({ name }) => name),
        ['busy', 'tiny'],
    )
    assert.equal(rows[0].value, 50)
    assert.ok(rows[1].value > 0, 'a small value is not rounded to zero')
    assert.deepEqual(consumers.topConsumerRows([series('idle', 0)], 'memory'), [])
})

test('memory bars keep bytes and at most twelve bars are drawn after the empty ones are removed', () => {
    const many = [
        series('zero', 0),
        ...Array.from({ length: 20 }, (_, index) => series(`c${index}`, 1024 * (index + 1))),
    ]
    const rows = consumers.topConsumerRows(many, 'memory')
    assert.equal(rows.length, consumers.TOP_CONSUMER_LIMIT)
    assert.equal(rows[0].name, 'c0')
    assert.equal(rows[0].value, 1024)
})

test('the height grows with the number of bars so that every label has a row', () => {
    const heights = [1, 4, 8, 12].map(consumers.topConsumerHeight)
    assert.equal(heights[1], 4 * consumers.TOP_CONSUMER_ROW_PX + consumers.TOP_CONSUMER_CHROME_PX)
    assert.equal(heights[0], heights[1])
    assert.equal(heights[3], 12 * consumers.TOP_CONSUMER_ROW_PX + consumers.TOP_CONSUMER_CHROME_PX)
    assert.ok(heights[2] > heights[1] && heights[3] > heights[2])
    assert.ok(heights[3] / 12 >= consumers.TOP_CONSUMER_ROW_PX)
})
