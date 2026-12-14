/* eslint-disable @typescript-eslint/no-require-imports -- Node test support for the Electron main process. */
const { createTray } = require('../../src/tray.cjs')
const { createFakeElectron } = require('./fake-electron.cjs')

const settle = () => new Promise((resolve) => setImmediate(resolve))
const quiet = { error() {}, warn() {} }

/**
 * Builds a signed-in tray snapshot with one live node.
 *
 * @param {number} [cpu] CPU percentage of the node.
 * @param {object} [overrides] Fields that replace the defaults.
 * @returns {object} The snapshot.
 */
function snapshot(cpu = 20, overrides = {}) {
    return {
        signedIn: true,
        phase: 'ready',
        metrics: ['cpu', 'gpu', 'memory'],
        nodes: [{ id: 'node-a', name: 'Alpha', status: 'Live', values: { cpu, gpu: 10, memory: 30 } }],
        ...overrides,
    }
}

/**
 * Builds a Performance Monitor controller that records its calls.
 *
 * @param {object} [overrides] Fields that replace the default model.
 * @returns {{ calls: unknown[], model: object, hud: object }} The recorded calls, the mutable model and the controller.
 */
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

/**
 * Creates a tray controller on a fake Electron runtime with quiet logging.
 *
 * @param {object} [options] Platform, fake runtime fixtures, clock and callbacks.
 * @returns {object} The harness with the controller, the recorders and a `restore` function.
 */
function setup({
    platform = 'win32',
    fake = {},
    clock = { time: 1_000_000 },
    run,
    hud,
    onPanelVisibility,
    onIntent,
} = {}) {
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
        onIntent,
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

module.exports = { channelPayloads, hudFixture, setup, settle, snapshot }
