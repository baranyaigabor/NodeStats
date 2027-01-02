/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { PassThrough, Writable } = require('node:stream')
const { test } = require('node:test')
const {
    createOverlayManager,
    defaultOverlaySettings,
    normalizeOverlaySettings,
    overlayFrame,
    overlayMetrics,
    overlayScopes,
} = require('../src/overlay-manager.cjs')

const now = Date.parse('2026-11-25T12:00:00.000Z')
const metric = (key, group, unit, value, label = key) => ({ key, label, group, unit, value, scope: 'host' })
const sample = (metrics, at = new Date(now - 2000).toISOString()) => ({ at, metrics })
const settings = (metrics) => ({ ...defaultOverlaySettings, metrics })
const lines = (input, metrics, time = now) => overlayFrame(input, settings(metrics), time).lines

function fakeSpawn(holdWrite = () => false) {
    const calls = []
    const spawnProcess = (executable, args, options) => {
        const child = new EventEmitter()
        child.writes = []
        child.exitCode = null
        child.signalCode = null
        child.killed = false
        child.stdout = new PassThrough()
        child.stdin = new Writable({
            write(chunk, _encoding, callback) {
                const message = JSON.parse(chunk.toString())
                child.writes.push(message)
                if (holdWrite(message)) child.releaseWrite = callback
                else callback()
            },
        })
        child.stdin.on('finish', () => {
            setImmediate(() => {
                if (child.killed) return
                child.exitCode = 0
                child.emit('close', 0, null)
            })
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
            graphs: true,
            metricScope: 'app',
        }),
        {
            metrics: ['network', 'cpu', 'fps'],
            position: 'bottom-right',
            size: 'Standard',
            color: 'cyan',
            layout: 'horizontal',
            opacity: 30,
            graphs: true,
            metricScope: 'app',
        },
    )
    assert.deepEqual(overlayScopes, ['system', 'app'])
    assert.equal(normalizeOverlaySettings({ metricScope: 'invalid' }).metricScope, 'system')
    assert.equal(normalizeOverlaySettings({ graphs: 'yes' }).graphs, false)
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
    assert.deepEqual(overlayMetrics, [
        'fps',
        'cpu',
        'gpu',
        'memory',
        'memoryUsed',
        'network',
        'temperature',
        'power',
        'displayHz',
        'frametime',
        'low1',
        'low01',
    ])
    assert.deepEqual(lines(sample([]), ['fps', 'displayHz']), [
        { metric: 'fps', label: 'FPS', value: '--', unit: '', status: 'unknown' },
        { metric: 'displayHz', label: 'DISPLAY', value: '--', unit: 'Hz', status: 'unknown' },
    ])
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
    assert.deepEqual(options, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    assert.deepEqual(child.writes, [
        {
            type: 'config',
            position: 'top-left',
            size: 'Standard',
            color: 'green',
            layout: 'vertical',
            opacity: 70,
            graphs: false,
            metricScope: 'system',
        },
        { type: 'frame', lines: [{ metric: 'cpu', label: 'CPU', value: '41', unit: '%', status: 'good' }] },
    ])
    manager.configure({
        ...defaultOverlaySettings,
        metrics: ['cpu', 'fps'],
        color: 'white',
        graphs: true,
        metricScope: 'app',
    })
    assert.equal(child.writes[2].color, 'white')
    assert.equal(child.writes[2].graphs, true)
    assert.equal(child.writes[2].metricScope, 'app')
    assert.deepEqual(child.writes[3].lines, [
        { metric: 'cpu', label: 'CPU', value: '41', unit: '%', status: 'good' },
        { metric: 'fps', label: 'FPS', value: '--', unit: '', status: 'unknown' },
    ])
    manager.push(sample([metric('cpu.usage', 'cpu', '%', 42)], new Date().toISOString()))
    assert.equal(child.writes[4].lines[0].value, '42')
    assert.deepEqual(await manager.stop(), { running: false, supported: true })
    assert.equal(child.killed, false, 'native frame capture can shut down cleanly on stdin EOF')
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

test('unchanged visible readings and settings do not send new overlay messages', async () => {
    const { calls, spawnProcess } = fakeSpawn()
    const manager = createOverlayManager({ executable: '/overlay', spawnProcess, exists: () => true })
    const read = (value) => sample([metric('cpu.usage', 'cpu', '%', value)], new Date().toISOString())
    manager.push(read(59.8))
    manager.launch(settings(['cpu']))
    const { child } = calls[0]
    manager.push(read(59.9))
    manager.configure(settings(['cpu']))
    assert.equal(child.writes.length, 2)

    manager.configure({ ...settings(['cpu']), opacity: 60 })
    assert.equal(child.writes.at(-1).type, 'config')
    assert.equal(child.writes.length, 3)

    manager.push(read(60.1))
    assert.deepEqual(child.writes.at(-1).lines, [
        { metric: 'cpu', label: 'CPU', value: '60', unit: '%', status: 'tempered' },
    ])
    await manager.stop()
})

test('backpressure keeps only the newest frame and retries it as soon as the pipe drains', async () => {
    const { calls, spawnProcess } = fakeSpawn((message) => message.type === 'frame' && message.lines[0].value === '10')
    const manager = createOverlayManager({ executable: '/overlay', spawnProcess, exists: () => true })
    const read = (value) => sample([metric('cpu.usage', 'cpu', '%', value)], new Date().toISOString())
    manager.push(read(10))
    manager.launch(settings(['cpu']))
    const { child } = calls[0]
    manager.push(read(20))
    manager.push(read(30))
    assert.equal(child.writes.length, 2)

    child.releaseWrite()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(
        child.writes.filter((message) => message.type === 'frame').map((message) => message.lines[0].value),
        ['10', '30'],
    )
    await manager.stop()
})

test('slow collector intervals keep valid HUD readings visible until the sample expires', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
    const { calls, spawnProcess } = fakeSpawn()
    const manager = createOverlayManager({
        executable: '/overlay',
        spawnProcess,
        exists: () => true,
        getSampleIntervalMs: () => 30_000,
    })
    const read = (value) => sample([metric('cpu.usage', 'cpu', '%', value)], new Date().toISOString())
    manager.push(read(41))
    manager.launch(settings(['cpu']))
    const { child } = calls[0]
    t.mock.timers.tick(30_000)
    assert.equal(child.writes.at(-1).lines[0].value, '41')
    t.mock.timers.tick(30_001)
    assert.equal(child.writes.at(-1).lines[0].value, '--')

    manager.push(read(42))
    assert.equal(child.writes.at(-1).lines[0].value, '42')
    manager.push(undefined)
    assert.equal(child.writes.at(-1).lines[0].value, '--')
    manager.close()
})

test('only fresh PID-attributed Metal timing reaches a macOS HUD with FPS selected', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
    const { calls, spawnProcess } = fakeSpawn()
    const manager = createOverlayManager({ executable: '/overlay', spawnProcess, exists: () => true })
    const read = () => sample([metric('cpu.usage', 'cpu', '%', 27)], new Date().toISOString())
    const timing = { pid: 123, at: now - 100, value: 119.5 }
    manager.push(read(), timing)
    manager.launch(settings(['cpu', 'fps']))
    const { child } = calls[0]
    assert.deepEqual(child.writes.at(-1).metalFps, process.platform === 'darwin' ? timing : undefined)

    manager.push(read(), timing)
    assert.equal(child.writes.length, 2)

    manager.configure(settings(['cpu']))
    assert.equal(child.writes.at(-1).metalFps, undefined)
    manager.configure(settings(['cpu', 'fps']))
    assert.deepEqual(child.writes.at(-1).metalFps, process.platform === 'darwin' ? timing : undefined)

    manager.push(read(), { ...timing, pid: -1 })
    assert.equal(child.writes.at(-1).metalFps, undefined)
    // Future timestamps within 100ms tolerance are accepted (matches Rust main.rs:209)
    const slightFuture = { ...timing, at: now + 50 }
    manager.push(read(), slightFuture)
    assert.deepEqual(child.writes.at(-1).metalFps, process.platform === 'darwin' ? slightFuture : undefined)
    // Timestamps beyond +100ms tolerance are dropped
    manager.push(read(), { ...timing, at: now + 200 })
    assert.equal(child.writes.at(-1).metalFps, undefined)

    manager.push(read(), timing)
    t.mock.timers.tick(3000)
    manager.push(read(), timing)
    assert.equal(child.writes.at(-1).metalFps, undefined)
    manager.close()
})

test('metalFps timestamp changes alone do not invalidate dedup until heartbeat interval', (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now })
    const { calls, spawnProcess } = fakeSpawn()
    const manager = createOverlayManager({ executable: '/overlay', spawnProcess, exists: () => true })
    const read = () => sample([metric('cpu.usage', 'cpu', '%', 27)], new Date().toISOString())
    manager.push(read(), { pid: 123, at: now - 100, value: 60.1 })
    manager.launch(settings(['cpu', 'fps']))
    const { child } = calls[0]
    const initialWrites = child.writes.length

    // Advance 1000ms (< 1500ms heartbeat): new timestamp with same rounded FPS is deduped.
    t.mock.timers.tick(1000)
    manager.push(read(), { pid: 123, at: now + 900, value: 60.4 })
    assert.equal(child.writes.length, initialWrites)

    // Advance another 600ms (1600ms total >= 1500ms heartbeat): refreshes Rust freshness window on macOS.
    t.mock.timers.tick(600)
    manager.push(read(), { pid: 123, at: now + 1500, value: 60.4 })
    assert.equal(child.writes.length, process.platform === 'darwin' ? initialWrites + 1 : initialWrites)

    // Changing rounded FPS value sends immediately on macOS.
    if (process.platform === 'darwin') {
        manager.push(read(), { pid: 123, at: now + 1550, value: 58.2 })
        assert.equal(child.writes.length, initialWrites + 2)
        assert.equal(child.writes.at(-1).metalFps.value, 58.2)
    }
    manager.close()
})

const statsLine = (generation, extra = {}) =>
    JSON.stringify({
        type: 'frameStats',
        generation,
        samples: 300,
        avgMs: 16.7,
        p50Ms: 16.6,
        p95Ms: 18,
        p99Ms: 25,
        avgFps: 59.9,
        low1Fps: 41,
        ...extra,
    }) + '\n'

test('frame statistics lines from the helper become local metrics until the target resets or the helper stops', async () => {
    const { calls, spawnProcess } = fakeSpawn()
    const manager = createOverlayManager({ executable: '/overlay', spawnProcess, exists: () => true })
    assert.deepEqual(manager.frameMetrics(), [])
    manager.launch(settings(['cpu']))
    const { child } = calls[0]

    child.stdout.write(statsLine(1).slice(0, 40))
    child.stdout.write(statsLine(1).slice(40))
    child.stdout.write('garbage\n' + JSON.stringify({ type: 'frameStats', generation: 1, samples: -4 }) + '\n')
    await new Promise((resolve) => setImmediate(resolve))
    const metrics = manager.frameMetrics()
    assert.equal(metrics.find(({ key }) => key === 'frame.time.p99').value, 25)
    assert.equal(metrics.find(({ key }) => key === 'frame.fps.low1').value, 41)
    assert.equal(
        metrics.some(({ key }) => key === 'frame.fps.low01'),
        false,
        'the 0.1% low stays absent without enough frames',
    )

    child.stdout.write(JSON.stringify({ type: 'frameStats', generation: 1, reset: true }) + '\n')
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(manager.frameMetrics(), [])

    child.stdout.write(statsLine(2))
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(manager.frameMetrics().length > 0)
    child.emit('close', 1, null)
    assert.deepEqual(manager.frameMetrics(), [], 'a stopped helper leaves no stale statistics behind')

    manager.launch(settings(['cpu']))
    calls[1].child.stdout.write(statsLine(0))
    await new Promise((resolve) => setImmediate(resolve))
    assert.ok(manager.frameMetrics().length > 0)
    await manager.stop()
    assert.deepEqual(manager.frameMetrics(), [])
})

test('frame statistics HUD lines are selectable and stay placeholders for the native helper to fill', () => {
    assert.ok(['frametime', 'low1', 'low01'].every((metric) => overlayMetrics.includes(metric)))
    assert.deepEqual(lines(sample([]), ['frametime', 'low1', 'low01']), [
        { metric: 'frametime', label: 'FRAME', value: '--', unit: 'ms', status: 'unknown' },
        { metric: 'low1', label: '1% LOW', value: '--', unit: '', status: 'unknown' },
        { metric: 'low01', label: '0.1% LOW', value: '--', unit: '', status: 'unknown' },
    ])
    assert.deepEqual(normalizeOverlaySettings({ metrics: ['low1', 'bogus', 'frametime'] }).metrics, [
        'low1',
        'frametime',
    ])
})
