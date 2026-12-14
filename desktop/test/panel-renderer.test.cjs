/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the static quick panel scripts. */
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const { presentDetails } = require('../src/workspace-panel.cjs')
const { createFakeDocument } = require('./support/fake-dom.cjs')

const panelDirectory = join(__dirname, '../../frontend/public/desktop-panel')
const scripts = ['panel-lifecycle.js', 'panel-rows.js', 'panel.js']
const target = 'workload.docker.0123456789ab'
const plain = (value) => JSON.parse(JSON.stringify(value))

function node(id, overrides = {}) {
    return {
        id,
        name: id.toUpperCase(),
        status: 'Live',
        statusText: 'Live',
        favorite: false,
        pinned: false,
        alerting: false,
        readings: {
            cpu: { text: '20%', percent: 20, level: 'normal' },
            memory: { text: '91%', percent: 91, level: 'critical' },
        },
        ...overrides,
    }
}

function panelState(overrides = {}) {
    return {
        hudFontSize: 13,
        phase: 'ready',
        metrics: [
            { id: 'cpu', label: 'CPU' },
            { id: 'memory', label: 'RAM' },
        ],
        pins: [],
        pinLimit: 3,
        alertActive: false,
        snoozeAvailable: false,
        hud: { supported: true, running: false },
        nodes: [node('node-a'), node('node-b')],
        ...overrides,
    }
}

function cpuNode(id, text) {
    return node(id, {
        readings: {
            cpu: { text, percent: 55, level: 'normal' },
            memory: { text: '10%', percent: 10, level: 'normal' },
        },
    })
}

function process(pid, name, overrides = {}) {
    return { pid, started: String(pid * 10), name, cpu: pid, memory: 1024 ** 2 * pid, canQuit: true, ...overrides }
}

function readyDetails(overrides = {}) {
    return presentDetails({
        nodeId: 'node-a',
        status: 'ready',
        processes: {
            byCpu: [process(1, 'alpha'), process(2, 'beta'), process(3, 'gamma')],
            byMemory: [process(9, 'memory-hog')],
        },
        workloads: { total: 4, running: 3, failed: [{ id: target, name: 'database', canRestart: true }] },
        temperature: 91,
        download: 2048,
        upload: 512,
        ...overrides,
    })
}

function load({ visible = false, bootstrap = false } = {}) {
    const { document, body } = createFakeDocument()
    const calls = { actions: [], intents: [], closed: 0, resized: [], observed: 0, disconnected: 0 }
    const handlers = {}
    const bridge = {
        action: (action, id) => calls.actions.push([action, id]),
        intent: (intent) => calls.intents.push(plain(intent)),
        close: () => calls.closed++,
        resize: (height) => calls.resized.push(height),
        onState: (listener) => (handlers.state = listener),
        onDetails: (listener) => (handlers.details = listener),
        onVisibility: (listener) => (handlers.visibility = listener),
    }
    const host = document.createElement('div')
    host.id = 'panel'
    body.append(host)
    const context = {
        document,
        console,
        ResizeObserver: class {
            observe() {
                calls.observed++
            }
            disconnect() {
                calls.disconnected++
            }
        },
    }
    context.window = context
    if (bootstrap) context.nodeStatsPanel = bridge
    vm.createContext(context)
    for (const file of scripts)
        vm.runInContext(readFileSync(join(panelDirectory, file), 'utf8'), context, { filename: file })
    if (bootstrap) {
        if (visible) handlers.visibility(true)
        return { document, host, calls, handlers, bridge }
    }
    const panel = context.mountNodeStatsPanel(host, bridge)
    return { document, host, calls, panel, bridge, context }
}

const all = (host, selector) => host.querySelectorAll(selector)
const one = (host, selector) => host.querySelector(selector)
const texts = (items) => items.map((item) => item.textContent)

function mounted(state = panelState()) {
    const view = load()
    view.panel.render(state)
    return view
}

test('every node row has a chevron, a name link, a pin toggle and its status text', () => {
    const { host } = mounted(
        panelState({
            nodes: [
                node('node-a', { favorite: true }),
                node('node-b', { status: 'Offline', statusText: 'Offline · 5m ago' }),
            ],
        }),
    )
    assert.equal(all(host, 'li.node').length, 2)
    assert.deepEqual(texts(all(host, 'button.node-name')), ['NODE-A', 'NODE-B'])
    assert.deepEqual(texts(all(host, '.state')), ['Live', 'Offline · 5m ago'])
    assert.equal(all(host, 'button.chevron').length, 2)
    assert.deepEqual(texts(all(host, 'button.pin')), ['Pin', 'Pin'])
    assert.equal(all(host, '.favorite').length, 1)
    const chevron = one(host, 'button.chevron')
    assert.equal(chevron.getAttribute('aria-expanded'), 'false')
    assert.equal(chevron.getAttribute('aria-label'), 'Show details for NODE-A')
})

test('metrics carry their severity level for colouring', () => {
    const { host } = mounted()
    const levels = all(host, '.metric').map((metric) => [metric.dataset.metric, metric.dataset.level])
    assert.deepEqual(levels.slice(0, 2), [
        ['cpu', 'normal'],
        ['memory', 'critical'],
    ])
})

test('the node name opens the node in the dashboard and the header button opens the dashboard', () => {
    const { host, calls } = mounted()
    all(host, 'button.node-name')[1].click()
    one(host, 'button.open').click()
    assert.deepEqual(calls.actions, [
        ['node', 'node-b'],
        ['workspace', undefined],
    ])
})

test('opening a card asks for details, shows the loading state and expands only that card', () => {
    const { host, calls } = mounted()
    all(host, 'button.chevron')[0].click()
    assert.deepEqual(calls.intents, [{ kind: 'details', nodeId: 'node-a' }])
    assert.deepEqual(
        all(host, 'li.node').map((item) => item.dataset.expanded),
        ['true', 'false'],
    )
    assert.equal(one(host, '.node-details .detail-note').textContent, 'Loading details…')
    assert.equal(one(host, 'button.chevron').getAttribute('aria-expanded'), 'true')
    assert.equal(one(host, 'button.chevron').getAttribute('aria-controls'), 'details-node-a')
})

test('opening another card moves the details and closing the card releases them', () => {
    const { host, calls } = mounted()
    all(host, 'button.chevron')[0].click()
    all(host, 'button.chevron')[1].click()
    assert.deepEqual(
        all(host, 'li.node').map((item) => item.dataset.expanded),
        ['false', 'true'],
    )
    all(host, 'button.chevron')[1].click()
    assert.equal(all(host, '.node-details').length, 0)
    assert.deepEqual(calls.intents, [
        { kind: 'details', nodeId: 'node-a' },
        { kind: 'details', nodeId: 'node-b' },
        { kind: 'details', nodeId: null },
    ])
})

test('ready details list the top processes, workload state, temperature and network rates', () => {
    const { host, panel } = mounted()
    all(host, 'button.chevron')[0].click()
    panel.showDetails(readyDetails())
    assert.deepEqual(texts(all(host, '.process-name')), ['alpha', 'beta', 'gamma'])
    assert.deepEqual(texts(all(host, '.process-memory')), ['1 MiB', '2 MiB', '3 MiB'])
    assert.equal(one(host, '.workload-summary').textContent, '3 of 4 running')
    assert.deepEqual(texts(all(host, '.workload-name')), ['database'])
    const stats = texts(all(host, '.stat-value'))
    assert.equal(stats[0], '91 °C')
    assert.match(stats[1], /↓ 2 KiB\/s\s+↑ 512 B\/s/)
    assert.equal(one(host, 'dd.stat-value').dataset.level, 'critical')
})

test('the process list can be ordered by memory instead of CPU', () => {
    const { host, panel } = mounted()
    all(host, 'button.chevron')[0].click()
    panel.showDetails(readyDetails())
    one(host, 'button.segment[data-sort=memory]').click()
    assert.deepEqual(texts(all(host, '.process-name')), ['memory-hog'])
    const pressed = all(host, 'button.segment').map((button) => button.getAttribute('aria-pressed'))
    assert.deepEqual(pressed, ['false', 'true'])
})

test('Kill asks for confirmation and sends the intent only after it is confirmed', () => {
    const { host, panel, calls } = mounted()
    all(host, 'button.chevron')[0].click()
    panel.showDetails(readyDetails())
    all(host, 'button.danger[data-action=kill]')[1].click()
    assert.equal(one(host, '.confirm strong').textContent, 'Force quit beta?')
    assert.equal(calls.intents.length, 1)
    one(host, 'button[data-action=confirm]').click()
    assert.deepEqual(calls.intents.at(-1), { kind: 'kill', nodeId: 'node-a', pid: 2, started: '20' })
    assert.equal(all(host, '.confirm').length, 0)
})

test('cancelling or pressing Escape dismisses the confirmation without an action', () => {
    const { host, panel, calls } = mounted()
    all(host, 'button.chevron')[0].click()
    panel.showDetails(readyDetails())
    all(host, 'button.danger[data-action=kill]')[0].click()
    one(host, 'button[data-action=cancel]').click()
    assert.equal(all(host, '.confirm').length, 0)
    all(host, 'button.danger[data-action=kill]')[0].click()
    one(host, '.quick-view').dispatch('keydown', { key: 'Escape' })
    assert.equal(all(host, '.confirm').length, 0)
    assert.equal(calls.closed, 0)
    assert.equal(calls.intents.filter(({ kind }) => kind === 'kill').length, 0)
    one(host, '.quick-view').dispatch('keydown', { key: 'Escape' })
    assert.equal(calls.closed, 1)
})

test('moving focus into the confirmation and back to the trigger keeps keyboard use possible', () => {
    const { host, panel, document } = mounted()
    all(host, 'button.chevron')[0].click()
    panel.showDetails(readyDetails())
    all(host, 'button.danger[data-action=kill]')[0].click()
    assert.equal(document.activeElement.dataset.action, 'cancel')
    document.activeElement.click()
    assert.equal(document.activeElement.dataset.action, 'kill')
    assert.equal(document.activeElement.dataset.pid, '1')
})

test('a failed workload offers Restart behind a confirmation', () => {
    const { host, panel, calls } = mounted()
    all(host, 'button.chevron')[0].click()
    panel.showDetails(readyDetails())
    one(host, 'button.restart').click()
    assert.equal(one(host, '.confirm strong').textContent, 'Restart database?')
    one(host, 'button[data-action=confirm]').click()
    assert.deepEqual(calls.intents.at(-1), { kind: 'restart', nodeId: 'node-a', target })
})

test('actions that are not allowed are disabled with their reason', () => {
    const { host, panel, calls } = mounted()
    all(host, 'button.chevron')[0].click()
    panel.showDetails(
        readyDetails({
            processes: {
                byCpu: [process(1, 'alpha'), process(2, 'system', { canQuit: false })],
                byMemory: [],
                reason: 'This node is read-only.',
            },
            workloads: {
                total: 1,
                running: 0,
                failed: [{ id: target, name: 'database', canRestart: false }],
                reason: 'Workload control is not available on this node.',
            },
        }),
    )
    const kills = all(host, 'button[data-action=kill]')
    assert.equal(
        kills.every((button) => button.disabled),
        true,
    )
    assert.equal(kills[0].title, 'This node is read-only.')
    const restart = one(host, 'button.restart')
    assert.equal(restart.disabled, true)
    assert.equal(restart.title, 'Workload control is not available on this node.')
    kills[0].click()
    restart.click()
    assert.equal(all(host, '.confirm').length, 0)
    assert.equal(calls.intents.length, 1)
})

test('only the individual process that cannot be quit is disabled and a running action locks the others', () => {
    const { host, panel } = mounted()
    all(host, 'button.chevron')[0].click()
    panel.showDetails(
        readyDetails({ processes: { byCpu: [process(1, 'a'), process(2, 'b', { canQuit: false })], byMemory: [] } }),
    )
    const kills = all(host, 'button[data-action=kill]')
    assert.deepEqual(
        kills.map((button) => button.disabled),
        [false, true],
    )
    assert.equal(kills[1].title, 'This process cannot be force quit.')
    panel.showDetails(readyDetails({ busy: true }))
    assert.equal(
        all(host, 'button[data-action=kill]').every((button) => button.disabled),
        true,
    )
    assert.equal(all(host, 'button[data-action=kill]')[0].title, 'Another action is in progress.')
})

test('offline and unavailable cards show the reason instead of controls', () => {
    const { host, panel } = mounted()
    all(host, 'button.chevron')[1].click()
    panel.showDetails(presentDetails({ nodeId: 'node-b', status: 'offline', message: 'No live data while offline.' }))
    assert.equal(one(host, '.node-details .detail-note').textContent, 'No live data while offline.')
    assert.equal(all(host, 'button[data-action=kill]').length, 0)
    panel.showDetails(presentDetails({ nodeId: 'node-b', status: 'unavailable' }))
    assert.equal(one(host, '.node-details .detail-note').textContent, 'Details are not available.')
})

test('the result of the last action is announced inside the card', () => {
    const { host, panel } = mounted()
    all(host, 'button.chevron')[0].click()
    panel.showDetails(readyDetails({ notice: { tone: 'error', text: 'Could not quit the process.' } }))
    const notice = one(host, '.notice')
    assert.equal(notice.textContent, 'Could not quit the process.')
    assert.equal(notice.getAttribute('role'), 'alert')
    assert.equal(notice.dataset.tone, 'error')
})

test('details for another card are ignored and a confirmation for a vanished target closes', () => {
    const { host, panel } = mounted()
    all(host, 'button.chevron')[0].click()
    panel.showDetails(presentDetails({ nodeId: 'node-b', status: 'ready', temperature: 40 }))
    assert.equal(one(host, '.node-details .detail-note').textContent, 'Loading details…')
    panel.showDetails(readyDetails())
    all(host, 'button.danger[data-action=kill]')[0].click()
    assert.equal(all(host, '.confirm').length, 1)
    panel.showDetails(readyDetails({ processes: { byCpu: [process(7, 'other')], byMemory: [] } }))
    assert.equal(all(host, '.confirm').length, 0)
})

test('a state push keeps the opened card and its details', () => {
    const { host, panel } = mounted()
    all(host, 'button.chevron')[0].click()
    panel.showDetails(readyDetails())
    panel.render(
        panelState({
            nodes: [cpuNode('node-a', '55%'), node('node-b')],
        }),
    )
    assert.equal(all(host, '.process-name').length, 3)
    assert.equal(one(host, '.metric strong').textContent, '55%')
})

test('a card whose node leaves the list is released', () => {
    const { host, panel, calls } = mounted()
    all(host, 'button.chevron')[0].click()
    panel.render(panelState({ nodes: [node('node-b')] }))
    assert.equal(all(host, '.node-details').length, 0)
    assert.deepEqual(calls.intents.at(-1), { kind: 'details', nodeId: null })
})

test('pins toggle through intents and the limit disables further pins with a reason', () => {
    const { host, calls } = mounted(
        panelState({
            pins: ['node-a', 'node-c', 'node-d'],
            nodes: [
                node('node-a', { pinned: true }),
                node('node-c', { pinned: true }),
                node('node-d', { pinned: true }),
                node('node-b'),
            ],
        }),
    )
    one(host, 'button.view-toggle').click()
    all(host, 'button.pin')[0].click()
    assert.deepEqual(calls.intents.at(-1), { kind: 'pin', nodeId: 'node-a', pinned: false })
    const [, , , free] = all(host, 'button.pin')
    assert.equal(free.disabled, true)
    assert.equal(free.title, 'Up to 3 nodes can be pinned.')
    free.click()
    assert.equal(calls.intents.length, 1)
})

test('with pins the list shows pinned nodes first and a toggle reveals the rest', () => {
    const { host, panel } = mounted(
        panelState({ pins: ['node-b'], nodes: [node('node-b', { pinned: true }), node('node-a')] }),
    )
    assert.deepEqual(texts(all(host, 'button.node-name')), ['NODE-B'])
    const toggle = one(host, 'button.view-toggle')
    assert.equal(toggle.hidden, false)
    assert.equal(toggle.textContent, 'Show all (2)')
    toggle.click()
    assert.deepEqual(texts(all(host, 'button.node-name')), ['NODE-B', 'NODE-A'])
    assert.equal(toggle.textContent, 'Show pinned')
    panel.reset()
    panel.refresh()
    assert.deepEqual(texts(all(host, 'button.node-name')), ['NODE-B'])
})

test('without pins every node is listed and the view toggle stays hidden', () => {
    const { host } = mounted()
    assert.equal(all(host, 'button.node-name').length, 2)
    assert.equal(one(host, 'button.view-toggle').hidden, true)
})

test('collapsing the open card when the pinned filter hides it releases the details', () => {
    const { host, calls } = mounted(
        panelState({ pins: ['node-b'], nodes: [node('node-b', { pinned: true }), node('node-a')] }),
    )
    one(host, 'button.view-toggle').click()
    all(host, 'button.chevron')[1].click()
    one(host, 'button.view-toggle').click()
    assert.equal(all(host, '.node-details').length, 0)
    assert.deepEqual(calls.intents.at(-1), { kind: 'details', nodeId: null })
})

test('the footer reflects the HUD state and toggles it', () => {
    const { host, panel, calls } = mounted()
    const hud = one(host, 'button.hud-switch')
    assert.equal(hud.getAttribute('role'), 'switch')
    assert.equal(hud.getAttribute('aria-checked'), 'false')
    hud.click()
    assert.deepEqual(calls.intents, [{ kind: 'hud' }])
    panel.render(panelState({ hud: { supported: true, running: true } }))
    assert.equal(one(host, 'button.hud-switch').getAttribute('aria-checked'), 'true')
    panel.render(panelState({ hud: { supported: false, running: false } }))
    assert.equal(one(host, 'button.hud-switch').disabled, true)
})

test('Snooze 1h is disabled with a tooltip until snoozing is available and then pauses every alert', () => {
    const { host, panel, calls } = mounted()
    const snooze = one(host, 'button.snooze')
    assert.equal(snooze.textContent, 'Snooze 1h')
    assert.equal(snooze.disabled, true)
    assert.match(snooze.title, /not available/)
    snooze.click()
    assert.equal(calls.intents.length, 0)
    panel.render(panelState({ snoozeAvailable: true }))
    assert.equal(one(host, 'button.snooze').title, 'Pause all alerts for 1 hour')
    one(host, 'button.snooze').click()
    assert.deepEqual(calls.intents, [{ kind: 'snooze' }])
})

test('with an open card Snooze 1h pauses only the alerts of that node and says so', () => {
    const { host, panel, calls } = mounted()
    panel.render(panelState({ snoozeAvailable: true }))
    one(host, 'button.chevron[data-id="node-b"]').click()
    assert.equal(one(host, 'button.snooze').title, 'Pause alerts of NODE-B for 1 hour')
    one(host, 'button.snooze').click()
    assert.deepEqual(calls.intents.at(-1), { kind: 'snooze', nodeId: 'node-b' })
    one(host, 'button.chevron[data-id="node-b"]').click()
    assert.equal(one(host, 'button.snooze').title, 'Pause all alerts for 1 hour')
})

test('the snooze result shows in the footer and disappears when the host clears it', () => {
    const { host, panel } = mounted()
    const notice = () => one(host, '.snooze-notice')
    assert.equal(notice().hidden, true)
    panel.render(
        panelState({ snoozeAvailable: true, snoozeNotice: { tone: 'info', text: 'Snoozed all alerts for 1 hour.' } }),
    )
    assert.equal(notice().hidden, false)
    assert.equal(notice().textContent, 'Snoozed all alerts for 1 hour.')
    assert.equal(notice().getAttribute('role'), 'status')
    panel.render(
        panelState({ snoozeAvailable: true, snoozeNotice: { tone: 'error', text: 'Could not snooze alerts.' } }),
    )
    assert.equal(notice().dataset.tone, 'error')
    assert.equal(notice().getAttribute('role'), 'alert')
    panel.render(panelState({ snoozeAvailable: true, snoozeNotice: null }))
    assert.equal(notice().hidden, true)
    assert.equal(notice().textContent, '')
})

test('the header shows a red alert dot only while an alert is active and marks alerting nodes', () => {
    const { host, panel } = mounted()
    assert.equal(one(host, '.header-alert').hidden, true)
    panel.render(panelState({ alertActive: true, nodes: [node('node-a', { alerting: true }), node('node-b')] }))
    assert.equal(one(host, '.header-alert').hidden, false)
    assert.equal(all(host, 'li.node .alert-dot').length, 1)
})

test('loading, error and empty states show a hint', () => {
    const { host, panel } = mounted(panelState({ phase: 'loading', nodes: [] }))
    assert.equal(one(host, '#hint').textContent, 'Loading nodes…')
    panel.render(panelState({ phase: 'error', nodes: [] }))
    assert.equal(one(host, '#hint').textContent, 'Could not refresh nodes.')
    panel.render(panelState({ nodes: [] }))
    assert.equal(one(host, '#hint').textContent, 'No monitored nodes.')
    panel.render(panelState())
    assert.equal(one(host, '#hint').hidden, true)
})

test('the panel script keeps the account and settings links out of the footer', () => {
    const source = readFileSync(join(panelDirectory, 'panel.js'), 'utf8')
    assert.equal(source.includes('Connect node'), false)
    assert.equal(source.includes('Account'), false)
    assert.equal(source.includes("'settings'"), false)
    assert.ok(source.includes('Open Dashboard'))
})

test('hiding the panel drops the open card and details that arrive while it is hidden never reopen it', () => {
    const { host, handlers, calls } = load({ bootstrap: true, visible: true })
    handlers.state(panelState())
    all(host, 'button.chevron')[0].click()
    handlers.details(readyDetails())
    assert.equal(all(host, '.process-name').length, 3)
    handlers.visibility(false)
    handlers.details(readyDetails())
    handlers.visibility(true)
    assert.equal(all(host, '.node-details').length, 0)
    assert.deepEqual(
        calls.intents.filter(({ kind }) => kind === 'details'),
        [{ kind: 'details', nodeId: 'node-a' }],
    )
})

test('a reopened panel starts collapsed on the latest state and observes the footer for sizing', () => {
    const { host, handlers, calls } = load({ bootstrap: true, visible: true })
    handlers.state(panelState())
    all(host, 'button.chevron')[0].click()
    handlers.visibility(false)
    handlers.state(panelState({ nodes: [cpuNode('node-a', '77%')] }))
    handlers.visibility(true)
    assert.equal(all(host, '.node-details').length, 0)
    assert.equal(one(host, '.metric strong').textContent, '77%')
    assert.equal(calls.observed, 6)
    assert.ok(calls.resized.length >= 1)
})
