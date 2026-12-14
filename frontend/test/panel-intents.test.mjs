import assert from 'node:assert/strict'
import test from 'node:test'
import * as workspacePanel from '@fullstack-starter/shared/workspace-panel'
import { loadTs, plain } from './support/load-ts.mjs'

const { connectPanelIntents } = loadTs(new URL('../src/components/desktop/panel-intents.ts', import.meta.url), {
    '@fullstack-starter/shared/workspace-panel': workspacePanel,
})

const snoozed = { tone: 'info', text: 'Snoozed all alerts for 1 hour.' }

function fixture({ snooze = { available: false, run: async () => snoozed }, withVisibility = true } = {}) {
    const log = []
    const listeners = {}
    const session = {
        open: (id) => log.push(['open', id]),
        run: async (id, action) => {
            log.push(['run', id])
            log.push(['outcome', plain(await action())])
        },
        stop: () => log.push(['stop']),
        activeNode: () => null,
    }
    const actions = {
        quitProcess: async (...args) => (log.push(['quit', ...args]), { tone: 'info', text: 'quit' }),
        restartTarget: async (...args) => (log.push(['restart', ...args]), { tone: 'info', text: 'restart' }),
        changePin: (...args) => log.push(['pin', ...args]),
        snooze,
        reportSnooze: (notice) => log.push(['snooze-result', plain(notice)]),
    }
    const source = {
        onIntent(listener) {
            listeners.intent = listener
            return () => log.push(['unsubscribe-intent'])
        },
        ...(withVisibility
            ? {
                  onPanelVisible(listener) {
                      listeners.visible = listener
                      return () => log.push(['unsubscribe-visible'])
                  },
              }
            : {}),
    }
    const disconnect = connectPanelIntents({ source, session, actions })
    return { log, listeners, disconnect }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

test('card intents open and release the details session', () => {
    const { log, listeners } = fixture()
    listeners.intent({ kind: 'details', nodeId: 'node-a' })
    listeners.intent({ kind: 'details', nodeId: null })
    assert.deepEqual(log, [
        ['open', 'node-a'],
        ['open', null],
    ])
})

test('Kill and Restart run through the session with the same arguments the panel sent', async () => {
    const { log, listeners } = fixture()
    listeners.intent({ kind: 'kill', nodeId: 'node-a', pid: 42, started: '100' })
    listeners.intent({ kind: 'restart', nodeId: 'node-a', target: 'workload.docker.0123456789ab' })
    await settle()
    assert.deepEqual(log, [
        ['run', 'node-a'],
        ['quit', 'node-a', 42, '100'],
        ['run', 'node-a'],
        ['restart', 'node-a', 'workload.docker.0123456789ab'],
        ['outcome', { tone: 'info', text: 'quit' }],
        ['outcome', { tone: 'info', text: 'restart' }],
    ])
})

test('pin intents change the pins without touching the session', () => {
    const { log, listeners } = fixture()
    listeners.intent({ kind: 'pin', nodeId: 'node-a', pinned: true })
    assert.deepEqual(log, [['pin', 'node-a', true]])
})

test('snooze is ignored while the endpoint is unavailable', async () => {
    const { log, listeners } = fixture()
    listeners.intent({ kind: 'snooze' })
    await settle()
    assert.deepEqual(log, [])
})

test('snooze runs the one hour action for the account or the chosen node and reports the result', async () => {
    const requests = []
    const { log, listeners } = fixture({
        snooze: {
            available: true,
            run: async (action) => (requests.push(plain(action)), snoozed),
        },
    })
    listeners.intent({ kind: 'snooze' })
    listeners.intent({ kind: 'snooze', nodeId: 'node-a' })
    await settle()
    assert.deepEqual(requests, [
        { type: 'snooze', minutes: 60, source: 'quick-panel' },
        { type: 'snooze', minutes: 60, source: 'quick-panel', nodeId: 'node-a' },
    ])
    assert.deepEqual(log, [
        ['snooze-result', snoozed],
        ['snooze-result', snoozed],
    ])
})

test('a failing snooze endpoint is reported as an error notice instead of breaking the panel', async () => {
    const { log, listeners } = fixture({ snooze: { available: true, run: () => Promise.reject(new Error('nope')) } })
    listeners.intent({ kind: 'snooze' })
    await settle()
    assert.deepEqual(log, [['snooze-result', { tone: 'error', text: 'Could not snooze alerts.' }]])
})

test('hiding the panel stops the session while showing it does not', () => {
    const { log, listeners } = fixture()
    listeners.visible(true)
    assert.deepEqual(log, [])
    listeners.visible(false)
    assert.deepEqual(log, [['stop']])
})

test('disconnecting unsubscribes and stops the session, also without visibility events', () => {
    const full = fixture()
    full.disconnect()
    assert.deepEqual(full.log, [['unsubscribe-intent'], ['unsubscribe-visible'], ['stop']])
    const minimal = fixture({ withVisibility: false })
    minimal.disconnect()
    assert.deepEqual(minimal.log, [['unsubscribe-intent'], ['stop']])
})
