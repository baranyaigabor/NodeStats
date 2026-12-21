/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { randomUUID } = require('node:crypto')
const os = require('node:os')

const standardBudgetMs = 120_000
const stressCooldownMs = 300_000
const maxBudgetMs = 7_200_000
const maxSettingsBytes = 4096
const maxSettingsKeys = 24
const maxFailureCodeLength = 64
const maxFailureMessageLength = 400
const defaultThreadCap = 8
const settingKeyPattern = /^[A-Za-z][A-Za-z0-9]{0,31}$/
const caseNames = Object.freeze({ cpu: 'processor', memory: 'memory', disk: 'disk' })

/**
 * Reads the settings of a run. The collector validates their content against the limits of the machine, so this
 * only keeps what the shell must guarantee: a small plain object with plain keys.
 *
 * @param {unknown} input The settings as the renderer sends them, or nothing for the standard test.
 * @returns {Record<string, unknown>} The validated settings.
 * @throws {Error} When the settings are not a small plain object.
 */
function parseSettings(input) {
    if (input === undefined || input === null) return {}
    if (typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid benchmark settings')
    const keys = Object.keys(input)
    if (keys.length > maxSettingsKeys || !keys.every((key) => settingKeyPattern.test(key))) {
        throw new Error('Invalid benchmark settings')
    }
    let text
    try {
        text = JSON.stringify(input)
    } catch {
        throw new Error('Invalid benchmark settings')
    }
    if (typeof text !== 'string' || text.length > maxSettingsBytes) throw new Error('Invalid benchmark settings')
    return JSON.parse(text)
}

/**
 * The longest a run with these settings can take, as the confirmation states it. A standard run is bounded by the
 * collector at two minutes. A run that names its own duration lasts that long, and a stress run adds its cool-down.
 *
 * @param {Record<string, unknown>} settings The settings of the run.
 * @returns {number} The longest duration in milliseconds.
 */
function maxDurationMs(settings) {
    const seconds = settings.durationSeconds
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return standardBudgetMs
    const cooldown = settings.mode === 'stress' ? stressCooldownMs : 0
    return Math.min(maxBudgetMs, Math.round(seconds * 1000) + cooldown)
}

/**
 * Formats a duration for the confirmation dialog.
 *
 * @param {number} milliseconds The duration.
 * @returns {string} For example `2 minutes` or `1 minute 30 seconds`.
 */
function formatDuration(milliseconds) {
    const total = Math.round(milliseconds / 1000)
    const minutes = Math.floor(total / 60)
    const seconds = total % 60
    const part = (value, unit) => `${value} ${unit}${value === 1 ? '' : 's'}`
    if (minutes === 0) return part(seconds, 'second')
    return seconds === 0 ? part(minutes, 'minute') : `${part(minutes, 'minute')} ${part(seconds, 'second')}`
}

/**
 * Describes the load a run puts on the machine, one sentence per kind of work.
 *
 * @param {Record<string, unknown>} settings The settings of the run.
 * @param {number} cores Logical cores of the machine.
 * @returns {string[]} The sentences of the confirmation.
 */
function loadLines(settings, cores) {
    const known = Array.isArray(settings.cases) ? settings.cases.filter((name) => name in caseNames) : []
    const cases = known.length > 0 ? known : Object.keys(caseNames)
    const threads = Number.isInteger(settings.threads) ? settings.threads : Math.min(defaultThreadCap, cores)
    const lines = []
    if (cases.includes('cpu')) lines.push(`Processor: ${threads} thread${threads === 1 ? '' : 's'} run at full load.`)
    if (cases.includes('memory')) lines.push('Memory: a buffer is written and read repeatedly.')
    if (cases.includes('disk')) lines.push('Disk: a scratch file is written and read back, then removed.')
    if (typeof settings.mode === 'string' && settings.mode !== 'standard') {
        lines.push(`Mode: ${settings.mode}. The machine runs hot and its fans get loud.`)
    }
    return lines
}

/**
 * The words of the native confirmation: the longest duration, the load and what Stop does.
 *
 * @param {Record<string, unknown>} settings The settings of the run.
 * @param {number} cores Logical cores of the machine.
 * @returns {{ title: string, message: string, detail: string }} The text of the dialog.
 */
function confirmation(settings, cores) {
    return {
        title: 'Run benchmark',
        message: `Run a benchmark on this machine for at most ${formatDuration(maxDurationMs(settings))}?`,
        detail: [
            ...loadLines(settings, cores),
            '',
            'Other apps may slow down while it runs, and the figures are not a measure of idle capacity.',
            'Stop ends the run within a few seconds and keeps what was measured until then.',
        ].join('\n'),
    }
}

/**
 * The status of a finished run from the collector's outcome.
 *
 * @param {object | undefined} outcome The answer of the collector.
 * @returns {'succeeded' | 'failed' | 'cancelled'} How the run ended.
 */
function statusOf(outcome) {
    if (outcome?.status === 'succeeded') return 'succeeded'
    return outcome?.failure?.code === 'benchmarkCancelled' ? 'cancelled' : 'failed'
}

/**
 * Builds the record of a finished run from what the collector answered.
 *
 * @param {object} fields The run.
 * @param {string} fields.id Identifier of the run.
 * @param {Record<string, unknown>} fields.settings The settings the run was asked for.
 * @param {'manual' | 'schedule'} fields.trigger Who started the run.
 * @param {number} fields.maxDurationMs The longest the run could take.
 * @param {boolean} fields.cancelRequested Whether the user asked it to stop.
 * @param {object | undefined} fields.outcome The answer of the collector.
 * @param {number} fields.startedAt When the run started, in epoch milliseconds.
 * @param {number} fields.finishedAt When the run ended, in epoch milliseconds.
 * @returns {object} The run record.
 */
function finishedRun({
    id,
    settings,
    trigger,
    maxDurationMs: budget,
    cancelRequested,
    outcome,
    startedAt,
    finishedAt,
}) {
    const report = outcome?.output?.benchmark
    const failure = outcome?.failure
        ? {
              code: String(outcome.failure.code ?? 'benchmarkFailed').slice(0, maxFailureCodeLength),
              message: String(outcome.failure.message ?? '').slice(0, maxFailureMessageLength),
          }
        : null
    return {
        id,
        status: statusOf(outcome),
        trigger,
        settings,
        maxDurationMs: budget,
        cancelRequested,
        failure,
        report: report && typeof report === 'object' ? report : null,
        createdAt: new Date(startedAt).toISOString(),
        startedAt: new Date(startedAt).toISOString(),
        finishedAt: new Date(finishedAt).toISOString(),
    }
}

/**
 * Creates the local benchmark of the desktop app.
 *
 * The collector does the work behind its own gate: it authorizes the `benchmark` capability again and validates
 * the settings against the limits of the machine. This module adds what the desktop shell owes the user: a native
 * confirmation that states the longest duration and the load, one run at a time, cancellation through the local
 * channel and a bounded history in the local database.
 *
 * @param {object} options Dependencies.
 * @param {{
 *   benchmark: (id: string, settings: object, timeoutMs: number) => Promise<object>,
 *   cancelBenchmark: (runId: string) => Promise<object | undefined>,
 *   benchmarkRuns: () => object[],
 *   saveBenchmarkRun: (run: object) => void,
 * }} options.collector The local collector.
 * @param {(request: { title: string, message: string, detail: string }) => Promise<boolean>} options.confirm Asks
 * the user in a native dialog and resolves `true` only when the user agrees to the run.
 * @param {() => number} [options.now] Clock in epoch milliseconds, replaceable in tests.
 * @param {() => string} [options.newId] Identifier source, replaceable in tests.
 * @param {() => number} [options.cores] Logical cores of the machine, replaceable in tests.
 * @returns {{
 *   runs: () => object[],
 *   start: (input: unknown) => Promise<object>,
 *   startScheduled: () => Promise<object | undefined>,
 *   cancel: (runId: unknown) => Promise<object>,
 *   isBusy: () => boolean,
 * }} The controls behind the IPC channels and the schedule.
 */
function createLocalBenchmark({
    collector,
    confirm,
    now = Date.now,
    newId = randomUUID,
    cores = () => os.availableParallelism(),
}) {
    let active
    let confirming = false

    function runningRecord(id, settings, trigger, budget, startedAt) {
        return {
            id,
            status: 'running',
            trigger,
            settings,
            maxDurationMs: budget,
            cancelRequested: false,
            failure: null,
            report: null,
            createdAt: new Date(startedAt).toISOString(),
            startedAt: new Date(startedAt).toISOString(),
            finishedAt: null,
        }
    }

    function guardIdle() {
        if (active || confirming) throw new Error('Another benchmark is in progress.')
    }

    async function measure(settings, trigger) {
        const id = newId()
        const startedAt = now()
        const budget = maxDurationMs(settings)
        const current = runningRecord(id, settings, trigger, budget, startedAt)
        active = current
        const finished = (async () => {
            let outcome
            try {
                outcome = await collector.benchmark(id, settings, budget + 60_000)
            } catch (error) {
                outcome = {
                    status: 'failed',
                    failure: {
                        code: 'collectorUnavailable',
                        message: error instanceof Error ? error.message : 'The benchmark failed.',
                    },
                }
            }
            const record = finishedRun({
                id,
                settings,
                trigger,
                maxDurationMs: budget,
                cancelRequested: current.cancelRequested,
                outcome,
                startedAt,
                finishedAt: now(),
            })
            if (active === current) active = undefined
            if (trigger === 'manual' || record.report !== null) collector.saveBenchmarkRun(record)
            return record
        })()
        return { current, finished }
    }

    return {
        /**
         * Lists the local benchmark runs.
         *
         * @returns {object[]} The running run first, then the kept runs, newest first.
         */
        runs() {
            const kept = collector.benchmarkRuns()
            return active ? [{ ...active }, ...kept.filter(({ id }) => id !== active.id)] : kept
        },
        /**
         * Whether a run is measuring or waiting for its confirmation.
         *
         * @returns {boolean} `true` while no other run may start.
         */
        isBusy: () => active !== undefined || confirming,
        /**
         * Starts a run after the user confirmed it natively. The call returns as soon as the run started, and the
         * result is kept in the history when it ends.
         *
         * @param {unknown} input `{ settings }` with the optional settings of the run, as opaque JSON the collector validates.
         * @returns {Promise<{ status: 'started', run: object } | { status: 'declined' }>} The started run, or the
         * answer to a user who declined.
         * @throws {Error} When another run is in progress or the settings are malformed.
         */
        async start(input) {
            const fields = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
            const settings = parseSettings(fields.settings)
            guardIdle()
            confirming = true
            let confirmed
            try {
                confirmed = await confirm(confirmation(settings, cores()))
            } finally {
                confirming = false
            }
            if (!confirmed) return { status: 'declined' }
            guardIdle()
            const { current, finished } = await measure(settings, 'manual')
            finished.catch(() => undefined)
            return { status: 'started', run: { ...current } }
        },
        /**
         * Runs the standard test for the schedule the user opted into. It asks nothing, because enabling the
         * schedule was confirmed, and it keeps no run that ended without a report.
         *
         * @returns {Promise<object | undefined>} The finished run, or `undefined` while another run is in progress.
         */
        async startScheduled() {
            if (active || confirming) return undefined
            const { finished } = await measure({}, 'schedule')
            return finished
        },
        /**
         * Asks the running benchmark to stop. The collector confirms once the load is gone.
         *
         * @param {unknown} runId Identifier of the run to stop.
         * @returns {Promise<object>} The run, marked as asked to stop.
         * @throws {Error} When this run is not the one that is measuring.
         */
        async cancel(runId) {
            if (typeof runId !== 'string' || active?.id !== runId) throw new Error('This benchmark is not running.')
            const current = active
            current.cancelRequested = true
            await collector.cancelBenchmark(runId)
            return { ...current }
        },
    }
}

module.exports = {
    createLocalBenchmark,
    parseSettings,
    maxDurationMs,
    confirmation,
    finishedRun,
    formatDuration,
    standardBudgetMs,
}
