import assert from 'node:assert/strict'
import test from 'node:test'
import * as shared from '@fullstack-starter/shared'
import { loadTs, plain } from './support/load-ts.mjs'

const model = loadTs(new URL('../src/components/monitor/process-watch/process-watch-model.ts', import.meta.url), {
    '@fullstack-starter/shared': shared,
})

const NODE = '11111111-1111-4111-8111-111111111111'
const OTHER_NODE = '22222222-2222-4222-8222-222222222222'
const watchId = (digit) => `${digit}`.repeat(8) + '-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const process = (name, memory, pid = 1) => ({ pid, started: 1, name, cpu: 1, memory, canQuit: false })
const watch = (digit, processName, nodeId = NODE) => ({
    id: watchId(digit),
    nodeId,
    processName,
    createdAt: '2026-01-01T00:00:00.000Z',
})

test('processes with one name fold into one row that shows the largest instance and the count', () => {
    const view = plain(
        model.buildProcessSelector(
            [process('node', 100, 1), process('node', 300, 2), process('nginx', 200, 3)],
            [],
            NODE,
        ),
    )
    assert.deepEqual(view.rows, [
        { name: 'node', memoryBytes: 300, instances: 2 },
        { name: 'nginx', memoryBytes: 200, instances: 1 },
    ])
})

test('rows are ordered by memory and then by name, and bounded by the limit', () => {
    const processes = [process('b', 50), process('a', 50), process('c', 90), process('d', 10)]
    const view = plain(model.buildProcessSelector(processes, [], NODE, 3))
    assert.deepEqual(
        view.rows.map((row) => row.name),
        ['c', 'a', 'b'],
    )
})

test('a name that is already watched on this node carries the id of its watch', () => {
    const view = plain(model.buildProcessSelector([process('postgres', 500)], [watch('1', 'postgres')], NODE))
    assert.equal(view.rows[0].watchId, watchId('1'))
    assert.equal(view.watchCount, 1)
})

test('a watch of another host never marks a row on this one and never counts for it', () => {
    const view = plain(
        model.buildProcessSelector([process('postgres', 500)], [watch('1', 'postgres', OTHER_NODE)], NODE),
    )
    assert.equal(view.rows[0].watchId, undefined)
    assert.equal(view.watchCount, 0)
    assert.deepEqual(view.unseen, [])
})

test('a watched name that is missing from the sample is listed on its own and is not called exited', () => {
    const view = plain(
        model.buildProcessSelector([process('postgres', 500)], [watch('1', 'redis'), watch('2', 'postgres')], NODE),
    )
    assert.deepEqual(view.unseen, [{ id: watchId('1'), name: 'redis' }])
    assert.equal(view.watchCount, 2)
})

test('the limit counts the watches of the whole account', () => {
    const watches = Array.from({ length: shared.MEMORY_PROCESS_WATCH_LIMIT }, (_, index) =>
        watch(String(index % 10), `process-${index}`, index < 5 ? NODE : OTHER_NODE),
    )
    const view = plain(model.buildProcessSelector([], watches, NODE))
    assert.equal(view.limitReached, true)
    assert.equal(view.watchCount, 5)
    assert.match(model.WATCH_LIMIT_REASON, new RegExp(String(shared.MEMORY_PROCESS_WATCH_LIMIT)))
    assert.equal(plain(model.buildProcessSelector([], watches.slice(1), NODE)).limitReached, false)
})

test('an empty sample and no watches give an empty selector', () => {
    assert.deepEqual(plain(model.buildProcessSelector([], [], NODE)), {
        rows: [],
        unseen: [],
        watchCount: 0,
        limitReached: false,
    })
})
