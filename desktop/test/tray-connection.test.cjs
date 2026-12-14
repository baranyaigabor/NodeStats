/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { localNodeId, normalizeSnapshot, trayConnection } = require('../src/tray/snapshot.cjs')

const published = (overrides = {}) => ({
    signedIn: true,
    account: 'alice',
    phase: 'ready',
    nodes: [
        { id: localNodeId, name: 'This machine', status: 'Live' },
        { id: 'remote-1', name: 'Remote', status: 'Live' },
    ],
    activeAlerts: [{ nodeId: 'remote-1', rule: 'cpu' }],
    ...overrides,
})

test('a signed out state needs no vouching whatever the account session says', () => {
    assert.equal(trayConnection({ signedIn: false }, null, 'signed-out'), 'current')
    assert.equal(trayConnection(undefined, null, 'signed-out'), 'current')
})

test('a signed in state follows the verification of the shell', () => {
    assert.equal(trayConnection(published(), 'alice', 'verified'), 'current')
    assert.equal(trayConnection(published(), 'alice', 'stale'), 'stale')
    assert.equal(trayConnection(published(), null, 'signed-out'), 'unverified')
    assert.equal(trayConnection(published(), null, 'stale'), 'unverified')
})

test('a current connection publishes the state as the renderer sent it', () => {
    const snapshot = normalizeSnapshot(published({ phase: 'loading' }))
    assert.equal(snapshot.phase, 'loading')
    assert.equal(snapshot.signedIn, true)
    assert.equal(snapshot.account, 'alice')
    assert.deepEqual(
        snapshot.nodes.map(({ id }) => id),
        [localNodeId, 'remote-1'],
    )
    assert.equal(normalizeSnapshot(published(), 'current').phase, 'ready')
})

test('a stale connection keeps every node and the account but reports that refreshing failed', () => {
    for (const phase of ['ready', 'loading', 'error', undefined]) {
        const snapshot = normalizeSnapshot(published({ phase }), 'stale')
        assert.equal(snapshot.phase, 'error', String(phase))
        assert.equal(snapshot.signedIn, true)
        assert.equal(snapshot.account, 'alice')
        assert.deepEqual(
            snapshot.nodes.map(({ id }) => id),
            [localNodeId, 'remote-1'],
        )
        assert.equal(snapshot.activeAlerts.length, 1)
    }
})

test('an unverified connection falls back to this machine only and reports the failure', () => {
    const snapshot = normalizeSnapshot(published(), 'unverified')
    assert.equal(snapshot.phase, 'error')
    assert.equal(snapshot.signedIn, false)
    assert.equal(snapshot.account, null)
    assert.deepEqual(
        snapshot.nodes.map(({ id }) => id),
        [localNodeId],
    )
    assert.deepEqual(snapshot.activeAlerts, [])
})
