/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Writable } = require('node:stream')
const { test } = require('node:test')
const {
    createOverlayManager,
    defaultOverlaySettings,
    normalizeOverlaySettings,
    overlayFrame,
    overlayMetrics,
} = require('../src/overlay-manager.cjs')

const now = Date.parse('2026-11-25T12:00:00.000Z')
const metric = (key, group, unit, value, label = key) => ({ key, label, group, unit, value, scope: 'host' })
const sample = (metrics, at = new Date(now - 2000).toISOString()) => ({ at, metrics })
const settings = (metrics) => ({ ...defaultOverlaySettings, metrics })
const lines = (input, metrics, time = now) => overlayFrame(input, settings(metrics), time).lines

function fakeSpawn() {
    const calls = []
    const spawnProcess = (executable, args, options) => {
        const child = new EventEmitter()
        child.writes = []
        child.exitCode = null
        child.signalCode = null
        child.killed = false
        child.stdin = new Writable({
            write(chunk, _encoding, callback) {
                child.writes.push(JSON.parse(chunk.toString()))
                callback()
            },
        })
        child.kill = (signal = 'SIGTERM') => {
            child.killed = true
            setImmediate(() => {
                child.signalCode = signal
                child.emit('close', null, signal)
            })
            return true
        }
        calls.push({ executable, args, options, child })
        return child
    }
    return { calls, spawnProcess }
}

test('overlay settings are whitelisted, deduplicated and clamped', () => {
    assert.deepEqual(normalizeOverlaySettings(undefined), {
        ...defaultOverlaySettings,
        metrics: [...defaultOverlaySettings.metrics],
    })
    assert.deepEqual(
        normalizeOverlaySettings({
            metrics: ['network', 'cpu', 'bogus', 'cpu', 7, 'fps'],
            position: 'bottom-right',
            size: 'Huge',
            color: 'cyan',
            layout: 'horizontal',
            opacity: 12,
        }),
        {
            metrics: ['network', 'cpu', 'fps'],
            position: 'bottom-right',
            size: 'Standard',
            color: 'cyan',
            layout: 'horizontal',
            opacity: 30,
        },
    )
    assert.equal(normalizeOverlaySettings({ opacity: 250 }).opacity, 100)
    assert.equal(normalizeOverlaySettings({ opacity: 64 }).opacity, 60)
    assert.equal(normalizeOverlaySettings({ opacity: '90' }).opacity, 80)
    assert.deepEqual(normalizeOverlaySettings({ metrics: [] }).metrics, [])
})

test('overlay frames map local samples to compact HUD lines in the selected order', () => {
    const live = sample([
        metric('cpu.usage', 'cpu', '%', 34.4),
        metric('cpu.0.clock', 'cpu', 'MHz', 3200),
        metric('gpu.usage', 'gpu', '%', null),
        metric('gpu.0.clock', 'gpu', 'MHz', 1200),
        metric('gpu.0.usage', 'gpu', '%', 71.6),
        metric('gpu.metal.fps', 'gpu', 'FPS', 59.7),
        metric('memory.usage', 'memory', '%', 62.5),
        metric('memory.used', 'memory', 'B', 12.34 * 1024 ** 3),
        metric('temperature.cpu', 'temperature', '°C', 54.2),
        metric('temperature.gpu', 'temperature', '°C', 61.6),
        metric('power.cpu', 'power', 'W', 6.24),
        metric('power.cpu.energy', 'power', 'Wh', 1.5),
        metric('network.download', 'network', 'B/s', 1.25 * 1024 ** 2),
        metric('network.upload', 'network', 'B/s', 900),
    ])
    assert.deepEqual(lines(live, ['network', 'fps', 'cpu', 'gpu', 'memory', 'memoryUsed', 'temperature', 'power']), [
        { metric: 'network', label: 'DL', value: '1.3', unit: 'MB/s', status: 'good' },
        { metric: 'network', label: 'UL', value: '900', unit: 'B/s', status: 'good' },
        { metric: 'fps', label: 'FPS', value: '60', unit: '', status: 'good' },
        { metric: 'cpu', label: 'CPU', value: '34', unit: '%', status: 'good' },
        { metric: 'gpu', label: 'GPU', value: '72', unit: '%', status: 'tempered' },
        { metric: 'memory', label: 'RAM', value: '63', unit: '%', status: 'good' },
        { metric: 'memoryUsed', label: 'MEM', value: '12.3', unit: 'GB', status: 'good' },
        { metric: 'temperature', label: 'TEMP', value: '62', unit: '°C', status: 'good' },
        { metric: 'power', label: 'PWR', value: '6.2', unit: 'W', status: 'good' },
    ])
    assert.deepEqual(lines(sample([metric('power.gpu', 'power', 'W', 23.6)]), ['power']), [
        { metric: 'power', label: 'PWR', value: '24', unit: 'W', status: 'good' },
    ])
    assert.deepEqual(
        lines(
            sample([
                metric('network.0a1b.rx', 'network', 'B/s', 3 * 1024 ** 3, 'en0 rx'),
                metric('network.0a1b.tx', 'network', 'B/s', 25 * 1024, 'en0 tx'),
            ]),
            ['network'],
        ),
        [
            { metric: 'network', label: 'DL', value: '3.0', unit: 'GB/s', status: 'overloaded' },
            { metric: 'network', label: 'UL', value: '25', unit: 'KB/s', status: 'good' },
        ],
    )
})

test('overlay frames classify metric health as good, tempered, overloaded, or unknown', () => {
    const tempered = sample([
        metric('gpu.metal.fps', 'gpu', 'FPS', 35),
        metric('cpu.usage', 'cpu', '%', 65),
        metric('gpu.usage', 'gpu', '%', 84),
        metric('memory.used', 'memory', 'B', 14 * 1024 ** 3),
        metric('memory.total', 'memory', 'B', 18 * 1024 ** 3),
        metric('temperature.cpu', 'temperature', '°C', 74),
        metric('power.cpu', 'power', 'W', 45),
        metric('network.download', 'network', 'B/s', 40 * 1024 ** 2),
        metric('network.upload', 'network', 'B/s', 10 * 1024 ** 2),
    ])
    assert.deepEqual(
        lines(tempered, ['fps', 'cpu', 'gpu', 'memoryUsed', 'temperature', 'power', 'network']).map((l) => l.status),
        ['tempered', 'tempered', 'tempered', 'tempered', 'tempered', 'tempered', 'tempered', 'good'],
    )

    const overloaded = sample([
        metric('gpu.metal.fps', 'gpu', 'FPS', 18),
        metric('cpu.usage', 'cpu', '%', 92),
        metric('gpu.usage', 'gpu', '%', 95),
        metric('memory.usage', 'memory', '%', 89),
        metric('memory.used', 'memory', 'B', 15 * 1024 ** 3),
        metric('temperature.cpu', 'temperature', '°C', 91),
        metric('power.cpu', 'power', 'W', 78),
        metric('network.download', 'network', 'B/s', 120 * 1024 ** 2),
        metric('network.upload', 'network', 'B/s', 100 * 1024 ** 2),
    ])
    assert.deepEqual(
        lines(overloaded, ['fps', 'cpu', 'gpu', 'memory', 'memoryUsed', 'temperature', 'power', 'network']).map(
            (l) => l.status,
        ),
        [
            'overloaded',
            'overloaded',
            'overloaded',
            'overloaded',
            'overloaded',
            'overloaded',
            'overloaded',
            'overloaded',
            'overloaded',
        ],
    )
})

test('overlay frames show missing and stale readings as --', () => {
    const all = ['fps', 'cpu', 'gpu', 'memory', 'memoryUsed', 'temperature', 'power', 'network']
    const empty = [
        { metric: 'fps', label: 'FPS', value: '--', unit: '', status: 'unknown' },
        { metric: 'cpu', label: 'CPU', value: '--', unit: '%', status: 'unknown' },
        { metric: 'gpu', label: 'GPU', value: '--', unit: '%', status: 'unknown' },
        { metric: 'memory', label: 'RAM', value: '--', unit: '%', status: 'unknown' },
        { metric: 'memoryUsed', label: 'MEM', value: '--', unit: 'GB', status: 'unknown' },
        { metric: 'temperature', label: 'TEMP', value: '--', unit: '°C', status: 'unknown' },
        { metric: 'power', label: 'PWR', value: '--', unit: 'W', status: 'unknown' },
        { metric: 'network', label: 'DL', value: '--', unit: 'B/s', status: 'unknown' },
        { metric: 'network', label: 'UL', value: '--', unit: 'B/s', status: 'unknown' },
    ]
    assert.deepEqual(lines(sample([metric('gpu.usage', 'gpu', '%', null)]), all), empty)
    assert.deepEqual(lines(undefined, all), empty)
    const old = sample([metric('cpu.usage', 'cpu', '%', 50)], new Date(now - 10_001).toISOString())
    assert.deepEqual(lines(old, ['cpu']), [{ metric: 'cpu', label: 'CPU', value: '--', unit: '%', status: 'unknown' }])
    assert.deepEqual(lines(old, ['cpu'], now - 1), [
        { metric: 'cpu', label: 'CPU', value: '50', unit: '%', status: 'good' },
    ])
})

test('overlayMetrics places network directly below memory metrics', () => {
    assert.deepEqual(overlayMetrics, ['fps', 'cpu', 'gpu', 'memory', 'memoryUsed', 'network', 'temperature', 'power'])
})

test('pushing samples while the overlay is stopped never starts a process', () => {
    const { calls, spawnProcess } = fakeSpawn()
    const manager = createOverlayManager({ executable: '/overlay', spawnProcess, exists: () => true })
    for (let i = 0; i < 5; i++) manager.push(sample([metric('cpu.usage', 'cpu', '%', i)], new Date().toISOString()))
    manager.configure({ metrics: ['cpu'] })
    assert.equal(calls.length, 0)
    assert.deepEqual(manager.status(), { running: false, supported: true })
})

test('a missing overlay binary is reported as unsupported', () => {
    const { calls, spawnProcess } = fakeSpawn()
    const manager = createOverlayManager({ executable: '/missing', spawnProcess, exists: () => false })
    const status = manager.launch(defaultOverlaySettings)
    assert.equal(status.running, false)
    assert.equal(status.supported, false)
    assert.ok(status.error)
    assert.equal(calls.length, 0)
})

test('launch writes config then the latest frame, and stop or a crash is published', async () => {
    const { calls, spawnProcess } = fakeSpawn()
    const published = []
    const manager = createOverlayManager({
        executable: '/overlay',
        spawnProcess,
        exists: () => true,
        publish: (status) => published.push(status),
    })
    manager.push(sample([metric('cpu.usage', 'cpu', '%', 41)], new Date().toISOString()))
    assert.deepEqual(manager.launch({ ...defaultOverlaySettings, metrics: ['cpu'], opacity: 70 }), {
        running: true,
        supported: true,
    })
    const [{ child, options }] = calls
    assert.deepEqual(options, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
    assert.deepEqual(child.writes, [
        { type: 'config', position: 'top-left', size: 'Standard', color: 'green', layout: 'vertical', opacity: 70 },
        { type: 'frame', lines: [{ metric: 'cpu', label: 'CPU', value: '41', unit: '%', status: 'good' }] },
    ])
    manager.configure({ ...defaultOverlaySettings, metrics: ['cpu', 'fps'], color: 'white' })
    assert.equal(child.writes[2].color, 'white')
    assert.deepEqual(child.writes[3].lines, [
        { metric: 'cpu', label: 'CPU', value: '41', unit: '%', status: 'good' },
        { metric: 'fps', label: 'FPS', value: '--', unit: '', status: 'unknown' },
    ])
    manager.push(sample([metric('cpu.usage', 'cpu', '%', 42)], new Date().toISOString()))
    assert.equal(child.writes[4].lines[0].value, '42')
    assert.deepEqual(await manager.stop(), { running: false, supported: true })
    assert.deepEqual(published.at(-1), { running: false, supported: true })

    manager.launch(defaultOverlaySettings)
    calls[1].child.emit('close', 1, null)
    assert.deepEqual(manager.status(), {
        running: false,
        supported: true,
        error: 'Performance Monitor stopped unexpectedly.',
    })
    assert.deepEqual(published.at(-1), manager.status())
    manager.push(sample([], new Date().toISOString()))
    assert.equal(calls.length, 2)
})
