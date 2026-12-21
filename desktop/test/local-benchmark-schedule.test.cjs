/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const {
    createBenchmarkSchedule,
    createScheduleStore,
    defaultSchedule,
    inWindow,
    normalizeSchedule,
    scheduleConfirmation,
    scheduleVerdict,
} = require('../src/local-benchmark-schedule.cjs')

const hour = 3_600_000
const local = (hours, minutes = 0) => new Date(2026, 11, 21, hours, minutes)
const enabled = { ...defaultSchedule, enabled: true }
const ready = {
    schedule: enabled,
    at: local(3),
    lastAttemptAt: null,
    idleSeconds: 600,
    onBattery: false,
    busy: false,
}

test('the schedule is off by default and a window may run through midnight', () => {
    assert.equal(defaultSchedule.enabled, false)
    assert.equal(scheduleVerdict({ ...ready, schedule: defaultSchedule }).reason, 'disabled')
    assert.equal(inWindow(local(3), '02:00', '06:00'), true)
    assert.equal(inWindow(local(6), '02:00', '06:00'), false)
    assert.equal(inWindow(local(2), '02:00', '06:00'), true)
    assert.equal(inWindow(local(23, 30), '22:00', '05:00'), true)
    assert.equal(inWindow(local(4, 59), '22:00', '05:00'), true)
    assert.equal(inWindow(local(12), '22:00', '05:00'), false)
    assert.equal(inWindow(local(3), '03:00', '03:00'), false)
    assert.equal(inWindow(local(3), 'soon', '05:00'), false)
})

test('a run is due only when every condition holds, and the first unmet one is named', () => {
    assert.deepEqual(scheduleVerdict(ready), { due: true, reason: 'due' })
    assert.equal(scheduleVerdict({ ...ready, busy: true }).reason, 'busy')
    assert.equal(scheduleVerdict({ ...ready, at: local(12) }).reason, 'outsideWindow')
    assert.equal(scheduleVerdict({ ...ready, idleSeconds: 299 }).reason, 'notIdle')
    assert.equal(scheduleVerdict({ ...ready, idleSeconds: 300 }).due, true)
    assert.equal(scheduleVerdict({ ...ready, onBattery: true }).reason, 'onBattery')
    const attempt = ready.at.getTime() - 167 * hour
    assert.equal(scheduleVerdict({ ...ready, lastAttemptAt: attempt }).reason, 'tooSoon')
    assert.equal(scheduleVerdict({ ...ready, lastAttemptAt: ready.at.getTime() - 168 * hour }).due, true)
})

test('a schedule is checked and completed, and an invalid one is refused', () => {
    assert.deepEqual(normalizeSchedule({ enabled: true }), enabled)
    assert.equal(normalizeSchedule({ idleMinutes: 10 }, enabled).enabled, true)
    for (const patch of [
        null,
        [],
        { enabled: 'yes' },
        { windowStart: '25:00' },
        { windowEnd: '6:00' },
        { windowStart: '04:00', windowEnd: '04:00' },
        { minIntervalHours: 23 },
        { minIntervalHours: 721 },
        { minIntervalHours: 24.5 },
        { idleMinutes: 0 },
        { idleMinutes: 121 },
    ]) {
        assert.throws(() => normalizeSchedule(patch), /Invalid benchmark schedule/, JSON.stringify(patch))
    }
    assert.equal(Object.keys(normalizeSchedule({ enabled: true, extra: 1 })).includes('extra'), false)
})

test('the store survives a restart and falls back to the schedule that is off', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-benchmark-schedule-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = createScheduleStore({ directory: () => dir })
    assert.deepEqual(store.load(), { schedule: defaultSchedule, lastAttemptAt: null })
    store.save({ schedule: enabled, lastAttemptAt: 123 })
    assert.deepEqual(createScheduleStore({ directory: () => dir }).load(), { schedule: enabled, lastAttemptAt: 123 })
    writeFileSync(join(dir, 'benchmark-schedule.json'), '{"schedule":{"enabled":"yes"}}')
    assert.equal(store.load().schedule.enabled, false)
    writeFileSync(join(dir, 'benchmark-schedule.json'), 'not json')
    assert.equal(store.load().schedule.enabled, false)
    writeFileSync(join(dir, 'benchmark-schedule.json'), ' '.repeat(5000))
    assert.equal(store.load().schedule.enabled, false)
    store.save({ schedule: defaultSchedule, lastAttemptAt: null })
    assert.equal(JSON.parse(readFileSync(join(dir, 'benchmark-schedule.json'), 'utf8')).version, 1)
})

function setup(options = {}) {
    let saved
    let clock = local(3).getTime()
    const runs = []
    const dialogs = []
    const power = { idle: 900, battery: false }
    const timers = []
    const schedule = createBenchmarkSchedule({
        store: {
            load: () => options.stored ?? { schedule: { ...defaultSchedule }, lastAttemptAt: null },
            save: (state) => (saved = JSON.parse(JSON.stringify(state))),
        },
        run: async () => runs.push(clock),
        isBusy: () => options.busy === true,
        powerMonitor: () =>
            options.monitor === false
                ? undefined
                : { getSystemIdleTime: () => power.idle, isOnBatteryPower: () => power.battery },
        confirm: async (request) => {
            dialogs.push(request)
            return options.confirmed ?? true
        },
        duration: '2 minutes',
        now: () => clock,
        setTimer: (callback, interval) => {
            const timer = { callback, interval, cleared: false, unref: () => undefined }
            timers.push(timer)
            return timer
        },
        clearTimer: (timer) => (timer.cleared = true),
    })
    return {
        schedule,
        runs,
        dialogs,
        power,
        timers,
        saved: () => saved,
        advance: (ms) => (clock += ms),
    }
}

test('turning the schedule on needs a native confirmation that states the conditions', async () => {
    const harness = setup({ confirmed: false })
    await assert.rejects(harness.schedule.set({ enabled: true }), /not confirmed/)
    assert.equal(harness.schedule.get().enabled, false)
    assert.equal(harness.saved(), undefined)

    const accepted = setup()
    const view = await accepted.schedule.set({ enabled: true, windowStart: '01:00', idleMinutes: 10 })
    assert.equal(view.enabled, true)
    assert.equal(view.windowStart, '01:00')
    assert.equal(view.lastAttemptAt, null)
    assert.equal(accepted.saved().schedule.idleMinutes, 10)
    assert.match(accepted.dialogs[0].detail, /at most 2 minutes/)
    assert.match(accepted.dialogs[0].detail, /between 01:00 and 06:00/)
    assert.match(accepted.dialogs[0].detail, /10 minutes without input, on AC power and at most once every 7 days/)

    await accepted.schedule.set({ idleMinutes: 20 })
    await accepted.schedule.set({ enabled: false })
    assert.equal(accepted.dialogs.length, 1, 'only turning it on asks')
    await assert.rejects(accepted.schedule.set({ minIntervalHours: 1 }), /Invalid benchmark schedule/)
})

test('a due check records the attempt first, runs once and waits for the interval', async () => {
    const harness = setup({ stored: { schedule: enabled, lastAttemptAt: null } })
    assert.deepEqual(await harness.schedule.check(), { due: true, reason: 'due' })
    assert.equal(harness.runs.length, 1)
    assert.equal(harness.saved().lastAttemptAt, local(3).getTime())
    assert.equal(harness.schedule.get().lastAttemptAt, local(3).toISOString())
    harness.advance(hour)
    assert.equal((await harness.schedule.check()).reason, 'tooSoon')
    harness.advance(168 * hour)
    harness.power.battery = true
    assert.equal((await harness.schedule.check()).reason, 'onBattery')
    harness.power.battery = false
    harness.power.idle = 5
    assert.equal((await harness.schedule.check()).reason, 'notIdle')
    harness.power.idle = 900
    assert.equal((await harness.schedule.check()).due, true)
    assert.equal(harness.runs.length, 2)
})

test('a check does nothing while a run is going, when disabled or without a power monitor', async () => {
    assert.equal(
        (await setup({ stored: { schedule: enabled, lastAttemptAt: null }, busy: true }).schedule.check()).reason,
        'busy',
    )
    assert.equal((await setup().schedule.check()).reason, 'disabled')
    const none = setup({ stored: { schedule: enabled, lastAttemptAt: null }, monitor: false })
    assert.equal((await none.schedule.check()).reason, 'unavailable')
    assert.equal(none.runs.length, 0)
})

test('the timer checks every minute, starts once and stops', async () => {
    const harness = setup({ stored: { schedule: enabled, lastAttemptAt: null } })
    harness.schedule.start()
    harness.schedule.start()
    assert.equal(harness.timers.length, 1)
    assert.equal(harness.timers[0].interval, 60_000)
    harness.timers[0].callback()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(harness.runs.length, 1)
    harness.schedule.stop()
    assert.equal(harness.timers[0].cleared, true)
    harness.schedule.stop()
})

test('the confirmation counts whole days and falls back to hours', () => {
    assert.match(scheduleConfirmation({ ...enabled, minIntervalHours: 24 }, '2 minutes').detail, /once every 1 day\./)
    assert.match(scheduleConfirmation({ ...enabled, minIntervalHours: 36 }, '2 minutes').detail, /once every 36 hours/)
})
