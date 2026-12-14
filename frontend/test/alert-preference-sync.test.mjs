import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTs, plain } from './support/load-ts.mjs'

const sync = loadTs(new URL('../src/components/desktop/alert-preference-sync.ts', import.meta.url), {})

class Conflict extends Error {}

function deferred() {
    let resolve
    const promise = new Promise((done) => {
        resolve = done
    })
    return { promise, resolve }
}

/** An account whose settings carry a revision that every accepted save raises. */
function account(revision = 3) {
    const state = {
        settings: { revision, preferences: { recovery: false, threshold: 90 } },
        saves: [],
        reads: 0,
        failures: [],
        gate: undefined,
    }
    const gateway = {
        current: () => state.settings,
        async save(input) {
            const entry = { input: plain(input), accepted: false }
            state.saves.push(entry)
            if (state.gate) await state.gate.promise
            const failure = state.failures.shift()
            if (failure) throw failure
            if (input.revision !== state.settings.revision) throw new Conflict('moved on')
            state.settings = {
                revision: state.settings.revision + 1,
                preferences: { ...state.settings.preferences, ...input.preferences },
            }
            entry.accepted = true
            return state.settings
        },
        async read() {
            state.reads += 1
        },
        isConflict: (error) => error instanceof Conflict,
    }
    return { state, gateway }
}

test('only the preferences that differ between two snapshots count as changed', () => {
    assert.deepEqual(plain(sync.changedPreferences({ a: true, b: 1 }, { a: true, b: 2, c: 'x' })), { b: 2, c: 'x' })
    assert.deepEqual(plain(sync.changedPreferences({ a: true }, { a: true })), {})
    assert.deepEqual(plain(sync.changedPreferences({}, {})), {})
})

test('nothing is sent until a preference was added, and an empty flush saves nothing', async () => {
    const { state, gateway } = account()
    const uploader = sync.createPreferenceUploader(gateway)
    assert.equal(uploader.hasPending(), false)
    assert.equal(await uploader.flush(), true)
    assert.equal(state.saves.length, 0)
})

test('a save carries only the changed preferences and the revision it was built on', async () => {
    const { state, gateway } = account(3)
    const uploader = sync.createPreferenceUploader(gateway)
    uploader.add({ recovery: true })
    assert.equal(await uploader.flush(), true)
    assert.deepEqual(state.saves[0].input, { preferences: { recovery: true }, revision: 3 })
    assert.deepEqual(plain(state.settings.preferences), { recovery: true, threshold: 90 })
    assert.equal(uploader.hasPending(), false)
})

test('quick successive changes are merged and the last value of a preference wins', async () => {
    const { state, gateway } = account()
    const uploader = sync.createPreferenceUploader(gateway)
    uploader.add({ recovery: true })
    uploader.add({ threshold: 77 })
    uploader.add({ recovery: false, threshold: 80 })
    await uploader.flush()
    assert.equal(state.saves.length, 1)
    assert.deepEqual(state.saves[0].input.preferences, { recovery: false, threshold: 80 })
})

test('a change made while a save is running goes out after it, in order, with the new revision', async () => {
    const { state, gateway } = account(3)
    state.gate = deferred()
    const uploader = sync.createPreferenceUploader(gateway)
    uploader.add({ recovery: true })
    const first = uploader.flush()
    await new Promise((resolve) => setImmediate(resolve))
    uploader.add({ threshold: 77 })
    const second = uploader.flush()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(state.saves.length, 1)
    state.gate.resolve()
    assert.equal(await first, false)
    assert.equal(await second, true)
    assert.deepEqual(
        state.saves.map((entry) => [entry.input.revision, entry.input.preferences, entry.accepted]),
        [
            [3, { recovery: true }, true],
            [4, { threshold: 77 }, true],
        ],
    )
    assert.deepEqual(plain(state.settings.preferences), { recovery: true, threshold: 77 })
})

test('a save the server refuses reads the settings again and is repeated with the new revision', async () => {
    const { state, gateway } = account(3)
    state.failures.push(new Conflict('another device saved first'))
    gateway.read = async () => {
        state.reads += 1
        state.settings = { revision: 9, preferences: { recovery: false, threshold: 55 } }
    }
    const uploader = sync.createPreferenceUploader(gateway)
    uploader.add({ recovery: true })
    assert.equal(await uploader.flush(), true)
    assert.equal(state.reads, 1)
    assert.deepEqual(
        state.saves.map((entry) => [entry.input.revision, entry.accepted]),
        [
            [3, false],
            [9, true],
        ],
    )
    assert.deepEqual(plain(state.settings.preferences), { recovery: true, threshold: 55 })
})

test('conflicts that never clear leave the changes pending and a later flush tries again', async () => {
    const { state, gateway } = account(3)
    state.failures.push(...Array.from({ length: 4 }, () => new Conflict('busy')))
    const uploader = sync.createPreferenceUploader(gateway)
    uploader.add({ recovery: true })
    assert.equal(await uploader.flush(), false)
    assert.equal(state.saves.length, 4)
    assert.equal(uploader.hasPending(), true)
    uploader.add({ threshold: 70 })
    assert.equal(await uploader.flush(), true)
    assert.deepEqual(state.saves.at(-1).input.preferences, { recovery: true, threshold: 70 })
})

test('another kind of failure keeps the changes, and a newer value beats the failed one', async () => {
    const { state, gateway } = account(3)
    state.failures.push(new Error('offline'))
    const uploader = sync.createPreferenceUploader(gateway)
    uploader.add({ recovery: true, threshold: 60 })
    assert.equal(await uploader.flush(), false)
    assert.equal(state.reads, 0)
    uploader.add({ threshold: 65 })
    assert.equal(await uploader.flush(), true)
    assert.deepEqual(state.saves.at(-1).input.preferences, { recovery: true, threshold: 65 })
})

test('clearing drops what waits and a save that fails afterwards does not bring it back', async () => {
    const { state, gateway } = account(3)
    state.gate = deferred()
    state.failures.push(new Error('offline'))
    const uploader = sync.createPreferenceUploader(gateway)
    uploader.add({ recovery: true })
    const running = uploader.flush()
    await new Promise((resolve) => setImmediate(resolve))
    uploader.clear()
    state.gate.resolve()
    assert.equal(await running, true)
    assert.equal(uploader.hasPending(), false)
    uploader.add({ threshold: 70 })
    uploader.clear()
    assert.equal(uploader.hasPending(), false)
})

test('settings that were never read are read before the first save', async () => {
    const { state, gateway } = account(3)
    let loaded = false
    gateway.current = () => (loaded ? state.settings : undefined)
    gateway.read = async () => {
        state.reads += 1
        loaded = true
    }
    const uploader = sync.createPreferenceUploader(gateway)
    uploader.add({ recovery: true })
    assert.equal(await uploader.flush(), true)
    assert.equal(state.reads, 1)
    assert.equal(state.saves[0].input.revision, 3)
})
