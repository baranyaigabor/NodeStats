/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { readdirSync, readFileSync } = require('node:fs')
const { join } = require('node:path')

const pollIntervalMs = 2000
const thermalHoldMs = 10_000
const maxEvents = 100
const frequencyCapRatio = 0.9
const cpuDirectory = '/sys/devices/system/cpu'
const platformProfilePath = '/sys/firmware/acpi/platform_profile'
const maxFrequencyCpus = 8
const thermalStates = Object.freeze({ nominal: 0, fair: 1, serious: 2, critical: 3 })

const levelScopes = Object.freeze({
    darwin: 'Measured: macOS thermal state (0 nominal, 1 fair, 2 serious, 3 critical)',
    win32: 'Estimated: CPU speed limit notifications (0 none, 1 below 100%, 2 below 70%, 3 below 40%)',
    linux: 'Measured: CPU thermal throttle counters (0 none, 1 counter rose in the last 10 s)',
})
const missingThermalReason = 'This system does not report thermal throttling to the app.'
const missingPowerReason = 'This system does not report power limits to the app.'
const powerScopes = Object.freeze({
    measured: 'Measured: ACPI platform profile (1 = low-power profile active)',
    estimated: 'Estimated: CPU frequency cap below 90% of the hardware maximum (1 = capped)',
})

/**
 * Maps a CPU speed limit percentage to a throttling level.
 *
 * @param {number} limit Speed limit in percent, where 100 means unrestricted.
 * @returns {number} 0 when unrestricted, otherwise 1 to 3 by severity.
 */
function speedLimitLevel(limit) {
    if (limit >= 100) return 0
    if (limit >= 70) return 1
    return limit >= 40 ? 2 : 3
}

/**
 * Records throttling levels and keeps a bounded log of the moments they change.
 *
 * @param {{ now?: () => number, limit?: number }} [options] Clock and log size overrides.
 * @returns {{ observe: (kind: string, level: number, source: string) => void, level: (kind: string) => number | undefined, events: () => object[] }} The tracker.
 */
function createThrottleTracker({ now = Date.now, limit = maxEvents } = {}) {
    const levels = new Map()
    const log = []
    return {
        observe(kind, level, source) {
            const previous = levels.get(kind) ?? 0
            levels.set(kind, level)
            if (level === previous) return
            log.push({ at: now(), kind, level, active: level > 0, source })
            if (log.length > limit) log.shift()
        },
        level: (kind) => levels.get(kind),
        events: () => log.map((event) => ({ ...event })),
    }
}

function eventValue(args, property, type) {
    for (const argument of args) {
        if (typeof argument === type) return argument
        if (argument && typeof argument === 'object' && typeof argument[property] === type) return argument[property]
    }
}

function readNumber(readText, path) {
    const text = readText(path)
    const value = text === undefined ? NaN : Number(text.trim())
    return Number.isFinite(value) ? value : undefined
}

function cpuNames(listDirectory) {
    return listDirectory(cpuDirectory)
        .filter((name) => /^cpu\d+$/.test(name))
        .sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)))
}

function throttleCounters(readText, names) {
    const counts = names.flatMap((name) =>
        ['core_throttle_count', 'package_throttle_count'].map((file) =>
            readNumber(readText, join(cpuDirectory, name, 'thermal_throttle', file)),
        ),
    )
    const readable = counts.filter((count) => count !== undefined)
    return readable.length ? readable.reduce((sum, count) => sum + count, 0) : undefined
}

function frequencyCapped(readText, names) {
    const readings = names.slice(0, maxFrequencyCpus).flatMap((name) => {
        const maximum = readNumber(readText, join(cpuDirectory, name, 'cpufreq', 'cpuinfo_max_freq'))
        const limit = readNumber(readText, join(cpuDirectory, name, 'cpufreq', 'scaling_max_freq'))
        return maximum > 0 && limit !== undefined ? [limit < maximum * frequencyCapRatio] : []
    })
    return readings.length ? readings.some(Boolean) : undefined
}

/**
 * Observes the reasons the operating system lowers processor speed, per platform.
 *
 * macOS reports its thermal state, Windows reports CPU speed limit changes, and Linux exposes
 * thermal throttle counters plus power profile files. Everything else is reported as missing.
 *
 * @param {object} [options] Dependencies, replaceable in tests.
 * @param {string} [options.platform] Operating system identifier.
 * @param {() => object | undefined} [options.getPowerMonitor] Returns Electron's `powerMonitor` once the app is ready.
 * @param {(path: string) => string | undefined} [options.readText] Reads a small text file, or nothing when absent.
 * @param {(path: string) => string[]} [options.listDirectory] Lists directory entry names.
 * @param {() => number} [options.now] Clock in milliseconds.
 * @param {typeof setInterval} [options.schedule] Timer used for Linux polling.
 * @param {typeof clearInterval} [options.cancel] Matching cancel function.
 * @returns {{ start: () => void, stop: () => void, metrics: () => object[], events: () => object[], capabilities: () => object }} The monitor.
 */
function createThrottleMonitor({
    platform = process.platform,
    getPowerMonitor = () => undefined,
    readText = (path) => {
        try {
            return readFileSync(path, 'utf8')
        } catch {
            return undefined
        }
    },
    listDirectory = (path) => {
        try {
            return readdirSync(path)
        } catch {
            return []
        }
    },
    now = Date.now,
    schedule = setInterval,
    cancel = clearInterval,
} = {}) {
    const tracker = createThrottleTracker({ now })
    const capabilities = { thermal: 'missing', power: 'missing' }
    const inputs = { thermalState: 0, speedLimit: 0 }
    let timer
    let detach = () => undefined
    let previousCount
    let lastRiseAt

    function observeSpeedPlatforms() {
        tracker.observe('thermal', Math.max(inputs.thermalState, inputs.speedLimit), capabilities.thermal)
    }

    function watchPowerMonitor() {
        const monitor = getPowerMonitor()
        if (!monitor || typeof monitor.on !== 'function') return
        const onSpeedLimit = (...args) => {
            const value = eventValue(args, 'limit', 'number')
            if (!Number.isFinite(value) || value < 0 || value > 100) return
            inputs.speedLimit = speedLimitLevel(value)
            observeSpeedPlatforms()
        }
        monitor.on('speed-limit-change', onSpeedLimit)
        detach = () => monitor.removeListener('speed-limit-change', onSpeedLimit)
        if (platform !== 'darwin') return
        const onThermalState = (...args) => {
            const value = eventValue(args, 'state', 'string')
            if (!Object.hasOwn(thermalStates, value ?? '')) return
            inputs.thermalState = thermalStates[value]
            observeSpeedPlatforms()
        }
        monitor.on('thermal-state-change', onThermalState)
        detach = () => {
            monitor.removeListener('speed-limit-change', onSpeedLimit)
            monitor.removeListener('thermal-state-change', onThermalState)
        }
        onThermalState(monitor.getCurrentThermalState?.())
    }

    function pollLinux() {
        const names = cpuNames(listDirectory)
        const count = throttleCounters(readText, names)
        if (count !== undefined) {
            if (previousCount !== undefined && count > previousCount) lastRiseAt = now()
            previousCount = count
            const held = lastRiseAt !== undefined && now() - lastRiseAt <= thermalHoldMs
            tracker.observe('thermal', held ? 1 : 0, 'measured')
        }
        const profile = readText(platformProfilePath)
        if (profile !== undefined) {
            tracker.observe('power', profile.trim() === 'low-power' ? 1 : 0, 'measured')
            return
        }
        const capped = frequencyCapped(readText, names)
        if (capped !== undefined) tracker.observe('power', capped ? 1 : 0, 'estimated')
    }

    function probeLinux() {
        const names = cpuNames(listDirectory)
        if (throttleCounters(readText, names) !== undefined) capabilities.thermal = 'measured'
        if (readText(platformProfilePath) !== undefined) capabilities.power = 'measured'
        else if (frequencyCapped(readText, names) !== undefined) capabilities.power = 'estimated'
    }

    function metric(kind, key, label, unit) {
        const source = capabilities[kind]
        const value = tracker.level(kind)
        if (source === 'missing' || value === undefined) {
            return {
                key,
                label,
                unit,
                value: null,
                group: 'system',
                scope: 'Missing: not reported on this platform',
                reason: kind === 'thermal' ? missingThermalReason : missingPowerReason,
            }
        }
        const scope =
            kind === 'thermal'
                ? levelScopes[platform]
                : source === 'measured'
                  ? powerScopes.measured
                  : powerScopes.estimated
        return { key, label, unit, value, group: 'system', scope }
    }

    return {
        start() {
            if (platform === 'darwin' || platform === 'win32') {
                capabilities.thermal = platform === 'darwin' ? 'measured' : 'estimated'
                watchPowerMonitor()
                observeSpeedPlatforms()
                return
            }
            if (platform !== 'linux') return
            probeLinux()
            pollLinux()
            timer = schedule(pollLinux, pollIntervalMs)
            timer.unref?.()
        },
        stop() {
            if (timer !== undefined) cancel(timer)
            timer = undefined
            detach()
            detach = () => undefined
        },
        metrics: () => [
            metric('thermal', 'throttle.thermal', 'Thermal throttling', 'level'),
            metric('power', 'throttle.power', 'Power limit', 'state'),
        ],
        events: () => tracker.events(),
        capabilities: () => ({ ...capabilities }),
    }
}

module.exports = { createThrottleMonitor, createThrottleTracker, speedLimitLevel }
