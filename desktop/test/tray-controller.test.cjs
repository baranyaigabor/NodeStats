/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { test } = require('node:test')

const { createTray } = require('../src/tray.cjs')
const { createDisplay, createFakeElectron } = require('./support/fake-electron.cjs')

const settle = () => new Promise((resolve) => setImmediate(resolve))
const quiet = { error() {}, warn() {} }

function snapshot(cpu = 20, overrides = {}) {
    return {
        signedIn: true,
        phase: 'ready',
        metrics: ['cpu', 'gpu', 'memory'],
        nodes: [{ id: 'node-a', name: 'Alpha', status: 'Live', values: { cpu, gpu: 10, memory: 30 } }],
        ...overrides,
    }
}

function hudFixture(overrides = {}) {
    const calls = []
    const model = { supported: true, running: false, position: 'top-left', positions: [], ...overrides }
    return {
        calls,
        model,
        hud: {
            state: () => model,
            toggle: async () => calls.push('toggle'),
            setPosition: async (position) => calls.push(['position', position]),
        },
    }
}

function setup({ platform = 'win32', fake = {}, clock = { time: 1_000_000 }, run, hud, onPanelVisibility } = {}) {
    const originalError = console.error
    const originalWarn = console.warn
    console.error = quiet.error
    console.warn = quiet.warn
    const harness = createFakeElectron(fake)
    const actions = []
    const tray = createTray({
        root: '/app',
        app: { quit: () => actions.push('quit') },
        open: (path) => actions.push(['open', path]),
        hud,
        onPanelVisibility,
        electron: harness.electron,
        platform,
        run,
        now: () => clock.time,
    })
    tray.resize(430)
    const restore = () => {
        tray.dispose()
        console.error = originalError
        console.warn = originalWarn
    }
    return { ...harness, tray, actions, clock, restore }
}

const channelPayloads = (window, channel) => window.webContents.sent.filter(([name]) => name === channel)

test('Windows renders a dynamic icon at the display scale and reuses cached images', () => {
    const fake = setup({ fake: { display: createDisplay({ scaleFactor: 1.5 }) } })
    try {
        const [trayInstance] = fake.trays
        const idleImages = fake.images.length
        assert.equal(idleImages, 1)

        fake.tray.update(snapshot(20))
        const live = fake.images.at(-1)
        assert.equal(fake.images.length, idleImages + 1)
        assert.equal(live.options.scaleFactor, 24 / 16)
        assert.equal(trayInstance.images.at(-1), live)

        fake.tray.update(snapshot(21))
        assert.equal(fake.images.length, idleImages + 1)

        fake.tray.update(snapshot(80))
        assert.equal(fake.images.length, idleImages + 2)

        fake.tray.update(snapshot(20))
        assert.equal(fake.images.length, idleImages + 2)
        assert.equal(trayInstance.images.at(-1), live)
    } finally {
        fake.restore()
    }
})

test('a changed display scale redraws the icon at the new pixel size', () => {
    const fake = setup()
    try {
        fake.tray.update(snapshot(20))
        assert.equal(fake.images.at(-1).options.scaleFactor, 1)
        fake.screen.display = createDisplay({ scaleFactor: 2 })
        fake.screen.emit('display-metrics-changed')
        assert.equal(fake.images.at(-1).options.scaleFactor, 2)
        assert.equal(fake.trays[0].images.at(-1), fake.images.at(-1))
    } finally {
        fake.restore()
    }
})

test('the icon turns stale when no snapshot arrives for two minutes and recovers on the next one', () => {
    const fake = setup()
    try {
        fake.tray.update(snapshot(20))
        const live = fake.trays[0].images.at(-1)
        fake.clock.time += 121_000
        fake.screen.emit('display-metrics-changed')
        const stale = fake.trays[0].images.at(-1)
        assert.notEqual(stale, live)
        fake.tray.update(snapshot(20))
        assert.equal(fake.trays[0].images.at(-1), live)
    } finally {
        fake.restore()
    }
})

test('logging out replaces the icon with the idle bars and the tooltip with the product name', () => {
    const fake = setup()
    try {
        fake.tray.update(snapshot(20))
        const live = fake.trays[0].images.at(-1)
        fake.tray.update({ signedIn: false, phase: 'idle', nodes: [] })
        assert.notEqual(fake.trays[0].images.at(-1), live)
        assert.equal(fake.trays[0].tooltips.at(-1), 'NodeStats')
    } finally {
        fake.restore()
    }
})

test('the tooltip and the menu follow the published snapshot', () => {
    const fake = setup()
    try {
        fake.tray.update(snapshot(20))
        assert.equal(fake.trays[0].tooltips.at(-1), 'NodeStats · Alpha · CPU 20%  GPU 10%  RAM 30%')
        const labels = fake.menus.at(-1).template.map((item) => item.label)
        assert.ok(labels.includes('Open Quick Panel'))
    } finally {
        fake.restore()
    }
})

test('clicking the Windows tray icon opens the panel above the taskbar and signals visibility', async () => {
    const visibility = []
    const fake = setup({ onPanelVisibility: (visible) => visibility.push(visible) })
    try {
        fake.tray.update(snapshot(20))
        fake.trays[0].emit('click', {}, { x: 1500, y: 1050, width: 24, height: 30 })
        await settle()
        const [window] = fake.windows
        assert.equal(window.options.webPreferences.backgroundThrottling, true)
        assert.equal(window.url, 'app://localhost/desktop-panel/index.html')
        const bounds = window.bounds.at(-1)
        assert.ok(bounds.y + bounds.height <= 1040 - 8)
        assert.equal(bounds.x, 1500 + 12 - bounds.width / 2)
        assert.equal(channelPayloads(window, 'tray:state').length, 1)
        assert.deepEqual(channelPayloads(window, 'tray:visibility'), [['tray:visibility', true]])
        assert.deepEqual(window.webContents.throttling, [false])
        assert.deepEqual(visibility, [true])
        assert.equal(fake.tray.isPanelOpen(), true)

        fake.trays[0].emit('click', {}, { x: 1500, y: 1050, width: 24, height: 30 })
        await settle()
        assert.deepEqual(channelPayloads(window, 'tray:visibility').at(-1), ['tray:visibility', false])
        assert.deepEqual(window.webContents.throttling, [false, true])
        assert.deepEqual(visibility, [true, false])
        assert.equal(fake.tray.isPanelOpen(), false)
    } finally {
        fake.restore()
    }
})

test('while the panel is hidden new snapshots are not pushed, and opening delivers exactly the latest one', async () => {
    const fake = setup()
    try {
        fake.tray.update(snapshot(20))
        fake.trays[0].emit('click', {}, { x: 1500, y: 1050, width: 24, height: 30 })
        await settle()
        const [window] = fake.windows
        fake.tray.update(snapshot(30))
        assert.equal(channelPayloads(window, 'tray:state').length, 2)

        fake.tray.closePanel()
        const before = channelPayloads(window, 'tray:state').length
        fake.tray.update(snapshot(40))
        fake.tray.update(snapshot(50))
        assert.equal(channelPayloads(window, 'tray:state').length, before)
        assert.ok(fake.trays[0].tooltips.at(-1).includes('CPU 50%'))

        fake.clock.time += 1000
        fake.trays[0].emit('click', {}, { x: 1500, y: 1050, width: 24, height: 30 })
        await settle()
        const delivered = channelPayloads(window, 'tray:state')
        assert.equal(delivered.length, before + 1)
        assert.equal(delivered.at(-1)[1].nodes[0].readings.cpu.percent, 50)
    } finally {
        fake.restore()
    }
})

test('a blur hide followed immediately by the tray click does not reopen the panel', async () => {
    const fake = setup()
    try {
        fake.tray.update(snapshot(20))
        const anchor = { x: 1500, y: 1050, width: 24, height: 30 }
        fake.trays[0].emit('click', {}, anchor)
        await settle()
        const [window] = fake.windows
        window.emit('blur')
        assert.equal(window.visible, false)

        fake.clock.time += 100
        fake.trays[0].emit('click', {}, anchor)
        await settle()
        assert.equal(window.visible, false)

        fake.clock.time += 400
        fake.trays[0].emit('click', {}, anchor)
        await settle()
        assert.equal(window.visible, true)
    } finally {
        fake.restore()
    }
})

test('an empty click anchor falls back to the tray bounds', async () => {
    const fake = setup({
        fake: { trayBounds: { x: 100, y: 1050, width: 24, height: 30 }, cursor: { x: 1800, y: 1050 } },
    })
    try {
        fake.trays[0].emit('click', {}, { x: 0, y: 0, width: 0, height: 0 })
        await settle()
        assert.equal(fake.windows[0].bounds.at(-1).x, 8)
        assert.equal(fake.windows[0].bounds.at(-1).y, 1040 - 430 - 8)
    } finally {
        fake.restore()
    }
})

test('without any usable tray rectangle the panel appears next to the cursor', async () => {
    const fake = setup({ fake: { cursor: { x: 1000, y: 1050 } } })
    try {
        fake.trays[0].emit('click', {}, { x: 0, y: 0, width: 0, height: 0 })
        await settle()
        assert.equal(fake.windows[0].bounds.at(-1).x, Math.round(1000.5 - 178))
    } finally {
        fake.restore()
    }
})

test('opening from the shortcut without any anchor docks the panel to the lower right corner', async () => {
    const fake = setup()
    try {
        fake.tray.openPanel()
        await settle()
        const bounds = fake.windows[0].bounds.at(-1)
        assert.equal(bounds.x + bounds.width, 1920 - 8)
        assert.equal(bounds.y + bounds.height, 1040 - 8)
    } finally {
        fake.restore()
    }
})

test('a tray that cannot be created leaves the panel reachable and reports no visible icon', async () => {
    const fake = setup({ fake: { failTray: true } })
    try {
        assert.equal(fake.tray.iconVisible(), false)
        fake.tray.update(snapshot(20))
        fake.tray.openPanel()
        await settle()
        assert.equal(fake.windows[0].visible, true)
    } finally {
        fake.restore()
    }
})

test('Linux reports a missing StatusNotifier host and keeps opening the panel near the cursor', async () => {
    const run = (command, args, options, callback) => callback(null, '(false,)\n')
    const fake = setup({ platform: 'linux', run, fake: { cursor: { x: 1800, y: 12 } } })
    try {
        await settle()
        assert.equal(fake.tray.hostState(), 'missing')
        assert.equal(fake.tray.iconVisible(), false)
        assert.equal(fake.images.length, 0)
        fake.tray.openPanel()
        await settle()
        assert.equal(fake.windows[0].visible, true)
    } finally {
        fake.restore()
    }
})

test('Linux with a running host keeps the static icon and opens the panel next to the click', async () => {
    const run = (command, args, options, callback) => callback(null, '(true,)\n')
    const fake = setup({ platform: 'linux', run })
    try {
        await settle()
        assert.equal(fake.tray.hostState(), 'available')
        assert.equal(fake.tray.iconVisible(), true)
        fake.trays[0].emit('click', {}, { x: 1800, y: 4, width: 24, height: 24 })
        await settle()
        assert.equal(fake.windows[0].visible, true)
        assert.equal(fake.images.length, 0)
    } finally {
        fake.restore()
    }
})

test('macOS keeps the native popover placement below the menu bar item', async () => {
    const fake = setup({
        platform: 'darwin',
        fake: {
            display: {
                scaleFactor: 2,
                bounds: { x: 0, y: 0, width: 1440, height: 900 },
                workArea: { x: 0, y: 25, width: 1440, height: 875 },
            },
            trayBounds: { x: 1200, y: 0, width: 40, height: 24 },
        },
    })
    try {
        fake.trays[0].emit('click', {})
        await settle()
        assert.deepEqual(fake.windows[0].bounds.at(-1), { width: 356, height: 430, x: 1042, y: 28 })
        assert.equal(fake.windows[0].options.type, 'panel')
        assert.equal(fake.images.length, 0)
    } finally {
        fake.restore()
    }
})

test('the macOS right click menu offers the Performance Monitor toggle', () => {
    const { hud, calls } = hudFixture()
    const fake = setup({ platform: 'darwin', hud })
    try {
        fake.trays[0].emit('right-click')
        const [menu] = fake.trays[0].popups
        const toggle = menu.template.find((item) => item.label === 'Show Performance Monitor')
        toggle.click()
        assert.deepEqual(calls, ['toggle'])
    } finally {
        fake.restore()
    }
})

test('the Performance Monitor tray entries toggle the HUD and the menu refreshes with its state', () => {
    const { hud, calls, model } = hudFixture()
    const fake = setup({ hud })
    try {
        const labelsOf = () => fake.trays[0].menus.at(-1).template.map((item) => item.label)
        assert.ok(labelsOf().includes('Show Performance Monitor'))
        fake.trays[0].menus
            .at(-1)
            .template.find((item) => item.label === 'Show Performance Monitor')
            .click()
        assert.deepEqual(calls, ['toggle'])

        model.running = true
        fake.tray.refreshHud()
        assert.ok(labelsOf().includes('Hide Performance Monitor'))
    } finally {
        fake.restore()
    }
})

test('menu actions close the panel and open the matching workspace path', async () => {
    const fake = setup()
    try {
        fake.tray.update(snapshot(20))
        fake.tray.action('connect')
        fake.tray.action('node', 'node-a')
        fake.tray.action('node', 'missing')
        fake.tray.action('quit')
        assert.deepEqual(fake.actions, [['open', '/?connect=1'], ['open', '/?node=node-a'], 'quit'])
    } finally {
        fake.restore()
    }
})
