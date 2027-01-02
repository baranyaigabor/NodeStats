/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { spawn } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { mkdirSync } = require('node:fs')
const os = require('node:os')
const { join } = require('node:path')
const { createInterface } = require('node:readline')
const { Worker } = require('node:worker_threads')
const { openLocalHistory } = require('./local-history.cjs')
const { createLocalSections } = require('./local-sections.cjs')
const { detectRegrets, extractRunningObservations } = require('./local-cleanup.cjs')

const emptyTasks = { available: false, processes: [], job: null }
const defaultIntervalMs = 1000
const minIntervalMs = 10
const maxIntervalMs = 60_000
const historyWriteIntervalMs = 1000
const historyWorkerIdleMs = 45_000
const maxSampleMetrics = 4096
const cleanupExecutionTimeoutMs = 300_000
const benchmarkCancelTimeoutMs = 15_000

function isSummaryMetric(metric) {
    if (!metric || typeof metric.key !== 'string') return false
    const { key, group, unit } = metric
    if (group === 'cpu' || group === 'gpu' || group === 'memory') return true
    if (group === 'power' && unit === 'W') return true
    if (group === 'temperature' && unit === '°C') return true
    if (group === 'storage' && unit === '%' && key.endsWith('.usage')) return true
    if (group === 'network' && unit === 'B/s') return true
    return key === 'system.uptime' || key.startsWith('workload.')
}

function clampIntervalMs(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return defaultIntervalMs
    return Math.min(maxIntervalMs, Math.max(minIntervalMs, Math.round(value)))
}

/**
 * Starts the collector that supplies the local node's samples and history.
 *
 * @param {object} options Collector dependencies.
 * @param {string} options.executable Path of the collector binary.
 * @param {() => string} options.stateDirectory Directory for the local history database.
 * @param {(sample: object, metalFps?: object) => void} options.forward Receives every collector sample unchanged.
 * @param {string} [options.server] Server the collector reports to.
 * @param {() => object[]} [options.extraMetrics] Local-only readings added to the sample kept for the app and its history.
 * They are not part of what `forward` receives, so they never leave the machine.
 * @param {typeof spawn} [options.spawnProcess] Process launcher, replaceable in tests.
 * @returns {object} The collector controls.
 */
function createLocalCollector({
    executable,
    stateDirectory,
    forward,
    server,
    extraMetrics = () => [],
    spawnProcess = spawn,
}) {
    let child, history, historyPath, historyError, historyWorker, historyWorkerTimer
    let enabled = false
    let intervalMs = defaultIntervalMs
    let lastHistoryWriteAt = 0
    let sample = { at: null, metrics: [] }
    let cachedSummaryForSample
    let cachedSummarySample
    const localSections = createLocalSections()
    const hostname = os.hostname()
    let node = { name: hostname, hostname, platform: process.platform, arch: process.arch }
    let status = 'stopped'
    let job = null
    let workloadJob = null
    let workloadActionPending = false
    let cleanupPending = false
    let startupActionPending = false
    let benchmarkPending = false
    let workloadManagement = false
    const requests = new Map()
    const taskNames = new Map()

    function storage() {
        if (!history) {
            const path = stateDirectory()
            mkdirSync(path, { recursive: true, mode: 0o700 })
            historyPath = join(path, 'local-history.sqlite')
            history = openLocalHistory(historyPath)
            if (!sample.at) sample = history.latest() ?? sample
        }
        return history
    }

    let historyRequestId = 0
    const historyReads = new Map()

    function clearHistoryWorkerTimer() {
        if (historyWorkerTimer) {
            clearTimeout(historyWorkerTimer)
            historyWorkerTimer = undefined
        }
    }

    function scheduleHistoryWorkerStop() {
        clearHistoryWorkerTimer()
        if (!historyWorker || historyReads.size > 0) return
        historyWorkerTimer = setTimeout(() => {
            historyWorkerTimer = undefined
            if (historyWorker && historyReads.size === 0) {
                const worker = historyWorker
                historyWorker = undefined
                void worker.terminate()
            }
        }, historyWorkerIdleMs)
        historyWorkerTimer.unref?.()
    }

    function startHistoryWorker() {
        const worker = new Worker(join(__dirname, 'local-history-worker.cjs'), { workerData: historyPath })
        historyWorker = worker
        const fail = (error) => {
            if (worker !== historyWorker) return
            clearHistoryWorkerTimer()
            historyWorker = undefined
            for (const { reject } of historyReads.values()) reject(error)
            historyReads.clear()
        }
        worker.on('error', fail)
        worker.on('exit', () => fail(new Error('Local history reader stopped.')))
        worker.on('message', ({ id, result, error }) => {
            const read = historyReads.get(id)
            if (!read) return
            historyReads.delete(id)
            if (historyReads.size === 0) scheduleHistoryWorkerStop()
            if (error) read.reject(new Error(error))
            else read.resolve(result)
        })
        return worker
    }

    async function readSeries(start, end, keys, relative) {
        storage()
        clearHistoryWorkerTimer()
        const worker = historyWorker ?? startHistoryWorker()
        const id = ++historyRequestId
        return new Promise((resolve, reject) => {
            historyReads.set(id, { resolve, reject })
            try {
                worker.postMessage({ id, start, end, keys, relative })
            } catch (error) {
                historyReads.delete(id)
                if (historyReads.size === 0) scheduleHistoryWorkerStop()
                reject(error)
            }
        })
    }

    function withExtraMetrics(next) {
        let extra
        try {
            extra = extraMetrics()
        } catch (error) {
            console.error('Could not read extra local metrics', error)
            return next
        }
        if (!Array.isArray(extra) || extra.length === 0) return next
        const known = new Set(next.metrics.map(({ key }) => key))
        const room = Math.max(0, maxSampleMetrics - next.metrics.length)
        const additions = extra
            .filter((metric) => typeof metric?.key === 'string' && !known.has(metric.key))
            .slice(0, room)
        return additions.length ? { ...next, metrics: [...next.metrics, ...additions] } : next
    }

    function sendCommand(message) {
        if (!child || !enabled || child.killed || !child.stdin?.writable) return false
        child.stdin.write(JSON.stringify(message) + '\n')
        return true
    }

    function shouldWriteHistory(nextSample) {
        if (intervalMs >= historyWriteIntervalMs || lastHistoryWriteAt === 0) return true
        const at = Date.parse(nextSample.at)
        if (!Number.isFinite(at)) return true
        return at - lastHistoryWriteAt >= historyWriteIntervalMs
    }

    function start() {
        const args = ['desktop-local', '--interval-ms', String(intervalMs)]
        if (server) args.push('--server', server)
        const running = spawnProcess(executable, args, { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
        child = running
        status = 'starting'
        running.stdin.on('error', () => undefined)
        running.on('error', () => undefined)
        createInterface({ input: running.stdout }).on('line', (line) => {
            if (running !== child || !enabled) return
            let event
            try {
                event = JSON.parse(line)
            } catch {
                return
            }
            if (event.node) node = { ...event.node, hostname: event.node.hostname || hostname }
            if (event.sample) {
                status = 'collecting'
                forward(event.sample, event.metalFps)
                const previousCleanupInventory = event.cleanupInventory
                    ? localSections.snapshot()?.cleanupInventory
                    : undefined
                localSections.accept(event)
                if (
                    event.processSample &&
                    Array.isArray(event.processSample.processes) &&
                    (event.processSample.status === undefined || event.processSample.status === 'ok')
                ) {
                    const parsedAt =
                        typeof event.processSample.collectedAt === 'string'
                            ? Date.parse(event.processSample.collectedAt)
                            : Date.parse(event.sample.at)
                    const observedAt = Number.isFinite(parsedAt) ? parsedAt : Date.now()
                    try {
                        storage().recordProcessSample(event.processSample.processes, observedAt)
                    } catch (error) {
                        if (!historyError) console.error('Could not save local process history', error)
                    }
                }
                if (event.cleanupInventory || event.workloadInventory) {
                    const sections = localSections.snapshot()
                    const parsedAt =
                        typeof event.cleanupInventory?.collectedAt === 'string'
                            ? Date.parse(event.cleanupInventory.collectedAt)
                            : Date.parse(event.sample.at)
                    const observedAt = Number.isFinite(parsedAt) ? parsedAt : Date.now()
                    try {
                        const store = storage()
                        const observations = extractRunningObservations(
                            sections?.cleanupInventory,
                            sections?.workloadInventory,
                            observedAt,
                        )
                        store.recordCleanupObservations(observations)
                        if (event.cleanupInventory && Array.isArray(event.cleanupInventory.resources)) {
                            const regrets = detectRegrets(
                                store.cleanupJobs(),
                                event.cleanupInventory.resources,
                                observedAt,
                                previousCleanupInventory?.resources ?? [],
                            )
                            store.recordCleanupRegrets(regrets)
                        }
                    } catch (error) {
                        if (!historyError) console.error('Could not save local cleanup history', error)
                    }
                }
                sample = withExtraMetrics(event.sample)
                if (shouldWriteHistory(sample)) {
                    const at = Date.parse(sample.at)
                    lastHistoryWriteAt = Number.isFinite(at) ? at : Date.now()
                    try {
                        storage().append(sample)
                        historyError = false
                    } catch (error) {
                        if (!historyError) console.error('Could not save local metric history', error)
                        historyError = true
                    }
                }
            }
            if (event.id) requests.get(event.id)?.(event)
        })
        running.once('close', () => {
            child = undefined
            for (const finish of requests.values()) finish()
            status = enabled ? 'error' : 'stopped'
            if (enabled && running.killed) start()
        })
    }

    function setEnabled(value) {
        enabled = value
        if (enabled && !child) start()
        if (!enabled) {
            job = null
            taskNames.clear()
            localSections.clear()
            child?.kill()
        }
    }

    function setIntervalMs(nextMs) {
        const next = clampIntervalMs(nextMs)
        if (next === intervalMs) return intervalMs
        intervalMs = next
        sendCommand({ type: 'setInterval', intervalMs })
        return intervalMs
    }

    function request(type, fields, timeout = 5000, id = randomUUID()) {
        if (!child || !enabled || child.killed || requests.size >= 8) return Promise.resolve()
        return new Promise((resolve) => {
            const finish = (result) => {
                clearTimeout(timer)
                requests.delete(id)
                resolve(result)
            }
            const timer = setTimeout(finish, timeout)
            requests.set(id, finish)
            child.stdin.write(JSON.stringify({ type, id, ...fields }) + '\n', (error) => {
                if (error) finish()
            })
        })
    }

    function workloadActions(target) {
        const at = Date.parse(sample.at)
        const available =
            workloadManagement &&
            enabled &&
            status === 'collecting' &&
            Number.isFinite(at) &&
            Date.now() - at < Math.max(12_000, 3 * intervalMs) &&
            sample.metrics.some(({ key }) => key === target + '.present')
        return { available, job: workloadJob?.target === target ? workloadJob : null }
    }

    return {
        setEnabled,
        setIntervalMs,
        getIntervalMs: () => intervalMs,
        isEnabled: () => enabled,
        close() {
            setEnabled(false)
            clearHistoryWorkerTimer()
            if (historyWorker) void historyWorker.terminate()
            history?.close()
        },
        snapshot() {
            if (!history && !historyError) {
                try {
                    storage()
                } catch (error) {
                    console.error('Could not open local metric history', error)
                    historyError = true
                }
            }
            const sections = localSections.snapshot()
            return sections ? { node, sample, status, sections } : { node, sample, status }
        },
        summary() {
            if (!history && !historyError) {
                try {
                    storage()
                } catch (error) {
                    console.error('Could not open local metric history', error)
                    historyError = true
                }
            }
            if (cachedSummaryForSample !== sample) {
                cachedSummaryForSample = sample
                cachedSummarySample = {
                    at: sample.at,
                    metrics: Array.isArray(sample.metrics) ? sample.metrics.filter(isSummaryMetric) : [],
                }
            }
            const health = localSections.snapshot()?.hardwareHealth
            return health
                ? { node, sample: cachedSummarySample, status, sections: { hardwareHealth: health } }
                : { node, sample: cachedSummarySample, status }
        },
        series: readSeries,
        setWorkloadManagement(value) {
            workloadManagement = value
            if (!value) workloadJob = null
        },
        workloadActions,
        async runWorkloadAction(target, operation) {
            if (!workloadActions(target).available) throw new Error('Local workload controls are unavailable.')
            if (workloadActionPending) throw new Error('Another workload action is in progress.')
            const current = { id: randomUUID(), target, operation, status: 'sent' }
            workloadJob = current
            workloadActionPending = true
            try {
                const result = await request('workloadAction', { target, operation }, 55_000, current.id)
                if (workloadJob === current) {
                    workloadJob = {
                        ...current,
                        status: result?.status ?? 'unknown',
                        ...(result?.logs === undefined ? {} : { logs: result.logs }),
                    }
                }
                return workloadActions(target)
            } finally {
                workloadActionPending = false
            }
        },
        /**
         * Latest `cleanupInventory` section the collector reported.
         *
         * @returns {object | undefined} The section, or `undefined` while none was reported.
         */
        cleanupInventory: () => localSections.snapshot()?.cleanupInventory,
        /**
         * Runs the selected cleanup items in the collector, or only checks them. The collector authorizes the
         * job again and checks every object right before it removes it.
         *
         * @param {boolean} dryRun Whether nothing may be removed.
         * @param {{ id: string, kind: string, name: string, instance: string }[]} items The selected objects.
         * @returns {Promise<object>} The outcome the collector reported for the job.
         */
        async cleanup(dryRun, items) {
            if (!enabled || !child) throw new Error('The local collector is not running.')
            if (cleanupPending) throw new Error('Another cleanup is in progress.')
            cleanupPending = true
            try {
                const result = await request('cleanup', { dryRun, items }, cleanupExecutionTimeoutMs)
                if (!result) throw new Error('The local collector did not report the cleanup result.')
                return result
            } finally {
                cleanupPending = false
            }
        },
        /**
         * Keeps a local cleanup job in the local history database.
         *
         * @param {object} job The job.
         */
        saveCleanupJob: (job) => storage().saveCleanupJob(job),
        /**
         * Reads the kept local cleanup jobs.
         *
         * @returns {object[]} The jobs, newest first.
         */
        cleanupJobs: () => storage().cleanupJobs(),
        /**
         * Reads the local cleanup protections (exact pins and patterns).
         *
         * @returns {object[]} The protections, newest first.
         */
        cleanupProtections: () => storage().cleanupProtections(),
        /**
         * Saves a local cleanup protection rule.
         *
         * @param {object} protection The protection rule.
         * @returns {object} The stored rule.
         */
        saveCleanupProtection: (protection) => storage().saveCleanupProtection(protection),
        /**
         * Removes a local cleanup protection rule by id.
         *
         * @param {string} id Protection id.
         * @returns {boolean} `true` when a rule was removed.
         */
        deleteCleanupProtection: (id) => storage().deleteCleanupProtection(id),
        /**
         * Reads last-seen-running observations kept in the local history database.
         */
        cleanupObservations: () => storage().cleanupObservations(),
        /**
         * Reads recorded regrets kept in the local history database.
         */
        cleanupRegrets: () => storage().cleanupRegrets(),
        /**
         * Reads stored local cleanup choice rows for pin suggestions.
         */
        cleanupChoices: () => storage().cleanupChoices(),
        /**
         * Records that the user unticked an object or pattern after "Select recommended".
         */
        recordCleanupUntick: (choice) => storage().recordCleanupUntick(choice),
        /**
         * Dismisses a local pin suggestion by id.
         */
        dismissCleanupSuggestion: (id) => storage().dismissCleanupSuggestion(id),
        /**
         * Runs one benchmark in the collector. The collector authorizes the `benchmark` capability again and
         * validates the settings against the limits of the machine.
         *
         * @param {string} id Identifier of the run, which is also its run id.
         * @param {object} settings Settings of the run, opaque to the shell.
         * @param {number} timeoutMs How long to wait for the result.
         * @returns {Promise<object>} The outcome the collector reported, with the report in `output.benchmark`.
         */
        async benchmark(id, settings, timeoutMs) {
            if (!enabled || !child) throw new Error('The local collector is not running.')
            if (benchmarkPending) throw new Error('Another benchmark is in progress.')
            benchmarkPending = true
            try {
                const result = await request('benchmark', { settings }, timeoutMs, id)
                if (!result) throw new Error('The local collector did not report the benchmark result.')
                return result
            } finally {
                benchmarkPending = false
            }
        },
        /**
         * Asks the collector to stop a running benchmark and waits until it stopped.
         *
         * @param {string} runId Identifier of the run to stop.
         * @returns {Promise<object | undefined>} The outcome of the cancellation, or `undefined` without an answer.
         */
        cancelBenchmark: (runId) => request('cancelBenchmark', { runId }, benchmarkCancelTimeoutMs),
        /**
         * Keeps a local benchmark run in the local history database.
         *
         * @param {object} run The run.
         */
        saveBenchmarkRun: (run) => storage().saveBenchmarkRun(run),
        /**
         * Reads the kept local benchmark runs.
         *
         * @returns {object[]} The runs, newest first.
         */
        benchmarkRuns: () => storage().benchmarkRuns(),
        /**
         * Reads stored local process history across `[fromMs, toMs]`.
         *
         * @param {number} fromMs Window start in epoch milliseconds.
         * @param {number} toMs Window end in epoch milliseconds.
         * @param {string} [name] Optional app or process name for per-minute drilldown.
         * @param {number} [limit] Optional maximum entries returned.
         */
        processHistory: (fromMs, toMs, name, limit) => storage().processHistory(fromMs, toMs, { name, limit }),
        /**
         * Reads raw per-minute process buckets for alert evidence, oldest first.
         *
         * @param {number} fromMs Inclusive range start in epoch milliseconds.
         * @param {number} toMs Inclusive range end in epoch milliseconds.
         */
        processBuckets: (fromMs, toMs) => storage().processBuckets(fromMs, toMs),
        async tasks() {
            const result = await request('processes')
            if (!result?.processes) return emptyTasks
            taskNames.clear()
            for (const item of result.processes) {
                if (
                    typeof item?.pid === 'number' &&
                    typeof item?.started === 'string' &&
                    typeof item?.name === 'string'
                ) {
                    taskNames.set(`${item.pid}:${item.started}`, item.name)
                }
            }
            const response = { available: true, processes: result.processes, job, processActionSupported: true }
            if (result.totals && typeof result.totals === 'object') response.totals = result.totals
            if (typeof result.truncated === 'boolean') response.truncated = result.truncated
            return response
        },
        async forceQuit(pid, started) {
            if (job?.status === 'sent') throw new Error('A force quit is already in progress.')
            const current = {
                id: randomUUID(),
                name: taskNames.get(`${pid}:${started}`) ?? `Process ${pid}`,
                pid,
                status: 'sent',
            }
            job = current
            const outcome = await request('forceQuit', { pid, started })
            if (job === current) job = { ...current, status: outcome?.status ?? 'unknown' }
        },
        async processAction(args) {
            if (job?.status === 'sent') throw new Error('Another process action is already in progress.')
            const { pid, started, action, scope = 'process', priority } = args
            const current = {
                id: randomUUID(),
                name: taskNames.get(`${pid}:${started}`) ?? `Process ${pid}`,
                pid,
                started,
                action,
                scope,
                ...(priority ? { priority } : {}),
                status: 'sent',
            }
            job = current
            const payload = { pid, started, action, scope, ...(priority ? { priority } : {}) }
            const outcome = await request('processAction', payload, 15_000, current.id)
            if (job === current) {
                job = {
                    ...current,
                    status: outcome?.status ?? 'unknown',
                    ...(outcome?.counts ? { counts: outcome.counts } : {}),
                    ...(outcome?.reason ? { reason: outcome.reason } : {}),
                }
            }
            return job
        },
        async processPath(pid, started) {
            const outcome = await request('processPath', { pid, started }, 5_000)
            if (outcome?.status === 'ok' && typeof outcome.path === 'string' && outcome.path.length > 0) {
                return outcome.path
            }
            return null
        },
        async startupAction(itemId, action) {
            if (!enabled || !child) throw new Error('The local collector is not running.')
            if (startupActionPending) throw new Error('Another startup item action is already in progress.')
            startupActionPending = true
            try {
                const outcome = await request('startupItemAction', { itemId, action }, 15_000)
                if (!outcome) {
                    return {
                        status: 'failed',
                        itemId,
                        action,
                        reason: 'The local collector did not answer in time.',
                    }
                }
                return {
                    status: outcome.status ?? 'failed',
                    itemId: outcome.itemId ?? itemId,
                    action: outcome.action ?? action,
                    ...(outcome.observed ? { observed: outcome.observed } : {}),
                    ...(outcome.reason ? { reason: outcome.reason } : {}),
                }
            } finally {
                startupActionPending = false
            }
        },
        async processDetails(pid, started) {
            const outcome = await request('processDetails', { pid, started }, 5_000)
            if (outcome?.status === 'ok' && outcome.details && typeof outcome.details === 'object') {
                return outcome.details
            }
            return null
        },
    }
}

module.exports = { createLocalCollector }
