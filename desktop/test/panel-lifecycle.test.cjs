/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron panel assets. */
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')

const panelRoot = join(__dirname, '..', '..', 'frontend', 'public', 'desktop-panel')
const readAsset = (name) => readFileSync(join(panelRoot, name), 'utf8')

class FakeElement {
    constructor(tag = 'div') {
        this.tag = tag
        this.dataset = {}
        this.style = {}
        this.children = []
        this.replaceCalls = 0
        this.named = new Map()
        this.textContent = ''
        this.hidden = false
    }

    append(...children) {
        this.children.push(...children)
    }

    replaceChildren(...children) {
        this.replaceCalls += 1
        this.children = children
    }

    setAttribute() {}

    addEventListener() {}

    querySelector(selector) {
        if (!this.named.has(selector)) this.named.set(selector, new FakeElement(selector))
        return this.named.get(selector)
    }

    querySelectorAll() {
        return []
    }

    closest() {
        return null
    }

    focus() {}

    getBoundingClientRect() {
        return { height: 100 }
    }

    set innerHTML(_markup) {
        this.firstElementChild = new FakeElement('section')
    }
}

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
    const sections = [new FakeElement('header'), new FakeElement('list')]
    const host = new FakeElement('host')
    const suspensions = []
    const document = {
        activeElement: null,
        body: { classList: { toggle: (name, force) => suspensions.push([name, force]) } },
        createElement: (tag) => new FakeElement(tag),
        querySelector: () => host,
        querySelectorAll: () => sections,
    }
    const listeners = {}
    const resizes = []
    const bridge = {
        onState: (listener) => (listeners.state = listener),
        onVisibility: (listener) => (listeners.visibility = listener),
        resize: (height) => resizes.push(height),
        action() {},
        close() {},
    }
    const sandbox = { document, ResizeObserver: FakeResizeObserver, nodeStatsPanel: bridge }
    sandbox.window = sandbox
    vm.createContext(sandbox)
    vm.runInContext(readAsset('panel-lifecycle.js'), sandbox)
    vm.runInContext(readAsset('panel.js'), sandbox)
    const nodes = host.firstElementChild.querySelector('#nodes')
    return { sandbox, listeners, resizes, suspensions, nodes, observer: FakeResizeObserver.instances[0], sections }
}

function state(name) {
    return {
        phase: 'ready',
        hudFontSize: 13,
        metrics: [],
        nodes: [{ id: name, name, status: 'Live', favorite: false, readings: {} }],
    }
}

test('the page starts suspended and only watches layout while the window is visible', () => {
    const panel = loadPanel()
    assert.deepEqual(panel.suspensions, [['panel-suspended', true]])
    assert.equal(panel.observer.observed.size, 0)

    panel.listeners.visibility(true)
    assert.deepEqual(panel.suspensions.at(-1), ['panel-suspended', false])
    assert.equal(panel.observer.observed.size, 2)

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
    assert.deepEqual(panel.resizes, [200])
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
