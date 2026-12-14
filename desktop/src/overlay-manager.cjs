/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { spawn, execFile } = require('node:child_process')
const { existsSync } = require('node:fs')
const { createFrameStatsStore, createLineReader } = require('./frame-metrics.cjs')

const overlayMetrics = [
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
]
const cornerPositions = ['top-left', 'top-right', 'bottom-left', 'bottom-right']
const taskbarPosition = 'above-taskbar'
const overlayPositionLabels = Object.freeze({
    'top-left': 'Top left',
    'top-right': 'Top right',
    'bottom-left': 'Bottom left',
    'bottom-right': 'Bottom right',
    [taskbarPosition]: 'Above taskbar',
})
const overlaySizes = ['Compact', 'Standard', 'Large']
const overlayColors = ['green', 'white', 'yellow', 'cyan', 'orange']
const overlayLayouts = ['vertical', 'horizontal']
const defaultOverlaySettings = Object.freeze({
    metrics: Object.freeze(['fps', 'cpu', 'gpu', 'memory', 'temperature']),
    position: 'top-left',
    size: 'Standard',
    color: 'green',
    layout: 'vertical',
    opacity: 80,
})
const staleAfter = 10_000
const metalFpsStaleAfter = 3000
const missing = '--'

const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback)

/**
 * Lists the HUD positions a platform can honor. The above-taskbar preset needs the Windows work area.
 *
 * @param {string} [platform] Operating system identifier.
 * @returns {string[]} Position identifiers in menu order.
 */
function overlayPositionsFor(platform = process.platform) {
    return platform === 'win32' ? [...cornerPositions, taskbarPosition] : [...cornerPositions]
}

/**
 * Validates untrusted Performance Monitor settings and fills in defaults.
 *
 * @param {unknown} input Candidate settings.
 * @param {string} [platform] Operating system whose position presets are accepted.
 * @returns {object} Normalized settings.
 */
function normalizeOverlaySettings(input, platform = process.platform) {
    const source = input && typeof input === 'object' ? input : {}
    const metrics = Array.isArray(source.metrics)
        ? [...new Set(source.metrics.filter((metric) => overlayMetrics.includes(metric)))]
        : [...defaultOverlaySettings.metrics]
    const opacity = Number.isFinite(source.opacity)
        ? Math.min(100, Math.max(30, Math.round(source.opacity / 10) * 10))
        : defaultOverlaySettings.opacity
    return {
        ...(typeof source.application === 'string' && source.application.length > 0 && source.application.length <= 4096
            ? { application: source.application }
            : {}),
        metrics,
        position: pick(source.position, overlayPositionsFor(platform), defaultOverlaySettings.position),
        size: pick(source.size, overlaySizes, defaultOverlaySettings.size),
        color: pick(source.color, overlayColors, defaultOverlaySettings.color),
        layout: pick(source.layout, overlayLayouts, defaultOverlaySettings.layout),
        opacity,
    }
}

const measured = (metric) => metric != null && typeof metric.value === 'number' && Number.isFinite(metric.value)

// Mirrors networkReadings() in frontend/src/components/monitor/data.ts.
function networkReadings(metrics) {
    const download = metrics.find((metric) => metric.key === 'network.download')
    const upload = metrics.find((metric) => metric.key === 'network.upload')
    if (download && upload) return { download, upload }

    let rx
    for (const metric of metrics) {
        if (!/^network\.[a-f0-9]+\.rx$/.test(metric.key) || /^(lo\d*|loopback)\b/i.test(String(metric.label))) continue
        if (!rx || String(metric.label).localeCompare(String(rx.label)) < 0) rx = metric
    }
    const pairedTxKey = rx?.key.replace(/\.rx$/, '.tx')
    return {
        download: download ?? rx,
        upload: upload ?? (pairedTxKey && metrics.find((metric) => metric.key === pairedTxKey)),
    }
}

// Mirrors primary() in frontend/src/components/monitor/data.ts for the non-network groups.
function primary(group, metrics) {
    const canonicalKey = group + '.usage'
    let first
    let canonical
    let firstMeasured
    let preferred
    let watts
    for (const metric of metrics) {
        if (metric.group !== group) continue
        first ??= metric
        if (!canonical && metric.key === canonicalKey) {
            canonical = metric
            if (measured(metric)) return metric
        }
        if (!measured(metric)) continue
        firstMeasured ??= metric
        if (group === 'power') {
            if (metric.key === 'power.system.load') preferred ??= metric
            if (metric.unit === 'W') watts ??= metric
        } else if (group === 'gpu' && metric.unit === '%' && metric.key.endsWith('.usage')) {
            preferred ??= metric
        }
    }
    if (group === 'power' || group === 'gpu') return preferred ?? watts ?? firstMeasured ?? first
    return firstMeasured ?? canonical ?? first
}

function decimal(value) {
    const rounded = Math.round(value * 10) / 10
    return Math.abs(rounded) < 10 ? rounded.toFixed(1) : String(Math.round(value))
}

function rate(value) {
    const units = ['B/s', 'KB/s', 'MB/s', 'GB/s']
    const index = Math.min(3, Math.max(0, Math.floor(Math.log(Math.max(1, Math.abs(value))) / Math.log(1024))))
    const scaled = value / 1024 ** index
    return { value: index === 0 ? String(Math.round(scaled)) : decimal(scaled), unit: units[index] }
}

// Formats one reading as ASCII text (plus the degree sign) for the bitmap font.
function formatReading(metric, fallbackUnit) {
    if (!measured(metric)) return { value: missing, unit: fallbackUnit }
    const { value } = metric
    const unit = typeof metric.unit === 'string' ? metric.unit : ''
    if (unit === 'B/s' || unit === 'bytes/s') return rate(value)
    if (unit === 'B' || unit === 'bytes') return { value: (value / 1024 ** 3).toFixed(1), unit: 'GB' }
    if (unit === '%' || unit === '°C' || unit === 'FPS')
        return { value: String(Math.round(value)), unit: unit === 'FPS' ? '' : unit }
    if (unit === 'W') return { value: decimal(value), unit }
    return { value: decimal(value), unit: /^[\x20-\x7e°]*$/.test(unit) ? unit : '' }
}

const KB = 1024
const MB = 1024 ** 2
const GB = 1024 ** 3

function thresholdStatus(value, temperedAt, overloadedAt) {
    if (value >= overloadedAt) return 'overloaded'
    if (value >= temperedAt) return 'tempered'
    return 'good'
}

function networkBytesPerSecond(reading) {
    const unit = typeof reading.unit === 'string' ? reading.unit : 'B/s'
    if (unit === 'GB/s') return reading.value * GB
    if (unit === 'MB/s') return reading.value * MB
    if (unit === 'KB/s') return reading.value * KB
    return reading.value
}

function metricStatus(kind, reading, metrics = []) {
    if (!measured(reading)) return 'unknown'
    const { value } = reading
    switch (kind) {
        case 'fps':
            if (value >= 45) return 'good'
            if (value >= 25) return 'tempered'
            return 'overloaded'
        case 'cpu':
        case 'gpu':
            return thresholdStatus(value, 60, 85)
        case 'memory':
            return thresholdStatus(value, 70, 85)
        case 'memoryUsed': {
            const pct = metrics.find((metric) => metric.key === 'memory.usage' && metric.unit === '%')
            if (measured(pct)) return thresholdStatus(pct.value, 70, 85)
            const total = metrics.find((metric) => metric.key === 'memory.total')
            if (measured(total) && total.value > 0) return thresholdStatus((value / total.value) * 100, 70, 85)
            return 'good'
        }
        case 'temperature':
            return thresholdStatus(value, 70, 85)
        case 'power':
            return thresholdStatus(value, 35, 70)
        case 'network':
            return thresholdStatus(networkBytesPerSecond(reading), 25 * MB, 100 * MB)
        default:
            return 'good'
    }
}

const line = (metric, label, reading, fallbackUnit, metrics) => ({
    metric,
    label,
    ...formatReading(reading, fallbackUnit),
    status: metricStatus(metric, reading, metrics),
})

const metricLines = {
    fps: (metrics) => [
        line(
            'fps',
            'FPS',
            metrics.find((m) => m.key === 'gpu.metal.fps'),
            '',
            metrics,
        ),
    ],
    cpu: (metrics) => [line('cpu', 'CPU', primary('cpu', metrics), '%', metrics)],
    gpu: (metrics) => [line('gpu', 'GPU', primary('gpu', metrics), '%', metrics)],
    memory: (metrics) => [line('memory', 'RAM', primary('memory', metrics), '%', metrics)],
    memoryUsed: (metrics) => [
        line(
            'memoryUsed',
            'MEM',
            metrics.find((m) => m.key === 'memory.used'),
            'GB',
            metrics,
        ),
    ],
    temperature: (metrics) => {
        let hottest
        for (const metric of metrics) {
            if (metric.unit === '°C' && measured(metric) && (!hottest || metric.value > hottest.value)) hottest = metric
        }
        return [line('temperature', 'TEMP', hottest, '°C', metrics)]
    },
    power: (metrics) => [line('power', 'PWR', primary('power', metrics), 'W', metrics)],
    displayHz: () => [line('displayHz', 'DISPLAY', undefined, 'Hz')],
    frametime: () => [line('frametime', 'FRAME', undefined, 'ms')],
    low1: () => [line('low1', '1% LOW', undefined, '')],
    low01: () => [line('low01', '0.1% LOW', undefined, '')],
    network: (metrics) => {
        const { download, upload } = networkReadings(metrics)
        return [line('network', 'DL', download, 'B/s', metrics), line('network', 'UL', upload, 'B/s', metrics)]
    },
}

function overlayFrame(sample, settings, now = Date.now()) {
    return frameFromMetrics(sample, normalizeOverlaySettings(settings), now <= Date.parse(sample?.at) + staleAfter)
}

function frameFromMetrics(sample, settings, fresh) {
    const metrics =
        fresh && Array.isArray(sample?.metrics)
            ? sample.metrics.filter((metric) => metric && typeof metric.key === 'string')
            : []
    return {
        type: 'frame',
        lines: settings.metrics.flatMap((metric) => metricLines[metric](metrics)),
    }
}

function currentMetalFps(reading, now) {
    if (!reading) return
    const { pid, value, at } = reading
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff || !Number.isFinite(value) || value <= 0) return
    if (!Number.isSafeInteger(at) || at <= 0 || at > now || now - at > metalFpsStaleAfter) return
    return { pid, value, at }
}

function overlayConfig(settings) {
    const { position, size, color, layout, opacity } = normalizeOverlaySettings(settings)
    return { type: 'config', position, size, color, layout, opacity }
}

function createOverlayManager({
    executable,
    publish = () => undefined,
    getSampleIntervalMs = () => 0,
    spawnProcess = spawn,
    exists = existsSync,
}) {
    let child
    let latest
    let latestMetalFps
    let settings = normalizeOverlaySettings()
    let error
    let staleTimer
    let queuedFrame
    let lastFrame
    const frameStats = createFrameStatsStore()

    const status = () =>
        child
            ? { running: true, supported: true }
            : exists(executable)
              ? { running: false, supported: true, ...(error ? { error } : {}) }
              : { running: false, supported: false, error: 'Performance Monitor is not available in this build.' }

    function flushFrame(running) {
        if (!running || running !== child || queuedFrame === undefined) return
        const input = running.stdin
        // Keep only the newest frame while older writes are in flight.
        if (!input?.writable || input.writableLength) return
        const frame = queuedFrame
        queuedFrame = undefined
        if (frame === lastFrame) return
        lastFrame = frame
        send(running, frame)
    }

    function send(running, line) {
        running.stdin.write(line, (error) => {
            if (!error) flushFrame(running)
        })
    }

    function write(message) {
        if (child?.stdin?.writable) send(child, JSON.stringify(message) + '\n')
    }

    function render() {
        if (!child) return
        clearTimeout(staleTimer)
        const now = Date.now()
        const expiresAt = Date.parse(latest?.at) + Math.max(staleAfter, getSampleIntervalMs() * 2)
        const remaining = expiresAt - now
        const frame = frameFromMetrics(latest, settings, remaining >= 0)
        if (process.platform === 'darwin' && settings.metrics.includes('fps')) {
            const metalFps = currentMetalFps(latestMetalFps, now)
            if (metalFps) frame.metalFps = metalFps
        }
        queuedFrame = JSON.stringify(frame) + '\n'
        flushFrame(child)
        if (remaining >= 0) {
            staleTimer = setTimeout(render, remaining + 1)
            staleTimer.unref?.()
        }
    }

    function launch(next) {
        if (child) {
            configure(next)
            return status()
        }
        settings = normalizeOverlaySettings(next)
        if (!exists(executable)) return status()
        error = undefined
        let running
        try {
            running = spawnProcess(executable, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
        } catch (cause) {
            error = 'Could not start Performance Monitor: ' + cause.message
            return status()
        }
        child = running
        queuedFrame = undefined
        lastFrame = undefined
        let finished = false
        const finish = (message) => {
            if (finished) return
            finished = true
            if (running !== child) return
            child = undefined
            clearTimeout(staleTimer)
            frameStats.clear()
            error = message
            publish(status())
        }
        running.stdin?.on('error', () => undefined)
        frameStats.clear()
        const readLines = createLineReader((message) => {
            if (running === child) frameStats.accept(message)
        })
        running.stdout?.setEncoding?.('utf8')
        running.stdout?.on('data', (chunk) => readLines(String(chunk)))
        running.stdout?.on('error', () => undefined)
        running.once('error', (cause) => finish('Could not start Performance Monitor: ' + cause.message))
        running.once('close', () => finish('Performance Monitor stopped unexpectedly.'))
        if (settings.application) write({ type: 'application', application: settings.application })
        write(overlayConfig(settings))
        render()
        const current = status()
        publish(current)
        return current
    }

    function configure(next) {
        const previous = settings
        settings = normalizeOverlaySettings(next)
        if (!child) return
        if (previous.application !== settings.application)
            write({ type: 'application', application: settings.application || '' })
        if (
            previous.position !== settings.position ||
            previous.size !== settings.size ||
            previous.color !== settings.color ||
            previous.layout !== settings.layout ||
            previous.opacity !== settings.opacity
        )
            write(overlayConfig(settings))
        render()
    }

    function stop() {
        const running = child
        if (!running) return Promise.resolve(status())
        child = undefined
        error = undefined
        clearTimeout(staleTimer)
        frameStats.clear()
        return new Promise((resolve) => {
            let fallback
            const done = () => {
                clearTimeout(fallback)
                const current = status()
                publish(current)
                resolve(current)
            }
            if (running.exitCode !== null || running.signalCode !== null) return done()
            running.once('close', done)
            fallback = setTimeout(() => {
                running.kill('SIGKILL')
                fallback = setTimeout(done, 1000)
            }, 2000)
            running.stdin?.end()
        })
    }

    function queryHelper(argument, timeout) {
        return new Promise((resolve, reject) => {
            execFile(executable, [argument], { timeout, windowsHide: true }, (error, output) => {
                if (error) return reject(error)
                try {
                    resolve(JSON.parse(output))
                } catch (cause) {
                    reject(cause)
                }
            })
        })
    }

    return {
        listApplications: () => queryHelper('--list-apps', 5000),
        capabilities: () => queryHelper('--capabilities', 3000),
        screenAccess: (request) =>
            queryHelper(request ? '--request-screen-access' : '--check-screen-access', request ? 0 : 5000),
        launch,
        stop,
        configure,
        status,
        frameMetrics: () => frameStats.metrics(),
        settings: () => ({ ...settings, metrics: [...settings.metrics] }),
        push(sample, metalFps) {
            latest = sample
            latestMetalFps = metalFps
            if (child) render()
        },
        close() {
            const running = child
            child = undefined
            clearTimeout(staleTimer)
            frameStats.clear()
            running?.stdin?.end()
        },
    }
}

module.exports = {
    createOverlayManager,
    defaultOverlaySettings,
    normalizeOverlaySettings,
    overlayFrame,
    overlayConfig,
    overlayMetrics,
    overlayPositionLabels,
    overlayPositionsFor,
}
