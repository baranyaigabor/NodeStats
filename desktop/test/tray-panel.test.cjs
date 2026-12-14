/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { test } = require('node:test')

const { normalizeDetails } = require('../src/tray/details.cjs')
const { normalizeIntent } = require('../src/tray/intents.cjs')
const { normalizeSnapshot } = require('../src/tray/snapshot.cjs')
const { workspaceNodePath } = require('../src/deep-links.cjs')
const { channelPayloads, hudFixture, setup, settle, snapshot } = require('./support/tray-harness.cjs')

const anchor = { x: 1500, y: 1050, width: 24, height: 30 }
const target = 'workload.docker.0123456789ab'
const plain = (value) => JSON.parse(JSON.stringify(value))

function twoNodes(overrides = {}) {
    return snapshot(20, {
        account: 'user-1',
        nodes: [
            { id: 'node-a', name: 'Alpha', status: 'Live', values: { cpu: 20, gpu: 10, memory: 30 } },
            { id: 'node-b', name: 'Beta', status: 'Offline', lastSeen: '2026-01-01T11:55:00Z', values: {} },
            { id: 'this-machine', name: 'This machine', status: 'Live', values: { cpu: 5 } },
        ],
        ...overrides,
    })
}

function intentRecorder(delivered = true) {
    const intents = []
    return {
        intents,
        onIntent(intent) {
            intents.push(plain(intent))
            return delivered
        },
    }
}

async function openPanel(fake) {
    fake.trays[0].emit('click', {}, anchor)
    await settle()
    return fake.windows[0]
}

test('intent messages keep only the fields of a known kind', () => {
    assert.deepEqual(normalizeIntent({ kind: 'details', nodeId: 'node-a', extra: 1 }), {
        kind: 'details',
        nodeId: 'node-a',
    })
    assert.deepEqual(normalizeIntent({ kind: 'details', nodeId: null }), { kind: 'details', nodeId: null })
    assert.deepEqual(normalizeIntent({ kind: 'kill', nodeId: 'node-a', pid: 42, started: '1700000000', extra: 1 }), {
        kind: 'kill',
        nodeId: 'node-a',
        pid: 42,
        started: '1700000000',
    })
    assert.deepEqual(normalizeIntent({ kind: 'restart', nodeId: 'node-a', target }), {
        kind: 'restart',
        nodeId: 'node-a',
        target,
    })
    assert.deepEqual(normalizeIntent({ kind: 'pin', nodeId: 'node-a', pinned: true }), {
        kind: 'pin',
        nodeId: 'node-a',
        pinned: true,
    })
    assert.deepEqual(normalizeIntent({ kind: 'hud', x: 1 }), { kind: 'hud' })
    assert.deepEqual(normalizeIntent({ kind: 'snooze', minutes: 9999 }), { kind: 'snooze' })
    assert.deepEqual(normalizeIntent({ kind: 'snooze', nodeId: 'node-a' }), { kind: 'snooze', nodeId: 'node-a' })
    assert.deepEqual(normalizeIntent({ kind: 'snooze', nodeId: null }), { kind: 'snooze' })
    assert.equal(normalizeIntent({ kind: 'snooze', nodeId: '../etc' }), null)
    assert.equal(normalizeIntent({ kind: 'snooze', nodeId: 7 }), null)
})

test('malformed intent messages are rejected', () => {
    const rejected = [
        undefined,
        null,
        'kill',
        {},
        { kind: 'unknown' },
        { kind: 'details', nodeId: 'bad id' },
        { kind: 'details' },
        { kind: 'kill', nodeId: 'node-a', pid: 0, started: '1' },
        { kind: 'kill', nodeId: 'node-a', pid: 2_147_483_648, started: '1' },
        { kind: 'kill', nodeId: 'node-a', pid: 1.5, started: '1' },
        { kind: 'kill', nodeId: 'node-a', pid: 1, started: 'abc' },
        { kind: 'kill', nodeId: 'node-a', pid: '1', started: '1' },
        { kind: 'restart', nodeId: 'node-a', target: 'workload.docker.xyz' },
        { kind: 'restart', nodeId: 'node-a', target: 'workload.vm.0123456789ab' },
        { kind: 'pin', nodeId: 'node-a', pinned: 'yes' },
        { kind: 'pin', nodeId: '../x', pinned: true },
    ]
    for (const raw of rejected) assert.equal(normalizeIntent(raw), null, JSON.stringify(raw))
})

test('published details are bounded and stripped of unknown fields', () => {
    const process = (pid) => ({
        pid,
        started: '1',
        name: 'proc\u0000ess',
        cpu: 3,
        memory: 1024,
        canQuit: true,
        secret: 'x',
    })
    const details = normalizeDetails({
        nodeId: 'node-a',
        status: 'ready',
        message: 'm'.repeat(500),
        processes: { byCpu: [1, 2, 3, 4, 5].map(process), byMemory: [process(9), { pid: -1 }, 'x'], reason: 'r' },
        workloads: {
            total: 6.5,
            running: 5,
            failed: [
                { id: target, name: 'db', canRestart: true },
                { id: 'workload.docker.zz', name: 'bad', canRestart: true },
                ...Array.from({ length: 6 }, () => ({ id: target, name: 'dup', canRestart: 1 })),
            ],
        },
        temperature: 'hot',
        download: 100,
        upload: Number.NaN,
        busy: 'yes',
        notice: { tone: 'error', text: 'Failed' },
        injected: true,
    })
    assert.equal(details.message.length, 200)
    assert.equal(details.processes.byCpu.length, 3)
    assert.equal(details.processes.byCpu[0].name, 'proc ess')
    assert.equal('secret' in details.processes.byCpu[0], false)
    assert.deepEqual(
        details.processes.byMemory.map(({ pid }) => pid),
        [9],
    )
    assert.equal(details.workloads.total, 0)
    assert.equal(details.workloads.failed.length, 3)
    assert.equal(details.workloads.failed[1].canRestart, false)
    assert.equal(details.temperature, null)
    assert.equal(details.download, 100)
    assert.equal(details.upload, null)
    assert.equal(details.busy, false)
    assert.deepEqual(details.notice, { tone: 'error', text: 'Failed' })
    assert.equal('injected' in details, false)
})

test('details without a valid node or status are rejected', () => {
    assert.equal(normalizeDetails({ nodeId: 'bad id', status: 'ready' }), null)
    assert.equal(normalizeDetails({ nodeId: 'node-a', status: 'weird' }), null)
    assert.equal(normalizeDetails(null), null)
    assert.equal(
        normalizeDetails({ nodeId: 'node-a', status: 'offline', notice: { tone: 'loud', text: 'x' } }).notice,
        undefined,
    )
})

test('the snapshot keeps last seen, pins, active alerts and the snooze state within bounds', () => {
    const normalized = normalizeSnapshot({
        signedIn: true,
        account: 'user-1',
        pins: ['node-a', 'node-b', 'node-a', 'node-c', 'node-d'],
        activeAlerts: [{ nodeId: 'node-a', rule: 'cpu' }, { nodeId: 7 }],
        snooze: { available: true, notice: { tone: 'info', text: 'Snoozed Alpha for 1 hour.' } },
        nodes: [
            { id: 'node-a', name: 'Alpha', status: 'Offline', lastSeen: '2026-01-01T11:55:00Z' },
            { id: 'node-b', name: 'Beta', lastSeen: 'whenever' },
        ],
    })
    assert.deepEqual(normalized.pins, ['node-a', 'node-b', 'node-c'])
    assert.deepEqual(normalized.activeAlerts, [{ nodeId: 'node-a', rule: 'cpu' }])
    assert.deepEqual(normalized.snooze, {
        available: true,
        notice: { tone: 'info', text: 'Snoozed Alpha for 1 hour.' },
    })
    assert.deepEqual(
        normalized.nodes.map(({ lastSeen }) => lastSeen),
        ['2026-01-01T11:55:00Z', null],
    )
})

test('a signed-out snapshot reports no active alerts and no snooze by default', () => {
    const normalized = normalizeSnapshot({ signedIn: false, activeAlerts: [{ nodeId: 'node-a', rule: 'cpu' }] })
    assert.deepEqual(normalized.activeAlerts, [])
    assert.deepEqual(normalized.pins, [])
    assert.deepEqual(normalized.snooze, { available: false, notice: undefined })
})

test('a snooze notice with an unknown tone, no text or control characters is cleaned or dropped', () => {
    const notice = (value) =>
        normalizeSnapshot({ signedIn: true, snooze: { available: true, notice: value } }).snooze.notice
    assert.equal(notice({ tone: 'loud', text: 'x' }), undefined)
    assert.equal(notice({ tone: 'info', text: '' }), undefined)
    assert.equal(notice({ tone: 'info' }), undefined)
    assert.deepEqual(notice({ tone: 'error', text: 'a\u0000b' + 'c'.repeat(400) }).text.length, 200)
    assert.equal(notice({ tone: 'error', text: 'a\u0000b' }).text, 'a b')
})

test('node links carry the node and the owning account', () => {
    assert.equal(workspaceNodePath({ nodeId: 'node-a', account: 'user-1' }), '/?node=node-a&account=user-1')
    assert.equal(workspaceNodePath({ nodeId: 'this-machine', account: null }), '/?node=this-machine')
    assert.equal(workspaceNodePath({ nodeId: 'node-a', account: 'a b&c' }), '/?node=node-a&account=a+b%26c')
    assert.equal(workspaceNodePath({ nodeId: 'node-a', account: 'x'.repeat(129) }), '/?node=node-a')
    assert.equal(workspaceNodePath({ nodeId: '../etc', account: 'user-1' }), null)
    assert.equal(workspaceNodePath({ nodeId: 42 }), null)
})

test('clicking a node name opens its page for the signed-in account, also from the tray menu', () => {
    const fake = setup()
    try {
        fake.tray.update(twoNodes())
        fake.tray.action('node', 'node-b')
        fake.tray.action('node', 'this-machine')
        fake.tray.action('node', 'unknown')
        assert.deepEqual(fake.actions, [
            ['open', '/?node=node-b&account=user-1'],
            ['open', '/?node=this-machine'],
        ])
    } finally {
        fake.restore()
    }
})

test('a signed-out tray links to the local machine without an account', () => {
    const fake = setup()
    try {
        fake.tray.update(normalizeSnapshot(twoNodes({ signedIn: false, account: undefined })))
        fake.tray.action('node', 'this-machine')
        fake.tray.action('node', 'node-a')
        assert.deepEqual(fake.actions, [['open', '/?node=this-machine']])
    } finally {
        fake.restore()
    }
})

test('opening a card forwards one details intent and clears older details', async () => {
    const recorder = intentRecorder()
    const fake = setup({ onIntent: recorder.onIntent })
    try {
        fake.tray.update(twoNodes())
        const window = await openPanel(fake)
        fake.tray.intent({ kind: 'details', nodeId: 'node-a' })
        assert.deepEqual(recorder.intents, [{ kind: 'details', nodeId: 'node-a' }])
        assert.equal(fake.tray.openCard(), 'node-a')
        assert.deepEqual(channelPayloads(window, 'tray:details').at(-1), ['tray:details', null])
    } finally {
        fake.restore()
    }
})

test('details published for the open card reach the panel as display text', async () => {
    const recorder = intentRecorder()
    const fake = setup({ onIntent: recorder.onIntent })
    try {
        fake.tray.update(twoNodes())
        const window = await openPanel(fake)
        fake.tray.intent({ kind: 'details', nodeId: 'node-a' })
        const accepted = fake.tray.setDetails({
            nodeId: 'node-a',
            status: 'ready',
            temperature: 91,
            download: 2048,
            processes: {
                byCpu: [{ pid: 7, started: '1', name: 'node', cpu: 12, memory: 1024 ** 2, canQuit: true }],
                byMemory: [],
            },
        })
        assert.equal(accepted, true)
        const [, presented] = channelPayloads(window, 'tray:details').at(-1)
        assert.equal(presented.temperature.text, '91 °C')
        assert.equal(presented.temperature.level, 'critical')
        assert.equal(presented.network.download, '2 KiB/s')
        assert.equal(presented.processes.byCpu[0].memoryText, '1 MiB')
    } finally {
        fake.restore()
    }
})

test('details for another card, for an unknown node or without an open card are ignored', async () => {
    const fake = setup({ onIntent: intentRecorder().onIntent })
    try {
        fake.tray.update(twoNodes())
        const window = await openPanel(fake)
        const details = (nodeId) => ({ nodeId, status: 'ready' })
        assert.equal(fake.tray.setDetails(details('node-a')), false)
        fake.tray.intent({ kind: 'details', nodeId: 'node-a' })
        const before = channelPayloads(window, 'tray:details').length
        assert.equal(fake.tray.setDetails(details('node-b')), false)
        assert.equal(fake.tray.setDetails({ nodeId: 'node-a', status: 'bogus' }), false)
        assert.equal(channelPayloads(window, 'tray:details').length, before)
        fake.tray.intent({ kind: 'details', nodeId: 'ghost' })
        assert.equal(fake.tray.openCard(), null)
    } finally {
        fake.restore()
    }
})

test('hiding the panel releases the open card so no detail requests continue', async () => {
    const recorder = intentRecorder()
    const fake = setup({ onIntent: recorder.onIntent })
    try {
        fake.tray.update(twoNodes())
        await openPanel(fake)
        fake.tray.intent({ kind: 'details', nodeId: 'node-a' })
        fake.tray.closePanel()
        assert.deepEqual(recorder.intents, [
            { kind: 'details', nodeId: 'node-a' },
            { kind: 'details', nodeId: null },
        ])
        assert.equal(fake.tray.openCard(), null)
        assert.equal(fake.tray.setDetails({ nodeId: 'node-a', status: 'ready' }), false)
    } finally {
        fake.restore()
    }
})

test('hiding a panel without an open card sends no details intent', async () => {
    const recorder = intentRecorder()
    const fake = setup({ onIntent: recorder.onIntent })
    try {
        fake.tray.update(twoNodes())
        await openPanel(fake)
        fake.tray.closePanel()
        assert.deepEqual(recorder.intents, [])
    } finally {
        fake.restore()
    }
})

test('a reopened panel starts collapsed and receives the latest state immediately', async () => {
    const fake = setup({ onIntent: intentRecorder().onIntent })
    try {
        fake.tray.update(twoNodes())
        const window = await openPanel(fake)
        fake.tray.intent({ kind: 'details', nodeId: 'node-a' })
        fake.tray.closePanel()
        fake.tray.update(twoNodes({ nodes: [{ id: 'node-a', name: 'Alpha', status: 'Live', values: { cpu: 77 } }] }))
        fake.clock.time += 1000
        fake.trays[0].emit('click', {}, anchor)
        await settle()
        assert.equal(fake.tray.openCard(), null)
        const [, state] = channelPayloads(window, 'tray:state').at(-1)
        assert.equal(state.nodes[0].readings.cpu.percent, 77)
    } finally {
        fake.restore()
    }
})

test('a card whose node disappears from the snapshot is released', async () => {
    const recorder = intentRecorder()
    const fake = setup({ onIntent: recorder.onIntent })
    try {
        fake.tray.update(twoNodes())
        await openPanel(fake)
        fake.tray.intent({ kind: 'details', nodeId: 'node-b' })
        fake.tray.update(snapshot(20, { account: 'user-1' }))
        assert.equal(fake.tray.openCard(), null)
        assert.deepEqual(recorder.intents.at(-1), { kind: 'details', nodeId: null })
    } finally {
        fake.restore()
    }
})

test('without a workspace window an opened card reports that details are unavailable', async () => {
    const fake = setup({ onIntent: intentRecorder(false).onIntent })
    try {
        fake.tray.update(twoNodes())
        const window = await openPanel(fake)
        fake.tray.intent({ kind: 'details', nodeId: 'node-a' })
        const [, presented] = channelPayloads(window, 'tray:details').at(-1)
        assert.equal(presented.status, 'unavailable')
        assert.match(presented.message, /Open the NodeStats window/)
    } finally {
        fake.restore()
    }
})

test('kill and restart are forwarded for known nodes only and fail visibly without a workspace', async () => {
    const recorder = intentRecorder()
    const fake = setup({ onIntent: recorder.onIntent })
    try {
        fake.tray.update(twoNodes())
        await openPanel(fake)
        fake.tray.intent({ kind: 'kill', nodeId: 'node-a', pid: 11, started: '5' })
        fake.tray.intent({ kind: 'restart', nodeId: 'node-a', target })
        fake.tray.intent({ kind: 'kill', nodeId: 'ghost', pid: 11, started: '5' })
        fake.tray.intent({ kind: 'kill', nodeId: 'node-a', pid: -1, started: '5' })
        assert.deepEqual(recorder.intents, [
            { kind: 'kill', nodeId: 'node-a', pid: 11, started: '5' },
            { kind: 'restart', nodeId: 'node-a', target },
        ])
    } finally {
        fake.restore()
    }

    const offline = setup({ onIntent: intentRecorder(false).onIntent })
    try {
        offline.tray.update(twoNodes())
        const window = await openPanel(offline)
        offline.tray.intent({ kind: 'details', nodeId: 'node-a' })
        offline.tray.intent({ kind: 'restart', nodeId: 'node-a', target })
        const [, presented] = channelPayloads(window, 'tray:details').at(-1)
        assert.match(presented.message, /run this action/)
    } finally {
        offline.restore()
    }
})

test('pin intents are forwarded for listed nodes only', async () => {
    const recorder = intentRecorder()
    const fake = setup({ onIntent: recorder.onIntent })
    try {
        fake.tray.update(twoNodes())
        fake.tray.intent({ kind: 'pin', nodeId: 'node-b', pinned: true })
        fake.tray.intent({ kind: 'pin', nodeId: 'ghost', pinned: true })
        assert.deepEqual(recorder.intents, [{ kind: 'pin', nodeId: 'node-b', pinned: true }])
    } finally {
        fake.restore()
    }
})

test('the footer HUD switch toggles the Performance Monitor and the panel follows its state', async () => {
    const { hud, calls, model } = hudFixture()
    const fake = setup({ hud })
    try {
        fake.tray.update(twoNodes())
        const window = await openPanel(fake)
        assert.deepEqual(channelPayloads(window, 'tray:state').at(-1)[1].hud, { supported: true, running: false })
        fake.tray.intent({ kind: 'hud' })
        await settle()
        assert.deepEqual(calls, ['toggle'])
        model.running = true
        fake.tray.refreshHud()
        assert.deepEqual(channelPayloads(window, 'tray:state').at(-1)[1].hud, { supported: true, running: true })
    } finally {
        fake.restore()
    }
})

test('the panel reports an unsupported Performance Monitor when no controller exists', async () => {
    const fake = setup()
    try {
        fake.tray.update(twoNodes())
        const window = await openPanel(fake)
        assert.deepEqual(channelPayloads(window, 'tray:state').at(-1)[1].hud, { supported: false, running: false })
    } finally {
        fake.restore()
    }
})

test('snooze intents are forwarded only while snoozing is available and for listed nodes', async () => {
    const recorder = intentRecorder()
    const fake = setup({ onIntent: recorder.onIntent })
    try {
        fake.tray.update(twoNodes({ snooze: { available: false } }))
        fake.tray.intent({ kind: 'snooze' })
        assert.deepEqual(recorder.intents, [])
        fake.tray.update(twoNodes({ snooze: { available: true } }))
        fake.tray.intent({ kind: 'snooze' })
        fake.tray.intent({ kind: 'snooze', nodeId: 'node-b' })
        fake.tray.intent({ kind: 'snooze', nodeId: 'ghost' })
        assert.deepEqual(recorder.intents, [{ kind: 'snooze' }, { kind: 'snooze', nodeId: 'node-b' }])
    } finally {
        fake.restore()
    }
})

test('the snooze result is pushed to the open panel and the tray menu offers snoozing while it is available', async () => {
    const fake = setup()
    try {
        fake.tray.update(twoNodes({ snooze: { available: true } }))
        const window = await openPanel(fake)
        fake.tray.update(
            twoNodes({ snooze: { available: true, notice: { tone: 'info', text: 'Snoozed all alerts for 1 hour.' } } }),
        )
        const [, state] = channelPayloads(window, 'tray:state').at(-1)
        assert.deepEqual(plain(state.snoozeNotice), { tone: 'info', text: 'Snoozed all alerts for 1 hour.' })
        const labels = () => fake.menus.at(-1).template.map(({ label }) => label)
        assert.ok(labels().includes('Snooze alerts for 1 hour'))
        fake.tray.update(twoNodes({ snooze: { available: false } }))
        assert.ok(!labels().includes('Snooze alerts for 1 hour'))
    } finally {
        fake.restore()
    }
})

test('the panel state carries pins, offline text, alert dot and snooze availability', async () => {
    const fake = setup()
    try {
        fake.tray.update(
            twoNodes({
                pins: ['node-b', 'ghost'],
                activeAlerts: [{ nodeId: 'node-a', rule: 'cpu' }],
                snooze: { available: false },
            }),
        )
        const window = await openPanel(fake)
        const [, state] = channelPayloads(window, 'tray:state').at(-1)
        assert.deepEqual(plain(state.pins), ['node-b'])
        assert.equal(state.alertActive, true)
        assert.equal(state.snoozeAvailable, false)
        const offline = state.nodes.find(({ id }) => id === 'node-b')
        assert.match(offline.statusText, /^Offline · .+ ago$/)
        assert.equal(offline.pinned, true)
    } finally {
        fake.restore()
    }
})
