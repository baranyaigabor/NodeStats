/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { test } = require('node:test')

const { installApplicationMenu } = require('../src/tray/app-menu.cjs')
const { detectStatusNotifierHost } = require('../src/tray/linux-host.cjs')
const {
    buildContextMenuTemplate,
    buildMacContextMenuTemplate,
    buildStats,
    tooltipText,
} = require('../src/tray/presentation.cjs')
const { createToggleGuard } = require('../src/tray/toggle-guard.cjs')
const { normalizeSnapshot } = require('../src/tray.cjs')
const { presentPanel } = require('../src/workspace-panel.cjs')

function present(overrides = {}) {
    return presentPanel(
        normalizeSnapshot({
            signedIn: true,
            phase: 'ready',
            metrics: ['cpu', 'gpu', 'memory'],
            nodes: [
                {
                    id: 'node-a',
                    name: 'Alpha & Co',
                    status: 'Live',
                    favorite: true,
                    values: { cpu: 12, gpu: 40, memory: 73 },
                },
                { id: 'node-b', name: 'Beta', status: 'Offline', values: {} },
            ],
            ...overrides,
        }),
    )
}

const positions = [
    { value: 'top-left', label: 'Top left' },
    { value: 'above-taskbar', label: 'Above taskbar' },
]

function handlerLog() {
    const calls = []
    return {
        calls,
        handlers: {
            onAction: (...args) => calls.push(['action', ...args]),
            onOpenPanel: () => calls.push(['panel']),
            onToggleHud: () => calls.push(['toggle']),
            onSelectHudPosition: (position) => calls.push(['position', position]),
            onSnooze: () => calls.push(['snooze']),
        },
    }
}

const hudOf = (overrides = {}) => ({ supported: true, running: false, position: 'top-left', positions, ...overrides })

test('stats follow the selected metrics and flag percentage readings', () => {
    assert.deepEqual(buildStats(present()), [
        { label: 'CPU', value: '12%', percent: true },
        { label: 'GPU', value: '40%', percent: true },
        { label: 'RAM', value: '73%', percent: true },
    ])
    assert.deepEqual(buildStats(present({ nodes: [] })), [])
})

test('the tooltip keeps the current text and never exceeds the Windows limit', () => {
    const display = present()
    assert.equal(tooltipText(display, buildStats(display)), 'NodeStats · Alpha & Co · CPU 12%  GPU 40%  RAM 73%')
    assert.equal(tooltipText(present({ nodes: [] }), []), 'NodeStats')
    const long = present({ nodes: [{ id: 'x', name: 'N'.repeat(160), status: 'Live', values: { cpu: 1 } }] })
    const text = tooltipText(long, buildStats(long))
    assert.equal(text.length, 127)
    assert.ok(text.endsWith('…'))
})

test('the context menu lists nodes, the Performance Monitor controls and the account entries in order', () => {
    const { calls, handlers } = handlerLog()
    const display = present()
    const template = buildContextMenuTemplate({ display, readings: 'CPU 12%', hud: hudOf(), handlers })
    const labels = template.map((item) => item.label ?? '---')
    assert.deepEqual(labels, [
        'Open Dashboard',
        'Open Quick Panel',
        '---',
        'CPU 12%',
        '★ Alpha && Co  ·  Live  ·  CPU 12%  ·  GPU 40%  ·  RAM 73%',
        'Beta  ·  Offline',
        '---',
        'Show Performance Monitor',
        'Performance Monitor position',
        '---',
        'Connect node',
        'Account',
        'Desktop settings',
        '---',
        'Quit NodeStats',
    ])
    template.find((item) => item.label === 'Open Quick Panel').click()
    template.find((item) => item.label === 'Show Performance Monitor').click()
    template.find((item) => item.label === 'Performance Monitor position').submenu[1].click()
    template.find((item) => item.label === 'Connect node').click()
    assert.deepEqual(calls, [['panel'], ['toggle'], ['position', 'above-taskbar'], ['action', 'connect']])
})

test('the position submenu marks the current preset and the toggle reflects the running state', () => {
    const { handlers } = handlerLog()
    const template = buildContextMenuTemplate({
        display: present(),
        readings: '',
        hud: hudOf({ running: true, position: 'above-taskbar' }),
        handlers,
    })
    assert.ok(template.some((item) => item.label === 'Hide Performance Monitor'))
    const submenu = template.find((item) => item.label === 'Performance Monitor position').submenu
    assert.deepEqual(
        submenu.map(({ type, checked }) => [type, checked]),
        [
            ['radio', false],
            ['radio', true],
        ],
    )
})

test('the Performance Monitor entries disappear when the helper is unavailable', () => {
    const { handlers } = handlerLog()
    const template = buildContextMenuTemplate({
        display: present(),
        readings: '',
        hud: hudOf({ supported: false }),
        handlers,
    })
    assert.equal(
        template.some((item) => String(item.label).includes('Performance Monitor')),
        false,
    )
})

test('the menu explains loading, error and empty states and offers login when signed out', () => {
    const { handlers } = handlerLog()
    const render = (overrides) =>
        buildContextMenuTemplate({ display: present(overrides), readings: '', hud: hudOf(), handlers }).map(
            (item) => item.label,
        )
    assert.ok(render({ phase: 'loading', nodes: [] }).includes('Loading nodes…'))
    assert.ok(render({ phase: 'error', nodes: [] }).includes('Could not refresh nodes'))
    assert.ok(render({ phase: 'ready', nodes: [] }).includes('No connected nodes'))
    const signedOut = render({ signedIn: false, nodes: [] })
    assert.ok(signedOut.includes('Log in'))
    assert.equal(signedOut.includes('Account'), false)
})

test('the snooze entry follows availability in the Windows, Linux and macOS menus', () => {
    const { calls, handlers } = handlerLog()
    const snoozing = present({ snooze: { available: true } })
    const template = buildContextMenuTemplate({ display: snoozing, readings: '', hud: hudOf(), handlers })
    template.find((item) => item.label === 'Snooze alerts for 1 hour').click()
    const idle = buildContextMenuTemplate({ display: present(), readings: '', hud: hudOf(), handlers })
    assert.ok(!idle.some((item) => item.label === 'Snooze alerts for 1 hour'))
    const mac = buildMacContextMenuTemplate({ hud: hudOf({ supported: false }), snoozeAvailable: true, handlers })
    assert.deepEqual(
        mac.map((item) => item.label ?? '---'),
        ['Open Dashboard', '---', 'Snooze alerts for 1 hour', '---', 'Quit NodeStats'],
    )
    mac[2].click()
    assert.deepEqual(calls, [['snooze'], ['snooze']])
})

test('the macOS right-click menu keeps its two entries and adds the Performance Monitor when available', () => {
    const { calls, handlers } = handlerLog()
    const plain = buildMacContextMenuTemplate({ hud: hudOf({ supported: false }), handlers })
    assert.deepEqual(
        plain.map((item) => item.label),
        ['Open Dashboard', 'Quit NodeStats'],
    )
    const withHud = buildMacContextMenuTemplate({ hud: hudOf(), handlers })
    assert.deepEqual(
        withHud.map((item) => item.label ?? '---'),
        ['Open Dashboard', '---', 'Show Performance Monitor', 'Performance Monitor position', '---', 'Quit NodeStats'],
    )
    withHud[2].click()
    assert.deepEqual(calls, [['toggle']])
})

test('the toggle guard suppresses a reopen right after a blur hide and then allows it again', () => {
    let time = 10_000
    const guard = createToggleGuard({ now: () => time, windowMs: 300 })
    assert.equal(guard.shouldOpen(), true)
    guard.markBlurHidden()
    assert.equal(guard.shouldOpen(), false)
    time += 299
    assert.equal(guard.shouldOpen(), false)
    time += 1
    assert.equal(guard.shouldOpen(), true)
})

function fakeRun(outcomes) {
    const calls = []
    const run = (command, args, options, callback) => {
        calls.push(command)
        const outcome = outcomes[command]
        if (outcome === undefined) return callback(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), '')
        if (outcome instanceof Error) return callback(outcome, '')
        callback(null, outcome)
    }
    return { calls, run }
}

test('a StatusNotifier watcher on the session bus means the Linux tray host is available', async () => {
    const { run, calls } = fakeRun({ gdbus: '(true,)\n' })
    assert.equal(await detectStatusNotifierHost({ platform: 'linux', execFile: run }), 'available')
    assert.deepEqual(calls, ['gdbus'])
})

test('a missing watcher is reported so the app can warn about the AppIndicator requirement', async () => {
    const { run } = fakeRun({ gdbus: '(false,)\n' })
    assert.equal(await detectStatusNotifierHost({ platform: 'linux', execFile: run }), 'missing')
})

test('dbus-send is used when gdbus is not installed', async () => {
    const { run, calls } = fakeRun({ 'dbus-send': 'method return time=1\n   boolean false\n' })
    assert.equal(await detectStatusNotifierHost({ platform: 'linux', execFile: run }), 'missing')
    assert.deepEqual(calls, ['gdbus', 'dbus-send'])
    const available = fakeRun({ 'dbus-send': '   boolean true\n' })
    assert.equal(await detectStatusNotifierHost({ platform: 'linux', execFile: available.run }), 'available')
})

test('without a usable D-Bus tool the host state stays unknown and other platforms are not applicable', async () => {
    const { run } = fakeRun({ gdbus: new Error('no session bus'), 'dbus-send': 'garbage' })
    assert.equal(await detectStatusNotifierHost({ platform: 'linux', execFile: run }), 'unknown')
    assert.equal(await detectStatusNotifierHost({ platform: 'win32', execFile: run }), 'not-applicable')
    assert.equal(await detectStatusNotifierHost({ platform: 'darwin', execFile: run }), 'not-applicable')
})

function fakeMenuApi({ existing } = {}) {
    const byId = new Map()
    const register = (template) => {
        if (template.id) byId.set(template.id, template)
        for (const child of Array.isArray(template.submenu) ? template.submenu : []) register(child)
    }
    let applied
    const menu = {
        appended: [],
        append(item) {
            menu.appended.push(item)
            register(item.template)
        },
        getMenuItemById: (id) => byId.get(id) ?? null,
    }
    class MenuItem {
        constructor(template) {
            this.template = template
        }
    }
    const Menu = {
        getApplicationMenu: () => (existing === null ? null : menu),
        buildFromTemplate: () => menu,
        setApplicationMenu: (value) => (applied = value),
    }
    return { Menu, MenuItem, menu, applied: () => applied, byId }
}

test('the application menu entry offers the quick panel and Performance Monitor controls on Windows and Linux', () => {
    for (const platform of ['win32', 'linux']) {
        const api = fakeMenuApi()
        const { calls, handlers } = handlerLog()
        const hud = {
            state: () => hudOf({ running: true, position: 'above-taskbar' }),
            toggle: async () => calls.push(['toggle']),
            setPosition: async (position) => calls.push(['position', position]),
        }
        installApplicationMenu({
            Menu: api.Menu,
            MenuItem: api.MenuItem,
            platform,
            hud,
            openPanel: handlers.onOpenPanel,
        })
        assert.equal(api.menu.appended.length, 1)
        assert.equal(api.applied(), api.menu)
        const [item] = api.menu.appended
        assert.equal(item.template.label, 'NodeStats')
        item.template.submenu[0].click()
        api.byId.get('nodestats-hud-toggle').click()
        api.byId.get('nodestats-hud-position-top-left').click()
        assert.deepEqual(calls, [['panel'], ['toggle'], ['position', 'top-left']])
        assert.equal(api.byId.get('nodestats-hud-toggle').checked, true)
        assert.equal(api.byId.get('nodestats-hud-position-above-taskbar').checked, true)
    }
})

test('the application menu is created when no default menu exists and refreshes with the monitor state', () => {
    const api = fakeMenuApi({ existing: null })
    let model = hudOf({ running: false })
    const hud = { state: () => model, toggle: async () => undefined, setPosition: async () => undefined }
    const installed = installApplicationMenu({
        Menu: api.Menu,
        MenuItem: api.MenuItem,
        platform: 'win32',
        hud,
        openPanel: () => undefined,
    })
    assert.equal(api.byId.get('nodestats-hud-toggle').checked, false)
    model = hudOf({ running: true, position: 'above-taskbar', supported: true })
    installed.refresh()
    assert.equal(api.byId.get('nodestats-hud-toggle').checked, true)
    assert.equal(api.byId.get('nodestats-hud-position-above-taskbar').checked, true)
    assert.equal(api.byId.get('nodestats-hud-position-top-left').checked, false)
    model = hudOf({ supported: false })
    installed.refresh()
    assert.equal(api.byId.get('nodestats-hud-toggle').enabled, false)
    assert.equal(api.byId.get('nodestats-hud-positions').enabled, false)
})

test('macOS keeps its native menu bar and an absent monitor leaves the entries disabled', () => {
    const mac = fakeMenuApi()
    installApplicationMenu({
        Menu: mac.Menu,
        MenuItem: mac.MenuItem,
        platform: 'darwin',
        hud: undefined,
        openPanel: () => undefined,
    }).refresh()
    assert.equal(mac.menu.appended.length, 0)

    const win = fakeMenuApi()
    installApplicationMenu({
        Menu: win.Menu,
        MenuItem: win.MenuItem,
        platform: 'win32',
        hud: undefined,
        openPanel: () => undefined,
    })
    assert.equal(win.byId.get('nodestats-hud-toggle').enabled, false)
})
