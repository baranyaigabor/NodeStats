/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const fileName = 'benchmark-schedule.json'
const maxFileBytes = 4096
const schemaVersion = 1
const minuteMs = 60_000
const hourMs = 3_600_000
const checkIntervalMs = minuteMs
const timePattern = /^([01]\d|2[0-3]):([0-5]\d)$/
const minIntervalHours = 24
const maxIntervalHours = 720
const minIdleMinutes = 1
const maxIdleMinutes = 120

const defaults = Object.freeze({
    enabled: false,
    windowStart: '02:00',
    windowEnd: '06:00',
    minIntervalHours: 168,
    idleMinutes: 5,
})

/**
 * Reads a time of day.
 *
 * @param {unknown} value A `HH:MM` text in 24 hour format.
 * @returns {number | undefined} Minutes since midnight, or `undefined` when the text is not a time of day.
 */
function minutesOfDay(value) {
    const match = typeof value === 'string' ? timePattern.exec(value) : null
    return match ? Number(match[1]) * 60 + Number(match[2]) : undefined
}

/**
 * Whether a moment lies inside the daily window. A window that ends before it starts runs through midnight.
 *
 * @param {Date} date The moment, read in local time.
 * @param {string} start Start of the window as `HH:MM`.
 * @param {string} end End of the window as `HH:MM`.
 * @returns {boolean} `true` when the moment is inside the window.
 */
function inWindow(date, start, end) {
    const from = minutesOfDay(start)
    const to = minutesOfDay(end)
    if (from === undefined || to === undefined || from === to) return false
    const minute = date.getHours() * 60 + date.getMinutes()
    return from < to ? minute >= from && minute < to : minute >= from || minute < to
}

/**
 * Checks and completes a schedule.
 *
 * @param {unknown} input A schedule or a part of one.
 * @param {object} [base] The schedule the missing fields come from.
 * @returns {{ enabled: boolean, windowStart: string, windowEnd: string, minIntervalHours: number, idleMinutes: number }}
 * The complete schedule.
 * @throws {Error} When a field is out of range or the window has no length.
 */
function normalizeSchedule(input, base = defaults) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid benchmark schedule')
    const merged = { ...base, ...input }
    const whole = (value, min, max) => Number.isInteger(value) && value >= min && value <= max
    if (
        typeof merged.enabled !== 'boolean' ||
        minutesOfDay(merged.windowStart) === undefined ||
        minutesOfDay(merged.windowEnd) === undefined ||
        merged.windowStart === merged.windowEnd ||
        !whole(merged.minIntervalHours, minIntervalHours, maxIntervalHours) ||
        !whole(merged.idleMinutes, minIdleMinutes, maxIdleMinutes)
    )
        throw new Error('Invalid benchmark schedule')
    return {
        enabled: merged.enabled,
        windowStart: merged.windowStart,
        windowEnd: merged.windowEnd,
        minIntervalHours: merged.minIntervalHours,
        idleMinutes: merged.idleMinutes,
    }
}

/**
 * Decides whether a scheduled run is due now. Every condition must hold: the schedule is on, no run is going,
 * the time is inside the window, the last attempt is old enough, the user was idle long enough and the machine is
 * on AC power.
 *
 * @param {object} state What the decision reads.
 * @param {object} state.schedule The schedule.
 * @param {Date} state.at The current moment.
 * @param {number | null} state.lastAttemptAt When the last scheduled attempt started, in epoch milliseconds.
 * @param {number} state.idleSeconds Seconds since the last user input.
 * @param {boolean} state.onBattery Whether the machine runs on battery power.
 * @param {boolean} state.busy Whether a run is in progress or waiting for its confirmation.
 * @returns {{ due: boolean, reason: 'disabled' | 'busy' | 'outsideWindow' | 'tooSoon' | 'notIdle' | 'onBattery' | 'due' }}
 * Whether to run, and the first condition that is not met.
 */
function scheduleVerdict({ schedule, at, lastAttemptAt, idleSeconds, onBattery, busy }) {
    const reason = (() => {
        if (!schedule.enabled) return 'disabled'
        if (busy) return 'busy'
        if (!inWindow(at, schedule.windowStart, schedule.windowEnd)) return 'outsideWindow'
        if (lastAttemptAt !== null && at.getTime() - lastAttemptAt < schedule.minIntervalHours * hourMs) {
            return 'tooSoon'
        }
        if (idleSeconds < schedule.idleMinutes * 60) return 'notIdle'
        if (onBattery) return 'onBattery'
        return 'due'
    })()
    return { due: reason === 'due', reason }
}

/**
 * Persists the schedule and the time of its last attempt next to the other desktop settings. Reads never throw:
 * a missing, oversized or corrupt file yields the defaults, which keep the schedule off. Writes replace the file.
 *
 * @param {object} options Store dependencies.
 * @param {() => string} options.directory Resolves the directory that holds the file.
 * @returns {{
 *   load: () => { schedule: object, lastAttemptAt: number | null },
 *   save: (state: { schedule: object, lastAttemptAt: number | null }) => void,
 * }} The store.
 */
function createScheduleStore({ directory }) {
    return {
        load() {
            const fallback = { schedule: { ...defaults }, lastAttemptAt: null }
            try {
                const text = readFileSync(join(directory(), fileName), 'utf8')
                if (text.length > maxFileBytes) return fallback
                const parsed = JSON.parse(text)
                const at = parsed?.lastAttemptAt
                return {
                    schedule: normalizeSchedule(parsed?.schedule ?? {}),
                    lastAttemptAt: Number.isFinite(at) ? at : null,
                }
            } catch {
                return fallback
            }
        },
        save({ schedule, lastAttemptAt }) {
            const path = join(directory(), fileName)
            mkdirSync(directory(), { recursive: true, mode: 0o700 })
            const temporary = `${path}.tmp`
            writeFileSync(temporary, JSON.stringify({ version: schemaVersion, schedule, lastAttemptAt }), {
                mode: 0o600,
            })
            renameSync(temporary, path)
        },
    }
}

/**
 * The text of the native confirmation that turns the schedule on.
 *
 * @param {{ windowStart: string, windowEnd: string, minIntervalHours: number, idleMinutes: number }} schedule The schedule.
 * @param {string} duration The longest a run takes, for example `2 minutes`.
 * @returns {{ title: string, message: string, detail: string }} The text of the dialog.
 */
function scheduleConfirmation(schedule, duration) {
    const days = schedule.minIntervalHours / 24
    const interval = Number.isInteger(days)
        ? `${days} day${days === 1 ? '' : 's'}`
        : `${schedule.minIntervalHours} hours`
    return {
        title: 'Schedule benchmarks',
        message: 'Run the standard benchmark automatically on this machine?',
        detail: [
            `A run takes at most ${duration} and loads the processor, memory and disk.`,
            `It starts only between ${schedule.windowStart} and ${schedule.windowEnd}, after ${schedule.idleMinutes} minutes without input, on AC power and at most once every ${interval}.`,
            'Results join the history so a slowdown over time becomes visible. You can turn the schedule off at any time.',
        ].join('\n'),
    }
}

/**
 * Creates the opt-in schedule of the local standard benchmark.
 *
 * The schedule exists only on the desktop path and is off by default. It checks once a minute whether a run is due
 * and starts the standard test through the local benchmark, which keeps every guard of a manual run except the
 * confirmation that enabling the schedule already gave.
 *
 * @param {object} options Dependencies.
 * @param {ReturnType<typeof createScheduleStore>} options.store The persisted schedule.
 * @param {() => Promise<object | undefined>} options.run Starts one scheduled run and resolves when it ended.
 * @param {() => boolean} options.isBusy Whether a run is in progress or waiting for its confirmation.
 * @param {() => { getSystemIdleTime: () => number, isOnBatteryPower: () => boolean } | undefined} options.powerMonitor
 * The Electron power monitor, `undefined` when it is not available.
 * @param {(request: { title: string, message: string, detail: string }) => Promise<boolean>} options.confirm Asks the
 * user in a native dialog and resolves `true` only when the user agrees.
 * @param {string} options.duration The longest a run takes, as text for the confirmation.
 * @param {() => number} [options.now] Clock in epoch milliseconds, replaceable in tests.
 * @param {typeof setInterval} [options.setTimer] Timer, replaceable in tests.
 * @param {typeof clearInterval} [options.clearTimer] Timer cancellation, replaceable in tests.
 * @returns {{
 *   get: () => object,
 *   set: (patch: unknown) => Promise<object>,
 *   check: () => Promise<object>,
 *   start: () => void,
 *   stop: () => void,
 * }} The schedule controls.
 */
function createBenchmarkSchedule({
    store,
    run,
    isBusy,
    powerMonitor,
    confirm,
    duration,
    now = Date.now,
    setTimer = setInterval,
    clearTimer = clearInterval,
}) {
    let state = store.load()
    let timer
    let checking = false

    function view() {
        return {
            ...state.schedule,
            lastAttemptAt: state.lastAttemptAt === null ? null : new Date(state.lastAttemptAt).toISOString(),
        }
    }

    async function check() {
        const monitor = powerMonitor()
        if (checking || !monitor) return { due: false, reason: 'unavailable' }
        const verdict = scheduleVerdict({
            schedule: state.schedule,
            at: new Date(now()),
            lastAttemptAt: state.lastAttemptAt,
            idleSeconds: monitor.getSystemIdleTime(),
            onBattery: monitor.isOnBatteryPower(),
            busy: isBusy(),
        })
        if (!verdict.due) return verdict
        checking = true
        state = { ...state, lastAttemptAt: now() }
        try {
            store.save(state)
            await run()
        } finally {
            checking = false
        }
        return verdict
    }

    return {
        /**
         * Reads the schedule.
         *
         * @returns {object} The schedule and the time of its last attempt.
         */
        get: view,
        /**
         * Changes the schedule. Turning it on needs a native confirmation, everything else does not.
         *
         * @param {unknown} patch The fields to change.
         * @returns {Promise<object>} The schedule after the change.
         * @throws {Error} When the patch is invalid or the user declined to turn the schedule on.
         */
        async set(patch) {
            const next = normalizeSchedule(patch, state.schedule)
            if (next.enabled && !state.schedule.enabled && !(await confirm(scheduleConfirmation(next, duration)))) {
                throw new Error('The schedule was not confirmed.')
            }
            state = { ...state, schedule: next }
            store.save(state)
            return view()
        },
        /**
         * Starts a scheduled run when every condition holds. It is called by the timer and returns the verdict.
         *
         * @returns {Promise<{ due: boolean, reason: string }>} Whether a run started and the first unmet condition.
         */
        check,
        /** Starts the timer that checks whether a run is due. */
        start() {
            if (timer) return
            timer = setTimer(() => void check().catch(() => undefined), checkIntervalMs)
            timer.unref?.()
        },
        /** Stops the timer. A run that already started is not interrupted. */
        stop() {
            if (timer) clearTimer(timer)
            timer = undefined
        },
    }
}

module.exports = {
    createBenchmarkSchedule,
    createScheduleStore,
    scheduleVerdict,
    normalizeSchedule,
    inWindow,
    scheduleConfirmation,
    defaultSchedule: defaults,
}
