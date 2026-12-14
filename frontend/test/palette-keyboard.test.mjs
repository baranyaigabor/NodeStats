import test from 'node:test'
import assert from 'node:assert/strict'
import {
    PAGE_STEP,
    activateEntry,
    isMacPlatform,
    isPaletteShortcut,
    nextActiveIndex,
    shortcutLabel,
} from '../src/components/palette/palette-keyboard.ts'
import { PaletteRegistry } from '../src/components/palette/palette-registry.ts'
import { createSearchIndex, defaultSections, searchEntries } from '../src/components/palette/palette-search.ts'
import { entry } from './palette-fixtures.mjs'

const press = (key, extra = {}) => ({
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    ...extra,
})

test('Command+K opens the palette on macOS and Control+K on every other platform', () => {
    assert.equal(isPaletteShortcut(press('k', { metaKey: true }), true), true)
    assert.equal(isPaletteShortcut(press('K', { metaKey: true }), true), true)
    assert.equal(isPaletteShortcut(press('k', { ctrlKey: true }), true), false)
    assert.equal(isPaletteShortcut(press('k', { ctrlKey: true }), false), true)
    assert.equal(isPaletteShortcut(press('k', { metaKey: true }), false), false)
    assert.equal(isPaletteShortcut(press('k', { ctrlKey: true, metaKey: true }), false), false)
})

test('other keys, extra modifiers, held keys and IME composition are not the shortcut', () => {
    assert.equal(isPaletteShortcut(press('j', { ctrlKey: true }), false), false)
    assert.equal(isPaletteShortcut(press('k'), false), false)
    assert.equal(isPaletteShortcut(press('k', { ctrlKey: true, shiftKey: true }), false), false)
    assert.equal(isPaletteShortcut(press('k', { ctrlKey: true, altKey: true }), false), false)
    assert.equal(isPaletteShortcut(press('k', { ctrlKey: true, repeat: true }), false), false)
    assert.equal(isPaletteShortcut(press('k', { ctrlKey: true, isComposing: true }), false), false)
})

test('the platform decides the shortcut and its label', () => {
    for (const platform of ['MacIntel', 'iPhone', 'iPad']) assert.equal(isMacPlatform(platform), true, platform)
    for (const platform of ['Win32', 'Linux x86_64', 'CrOS', '']) assert.equal(isMacPlatform(platform), false, platform)
    assert.equal(shortcutLabel(true), '⌘K')
    assert.equal(shortcutLabel(false), 'Ctrl+K')
})

test('arrow keys wrap around and Home, End and the page keys move to sensible rows', () => {
    assert.equal(nextActiveIndex('ArrowDown', 2, 3), 0)
    assert.equal(nextActiveIndex('ArrowDown', -1, 3), 0)
    assert.equal(nextActiveIndex('ArrowUp', 0, 3), 2)
    assert.equal(nextActiveIndex('ArrowUp', -1, 3), 2)
    assert.equal(nextActiveIndex('ArrowUp', 2, 3), 1)
    assert.equal(nextActiveIndex('Home', 2, 3), 0)
    assert.equal(nextActiveIndex('End', 0, 3), 2)
    assert.equal(nextActiveIndex('PageDown', 1, 40), 1 + PAGE_STEP)
    assert.equal(nextActiveIndex('PageDown', 38, 40), 39)
    assert.equal(nextActiveIndex('PageUp', 3, 40), 0)
    assert.equal(nextActiveIndex('PageUp', 20, 40), 20 - PAGE_STEP)
})

test('navigation keys on an empty list report no row, other keys are left alone', () => {
    for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End', 'PageDown', 'PageUp']) {
        assert.equal(nextActiveIndex(key, 0, 0), -1, key)
    }
    for (const key of ['Enter', 'Escape', 'Tab', 'a', ' ']) assert.equal(nextActiveIndex(key, 0, 3), null, key)
})

test('an enabled entry runs and a disabled one reports its reason without running', () => {
    const enabled = entry('a', 'Enabled')
    assert.deepEqual(activateEntry(enabled), { status: 'ran' })
    assert.equal(enabled.calls.run, 1)
    const disabled = entry('b', 'Disabled', {
        availability: () => ({ enabled: false, code: 'read-only', reason: 'This node is read-only.' }),
    })
    assert.deepEqual(activateEntry(disabled), { status: 'blocked', reason: 'This node is read-only.' })
    assert.equal(disabled.calls.run, 0)
})

test('availability is checked again at activation time', () => {
    let online = true
    const restart = entry('a', 'Restart', {
        availability: () => (online ? { enabled: true } : { enabled: false, code: 'offline', reason: 'Offline' }),
    })
    online = false
    assert.equal(activateEntry(restart).status, 'blocked')
    assert.equal(restart.calls.run, 0)
})

test('a failing flow is reported and does not throw out of the palette', () => {
    const failure = new Error('boom')
    const failing = entry('a', 'Failing', {
        run: () => {
            throw failure
        },
    })
    assert.deepEqual(activateEntry(failing), { status: 'failed', error: failure })
})

test('keyboard only: open, type, move, run, reopen with the entry remembered', () => {
    const account = 'alice'
    const registry = new PaletteRegistry()
    const stop = entry('action:stop', 'Stop nginx')
    const restart = entry('action:restart', 'Restart nginx')
    const logs = entry('action:logs', 'Get logs for nginx')
    registry.register({ id: 'workspace', account, entries: [stop, restart, logs] })

    assert.equal(isPaletteShortcut(press('k', { metaKey: true }), true), true)

    const hits = searchEntries(createSearchIndex(registry.entriesFor(account)), 'nginx')
    assert.equal(hits.length, 3)
    let active = 0
    active = nextActiveIndex('ArrowDown', active, hits.length)
    active = nextActiveIndex('ArrowDown', active, hits.length)
    active = nextActiveIndex('ArrowUp', active, hits.length)
    assert.equal(active, 1)

    const chosen = hits[active].entry
    assert.deepEqual(activateEntry(chosen), { status: 'ran' })
    registry.recordRecent(account, chosen.id)
    assert.equal(chosen.calls.run, 1)

    const sections = defaultSections(registry.entriesFor(account), registry.recentIdsFor(account))
    assert.equal(sections[0].id, 'recent')
    assert.deepEqual(
        sections[0].entries.map(({ id }) => id),
        [chosen.id],
    )
})

test('an account switch resets the list shown when the palette opens', () => {
    const registry = new PaletteRegistry()
    registry.register({
        id: 'workspace',
        account: 'alice',
        entries: [entry('action:a', 'Alice only', { kind: 'node' })],
    })
    registry.recordRecent('alice', 'action:a')
    assert.equal(defaultSections(registry.entriesFor('alice'), registry.recentIdsFor('alice')).length > 0, true)
    registry.retainAccount('bob')
    assert.deepEqual(defaultSections(registry.entriesFor('bob'), registry.recentIdsFor('bob')), [])
    assert.deepEqual(searchEntries(createSearchIndex(registry.entriesFor('bob')), 'alice'), [])
})
