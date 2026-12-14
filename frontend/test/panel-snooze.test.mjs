import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTs, plain } from './support/load-ts.mjs'

const source = (path) => new URL(`../src/${path}`, import.meta.url)
const { createPanelSnooze, createTransientNotice, nodeSnoozeScopes, SNOOZE_NOTICE_MS } = loadTs(
    source('components/desktop/panel-snooze.ts'),
    {},
)
const { buildSnoozeEntries } = loadTs(source('components/desktop/alert-snooze-palette.ts'), {})

const action = (nodeId) => ({ type: 'snooze', minutes: 60, source: 'quick-panel', ...(nodeId ? { nodeId } : {}) })

function endpoint(
    nodes = { 'node-a': { name: 'Alpha' }, 'this-machine': { name: 'This machine', pairedId: 'paired-1' } },
) {
    const saved = []
    const snooze = createPanelSnooze({
        localNodeId: 'this-machine',
        quickSnooze: async (scopes) => void saved.push(plain(scopes)),
        describeNode: (id) => nodes[id],
    })
    return { saved, snooze }
}

test('without a node every alert is snoozed through the shared helper', async () => {
    const { saved, snooze } = endpoint()
    assert.equal(snooze.available, true)
    assert.deepEqual(plain(await snooze.run(action())), { tone: 'info', text: 'Snoozed all alerts for 1 hour.' })
    assert.deepEqual(saved, [[{ kind: 'account' }]])
})

test('with a node only the alerts of that node are snoozed and the result names it', async () => {
    const { saved, snooze } = endpoint()
    assert.deepEqual(plain(await snooze.run(action('node-a'))), { tone: 'info', text: 'Snoozed Alpha for 1 hour.' })
    assert.deepEqual(saved, [[{ kind: 'node', nodeId: 'node-a' }]])
})

test('this machine is snoozed under its local id and the id of its paired copy', async () => {
    const { saved, snooze } = endpoint()
    await snooze.run(action('this-machine'))
    assert.deepEqual(saved, [
        [
            { kind: 'node', nodeId: 'this-machine' },
            { kind: 'node', nodeId: 'paired-1' },
        ],
    ])
    assert.deepEqual(plain(nodeSnoozeScopes('this-machine', 'this-machine')), [
        { kind: 'node', nodeId: 'this-machine' },
    ])
    assert.deepEqual(plain(nodeSnoozeScopes('node-a', 'this-machine', 'paired-1')), [
        { kind: 'node', nodeId: 'node-a' },
    ])
})

test('a node that is no longer listed is rejected without snoozing anything', async () => {
    const { saved, snooze } = endpoint()
    await assert.rejects(snooze.run(action('ghost')), /no longer listed/)
    assert.deepEqual(saved, [])
})

test('a failing save is passed on so the panel can show an error', async () => {
    const snooze = createPanelSnooze({
        localNodeId: 'this-machine',
        quickSnooze: () => Promise.reject(new Error('server down')),
        describeNode: () => undefined,
    })
    await assert.rejects(snooze.run(action()), /server down/)
})

function fakeTimers() {
    const timers = new Map()
    let next = 1
    return {
        timers,
        setTimer: (callback, delayMs) => (timers.set(next, { callback, delayMs }), next++),
        clearTimer: (handle) => timers.delete(handle),
        fire: () => {
            for (const [handle, { callback }] of [...timers]) {
                timers.delete(handle)
                callback()
            }
        },
    }
}

test('a notice is shown with a limited lifetime and disappears by itself', () => {
    const clock = fakeTimers()
    const changes = []
    const notice = createTransientNotice(
        () => changes.push(notice.current()),
        undefined,
        clock.setTimer,
        clock.clearTimer,
    )
    notice.show({ tone: 'info', text: 'Snoozed.' })
    assert.deepEqual(plain(notice.current()), { tone: 'info', text: 'Snoozed.' })
    assert.equal([...clock.timers.values()][0].delayMs, SNOOZE_NOTICE_MS)
    clock.fire()
    assert.equal(notice.current(), undefined)
    assert.equal(changes.length, 2)
})

test('a newer notice replaces the older one and restarts the lifetime', () => {
    const clock = fakeTimers()
    const notice = createTransientNotice(() => undefined, 1000, clock.setTimer, clock.clearTimer)
    notice.show({ tone: 'info', text: 'first' })
    notice.show({ tone: 'error', text: 'second' })
    assert.equal(clock.timers.size, 1)
    assert.equal(notice.current().text, 'second')
})

test('disposing cancels the pending expiry and clears the notice', () => {
    const clock = fakeTimers()
    let changes = 0
    const notice = createTransientNotice(() => changes++, 1000, clock.setTimer, clock.clearTimer)
    notice.show({ tone: 'info', text: 'x' })
    notice.dispose()
    assert.equal(clock.timers.size, 0)
    assert.equal(notice.current(), undefined)
    assert.equal(changes, 1)
})

test('the palette offers one snooze entry that turns into resume while everything is snoozed', () => {
    const calls = []
    const build = (everythingSnoozed) =>
        buildSnoozeEntries({
            everythingSnoozed,
            snooze: () => calls.push('snooze'),
            resume: () => calls.push('resume'),
        })
    const [snooze] = build(false)
    assert.equal(snooze.id, 'action:snooze-alerts')
    assert.equal(snooze.title, 'Snooze alerts for 1 hour')
    assert.equal(snooze.icon, 'snooze')
    assert.deepEqual(plain(snooze.availability()), { enabled: true })
    snooze.run()
    const [resume] = build(true)
    assert.equal(resume.id, 'action:resume-alerts')
    assert.equal(resume.title, 'Resume alerts')
    resume.run()
    assert.deepEqual(calls, ['snooze', 'resume'])
    assert.ok(snooze.keywords.includes('mute') && resume.keywords.includes('unmute'))
})
