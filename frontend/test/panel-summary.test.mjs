import assert from 'node:assert/strict'
import test from 'node:test'
import * as shared from '@fullstack-starter/shared'
import * as workspacePanel from '@fullstack-starter/shared/workspace-panel'
import { loadTs, plain } from './support/load-ts.mjs'

const source = (name) => new URL(`../src/components/desktop/${name}`, import.meta.url)
const requests = []
const monitorData = {
    monitor: async (path) => {
        requests.push(path)
        return { incidents: [] }
    },
}
const desktopStub = {
    localNodeId: 'this-machine',
    utilizationMetrics: ['cpu', 'gpu', 'memory'],
    extraTrayMetrics: ['network', 'power', 'temperature', 'storage', 'system'],
}
const summary = loadTs(source('panel-summary.ts'), {
    '@fullstack-starter/shared': shared,
    '@/components/monitor/data': monitorData,
    '@/lib/native/desktop': desktopStub,
})
const panelData = loadTs(source('panel-data.ts'), {
    '@fullstack-starter/shared': shared,
    '@/components/monitor/data': {
        ...monitorData,
        online: (at) => at === 'fresh',
        monitor: (...call) => monitorData.monitor(...call),
    },
    '@/lib/native/desktop': desktopStub,
})
const signals = loadTs(source('panel-signals.ts'), { '@fullstack-starter/shared/workspace-panel': workspacePanel })

const rules = (overrides = {}) => ({
    ...workspacePanel.normalizeAlertPreferences({}),
    disk: false,
    upload: false,
    download: false,
    restarts: false,
    ...overrides,
})
const abort = new AbortController().signal

test('the selection always carries utilization and adds only what the tray or an enabled rule reads', () => {
    assert.deepEqual(plain(summary.panelFeedSelection([], rules())), {
        metrics: ['cpu', 'gpu', 'memory'],
        workloads: false,
    })
    assert.deepEqual(plain(summary.panelFeedSelection(['cpu', 'power', 'system'], rules())).metrics, [
        'cpu',
        'gpu',
        'memory',
        'power',
        'system',
    ])
    const alerting = plain(summary.panelFeedSelection([], rules({ disk: true, upload: true, restarts: true })))
    assert.deepEqual(alerting.metrics, ['cpu', 'gpu', 'memory', 'storage', 'network'])
    assert.equal(alerting.workloads, true)
})

function sources({ live } = {}) {
    const calls = { tree: 0, alerts: 0 }
    let clock = 1_000_000
    const reader = summary.createPanelSummary({
        feed: { read: () => live?.() },
        pollTree: async () => {
            calls.tree += 1
            return { nodes: [{ id: 'polled' }] }
        },
        pollAlerts: async () => {
            calls.alerts += 1
            return [{ nodeId: 'polled', rule: 'cpu' }]
        },
        now: () => clock,
    })
    return { reader, calls, tick: (ms) => (clock += ms) }
}

test('a live feed answers without a single request and supplies the server alerts', async () => {
    const view = { nodes: [{ id: 'live' }], alerts: [{ nodeId: 'live', rule: 'memory' }] }
    const { reader, calls } = sources({ live: () => view })
    assert.deepEqual(plain(await reader.readTree(abort)), { nodes: [{ id: 'live' }] })
    assert.deepEqual(plain(reader.firingAlerts()), [{ nodeId: 'live', rule: 'memory' }])
    assert.deepEqual(calls, { tree: 0, alerts: 0 })
})

test('without a live feed the summary API answers and the alerts are read at most every thirty seconds', async () => {
    const { reader, calls, tick } = sources()
    assert.deepEqual(plain(await reader.readTree(abort)), { nodes: [{ id: 'polled' }] })
    assert.deepEqual(plain(reader.firingAlerts()), [{ nodeId: 'polled', rule: 'cpu' }])
    tick(summary.PANEL_ALERT_POLL_MS - 1)
    await reader.readTree(abort)
    assert.deepEqual(calls, { tree: 2, alerts: 1 })
    tick(1)
    await reader.readTree(abort)
    assert.deepEqual(calls, { tree: 3, alerts: 2 })
})

test('a feed that is lost falls back to polling and a failing alert read keeps the last known alerts', async () => {
    let view = { nodes: [], alerts: [{ nodeId: 'live', rule: 'memory' }] }
    const calls = { tree: 0 }
    const reader = summary.createPanelSummary({
        feed: { read: () => view },
        pollTree: async () => {
            calls.tree += 1
            return { nodes: [] }
        },
        pollAlerts: async () => {
            throw new Error('overview failed')
        },
        now: () => 5_000_000,
    })
    await reader.readTree(abort)
    view = undefined
    await reader.readTree(abort)
    assert.equal(calls.tree, 1)
    assert.deepEqual(plain(reader.firingAlerts()), [{ nodeId: 'live', rule: 'memory' }])
})

test('firing alerts are read from the overview without the pending incidents', async () => {
    requests.length = 0
    const incident = (state, rule) => ({
        nodeId: null,
        nodeName: 'n',
        rule,
        state,
        episode: 1,
        since: null,
        value: null,
    })
    monitorData.monitor = async (path) => {
        requests.push(path)
        return { incidents: [incident('firing', 'cpu'), incident('pending', 'memory'), incident('ok', 'disk')] }
    }
    assert.deepEqual(plain(await summary.pollFiringAlerts(abort)), [{ nodeId: null, rule: 'cpu' }])
    assert.deepEqual(requests, ['/alerts/overview?events=1'])
})

test('server alerts show on listed nodes only, and the paired copy shows on this machine', () => {
    const alerts = [
        { nodeId: 'remote', rule: 'cpu' },
        { nodeId: 'paired', rule: 'memory' },
        { nodeId: null, rule: 'quota' },
        { nodeId: 'unlisted', rule: 'cpu' },
    ]
    const source = signals.createServerActiveAlerts(
        () => alerts,
        () => 'paired',
        'this-machine',
    )
    assert.deepEqual(plain(source.read(['this-machine', 'remote'])), [
        { nodeId: 'remote', rule: 'cpu' },
        { nodeId: 'this-machine', rule: 'memory' },
    ])
    const unpaired = signals.createServerActiveAlerts(
        () => alerts,
        () => undefined,
        'this-machine',
    )
    assert.deepEqual(plain(unpaired.read(['this-machine', 'remote'])), [{ nodeId: 'remote', rule: 'cpu' }])
})

test('merged alert sources list an alert once and stay bounded', () => {
    const local = signals.createLocalActiveAlerts(() => [
        { id: 'a', rule: 'cpu', status: 'firing' },
        { id: 'b', rule: 'cpu', status: 'resolved' },
    ])
    const server = {
        read: () => [
            { nodeId: 'a', rule: 'cpu' },
            { nodeId: 'b', rule: 'disk' },
        ],
    }
    assert.deepEqual(plain(signals.mergeActiveAlerts(local, server).read(['a', 'b'])), [
        { nodeId: 'a', rule: 'cpu' },
        { nodeId: 'b', rule: 'disk' },
    ])
    const flood = { read: () => Array.from({ length: 1000 }, (_, index) => ({ nodeId: 'a', rule: `r${index}` })) }
    assert.equal(signals.mergeActiveAlerts(flood).read(['a']).length, workspacePanel.maxActiveAlerts)
})

test('the panel reads its nodes from the live feed without any request, offline and removed nodes included', async () => {
    requests.length = 0
    monitorData.monitor = async (path) => {
        requests.push(path)
        throw new Error('no request expected')
    }
    const node = (n, extra = {}) => ({
        id: `node-${n}`,
        name: `Node ${n}`,
        platform: 'linux',
        folderId: null,
        position: n,
        lastSeen: 'fresh',
        sampleAt: 'fresh',
        state: 'live',
        utilization: { cpu: n * 10, gpu: null, memory: 5 },
        ...extra,
    })
    let nodes = [node(1), node(2, { lastSeen: 'stale', sampleAt: 'stale', state: 'offline' })]
    const reader = summary.createPanelSummary({
        feed: { read: () => ({ nodes, alerts: [] }) },
        pollTree: async () => assert.fail('the summary API must not be asked while the feed is live'),
        pollAlerts: async () => assert.fail('the alert overview must not be asked while the feed is live'),
    })
    const read = () =>
        panelData.readPanelNodes({
            pins: [],
            favoriteIds: new Set(),
            groups: [],
            alerts: rules(),
            signal: abort,
            readTree: reader.readTree,
        })
    const first = plain(await read())
    assert.deepEqual(
        first.map(({ id, status, values }) => [id, status, values.cpu]),
        [
            ['node-1', 'Live', 10],
            ['node-2', 'Offline', null],
        ],
    )
    nodes = [node(2)]
    assert.deepEqual(
        plain(await read()).map(({ id, status }) => [id, status]),
        [['node-2', 'Live']],
    )
    assert.deepEqual(requests, [])
})
