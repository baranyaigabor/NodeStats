/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { spawn, execFile } = require('node:child_process')
const { existsSync } = require('node:fs')

const overlayMetrics = ['fps', 'cpu', 'gpu', 'memory', 'memoryUsed', 'network', 'temperature', 'power']
const overlayPositions = ['top-left', 'top-right', 'bottom-left', 'bottom-right']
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
const missing = '--'

const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback)

function normalizeOverlaySettings(input) {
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
        position: pick(source.position, overlayPositions, defaultOverlaySettings.position),
        size: pick(source.size, overlaySizes, defaultOverlaySettings.size),
        color: pick(source.color, overlayColors, defaultOverlaySettings.color),
        layout: pick(source.layout, overlayLayouts, defaultOverlaySettings.layout),
        opacity,
    }
}

const measured = (metric) => metric != null && typeof metric.value === 'number' && Number.isFinite(metric.value)

// Mirrors networkReadings() in frontend/src/components/monitor/data.ts.
function networkReadings(metrics) {
    const rx = metrics
        .filter(
            (metric) =>
                /^network\.[a-f0-9]+\.rx$/.test(metric.key) && !/^(lo\d*|loopback)\b/i.test(String(metric.label)),
        )
        .sort((a, b) => String(a.label).localeCompare(String(b.label)))[0]
    const tx = rx && metrics.find((metric) => metric.key === rx.key.replace(/\.rx$/, '.tx'))
    return {
        download: metrics.find((metric) => metric.key === 'network.download') ?? rx,
        upload: metrics.find((metric) => metric.key === 'network.upload') ?? tx,
    }
}

// Mirrors primary() in frontend/src/components/monitor/data.ts for the non-network groups.
function primary(group, metrics) {
    const items = metrics.filter((metric) => metric.group === group)
    const canonical = items.find((metric) => metric.key === group + '.usage')
    const values = items.filter(measured)
    if (measured(canonical)) return canonical
    if (group === 'power')
        return (
            values.find((metric) => metric.key === 'power.system.load') ||
            values.find((metric) => metric.unit === 'W') ||
            values[0] ||
            items[0]
        )
    if (group === 'storage' || group === 'gpu')
        return values.find((metric) => metric.key.endsWith('.usage') && metric.unit === '%') || values[0] || items[0]
    return values[0] || canonical || items[0]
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
        const hottest = metrics
            .filter((metric) => metric.unit === '°C' && measured(metric))
            .reduce((max, metric) => (!max || metric.value > max.value ? metric : max), undefined)
        return [line('temperature', 'TEMP', hottest, '°C', metrics)]
    },
    power: (metrics) => [line('power', 'PWR', primary('power', metrics), 'W', metrics)],
    network: (metrics) => {
        const { download, upload } = networkReadings(metrics)
        return [line('network', 'DL', download, 'B/s', metrics), line('network', 'UL', upload, 'B/s', metrics)]
    },
}

function overlayFrame(sample, settings, now = Date.now()) {
    const at = Date.parse(sample?.at)
    const fresh = Number.isFinite(at) && now - at <= staleAfter && Array.isArray(sample?.metrics)
    const metrics = fresh ? sample.metrics.filter((metric) => metric && typeof metric.key === 'string') : []
    return {
        type: 'frame',
        lines: normalizeOverlaySettings(settings).metrics.flatMap((metric) => metricLines[metric](metrics)),
    }
}

function overlayConfig(settings) {
    const { position, size, color, layout, opacity } = normalizeOverlaySettings(settings)
    return { type: 'config', position, size, color, layout, opacity }
}

function createOverlayManager({ executable, publish = () => undefined, spawnProcess = spawn, exists = existsSync }) {
    let child
    let latest
    let settings = normalizeOverlaySettings()
    let error
    let staleTimer

    const status = () =>
        child
            ? { running: true, supported: true }
            : exists(executable)
              ? { running: false, supported: true, ...(error ? { error } : {}) }
              : { running: false, supported: false, error: 'Performance Monitor is not available in this build.' }

    function write(message, optional = false) {
        const input = child?.stdin
        // Frames are disposable: skip one when the overlay has not drained the previous one yet.
        if (!input?.writable || (optional && input.writableLength > 16_384)) return
        input.write(JSON.stringify(message) + '\n')
    }

    function render() {
        if (!child) return
        clearTimeout(staleTimer)
        write(overlayFrame(latest, settings), true)
        const at = Date.parse(latest?.at)
        // Blank the HUD when samples stop arriving, e.g. after local collection is paused.
        const wait = Number.isFinite(at) ? at + staleAfter + 500 - Date.now() : -1
        if (wait > 0) {
            staleTimer = setTimeout(render, wait)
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
            running = spawnProcess(executable, [], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
        } catch (cause) {
            error = 'Could not start Performance Monitor: ' + cause.message
            return status()
        }
        child = running
        let finished = false
        const finish = (message) => {
            if (finished) return
            finished = true
            if (running !== child) return
            child = undefined
            clearTimeout(staleTimer)
            error = message
            publish(status())
        }
        running.stdin?.on('error', () => undefined)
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
        const previous = settings.application
        settings = normalizeOverlaySettings(next)
        if (!child) return
        if (previous !== settings.application) write({ type: 'application', application: settings.application || '' })
        write(overlayConfig(settings))
        render()
    }

    function stop() {
        const running = child
        if (!running) return Promise.resolve(status())
        child = undefined
        error = undefined
        clearTimeout(staleTimer)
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
            running.kill()
        })
    }

    function queryHelper(argument, timeout) {
        return new Promise((resolve, reject) => {
            execFile(executable, [argument], { timeout }, (error, output) => {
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
        screenAccess: (request) =>
            queryHelper(request ? '--request-screen-access' : '--check-screen-access', request ? 0 : 5000),
        launch,
        stop,
        configure,
        status,
        push(sample) {
            latest = sample
            if (child) render()
        },
        close() {
            const running = child
            child = undefined
            clearTimeout(staleTimer)
            running?.stdin?.end()
            running?.kill()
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
}
