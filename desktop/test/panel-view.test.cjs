/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the shared panel presentation. */
const assert = require('node:assert/strict')
const { test } = require('node:test')

const panel = require('../src/workspace-panel.cjs')

const minute = 60_000
const now = Date.parse('2026-01-01T12:00:00Z')
const ago = (milliseconds) => new Date(now - milliseconds).toISOString()
const plain = (value) => JSON.parse(JSON.stringify(value))

function node(overrides = {}) {
    return { id: 'node-a', name: 'Alpha', status: 'Live', favorite: false, values: { cpu: 20 }, ...overrides }
}

test('percent readings change color from 85 and turn critical from 90', () => {
    assert.equal(panel.readingLevel('%', 84.9), 'normal')
    assert.equal(panel.readingLevel('%', 85), 'warning')
    assert.equal(panel.readingLevel('%', 89.9), 'warning')
    assert.equal(panel.readingLevel('%', 90), 'critical')
    assert.equal(panel.readingLevel('%', 100), 'critical')
})

test('temperature uses its own limits and the other units never change color', () => {
    assert.equal(panel.readingLevel('°C', 79), 'normal')
    assert.equal(panel.readingLevel('°C', 80), 'warning')
    assert.equal(panel.readingLevel('°C', 90), 'critical')
    for (const unit of ['W', 'B/s', 's', 'RPM', '']) assert.equal(panel.readingLevel(unit, 5000), 'normal', unit)
})

test('missing and non-finite readings are never highlighted', () => {
    for (const value of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY])
        assert.equal(panel.readingLevel('%', value), 'normal')
})

test('elapsed time uses the largest whole unit', () => {
    const cases = [
        [0, '<1m'],
        [59_999, '<1m'],
        [minute, '1m'],
        [59 * minute, '59m'],
        [60 * minute, '1h'],
        [23 * 60 * minute + 59 * minute, '23h'],
        [24 * 60 * minute, '1d'],
        [72 * 60 * minute, '3d'],
        [-5 * minute, '<1m'],
        [Number.NaN, '<1m'],
    ]
    for (const [milliseconds, text] of cases)
        assert.equal(panel.formatElapsed(milliseconds), text, String(milliseconds))
})

test('an offline node shows how long ago it was last seen', () => {
    assert.equal(panel.statusText({ status: 'Offline', lastSeen: ago(5 * minute) }, now), 'Offline · 5m ago')
    assert.equal(panel.statusText({ status: 'Offline', lastSeen: ago(3 * 60 * minute) }, now), 'Offline · 3h ago')
    assert.equal(panel.statusText({ status: 'Offline', lastSeen: ago(10_000) }, now), 'Offline · <1m ago')
    assert.equal(
        panel.statusText({ status: 'Offline', lastSeen: new Date(now + minute).toISOString() }, now),
        'Offline · <1m ago',
    )
})

test('status text falls back to the plain status without a usable last seen time', () => {
    assert.equal(panel.statusText({ status: 'Offline' }, now), 'Offline')
    assert.equal(panel.statusText({ status: 'Offline', lastSeen: 'yesterday' }, now), 'Offline')
    assert.equal(panel.statusText({ status: 'Offline', lastSeen: null }, now), 'Offline')
    assert.equal(panel.statusText({ status: 'Live', lastSeen: ago(minute) }, now), 'Live')
    assert.equal(panel.statusText({ status: 'Paired', lastSeen: ago(minute) }, now), 'Paired')
})

test('pins keep distinct identifiers in order and never exceed three', () => {
    assert.deepEqual(panel.normalizePins(['a', 'b', 'a', 'c', 'd']), ['a', 'b', 'c'])
    assert.deepEqual(panel.normalizePins(['a', 7, '', null, 'x'.repeat(129), 'b']), ['a', 'b'])
    for (const raw of [undefined, null, 'a', 5, {}]) assert.deepEqual(panel.normalizePins(raw), [])
})

test('the legacy single pinned node becomes the first pin and the migration is idempotent', () => {
    assert.deepEqual(panel.migratePins({ pinnedNode: 'node-a' }), ['node-a'])
    assert.deepEqual(panel.migratePins({ pinnedNode: '' }), [])
    assert.deepEqual(panel.migratePins({}), [])
    const migrated = panel.migratePins({ pinnedNode: 'node-a' })
    assert.deepEqual(panel.migratePins({ pinnedNode: 'node-a', pinnedNodes: migrated }), migrated)
    assert.deepEqual(
        panel.migratePins({ pinnedNode: panel.legacyPinnedNode(migrated, 'this-machine'), pinnedNodes: migrated }),
        migrated,
    )
})

test('a saved pin list wins over the legacy field, even when it is empty', () => {
    assert.deepEqual(panel.migratePins({ pinnedNode: 'old', pinnedNodes: ['x', 'y'] }), ['x', 'y'])
    assert.deepEqual(panel.migratePins({ pinnedNode: 'old', pinnedNodes: [] }), [])
    assert.deepEqual(panel.migratePins({ pinnedNode: 'old', pinnedNodes: ['x', 'x', 'y', 'z', 'w'] }), ['x', 'y', 'z'])
})

test('the legacy field for older versions is the first remote pin', () => {
    assert.equal(panel.legacyPinnedNode(['this-machine', 'node-b'], 'this-machine'), 'node-b')
    assert.equal(panel.legacyPinnedNode(['this-machine'], 'this-machine'), '')
    assert.equal(panel.legacyPinnedNode([], 'this-machine'), '')
})

test('pinning adds at the end, unpinning removes, and a full list refuses a fourth pin', () => {
    assert.deepEqual(panel.togglePin(['a'], 'b', true), ['a', 'b'])
    assert.deepEqual(panel.togglePin(['a', 'b'], 'a', false), ['b'])
    assert.deepEqual(panel.togglePin(['a', 'b', 'c'], 'd', true), ['a', 'b', 'c'])
    assert.deepEqual(panel.togglePin(['a', 'b', 'c'], 'b', true), ['a', 'c', 'b'])
    assert.deepEqual(panel.togglePin(['a'], 'missing', false), ['a'])
})

test('featuring a node replaces the previous featured pin and keeps the list bounded', () => {
    assert.deepEqual(panel.featurePin(['old', 'b'], 'new', 'old'), ['new', 'b'])
    assert.deepEqual(panel.featurePin(['a', 'b', 'c'], 'new', ''), ['new', 'a', 'b'])
    assert.deepEqual(panel.featurePin(['old', 'b'], '', 'old'), ['b'])
    assert.deepEqual(panel.featurePin(['a', 'b'], 'b', ''), ['b', 'a'])
})

test('pruning drops pins of deleted nodes and keeps the pins of offline ones', () => {
    const known = new Set(['this-machine', 'offline-node'])
    assert.deepEqual(panel.prunePins(['deleted', 'offline-node', 'this-machine'], known), [
        'offline-node',
        'this-machine',
    ])
    assert.deepEqual(panel.prunePins([], known), [])
})

test('pinned nodes move to the front in pin order and the rest keep their order', () => {
    const nodes = ['a', 'b', 'c', 'd'].map((id) => ({ id }))
    assert.deepEqual(
        panel.orderByPins(nodes, ['c', 'gone', 'a']).map(({ id }) => id),
        ['c', 'a', 'b', 'd'],
    )
    assert.deepEqual(
        panel.orderByPins(nodes, []).map(({ id }) => id),
        ['a', 'b', 'c', 'd'],
    )
})

test('active alerts are validated and bounded', () => {
    const valid = Array.from({ length: 300 }, (_, index) => ({ nodeId: `n${index}`, rule: 'cpu', extra: true }))
    const result = panel.normalizeActiveAlerts([...valid, { nodeId: '', rule: 'cpu' }, { nodeId: 'x' }, null])
    assert.equal(result.length, panel.maxActiveAlerts)
    assert.deepEqual(plain(result[0]), { nodeId: 'n0', rule: 'cpu' })
    assert.deepEqual(panel.normalizeActiveAlerts('nope'), [])
})

test('the snooze request is a typed one hour action from the quick panel', () => {
    assert.deepEqual(plain(panel.quickPanelSnooze()), { type: 'snooze', minutes: 60, source: 'quick-panel' })
    assert.deepEqual(plain(panel.quickPanelSnooze('node-a')), {
        type: 'snooze',
        minutes: 60,
        source: 'quick-panel',
        nodeId: 'node-a',
    })
})

test('the presented panel flags pinned nodes, drops deleted pins and orders nothing by itself', () => {
    const presented = panel.presentPanel(
        {
            signedIn: true,
            metrics: ['cpu'],
            pins: ['deleted', 'node-b', 'node-a'],
            nodes: [node(), node({ id: 'node-b', name: 'Beta' })],
        },
        now,
    )
    assert.deepEqual(plain(presented.pins), ['node-b', 'node-a'])
    assert.equal(presented.pinLimit, 3)
    assert.deepEqual(
        presented.nodes.map(({ id, pinned }) => [id, pinned]),
        [
            ['node-a', true],
            ['node-b', true],
        ],
    )
})

test('the presented panel shows offline elapsed time and keeps the offline pin', () => {
    const presented = panel.presentPanel(
        {
            signedIn: true,
            pins: ['node-b'],
            nodes: [node(), node({ id: 'node-b', name: 'Beta', status: 'Offline', lastSeen: ago(12 * minute) })],
        },
        now,
    )
    const offline = presented.nodes.find(({ id }) => id === 'node-b')
    assert.equal(offline.status, 'Offline')
    assert.equal(offline.statusText, 'Offline · 12m ago')
    assert.equal(offline.pinned, true)
})

test('the presented panel marks readings with their highlight level', () => {
    const presented = panel.presentPanel(
        {
            signedIn: true,
            metrics: ['cpu', 'memory', 'temperature', 'power', 'network'],
            nodes: [
                node({
                    values: { cpu: 91, memory: 86 },
                    readings: {
                        temperature: { value: 82, unit: '°C' },
                        power: { value: 450, unit: 'W' },
                        network: { value: 900_000_000, unit: 'B/s' },
                    },
                }),
            ],
        },
        now,
    )
    const levels = Object.fromEntries(Object.entries(presented.nodes[0].readings).map(([id, { level }]) => [id, level]))
    assert.deepEqual(levels, {
        cpu: 'critical',
        memory: 'warning',
        temperature: 'warning',
        power: 'normal',
        network: 'normal',
    })
    assert.equal(presented.nodes[0].readings.cpu.text, '91%')
    assert.equal(presented.nodes[0].readings.network.text, '858.3 MiB/s')
})

test('missing readings stay unavailable and normal', () => {
    const presented = panel.presentPanel({ signedIn: true, metrics: ['power'], nodes: [node()] }, now)
    assert.deepEqual(plain(presented.nodes[0].readings.power), { text: '—', percent: null, level: 'normal' })
})

test('the alert dot follows the active alerts of displayed nodes', () => {
    const base = { signedIn: true, nodes: [node(), node({ id: 'node-b' })] }
    assert.equal(panel.presentPanel(base, now).alertActive, false)
    const alerting = panel.presentPanel({ ...base, activeAlerts: [{ nodeId: 'node-b', rule: 'cpu' }] }, now)
    assert.equal(alerting.alertActive, true)
    assert.deepEqual(
        alerting.nodes.map(({ id, alerting: active }) => [id, active]),
        [
            ['node-a', false],
            ['node-b', true],
        ],
    )
    const orphan = panel.presentPanel({ ...base, activeAlerts: [{ nodeId: 'deleted', rule: 'cpu' }] }, now)
    assert.equal(orphan.alertActive, false)
})

test('snooze availability defaults to unavailable', () => {
    assert.equal(panel.presentPanel({ signedIn: true }, now).snoozeAvailable, false)
    assert.equal(panel.presentPanel({ signedIn: true, snooze: { available: true } }, now).snoozeAvailable, true)
    assert.equal(panel.presentPanel({ signedIn: true }, now).snoozeNotice, null)
    const notice = { tone: 'info', text: 'Snoozed all alerts for 1 hour.' }
    assert.deepEqual(
        plain(panel.presentPanel({ signedIn: true, snooze: { available: true, notice } }, now).snoozeNotice),
        notice,
    )
})

test('every selectable top bar metric has a label and a reading', () => {
    const metrics = ['cpu', 'gpu', 'memory', 'network', 'power', 'temperature']
    const presented = panel.presentPanel({ signedIn: true, metrics, nodes: [node()] }, now)
    assert.deepEqual(
        presented.metrics.map(({ label }) => label),
        ['CPU', 'GPU', 'RAM', 'Net RX', 'Power', 'Temp'],
    )
    assert.deepEqual(Object.keys(presented.nodes[0].readings), metrics)
})

test('presented details format processes, rates and the temperature', () => {
    const process = (pid, cpu, memory) => ({ pid, started: '1', name: `p${pid}`, cpu, memory, canQuit: true })
    const presented = panel.presentDetails({
        nodeId: 'node-a',
        status: 'ready',
        processes: {
            byCpu: [process(1, 41.26, 2 * 1024 ** 3), process(2, 9, 512), process(3, 1, 1), process(4, 0, 0)],
            byMemory: [process(2, 9, 3 * 1024 ** 3)],
        },
        workloads: {
            total: 4,
            running: 3,
            failed: [{ id: 'workload.docker.aaaaaaaaaaaa', name: 'db', canRestart: true }],
        },
        temperature: 91,
        download: 1536,
        upload: null,
    })
    assert.equal(presented.processes.byCpu.length, 3)
    assert.deepEqual(plain(presented.processes.byCpu[0]), {
        pid: 1,
        started: '1',
        name: 'p1',
        cpuText: '41.3%',
        memoryText: '2 GiB',
        canQuit: true,
    })
    assert.equal(presented.processes.byCpu[1].memoryText, '512 B')
    assert.equal(presented.workloads.summary, '3 of 4 running')
    assert.deepEqual(plain(presented.temperature), { text: '91 °C', level: 'critical' })
    assert.deepEqual(plain(presented.network), { download: '1.5 KiB/s', upload: '—' })
})

test('presented details keep reasons and report missing sections as absent', () => {
    const presented = panel.presentDetails({
        nodeId: 'node-a',
        status: 'ready',
        processes: { byCpu: [], byMemory: [], reason: 'Task Manager is not available on this node.' },
        workloads: { total: 0, running: 0, failed: [], reason: 'Workload controls are off.' },
        busy: true,
        notice: { tone: 'error', text: 'Could not submit the request.' },
    })
    assert.equal(presented.processes.reason, 'Task Manager is not available on this node.')
    assert.equal(presented.workloads.summary, 'No workloads')
    assert.equal(presented.workloads.reason, 'Workload controls are off.')
    assert.equal(presented.temperature, null)
    assert.equal(presented.busy, true)
    assert.deepEqual(plain(presented.notice), { tone: 'error', text: 'Could not submit the request.' })
    const offline = panel.presentDetails({ nodeId: 'node-a', status: 'offline', message: 'Offline.' })
    assert.equal(offline.processes, undefined)
    assert.equal(offline.message, 'Offline.')
})
