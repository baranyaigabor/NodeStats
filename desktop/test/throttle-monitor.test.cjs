/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { test } = require('node:test')
const { createThrottleMonitor, createThrottleTracker, speedLimitLevel } = require('../src/throttle-monitor.cjs')

const find = (monitor, key) => monitor.metrics().find((metric) => metric.key === key)

function fakeClock(start = 1_000_000) {
    let time = start
    return { now: () => time, advance: (ms) => (time += ms) }
}

function fakeTimers() {
    const scheduled = []
    const cancelled = []
    return {
        scheduled,
        cancelled,
        schedule: (callback, delay) => {
            const timer = { callback, delay, unref: () => undefined }
            scheduled.push(timer)
            return timer
        },
        cancel: (timer) => cancelled.push(timer),
    }
}

function fakeSysfs(files) {
    return {
        files,
        readText: (path) => files[path],
        listDirectory: (path) =>
            path === '/sys/devices/system/cpu' ? ['cpu0', 'cpu1', 'cpufreq', 'cpuidle', 'online'] : [],
    }
}

const counterPath = (cpu, file = 'core_throttle_count') => `/sys/devices/system/cpu/${cpu}/thermal_throttle/${file}`
const frequencyPath = (cpu, file) => `/sys/devices/system/cpu/${cpu}/cpufreq/${file}`

test('speed limits map to levels by severity', () => {
    assert.deepEqual([100, 99, 70, 69, 40, 39, 0].map(speedLimitLevel), [0, 1, 1, 2, 2, 3, 3])
})

test('the tracker logs only level changes with timestamps and stays bounded', () => {
    const clock = fakeClock(100)
    const tracker = createThrottleTracker({ now: clock.now, limit: 3 })
    tracker.observe('thermal', 0, 'measured')
    tracker.observe('thermal', 1, 'measured')
    clock.advance(50)
    tracker.observe('thermal', 1, 'measured')
    clock.advance(50)
    tracker.observe('thermal', 2, 'measured')
    clock.advance(50)
    tracker.observe('thermal', 0, 'measured')
    assert.deepEqual(tracker.events(), [
        { at: 100, kind: 'thermal', level: 1, active: true, source: 'measured' },
        { at: 200, kind: 'thermal', level: 2, active: true, source: 'measured' },
        { at: 250, kind: 'thermal', level: 0, active: false, source: 'measured' },
    ])
    for (let step = 0; step < 10; step++) tracker.observe('power', step % 2, 'estimated')
    assert.equal(tracker.events().length, 3)
    assert.equal(tracker.level('thermal'), 0)
    assert.equal(tracker.level('missing'), undefined)
})

test('macOS reports measured thermal state changes and marks the power limit as missing', () => {
    const clock = fakeClock()
    const powerMonitor = Object.assign(new EventEmitter(), { getCurrentThermalState: () => 'nominal' })
    const monitor = createThrottleMonitor({ platform: 'darwin', getPowerMonitor: () => powerMonitor, now: clock.now })
    monitor.start()
    assert.deepEqual(monitor.capabilities(), { thermal: 'measured', power: 'missing' })
    assert.equal(find(monitor, 'throttle.thermal').value, 0)
    assert.match(find(monitor, 'throttle.thermal').scope, /^Measured:/)
    assert.equal(find(monitor, 'throttle.power').value, null)
    assert.match(find(monitor, 'throttle.power').scope, /^Missing:/)
    assert.ok(find(monitor, 'throttle.power').reason)

    clock.advance(1000)
    powerMonitor.emit('thermal-state-change', {}, 'serious')
    assert.equal(find(monitor, 'throttle.thermal').value, 2)
    clock.advance(4000)
    powerMonitor.emit('thermal-state-change', { state: 'nominal' })
    assert.equal(find(monitor, 'throttle.thermal').value, 0)
    assert.deepEqual(
        monitor.events().map(({ at, level, active }) => ({ at, level, active })),
        [
            { at: 1_001_000, level: 2, active: true },
            { at: 1_005_000, level: 0, active: false },
        ],
    )

    powerMonitor.emit('thermal-state-change', {}, 'unknown')
    powerMonitor.emit('speed-limit-change', {}, 55)
    assert.equal(find(monitor, 'throttle.thermal').value, 2, 'a speed limit raises the level when it is worse')
    powerMonitor.emit('speed-limit-change', 'bad')
    powerMonitor.emit('speed-limit-change', {}, 150)
    assert.equal(find(monitor, 'throttle.thermal').value, 2)

    monitor.stop()
    assert.equal(powerMonitor.listenerCount('thermal-state-change'), 0)
    assert.equal(powerMonitor.listenerCount('speed-limit-change'), 0)
})

test('Windows estimates thermal limiting from CPU speed limit notifications and has no power reason', () => {
    const powerMonitor = new EventEmitter()
    const monitor = createThrottleMonitor({ platform: 'win32', getPowerMonitor: () => powerMonitor })
    monitor.start()
    assert.deepEqual(monitor.capabilities(), { thermal: 'estimated', power: 'missing' })
    assert.equal(find(monitor, 'throttle.thermal').value, 0)
    assert.match(find(monitor, 'throttle.thermal').scope, /^Estimated:/)
    powerMonitor.emit('speed-limit-change', { limit: 65 })
    assert.equal(find(monitor, 'throttle.thermal').value, 2)
    powerMonitor.emit('speed-limit-change', {}, 100)
    assert.equal(find(monitor, 'throttle.thermal').value, 0)
    assert.equal(find(monitor, 'throttle.power').value, null)
    assert.deepEqual(
        monitor.events().map(({ level }) => level),
        [2, 0],
    )
})

test('Linux holds a thermal throttling interval after the kernel counter rises and polls on a timer', () => {
    const clock = fakeClock()
    const timers = fakeTimers()
    const sysfs = fakeSysfs({
        [counterPath('cpu0')]: '0\n',
        [counterPath('cpu1')]: '0\n',
        [counterPath('cpu0', 'package_throttle_count')]: '0\n',
        '/sys/firmware/acpi/platform_profile': 'balanced\n',
    })
    const monitor = createThrottleMonitor({
        platform: 'linux',
        readText: sysfs.readText,
        listDirectory: sysfs.listDirectory,
        now: clock.now,
        schedule: timers.schedule,
        cancel: timers.cancel,
    })
    monitor.start()
    assert.deepEqual(monitor.capabilities(), { thermal: 'measured', power: 'measured' })
    assert.equal(timers.scheduled.length, 1)
    assert.equal(timers.scheduled[0].delay, 2000)
    assert.equal(find(monitor, 'throttle.thermal').value, 0)
    assert.equal(find(monitor, 'throttle.power').value, 0)

    const poll = timers.scheduled[0].callback
    clock.advance(2000)
    sysfs.files[counterPath('cpu1')] = '4\n'
    poll()
    assert.equal(find(monitor, 'throttle.thermal').value, 1)
    clock.advance(8000)
    poll()
    assert.equal(find(monitor, 'throttle.thermal').value, 1, 'the interval stays open while the hold time lasts')
    clock.advance(2100)
    poll()
    assert.equal(find(monitor, 'throttle.thermal').value, 0)

    sysfs.files['/sys/firmware/acpi/platform_profile'] = 'low-power\n'
    poll()
    assert.equal(find(monitor, 'throttle.power').value, 1)
    assert.deepEqual(
        monitor.events().map(({ at, kind, active }) => ({ at: at - 1_000_000, kind, active })),
        [
            { at: 2000, kind: 'thermal', active: true },
            { at: 12_100, kind: 'thermal', active: false },
            { at: 12_100, kind: 'power', active: true },
        ],
    )

    monitor.stop()
    assert.deepEqual(timers.cancelled, [timers.scheduled[0]])
})

test('Linux falls back to an estimated frequency cap and reports missing sources honestly', () => {
    const capped = fakeSysfs({
        [frequencyPath('cpu0', 'cpuinfo_max_freq')]: '4000000\n',
        [frequencyPath('cpu0', 'scaling_max_freq')]: '2000000\n',
        [frequencyPath('cpu1', 'cpuinfo_max_freq')]: '4000000\n',
        [frequencyPath('cpu1', 'scaling_max_freq')]: '4000000\n',
    })
    const timers = fakeTimers()
    const monitor = createThrottleMonitor({
        platform: 'linux',
        readText: capped.readText,
        listDirectory: capped.listDirectory,
        schedule: timers.schedule,
        cancel: timers.cancel,
    })
    monitor.start()
    assert.deepEqual(monitor.capabilities(), { thermal: 'missing', power: 'estimated' })
    assert.equal(find(monitor, 'throttle.power').value, 1)
    assert.match(find(monitor, 'throttle.power').scope, /^Estimated:/)
    assert.equal(find(monitor, 'throttle.thermal').value, null)
    monitor.stop()

    const bare = createThrottleMonitor({
        platform: 'linux',
        readText: () => undefined,
        listDirectory: () => [],
        schedule: timers.schedule,
        cancel: timers.cancel,
    })
    bare.start()
    assert.deepEqual(bare.capabilities(), { thermal: 'missing', power: 'missing' })
    assert.deepEqual(
        bare.metrics().map(({ value }) => value),
        [null, null],
    )
    bare.stop()
})

test('unsupported platforms and a missing power monitor report every reading as missing', () => {
    const monitor = createThrottleMonitor({ platform: 'freebsd' })
    monitor.start()
    assert.deepEqual(monitor.capabilities(), { thermal: 'missing', power: 'missing' })
    assert.ok(monitor.metrics().every(({ value, reason }) => value === null && reason))
    monitor.stop()

    const mac = createThrottleMonitor({ platform: 'darwin', getPowerMonitor: () => undefined })
    mac.start()
    assert.equal(find(mac, 'throttle.thermal').value, 0)
    mac.stop()
})
