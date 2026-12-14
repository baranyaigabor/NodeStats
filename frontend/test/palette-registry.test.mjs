import test from 'node:test'
import assert from 'node:assert/strict'
import { MAX_CATALOG_ENTRIES, MAX_RECENT_ENTRIES, PaletteRegistry } from '../src/components/palette/palette-registry.ts'
import { entry } from './palette-fixtures.mjs'

const provider = (id, account, ...titles) => ({
    id,
    account,
    entries: titles.map((title) => entry(`${id}:${title}`, title)),
})
const ids = (entries) => entries.map(({ id }) => id)

test('the catalog contains only the entries of the requested account', () => {
    const registry = new PaletteRegistry()
    registry.register(provider('workspace', 'alice', 'nginx', 'redis'))
    registry.register(provider('other', 'bob', 'secret'))
    assert.deepEqual(ids(registry.entriesFor('alice')), ['workspace:nginx', 'workspace:redis'])
    assert.deepEqual(ids(registry.entriesFor('bob')), ['other:secret'])
    assert.deepEqual(registry.entriesFor(null), [])
})

test('switching accounts never shows the previous catalog, even before it is pruned', () => {
    const registry = new PaletteRegistry()
    registry.register(provider('workspace', 'alice', 'nginx'))
    assert.deepEqual(ids(registry.entriesFor('bob')), [])
    registry.register(provider('workspace', 'bob', 'postgres'))
    assert.deepEqual(ids(registry.entriesFor('alice')), [])
    assert.deepEqual(ids(registry.entriesFor('bob')), ['workspace:postgres'])
})

test('retaining an account drops foreign providers and recent entries and notifies once', () => {
    const registry = new PaletteRegistry()
    registry.register(provider('workspace', 'alice', 'nginx'))
    registry.register(provider('views', 'alice', 'Settings'))
    registry.recordRecent('alice', 'workspace:nginx')
    registry.recordRecent(null, 'x')
    let notifications = 0
    registry.subscribe(() => notifications++)
    registry.retainAccount('bob')
    assert.equal(notifications, 1)
    assert.deepEqual(registry.entriesFor('alice'), [])
    assert.deepEqual(registry.recentIdsFor('alice'), [])
    assert.deepEqual(registry.recentIdsFor(null), [])
    registry.retainAccount('bob')
    assert.equal(notifications, 1)
})

test('logging out clears the account scoped state', () => {
    const registry = new PaletteRegistry()
    registry.register(provider('workspace', 'alice', 'nginx'))
    registry.recordRecent('alice', 'workspace:nginx')
    registry.retainAccount(null)
    assert.deepEqual(registry.entriesFor('alice'), [])
    assert.deepEqual(registry.recentIdsFor('alice'), [])
})

test('registering the same id replaces the provider and an outdated cleanup does not remove the new one', () => {
    const registry = new PaletteRegistry()
    const removeFirst = registry.register(provider('workspace', 'alice', 'old'))
    registry.register(provider('workspace', 'alice', 'new'))
    removeFirst()
    assert.deepEqual(ids(registry.entriesFor('alice')), ['workspace:new'])
})

test('a cleanup removes its own provider', () => {
    const registry = new PaletteRegistry()
    const remove = registry.register(provider('host-views:n1', 'alice', 'Storage'))
    assert.equal(registry.entriesFor('alice').length, 1)
    remove()
    assert.equal(registry.entriesFor('alice').length, 0)
})

test('the first entry with an id wins when providers overlap', () => {
    const registry = new PaletteRegistry()
    const first = entry('view:storage:n1', 'Storage')
    const second = entry('view:storage:n1', 'Storage again')
    registry.register({ id: 'a', account: 'alice', entries: [first] })
    registry.register({ id: 'b', account: 'alice', entries: [second, entry('other', 'Other')] })
    const merged = registry.entriesFor('alice')
    assert.deepEqual(ids(merged), ['view:storage:n1', 'other'])
    assert.equal(merged[0], first)
})

test('snapshots keep their identity until the registry changes', () => {
    const registry = new PaletteRegistry()
    registry.register(provider('workspace', 'alice', 'nginx'))
    const snapshot = registry.entriesFor('alice')
    assert.equal(registry.entriesFor('alice'), snapshot)
    registry.recordRecent('alice', 'workspace:nginx')
    assert.equal(registry.entriesFor('alice'), snapshot)
    registry.register(provider('views', 'alice', 'Settings'))
    assert.notEqual(registry.entriesFor('alice'), snapshot)
    assert.equal(registry.recentIdsFor('alice'), registry.recentIdsFor('alice'))
})

test('empty snapshots are shared so useSyncExternalStore sees a stable value', () => {
    const registry = new PaletteRegistry()
    assert.equal(registry.recentIdsFor('alice'), registry.recentIdsFor('bob'))
    assert.equal(registry.entriesFor('alice'), registry.entriesFor('alice'))
})

test('listeners hear about changes until they unsubscribe', () => {
    const registry = new PaletteRegistry()
    let notifications = 0
    const unsubscribe = registry.subscribe(() => notifications++)
    registry.register(provider('workspace', 'alice', 'nginx'))
    registry.recordRecent('alice', 'workspace:nginx')
    assert.equal(notifications, 2)
    unsubscribe()
    registry.recordRecent('alice', 'again')
    assert.equal(notifications, 2)
})

test('recent entries are ordered by use, deduplicated, bounded and kept per account', () => {
    const registry = new PaletteRegistry()
    for (let index = 0; index < MAX_RECENT_ENTRIES + 5; index++) registry.recordRecent('alice', `entry-${index}`)
    registry.recordRecent('alice', 'entry-10')
    registry.recordRecent('bob', 'bob-entry')
    const recents = registry.recentIdsFor('alice')
    assert.equal(recents.length, MAX_RECENT_ENTRIES)
    assert.equal(recents[0], 'entry-10')
    assert.equal(new Set(recents).size, MAX_RECENT_ENTRIES)
    assert.deepEqual(registry.recentIdsFor('bob'), ['bob-entry'])
    assert.deepEqual(registry.recentIdsFor('carol'), [])
})

test('the merged catalog is bounded', () => {
    const registry = new PaletteRegistry()
    const entries = Array.from({ length: MAX_CATALOG_ENTRIES + 50 }, (_, index) => entry(`e${index}`, `e${index}`))
    registry.register({ id: 'huge', account: 'alice', entries })
    assert.equal(registry.entriesFor('alice').length, MAX_CATALOG_ENTRIES)
})
