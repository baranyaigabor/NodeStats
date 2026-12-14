import assert from 'node:assert/strict'
import test from 'node:test'
import * as shared from '@fullstack-starter/shared'
import * as workspacePanel from '@fullstack-starter/shared/workspace-panel'
import { loadTs, plain } from './support/load-ts.mjs'

const source = (path) => new URL(`../src/${path}`, import.meta.url)
const desktopStub = {
    localNodeId: 'this-machine',
    utilizationMetrics: ['cpu', 'gpu', 'memory'],
    extraTrayMetrics: ['network', 'power', 'temperature', 'storage', 'system'],
}
const monitorData = { online: (at) => at === 'fresh', monitor: async () => undefined }
const panelData = loadTs(source('components/desktop/panel-data.ts'), {
    '@fullstack-starter/shared': shared,
    '@/components/monitor/data': monitorData,
    '@/lib/native/desktop': desktopStub,
})
const pins = loadTs(source('components/desktop/panel-pins.ts'), {
    '@fullstack-starter/shared/workspace-panel': workspacePanel,
    '@/lib/native/desktop': desktopStub,
    './panel-data': panelData,
})
const links = loadTs(source('components/desktop/panel-links.ts'), {})
const signals = loadTs(source('components/desktop/panel-signals.ts'), {
    '@fullstack-starter/shared/workspace-panel': workspacePanel,
})

function readPreferences(saved) {
    const desktop = loadTs(
        source('lib/native/desktop.ts'),
        {
            '@fullstack-starter/shared/workspace-panel': workspacePanel,
            '@fullstack-starter/shared': shared,
            './platform': { isDesktop: true },
            react: { useEffect() {}, useState: (initial) => [initial, () => {}], useSyncExternalStore: () => saved },
        },
        { window: { addEventListener() {}, removeEventListener() {} }, localStorage: { getItem: () => saved } },
    )
    return plain(desktop.useDesktopPreferences('user-1'))
}

const preferences = (overrides = {}) => ({ pinnedNode: '', pinnedNodes: [], favorites: [], ...overrides })
const entry = (id) => ({ id, name: id.toUpperCase(), status: 'Live', favorite: false, sampleAt: null, values: {} })

test('preferences saved before pin lists existed migrate the single pin', () => {
    const migrated = readPreferences(JSON.stringify({ pinnedNode: 'linux-prod' }))
    assert.deepEqual(migrated.pinnedNodes, ['linux-prod'])
    assert.equal(migrated.pinnedNode, 'linux-prod')
})

test('the migration is idempotent and keeps an existing pin list', () => {
    const once = readPreferences(JSON.stringify({ pinnedNode: 'linux-prod' }))
    const twice = readPreferences(JSON.stringify(once))
    assert.deepEqual(twice.pinnedNodes, once.pinnedNodes)
    const saved = readPreferences(JSON.stringify({ pinnedNode: 'old', pinnedNodes: ['a', 'b'] }))
    assert.deepEqual(saved.pinnedNodes, ['a', 'b'])
})

test('migrated pins are bounded, unique and free of malformed entries', () => {
    const saved = readPreferences(JSON.stringify({ pinnedNodes: ['a', 'a', 7, '', 'b', 'c', 'd'] }))
    assert.deepEqual(saved.pinnedNodes, ['a', 'b', 'c'])
    assert.deepEqual(readPreferences(JSON.stringify({ pinnedNode: 42 })).pinnedNodes, [])
    assert.deepEqual(readPreferences(null).pinnedNodes, [])
    assert.deepEqual(readPreferences('not json').pinnedNodes, [])
})

test('storing pins also keeps the legacy featured node for older versions', () => {
    const stored = plain(pins.withPins(preferences(), ['this-machine', 'linux-prod', 'db']))
    assert.deepEqual(stored.pinnedNodes, ['this-machine', 'linux-prod', 'db'])
    assert.equal(stored.pinnedNode, 'linux-prod')
    assert.equal(plain(pins.withPins(preferences(), ['this-machine'])).pinnedNode, '')
})

test('pinning appends, unpinning removes and the limit of three is enforced', () => {
    const base = preferences({ pinnedNodes: ['a'], pinnedNode: 'a' })
    assert.deepEqual(plain(pins.togglePinPreferences(base, 'b', true).pinnedNodes), ['a', 'b'])
    assert.deepEqual(plain(pins.togglePinPreferences(base, 'a', false).pinnedNodes), [])
    assert.equal(pins.togglePinPreferences(base, 'a', true), undefined)
    assert.equal(pins.togglePinPreferences(base, 'zzz', false), undefined)
    const full = preferences({ pinnedNodes: ['a', 'b', 'c'] })
    assert.equal(pins.togglePinPreferences(full, 'd', true), undefined)
})

test('pins of deleted nodes are pruned while offline and local pins stay', () => {
    const base = preferences({ pinnedNodes: ['gone', 'offline-node', 'this-machine'] })
    const pruned = pins.prunePinPreferences(base, new Set(['offline-node', 'this-machine']))
    assert.deepEqual(plain(pruned.pinnedNodes), ['offline-node', 'this-machine'])
    assert.equal(pruned.pinnedNode, 'offline-node')
    assert.equal(pins.prunePinPreferences(pruned, new Set(['offline-node', 'this-machine'])), undefined)
})

test('the panel order puts pins first in pin order, then this machine, then the rest', () => {
    const local = entry('this-machine')
    const remote = [entry('a'), entry('b'), entry('c')]
    const ids = (nodes) => nodes.map(({ id }) => id)
    assert.deepEqual(ids(pins.arrangePanelNodes(local, remote, [])), ['this-machine', 'a', 'b', 'c'])
    assert.deepEqual(ids(pins.arrangePanelNodes(local, remote, ['c', 'a'])), ['c', 'a', 'this-machine', 'b'])
    assert.deepEqual(ids(pins.arrangePanelNodes(local, remote, ['b', 'this-machine'])), ['b', 'this-machine', 'a', 'c'])
    assert.deepEqual(ids(pins.arrangePanelNodes(undefined, remote, ['ghost', 'b'])), ['b', 'a', 'c'])
})

test('a pin on the paired copy of this machine follows the local entry without duplicates', () => {
    const local = entry('this-machine')
    const remote = [entry('a')]
    const arranged = pins.arrangePanelNodes(local, remote, ['paired-id', 'this-machine', 'a'], new Set(['paired-id']))
    assert.deepEqual(
        arranged.map(({ id }) => id),
        ['this-machine', 'a'],
    )
    assert.deepEqual(plain(panelData.resolvePins(['paired-id', 'x'], new Set(['paired-id']))), ['this-machine', 'x'])
})

test('node links of the tray are followed for the signed-in account only', () => {
    assert.deepEqual(plain(links.resolveNodeLink('/?node=node-a&account=user-1', 'user-1')), {
        action: 'follow',
        path: '/?node=node-a',
    })
    assert.deepEqual(plain(links.resolveNodeLink('/?node=node-a&account=user-2', 'user-1')), { action: 'reject' })
    assert.deepEqual(plain(links.resolveNodeLink('/?node=node-a&account=user-1', undefined)), { action: 'reject' })
    assert.deepEqual(plain(links.resolveNodeLink('/?node=this-machine', undefined)), {
        action: 'follow',
        path: '/?node=this-machine',
    })
    assert.deepEqual(plain(links.resolveNodeLink('/prometheus', 'user-1')), { action: 'follow', path: '/prometheus' })
})

test('the account marker is removed while other query values and the hash are kept', () => {
    assert.deepEqual(plain(links.resolveNodeLink('/?account=user-1&node=a+b&view=fleet#top', 'user-1')), {
        action: 'follow',
        path: '/?node=a+b&view=fleet#top',
    })
})

test('the local active alerts source reports firing alerts of the requested nodes only', () => {
    const source = signals.createLocalActiveAlerts(() => [
        { id: 'node-a', rule: 'cpu', status: 'firing' },
        { id: 'node-a', rule: 'memory', status: 'resolved' },
        { id: 'node-b', rule: 'offline', status: 'firing' },
        { id: 'other', rule: 'cpu', status: 'firing' },
    ])
    assert.deepEqual(plain(source.read(['node-a', 'node-b'])), [
        { nodeId: 'node-a', rule: 'cpu' },
        { nodeId: 'node-b', rule: 'offline' },
    ])
    assert.deepEqual(plain(source.read([])), [])
})

test('the local active alerts source is bounded', () => {
    const records = Array.from({ length: workspacePanel.maxActiveAlerts + 50 }, (_, index) => ({
        id: 'node-a',
        rule: 'rule-' + index,
        status: 'firing',
    }))
    assert.equal(signals.createLocalActiveAlerts(() => records).read(['node-a']).length, workspacePanel.maxActiveAlerts)
})

test('snoozing is reported as unavailable until an alert engine endpoint exists', async () => {
    assert.equal(signals.unavailableSnooze.available, false)
    await assert.rejects(signals.unavailableSnooze.run(workspacePanel.quickPanelSnooze()), /not available/)
    assert.deepEqual(plain(workspacePanel.quickPanelSnooze()), { type: 'snooze', minutes: 60, source: 'quick-panel' })
})
