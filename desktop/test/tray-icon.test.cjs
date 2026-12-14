/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { inflateSync } = require('node:zlib')

const { primaryScaleFactor, trayIconPixels, trayImageScale } = require('../src/tray/dpi.cjs')
const { createIconProvider, encodePng, renderIcon } = require('../src/tray/icon-renderer.cjs')
const { deriveIconSpec, iconSpecKey, quantizePercent, staleAfterMs } = require('../src/tray/icon-spec.cjs')

const liveNode = (values, status = 'Live') => ({ status, values })
const snapshot = (nodes, phase = 'ready') => ({ phase, nodes })
const pixelAt = (bitmap, x, y) =>
    Array.from(bitmap.rgba.subarray((y * bitmap.width + x) * 4, (y * bitmap.width + x) * 4 + 4))
const spec = (status, values) =>
    deriveIconSpec(snapshot([liveNode({ cpu: values[0], gpu: values[1], memory: values[2] }, status)]))

test('the icon edge length follows the display scale and stays between 16 and 32 pixels', () => {
    assert.equal(trayIconPixels(1), 16)
    assert.equal(trayIconPixels(1.25), 20)
    assert.equal(trayIconPixels(1.5), 24)
    assert.equal(trayIconPixels(1.75), 28)
    assert.equal(trayIconPixels(2), 32)
    assert.equal(trayIconPixels(3), 32)
    assert.equal(trayIconPixels(0.5), 16)
    assert.equal(trayIconPixels(Number.NaN), 16)
    assert.equal(trayIconPixels(-2), 16)
    assert.equal(trayImageScale(24), 1.5)
})

test('the tray scale comes from the primary display and falls back to one', () => {
    assert.equal(primaryScaleFactor({ getPrimaryDisplay: () => ({ scaleFactor: 1.5 }) }), 1.5)
    assert.equal(primaryScaleFactor({ getPrimaryDisplay: () => ({ scaleFactor: 0 }) }), 1)
    assert.equal(primaryScaleFactor({ getPrimaryDisplay: () => undefined }), 1)
})

test('quantization snaps readings to five percent steps inside the valid range', () => {
    assert.equal(quantizePercent(null), null)
    assert.equal(quantizePercent(0), 0)
    assert.equal(quantizePercent(12.4), 10)
    assert.equal(quantizePercent(12.5), 15)
    assert.equal(quantizePercent(99), 100)
    assert.equal(quantizePercent(130), 100)
    assert.equal(quantizePercent(-4), 0)
})

test('a live node maps CPU, GPU and RAM to bars whose level uses the raw reading', () => {
    const live = spec('Live', [84, 61, 69])
    assert.equal(live.tone, 'live')
    assert.deepEqual(
        live.bars.map(({ metric, value, level }) => [metric, value, level]),
        [
            ['cpu', 85, 'tempered'],
            ['gpu', 60, 'tempered'],
            ['memory', 70, 'good'],
        ],
    )
    assert.equal(
        spec('Live', [85, 85, 85]).bars.every(({ level }) => level === 'overloaded'),
        true,
    )
    assert.deepEqual(
        spec('Live', [null, 0, 40]).bars.map(({ level }) => level),
        ['unknown', 'good', 'good'],
    )
})

test('offline, never seen, loading, failed and signed-out states keep empty bars', () => {
    const empty = (state) => deriveIconSpec(state).bars.every(({ value }) => value === null)
    assert.equal(deriveIconSpec(snapshot([liveNode({ cpu: 40 }, 'Offline')])).tone, 'offline')
    assert.equal(deriveIconSpec(snapshot([liveNode({ cpu: 40 }, 'Paired')])).tone, 'idle')
    assert.equal(deriveIconSpec(snapshot([], 'loading')).tone, 'loading')
    assert.equal(deriveIconSpec(snapshot([], 'error')).tone, 'error')
    assert.equal(deriveIconSpec(snapshot([], 'ready')).tone, 'idle')
    for (const state of [
        snapshot([liveNode({ cpu: 40 }, 'Offline')]),
        snapshot([], 'loading'),
        snapshot([], 'error'),
        snapshot([]),
    ]) {
        assert.equal(empty(state), true)
    }
})

test('the icon goes stale when the workspace stops publishing or reports an error with data', () => {
    const state = snapshot([liveNode({ cpu: 40, gpu: 10, memory: 20 })])
    assert.equal(deriveIconSpec(state, { now: 1_000, receivedAt: 1_000 }).tone, 'live')
    assert.equal(deriveIconSpec(state, { now: 1_000 + staleAfterMs, receivedAt: 1_000 }).tone, 'live')
    const stale = deriveIconSpec(state, { now: 1_001 + staleAfterMs, receivedAt: 1_000 })
    assert.equal(stale.tone, 'stale')
    assert.equal(stale.bars[0].value, 40)
    assert.equal(deriveIconSpec({ ...state, phase: 'error' }).tone, 'stale')
})

test('logging out returns the icon to the idle picture', () => {
    const live = deriveIconSpec(snapshot([liveNode({ cpu: 40, gpu: 10, memory: 20 })]))
    const afterLogout = deriveIconSpec(snapshot([]))
    assert.equal(live.tone, 'live')
    assert.deepEqual(afterLogout, deriveIconSpec(snapshot([])))
    assert.notEqual(iconSpecKey(live), iconSpecKey(afterLogout))
    assert.equal(afterLogout.tone, 'idle')
})

test('the cache key separates tones, values and levels', () => {
    const keys = new Set([
        iconSpecKey(spec('Live', [10, 10, 10])),
        iconSpecKey(spec('Live', [10, 10, 15])),
        iconSpecKey(spec('Offline', [10, 10, 10])),
        iconSpecKey(deriveIconSpec(snapshot([liveNode({ cpu: 84 })]))),
        iconSpecKey(deriveIconSpec(snapshot([liveNode({ cpu: 85 })]))),
    ])
    assert.equal(keys.size, 5)
    assert.equal(iconSpecKey(spec('Live', [10, 10, 10])), iconSpecKey(spec('Live', [11, 9, 12])))
})

test('a full bar paints the bottom and top of its track in the severity color', () => {
    const bitmap = renderIcon(spec('Live', [100, 100, 100]), 16)
    assert.equal(bitmap.width, 16)
    assert.equal(bitmap.rgba.length, 16 * 16 * 4)
    assert.deepEqual(pixelAt(bitmap, 2, 14), [239, 68, 68, 255])
    assert.deepEqual(pixelAt(bitmap, 2, 1), [239, 68, 68, 255])
    const calm = renderIcon(spec('Live', [40, 40, 40]), 16)
    assert.deepEqual(pixelAt(calm, 2, 14), [52, 211, 153, 255])
    assert.deepEqual(pixelAt(bitmap, 0, 0), [0, 0, 0, 0])
    assert.deepEqual(pixelAt(bitmap, 15, 15), [0, 0, 0, 0])
})

test('a half bar fills only the lower half and the track stays visible above it', () => {
    const bitmap = renderIcon(spec('Live', [50, 0, 0]), 16)
    assert.deepEqual(pixelAt(bitmap, 2, 13), [52, 211, 153, 255])
    const track = pixelAt(bitmap, 2, 3)
    assert.deepEqual(track.slice(0, 3), [148, 163, 184])
    assert.equal(track[3], Math.round(0.38 * 255))
    assert.deepEqual(pixelAt(bitmap, 7, 13).slice(0, 3), [148, 163, 184])
})

test('overloaded readings use the red level color and unknown readings draw no fill', () => {
    const overloaded = renderIcon(spec('Live', [95, null, 50]), 16)
    assert.deepEqual(pixelAt(overloaded, 2, 14), [239, 68, 68, 255])
    assert.deepEqual(pixelAt(overloaded, 12, 14), [52, 211, 153, 255])
    assert.deepEqual(pixelAt(overloaded, 7, 14).slice(0, 3), [148, 163, 184])
})

test('non-live tones add a badge and never draw level colors', () => {
    const error = renderIcon(deriveIconSpec(snapshot([], 'error')), 16)
    assert.deepEqual(pixelAt(error, 12, 3), [239, 68, 68, 255])
    const offline = renderIcon(deriveIconSpec(snapshot([liveNode({}, 'Offline')])), 16)
    assert.deepEqual(pixelAt(offline, 12, 3), [107, 114, 128, 255])
    const stale = renderIcon(
        deriveIconSpec(snapshot([liveNode({ cpu: 100, gpu: 100, memory: 100 })]), { now: 1e9, receivedAt: 0 }),
        16,
    )
    assert.deepEqual(pixelAt(stale, 12, 3), [251, 191, 36, 255])
    const [red, green, blue, alpha] = pixelAt(stale, 2, 14)
    assert.equal(alpha, Math.round((0.85 + 0.38 * 0.15) * 255))
    assert.ok(red > 150 && green > 150 && blue > 150)
    const idle = renderIcon(deriveIconSpec(snapshot([])), 16)
    assert.deepEqual(pixelAt(idle, 12, 3).slice(0, 3), [148, 163, 184])
})

test('every supported size renders a square bitmap and distinct values give distinct pixels', () => {
    for (const size of [16, 20, 24, 28, 32]) {
        const bitmap = renderIcon(spec('Live', [30, 60, 90]), size)
        assert.equal(bitmap.width, size)
        assert.equal(bitmap.height, size)
        assert.equal(bitmap.rgba.length, size * size * 4)
    }
    const low = renderIcon(spec('Live', [20, 20, 20]), 24)
    const high = renderIcon(spec('Live', [80, 80, 80]), 24)
    assert.notDeepEqual(low.rgba, high.rgba)
    assert.deepEqual(renderIcon(spec('Live', [20, 20, 20]), 24).rgba, low.rgba)
})

test('the PNG encoder writes a valid header and a lossless pixel payload', () => {
    const bitmap = renderIcon(spec('Live', [30, 60, 90]), 20)
    const png = encodePng(bitmap)
    assert.deepEqual(Array.from(png.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    assert.equal(png.readUInt32BE(16), 20)
    assert.equal(png.readUInt32BE(20), 20)
    assert.equal(png[24], 8)
    assert.equal(png[25], 6)
    const idatLength = png.readUInt32BE(33)
    const raw = inflateSync(png.subarray(41, 41 + idatLength))
    const stride = 20 * 4
    for (let y = 0; y < 20; y++) {
        assert.equal(raw[y * (stride + 1)], 0)
        assert.deepEqual(
            raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)),
            bitmap.rgba.subarray(y * stride, (y + 1) * stride),
        )
    }
    assert.equal(png.subarray(-12).toString('ascii', 4, 8), 'IEND')
})

function countingProvider(maxEntries) {
    const calls = { render: 0, images: [] }
    const nativeImage = {
        createFromBuffer(buffer, options) {
            const image = { buffer, options }
            calls.images.push(image)
            return image
        },
    }
    const render = (...args) => {
        calls.render++
        return renderIcon(...args)
    }
    return { calls, provider: createIconProvider({ nativeImage }, { render, maxEntries }) }
}

test('identical frames are rendered once and reuse the same image', () => {
    const { calls, provider } = countingProvider()
    const first = provider.imageFor(spec('Live', [40, 40, 40]), 24, 1.5)
    const again = provider.imageFor(spec('Live', [41, 39, 40]), 24, 1.5)
    assert.equal(first, again)
    assert.equal(calls.render, 1)
    assert.equal(first.options.scaleFactor, 1.5)
    assert.equal(provider.size(), 1)
})

test('size, scale and values each produce a separate cache entry', () => {
    const { calls, provider } = countingProvider()
    provider.imageFor(spec('Live', [40, 40, 40]), 24, 1.5)
    provider.imageFor(spec('Live', [40, 40, 40]), 32, 2)
    provider.imageFor(spec('Live', [40, 40, 40]), 24, 1.55)
    provider.imageFor(spec('Live', [60, 40, 40]), 24, 1.5)
    assert.equal(calls.render, 4)
    assert.equal(provider.size(), 4)
})

test('the cache is bounded and evicts the least recently used image', () => {
    const { calls, provider } = countingProvider(2)
    provider.imageFor(spec('Live', [10, 0, 0]), 16, 1)
    provider.imageFor(spec('Live', [20, 0, 0]), 16, 1)
    provider.imageFor(spec('Live', [10, 0, 0]), 16, 1)
    provider.imageFor(spec('Live', [30, 0, 0]), 16, 1)
    assert.equal(provider.size(), 2)
    provider.imageFor(spec('Live', [10, 0, 0]), 16, 1)
    assert.equal(calls.render, 3)
    provider.imageFor(spec('Live', [20, 0, 0]), 16, 1)
    assert.equal(calls.render, 4)
})
