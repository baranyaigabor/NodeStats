/* eslint-disable @typescript-eslint/no-require-imports -- The module runs in Electron main. */
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { test } = require('node:test')
const vm = require('node:vm')
const { createMenuBarImage, drawMenuBar } = require('../src/menu-bar-image.cjs')
const { displayReading, normalizeSnapshot } = require('../src/tray.cjs')

test('tray keeps the selected metric order and displays each sensor in its own unit', () => {
    const metrics = ['network', 'system', 'gpu', 'power', 'storage', 'cpu', 'temperature', 'memory']
    const snapshot = normalizeSnapshot({
        signedIn: true,
        metrics: [...metrics, 'gpu', 'unknown'],
        nodes: [
            {
                id: 'node',
                name: 'Node',
                status: 'Live',
                values: { cpu: 0, gpu: 25, memory: 73 },
                readings: {
                    power: { value: 27, unit: 'W' },
                    temperature: { value: 48, unit: '°C' },
                    storage: { value: 64, unit: '%' },
                    network: { value: 2048, unit: 'B/s' },
                    system: { value: 3600, unit: 's' },
                },
            },
        ],
    })
    assert.deepEqual(snapshot.metrics, metrics)
    const readings = snapshot.metrics.map((metric) => displayReading(metric, snapshot.nodes[0]))
    assert.deepEqual(
        readings.map(({ text }) => text),
        ['2 KiB/s', '1h', '25%', '27 W', '64%', '0%', '48 °C', '73%'],
    )
    assert.deepEqual(
        readings.map(({ percent }) => percent),
        [null, null, 25, null, 64, 0, null, 73],
    )
})

test('tray shows missing readings as unavailable', () => {
    const { nodes } = normalizeSnapshot({ signedIn: true, nodes: [{ id: 'node', name: 'Node' }] })
    assert.deepEqual(displayReading('power', nodes[0]), { text: '—', percent: null })
    assert.deepEqual(displayReading('gpu', nodes[0]), { text: '—', percent: null })
})

test('the signed-out tray shows local readings only', () => {
    const { nodes, signedIn } = normalizeSnapshot({
        signedIn: false,
        metrics: ['cpu'],
        nodes: [
            { id: 'remote-node', name: 'Remote node' },
            { id: 'this-machine', name: 'This machine', status: 'Live', values: { cpu: 25 } },
        ],
    })
    assert.equal(signedIn, false)
    assert.deepEqual(
        nodes.map(({ id }) => id),
        ['this-machine'],
    )
    assert.deepEqual(displayReading('cpu', nodes[0]), { text: '25%', percent: 25 })
})

function mockDocument() {
    const fills = []
    const scales = []
    let drawImageCalls = 0
    const canvas = {
        width: 0,
        height: 0,
        getContext() {
            return {
                font: '',
                measureText(text) {
                    return { width: String(text).length * 7 }
                },
                scale(x, y) {
                    scales.push([x, y])
                },
                drawImage() {
                    drawImageCalls += 1
                },
                fillText(text, x, y, maxWidth) {
                    fills.push({ text, x, y, maxWidth })
                },
            }
        },
        toDataURL(mime) {
            return `data:${mime};w=${canvas.width};h=${canvas.height}`
        },
    }
    return {
        document: {
            createElement(tag) {
                assert.equal(tag, 'canvas')
                return canvas
            },
        },
        fills,
        scales,
        getDrawImageCalls: () => drawImageCalls,
    }
}

test('drawMenuBar draws readings from x=0 without the NodeStats logo', (t) => {
    const { document, fills, scales, getDrawImageCalls } = mockDocument()
    const previousDocument = globalThis.document
    globalThis.document = document
    t.after(() => {
        if (previousDocument === undefined) delete globalThis.document
        else globalThis.document = previousDocument
    })

    const representations = drawMenuBar([
        { label: 'CPU', value: '12%', percent: true },
        { label: 'GPU', value: '4%', percent: true },
    ])
    assert.equal(getDrawImageCalls(), 0)
    assert.deepEqual(scales, [
        [1, 1],
        [2, 2],
    ])
    // Two 4-char ('100%') columns at 28px wide plus 7px spacing = 63px (no 21px logo gutter).
    assert.deepEqual(representations, [
        { scaleFactor: 1, dataURL: 'data:image/png;w=63;h=20' },
        { scaleFactor: 2, dataURL: 'data:image/png;w=126;h=40' },
    ])
    assert.deepEqual(fills.slice(0, 4), [
        { text: 'CPU', x: 0, y: 7, maxWidth: 28 },
        { text: '12%', x: 0, y: 18, maxWidth: 28 },
        { text: 'GPU', x: 35, y: 7, maxWidth: 28 },
        { text: '4%', x: 35, y: 18, maxWidth: 28 },
    ])
})

test('createMenuBarImage shows the logo only when no readings are displayed', async () => {
    const icon = { kind: 'logo-icon' }
    const trayImages = []
    const tray = {
        setImage: (img) => trayImages.push(img),
        isDestroyed: () => false,
    }
    const createdImages = []
    const nativeImage = {
        createEmpty() {
            const img = {
                representations: [],
                template: false,
                addRepresentation(rep) {
                    img.representations.push(rep)
                },
                setTemplateImage(value) {
                    img.template = value
                },
            }
            createdImages.push(img)
            return img
        },
    }
    const { document } = mockDocument()
    class FakeBrowserWindow {
        constructor() {
            this.destroyed = false
            this.webContents = new EventEmitter()
            this.webContents.executeJavaScript = (script) => vm.runInNewContext(script, { document })
        }
        isDestroyed() {
            return this.destroyed
        }
        destroy() {
            this.destroyed = true
        }
        loadURL() {
            return Promise.resolve()
        }
    }

    const update = createMenuBarImage({ nativeImage, BrowserWindow: FakeBrowserWindow, icon, tray })

    update([])
    assert.deepEqual(trayImages, [icon])

    update([
        { label: 'CPU', value: '—', percent: true },
        { label: 'GPU', value: '—', percent: true },
        { label: 'RAM', value: '—', percent: true },
    ])
    await new Promise((resolve) => setTimeout(resolve, 20))

    assert.equal(trayImages.length, 2)
    assert.equal(trayImages[1], createdImages[0])
    assert.equal(createdImages[0].template, true)
    assert.equal(createdImages[0].representations.length, 2)

    update([])
    assert.equal(trayImages.length, 3)
    assert.equal(trayImages[2], icon)
})

test('createMenuBarImage renders valid 1x and 2x template PNG buffers without BrowserWindow', () => {
    const icon = { kind: 'logo-icon' }
    const trayImages = []
    const tray = {
        setImage: (img) => trayImages.push(img),
        isDestroyed: () => false,
    }
    const createdImages = []
    const nativeImage = {
        createEmpty() {
            const img = {
                representations: [],
                template: false,
                addRepresentation(rep) {
                    img.representations.push(rep)
                },
                setTemplateImage(value) {
                    img.template = value
                },
            }
            createdImages.push(img)
            return img
        },
    }
    const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    const update = createMenuBarImage({ nativeImage, icon, tray })

    update([
        { label: 'CPU', value: '12%', percent: true },
        { label: 'TMP', value: '48 °C', percent: false },
        { label: 'NET', value: '2 KiB/s', percent: false },
        { label: 'GPU', value: '—', percent: true },
    ])

    assert.equal(trayImages.length, 1)
    assert.equal(createdImages[0].template, true)
    assert.equal(createdImages[0].representations.length, 2)

    const [rep1x, rep2x] = createdImages[0].representations
    assert.equal(rep1x.scaleFactor, 1)
    assert.equal(rep2x.scaleFactor, 2)
    assert.ok(Buffer.isBuffer(rep1x.buffer))
    assert.ok(Buffer.isBuffer(rep2x.buffer))
    assert.deepEqual(rep1x.buffer.subarray(0, 8), pngSignature)
    assert.deepEqual(rep2x.buffer.subarray(0, 8), pngSignature)
    const w1 = rep1x.buffer.readUInt32BE(16)
    const h1 = rep1x.buffer.readUInt32BE(20)
    const w2 = rep2x.buffer.readUInt32BE(16)
    const h2 = rep2x.buffer.readUInt32BE(20)
    assert.equal(h1, 20)
    assert.equal(h2, 40)
    assert.ok(w1 > 0)
    assert.equal(w2, w1 * 2)
})
