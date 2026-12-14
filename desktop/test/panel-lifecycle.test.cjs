/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron panel assets. */
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const { createFakeDocument } = require('./support/fake-dom.cjs')

const panelRoot = join(__dirname, '..', '..', 'frontend', 'public', 'desktop-panel')
const readAsset = (name) => readFileSync(join(panelRoot, name), 'utf8')

class FakeResizeObserver {
    constructor(callback) {
        this.callback = callback
        this.observed = new Set()
        FakeResizeObserver.instances.push(this)
    }

    observe(target) {
        this.observed.add(target)
    }

    disconnect() {
        this.observed.clear()
    }
}
FakeResizeObserver.instances = []

function loadPanel() {
    FakeResizeObserver.instances = []
    const { document, body } = createFakeDocument()
    const host = document.createElement('div')
    host.id = 'panel'
    body.append(host)
    const suspensions = []
    body.classList = { toggle: (name, force) => suspensions.push([name, force]) }
    const listeners = {}
    const resizes = []
    const bridge = {
        onState: (listener) => (listeners.state = listener),
        onDetails: (listener) => (listeners.details = listener),
        onVisibility: (listener) => (listeners.visibility = listener),
        resize: (height) => resizes.push(height),
        action() {},
        intent() {},
        close() {},
    }
    const sandbox = { document, ResizeObserver: FakeResizeObserver, nodeStatsPanel: bridge }
    sandbox.window = sandbox
    vm.createContext(sandbox)
    for (const file of ['panel-lifecycle.js', 'panel-rows.js', 'panel.js']) vm.runInContext(readAsset(file), sandbox)
    const nodes = host.querySelector('#nodes')
    const replace = nodes.replaceChildren.bind(nodes)
    nodes.replaceCalls = 0
    nodes.replaceChildren = (...children) => {
        nodes.replaceCalls += 1
        replace(...children)
    }
    const sections = document.querySelectorAll('.quick-view header, .panel-list, .quick-view footer')
    return { sandbox, listeners, resizes, suspensions, nodes, observer: FakeResizeObserver.instances[0], sections }
}

function state(name) {
    return {
        phase: 'ready',
        hudFontSize: 13,
        metrics: [],
        pins: [],
        pinLimit: 3,
        alertActive: false,
        snoozeAvailable: false,
        hud: { supported: false, running: false },
        nodes: [
            {
                id: name,
                name,
                status: 'Live',
                statusText: 'Live',
                favorite: false,
                pinned: false,
                alerting: false,
                readings: {},
            },
        ],
    }
}

test('the page starts suspended and only watches layout while the window is visible', () => {
    const panel = loadPanel()
    assert.deepEqual(panel.suspensions, [['panel-suspended', true]])
    assert.equal(panel.observer.observed.size, 0)

    panel.listeners.visibility(true)
    assert.deepEqual(panel.suspensions.at(-1), ['panel-suspended', false])
    assert.equal(panel.observer.observed.size, 3)

    panel.listeners.visibility(false)
    assert.deepEqual(panel.suspensions.at(-1), ['panel-suspended', true])
    assert.equal(panel.observer.observed.size, 0)
})

test('snapshots that arrive while hidden are not rendered and the latest one is applied on open', () => {
    const panel = loadPanel()
    panel.listeners.state(state('first'))
    panel.listeners.state(state('second'))
    assert.equal(panel.nodes.replaceCalls, 0)
    assert.deepEqual(panel.resizes, [])

    panel.listeners.visibility(true)
    assert.equal(panel.nodes.replaceCalls, 1)
    assert.equal(panel.nodes.children[0].dataset.id, 'second')
    assert.deepEqual(panel.resizes, [120])
})

test('after the window is hidden again no further rendering or layout work happens', () => {
    const panel = loadPanel()
    panel.listeners.visibility(true)
    panel.listeners.state(state('visible'))
    assert.equal(panel.nodes.replaceCalls, 1)

    panel.listeners.visibility(false)
    panel.listeners.state(state('hidden-a'))
    panel.listeners.state(state('hidden-b'))
    assert.equal(panel.nodes.replaceCalls, 1)
    const resizesWhileHidden = panel.resizes.length

    panel.listeners.visibility(true)
    assert.equal(panel.nodes.replaceCalls, 2)
    assert.equal(panel.nodes.children[0].dataset.id, 'hidden-b')
    assert.equal(panel.resizes.length, resizesWhileHidden + 1)
})

test('reopening without a newer snapshot keeps the rendered content and does not render again', () => {
    const panel = loadPanel()
    panel.listeners.visibility(true)
    panel.listeners.state(state('only'))
    panel.listeners.visibility(false)
    panel.listeners.visibility(true)
    assert.equal(panel.nodes.replaceCalls, 1)
})

test('repeated and invalid visibility signals are ignored', () => {
    const panel = loadPanel()
    panel.listeners.visibility('yes')
    panel.listeners.visibility(true)
    panel.listeners.visibility(true)
    panel.listeners.state(null)
    panel.listeners.state('text')
    assert.equal(panel.nodes.replaceCalls, 0)
    assert.equal(panel.suspensions.filter(([, suspended]) => suspended === false).length, 1)
})

test('a lifecycle runs effects in order on open and in reverse on close', () => {
    const sandbox = { window: {} }
    vm.createContext(sandbox)
    vm.runInContext(readAsset('panel-lifecycle.js'), sandbox)
    const log = []
    const lifecycle = sandbox.window.createPanelLifecycle({
        apply: () => log.push('apply'),
        setSuspended: (suspended) => log.push(`suspended:${suspended}`),
    })
    lifecycle.addEffect({ start: () => log.push('start:a'), stop: () => log.push('stop:a') })
    lifecycle.addEffect({ start: () => log.push('start:b'), stop: () => log.push('stop:b') })
    lifecycle.receive({ phase: 'ready' })
    lifecycle.setVisible(true)
    lifecycle.setVisible(false)
    assert.deepEqual(log, [
        'suspended:true',
        'suspended:false',
        'apply',
        'start:a',
        'start:b',
        'stop:b',
        'stop:a',
        'suspended:true',
    ])
    assert.equal(lifecycle.isVisible(), false)
})

test('an effect registered while the panel is visible starts immediately', () => {
    const sandbox = { window: {} }
    vm.createContext(sandbox)
    vm.runInContext(readAsset('panel-lifecycle.js'), sandbox)
    const lifecycle = sandbox.window.createPanelLifecycle({ apply() {}, setSuspended() {} })
    lifecycle.setVisible(true)
    let started = 0
    lifecycle.addEffect({ start: () => (started += 1), stop() {} })
    assert.equal(started, 1)
})

test('the document loads the lifecycle before the panel, starts suspended and stops ambient animation', () => {
    const html = readAsset('index.html')
    assert.ok(html.indexOf('panel-lifecycle.js') !== -1)
    assert.ok(html.indexOf('panel-lifecycle.js') < html.indexOf('./panel.js'))
    assert.match(html, /<body class="native-quick-view panel-suspended">/)
    const css = readAsset('panel.css')
    assert.match(css, /\.panel-suspended \.panel-ambient\s*\{\s*display: none;/)
    assert.match(css, /\.panel-suspended \*[^{]*\{[^}]*animation: none !important/)
})

test('the panel preload exposes the visibility signal as a strict boolean', () => {
    const source = readFileSync(join(__dirname, '..', 'src', 'tray-preload.cjs'), 'utf8')
    const exposed = {}
    const handlers = {}
    const load = new Function('require', source.replace(/^\/\*.*\*\/\n/, ''))
    load((name) => {
        assert.equal(name, 'electron')
        return {
            contextBridge: { exposeInMainWorld: (key, api) => (exposed[key] = api) },
            ipcRenderer: { on: (channel, handler) => (handlers[channel] = handler), send() {} },
        }
    })
    const seen = []
    exposed.nodeStatsPanel.onVisibility((visible) => seen.push(visible))
    handlers['tray:visibility']({}, true)
    handlers['tray:visibility']({}, 'true')
    handlers['tray:visibility']({}, false)
    assert.deepEqual(seen, [true, false, false])
})
