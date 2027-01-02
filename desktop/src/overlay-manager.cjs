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
const overlayScopes = ['system', 'app']
const defaultOverlaySettings = Object.freeze({
    metrics: Object.freeze(['fps', 'cpu', 'gpu', 'memory', 'temperature']),
    position: 'top-left',
    size: 'Standard',
    color: 'green',
    layout: 'vertical',
    opacity: 80,
    graphs: false,
    metricScope: 'system',
})
const staleAfter = 10_000
const metalFpsStaleAfter = 3000
const metalFpsHeartbeatMs = 1500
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
        graphs: source.graphs === true,
        metricScope: pick(source.metricScope, overlayScopes, defaultOverlaySettings.metricScope),
    }
}

const measured = (metric) => metric != null && typeof metric.value === 'number' && Number.isFinite(metric.value)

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

function createPrimarySlot(group) {
    return {
        group,
        canonicalKey: group + '.usage',
        first: undefined,
        canonical: undefined,
        canonicalMeasured: undefined,
        firstMeasured: undefined,
        preferred: undefined,
        watts: undefined,
    }
}

function recordPrimary(slot, metric, isMeasured) {
    slot.first ??= metric
    if (!slot.canonical && metric.key === slot.canonicalKey) {
        slot.canonical = metric
        if (isMeasured) slot.canonicalMeasured ??= metric
    }
    if (!isMeasured) return
    slot.firstMeasured ??= metric
    if (slot.group === 'power') {
        if (metric.key === 'power.system.load') slot.preferred ??= metric
        if (metric.unit === 'W') slot.watts ??= metric
    } else if (slot.group === 'gpu' && metric.unit === '%' && metric.key.endsWith('.usage')) {
        slot.preferred ??= metric
    }
}

function resolvePrimary(slot) {
    if (slot.canonicalMeasured) return slot.canonicalMeasured
    if (slot.group === 'power' || slot.group === 'gpu')
        return slot.preferred ?? slot.watts ?? slot.firstMeasured ?? slot.first
    return slot.firstMeasured ?? slot.canonical ?? slot.first
}

const makeLine = (metric, label, reading, fallbackUnit, memoryPct, memoryTotal) => ({
    metric,
    label,
    ...formatReading(reading, fallbackUnit),
    status: metricStatusWithContext(metric, reading, memoryPct, memoryTotal),
})

function metricStatusWithContext(kind, reading, memoryPct, memoryTotal) {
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
            if (measured(memoryPct)) return thresholdStatus(memoryPct.value, 70, 85)
            if (measured(memoryTotal) && memoryTotal.value > 0)
                return thresholdStatus((value / memoryTotal.value) * 100, 70, 85)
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

function overlayFrame(sample, settings, now = Date.now()) {
    return frameFromMetrics(sample, normalizeOverlaySettings(settings), now <= Date.parse(sample?.at) + staleAfter)
}

function frameFromMetrics(sample, settings, fresh) {
    const cpu = createPrimarySlot('cpu')
    const gpu = createPrimarySlot('gpu')
    const memory = createPrimarySlot('memory')
    const power = createPrimarySlot('power')
    let fps
    let memoryUsed
    let memoryPct
    let memoryTotal
    let hottest
    let download
    let upload
    let rx
    let txByKey

    if (fresh && Array.isArray(sample?.metrics)) {
        for (const metric of sample.metrics) {
            if (!metric || typeof metric.key !== 'string') continue
            const { key, unit, group } = metric
            const isMeasured = measured(metric)

            if (group === 'cpu') recordPrimary(cpu, metric, isMeasured)
            else if (group === 'gpu') recordPrimary(gpu, metric, isMeasured)
            else if (group === 'memory') recordPrimary(memory, metric, isMeasured)
            else if (group === 'power') recordPrimary(power, metric, isMeasured)

            if (key === 'gpu.metal.fps') fps ??= metric
            else if (key === 'memory.used') memoryUsed ??= metric
            else if (key === 'memory.usage' && unit === '%') memoryPct ??= metric
            else if (key === 'memory.total') memoryTotal ??= metric
            else if (key === 'network.download') download ??= metric
            else if (key === 'network.upload') upload ??= metric
            else if (/^network\.[a-f0-9]+\.rx$/.test(key) && !/^(lo\d*|loopback)\b/i.test(String(metric.label))) {
                if (!rx || String(metric.label).localeCompare(String(rx.label)) < 0) rx = metric
            } else if (/^network\.[a-f0-9]+\.tx$/.test(key)) {
                txByKey ??= new Map()
                if (!txByKey.has(key)) txByKey.set(key, metric)
            }

            if (unit === '°C' && isMeasured && (!hottest || metric.value > hottest.value)) hottest = metric
        }
    }

    const netDownload = download ?? rx
    const netUpload = upload ?? (rx && txByKey?.get(rx.key.replace(/\.rx$/, '.tx')))
    const lines = []
    for (const metric of settings.metrics) {
        switch (metric) {
            case 'fps':
                lines.push(makeLine('fps', 'FPS', fps, '', memoryPct, memoryTotal))
                break
            case 'cpu':
                lines.push(makeLine('cpu', 'CPU', resolvePrimary(cpu), '%', memoryPct, memoryTotal))
                break
            case 'gpu':
                lines.push(makeLine('gpu', 'GPU', resolvePrimary(gpu), '%', memoryPct, memoryTotal))
                break
            case 'memory':
                lines.push(makeLine('memory', 'RAM', resolvePrimary(memory), '%', memoryPct, memoryTotal))
                break
            case 'memoryUsed':
                lines.push(makeLine('memoryUsed', 'MEM', memoryUsed, 'GB', memoryPct, memoryTotal))
                break
            case 'temperature':
                lines.push(makeLine('temperature', 'TEMP', hottest, '°C', memoryPct, memoryTotal))
                break
            case 'power':
                lines.push(makeLine('power', 'PWR', resolvePrimary(power), 'W', memoryPct, memoryTotal))
                break
            case 'displayHz':
                lines.push(makeLine('displayHz', 'DISPLAY', undefined, 'Hz', memoryPct, memoryTotal))
                break
            case 'frametime':
                lines.push(makeLine('frametime', 'FRAME', undefined, 'ms', memoryPct, memoryTotal))
                break
            case 'low1':
                lines.push(makeLine('low1', '1% LOW', undefined, '', memoryPct, memoryTotal))
                break
            case 'low01':
                lines.push(makeLine('low01', '0.1% LOW', undefined, '', memoryPct, memoryTotal))
                break
            case 'network':
                lines.push(makeLine('network', 'DL', netDownload, 'B/s', memoryPct, memoryTotal))
                lines.push(makeLine('network', 'UL', netUpload, 'B/s', memoryPct, memoryTotal))
                break
        }
    }
    return { type: 'frame', lines }
}

function currentMetalFps(reading, now) {
    if (!reading) return
    const { pid, value, at } = reading
    if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff || !Number.isFinite(value) || value <= 0) return
    if (!Number.isSafeInteger(at) || at <= 0 || at > now + 100 || now - at > metalFpsStaleAfter) return
    return { pid, value, at }
}

function overlayConfig(settings) {
    const { position, size, color, layout, opacity, graphs, metricScope } = normalizeOverlaySettings(settings)
    return { type: 'config', position, size, color, layout, opacity, graphs, metricScope }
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
    let lastFrameKey
    let lastSentAt = 0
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
        const now = Date.now()
        const heartbeatDue = frame.hasMetalFps && now - lastSentAt >= metalFpsHeartbeatMs
        if (frame.key === lastFrameKey && !heartbeatDue) return
        lastFrameKey = frame.key
        lastSentAt = now
        send(running, frame.payload)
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
        const metalFps =
            process.platform === 'darwin' && settings.metrics.includes('fps')
                ? currentMetalFps(latestMetalFps, now)
                : undefined
        if (metalFps) frame.metalFps = metalFps
        const payload = JSON.stringify(frame) + '\n'
        const key = metalFps
            ? JSON.stringify({ ...frame, metalFps: { pid: metalFps.pid, value: Math.round(metalFps.value) } })
            : payload
        queuedFrame = { payload, key, hasMetalFps: Boolean(metalFps) }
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
        lastFrameKey = undefined
        lastSentAt = 0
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
            previous.opacity !== settings.opacity ||
            previous.graphs !== settings.graphs ||
            previous.metricScope !== settings.metricScope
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
    overlayScopes,
}
