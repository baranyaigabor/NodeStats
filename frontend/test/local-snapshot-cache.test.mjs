import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTsModule } from './ts-graph.mjs'

const cache = loadTsModule(new URL('../src/components/monitor/local-snapshot-cache.ts', import.meta.url))

const metric = { key: 'cpu.usage', label: 'CPU', group: 'cpu', unit: '%', value: 12, scope: 'host' }
const snapshot = (overrides = {}) => ({
    node: { name: 'This machine', platform: 'darwin' },
    sample: { at: '2026-12-21T10:00:00.000Z', metrics: [metric] },
    status: 'collecting',
    ...overrides,
})
const storage = () => {
    const items = new Map()
    return {
        items,
        getItem: (key) => items.get(key) ?? null,
        setItem: (key, value) => void items.set(key, value),
    }
}

test('a remembered snapshot comes back as not live, so the page draws it at once without claiming it is current', () => {
    cache.resetLocalSnapshotWrites()
    const store = storage()
    cache.rememberLocalSnapshot(store, snapshot(), 1_000_000)
    const recalled = cache.recallLocalSnapshot(store)
    assert.equal(recalled.status, 'starting')
    assert.deepEqual(recalled.sample, snapshot().sample)
    assert.equal(recalled.node.name, 'This machine')
})

test('only a snapshot with a sample is remembered and writes are spaced', () => {
    cache.resetLocalSnapshotWrites()
    const store = storage()
    cache.rememberLocalSnapshot(store, snapshot({ sample: { at: null, metrics: [] } }), 1_000_000)
    assert.equal(store.items.size, 0)
    cache.rememberLocalSnapshot(store, snapshot({ sample: { at: '2026-12-21T10:00:00.000Z', metrics: [] } }), 1_000_000)
    assert.equal(store.items.size, 0)
    cache.rememberLocalSnapshot(store, snapshot(), 1_000_000)
    const first = store.items.get(cache.LOCAL_SNAPSHOT_KEY)
    cache.rememberLocalSnapshot(
        store,
        snapshot({ sample: { at: '2026-12-21T10:00:02.000Z', metrics: [metric] } }),
        1_002_000,
    )
    assert.equal(store.items.get(cache.LOCAL_SNAPSHOT_KEY), first)
    cache.rememberLocalSnapshot(
        store,
        snapshot({ sample: { at: '2026-12-21T10:00:12.000Z', metrics: [metric] } }),
        1_000_000 + cache.LOCAL_SNAPSHOT_WRITE_INTERVAL_MS,
    )
    assert.notEqual(store.items.get(cache.LOCAL_SNAPSHOT_KEY), first)
})

test('nothing usable is remembered when the storage is missing, broken or holds something else', () => {
    assert.equal(cache.recallLocalSnapshot(undefined), undefined)
    assert.equal(cache.recallLocalSnapshot(storage()), undefined)
    for (const raw of ['not json', '{}', '{"node":{},"sample":{"at":null,"metrics":[]}}', '[]', 'null']) {
        const store = storage()
        store.setItem(cache.LOCAL_SNAPSHOT_KEY, raw)
        assert.equal(cache.recallLocalSnapshot(store), undefined, raw)
    }
    const failing = {
        getItem: () => {
            throw new Error('denied')
        },
        setItem: () => {
            throw new Error('full')
        },
    }
    assert.equal(cache.recallLocalSnapshot(failing), undefined)
    cache.resetLocalSnapshotWrites()
    assert.doesNotThrow(() => cache.rememberLocalSnapshot(failing, snapshot(), 5_000_000))
})

test('a read without a sample keeps the last known sample, and an unchanged read keeps the object', () => {
    const known = snapshot()
    assert.equal(cache.nextLocalSnapshot(undefined, known), known)
    assert.equal(cache.nextLocalSnapshot(known, snapshot()), known)
    const restarting = snapshot({ status: 'starting', sample: { at: null, metrics: [] } })
    const shown = cache.nextLocalSnapshot(known, restarting)
    assert.equal(shown.status, 'starting')
    assert.deepEqual(shown.sample, known.sample)
    const fresh = snapshot({ sample: { at: '2026-12-21T10:00:02.000Z', metrics: [metric] } })
    assert.equal(cache.nextLocalSnapshot(known, fresh), fresh)
    const empty = cache.nextLocalSnapshot(undefined, restarting)
    assert.equal(empty.sample.at, null)
})
