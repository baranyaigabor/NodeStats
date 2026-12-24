/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { DatabaseSync } = require('node:sqlite')

const minute = 60_000
const day = 1440 * minute
const resolutions = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600]
const presets = { 900: 1, 3600: 10, 86400: 120, 604800: 600, 2592000: 1800 }
const cleanupJobsKept = 50
const benchmarkRunsKept = 100

function workloadHistoryMetric({ key, scope, group, unit, value }) {
    return (
        /[.](allocated|host)$/.test(key) ||
        (group === 'storage' &&
            unit === 'B/s' &&
            value >= 0 &&
            /^workload[.](docker|kubernetes|vm)[.][a-f0-9]{1,132}[.]storage[.](read|write)$/.test(key)) ||
        /^workload[.](docker|kubernetes)[.][a-f0-9]{1,132}[.]storage[.]used$/.test(key) ||
        (/[.](cpu|memory)[.]used$/.test(key) &&
            /^(Docker (runtime|service|Compose project)|Kubernetes (cluster|namespace|service|deployment))$/.test(
                scope ?? '',
            ))
    )
}

function prepareSeriesReader(db) {
    const seriesQuery = db.prepare(`
        WITH data AS (
            SELECT at, reading.key AS key, reading.value AS total, 1 AS n, reading.value AS low, reading.value AS high
            FROM samples, json_each(samples.readings) AS reading
            WHERE at BETWEEN max(?, ?) AND ? AND reading.key IN (SELECT value FROM json_each(?))
            UNION ALL
            SELECT at, reading.key, reading.value ->> 0, reading.value ->> 1,
                   reading.value ->> 2, reading.value ->> 3
            FROM minutes, json_each(minutes.readings) AS reading
            WHERE at >= ? AND at <= ? AND at < ? AND reading.key IN (SELECT value FROM json_each(?))
        )
        SELECT max(at / ? * ?, ?) AS at, key, 1.0 * sum(total) / sum(n) AS value, min(low) AS min, max(high) AS max
        FROM data
        GROUP BY 1, 2
        ORDER BY 1
    `)
    return (start, end, keys, relative) => {
        const now = Date.now()
        const rawBoundary = Math.floor((now - day) / minute) * minute
        const seconds = (end - start) / 1000
        const minimum = start < rawBoundary ? 60 : 1
        const automatic = resolutions.find((step) => step >= Math.max(minimum, seconds / 1500)) ?? 3600
        const cadence = keys.every((key) => key.startsWith('workload.')) ? 10 : 1
        const resolutionSeconds = Math.max(cadence, (relative && presets[Math.round(seconds)]) || automatic)
        const bucket = resolutionSeconds * 1000
        const series = Object.fromEntries(keys.map((key) => [key, []]))
        const filter = JSON.stringify(keys)
        for (const { at, key, ...reading } of seriesQuery.iterate(
            start,
            rawBoundary,
            end,
            filter,
            Math.max(start, now - 30 * day),
            end,
            rawBoundary,
            filter,
            bucket,
            bucket,
            start,
        )) {
            series[key].push({ at: new Date(at).toISOString(), ...reading })
        }
        return {
            from: new Date(start).toISOString(),
            to: new Date(end).toISOString(),
            resolutionSeconds,
            series,
        }
    }
}

function openLocalHistoryReader(path) {
    const db = new DatabaseSync(path, { readOnly: true })
    return { series: prepareSeriesReader(db), close: () => db.close() }
}

function openLocalHistory(path) {
    const db = new DatabaseSync(path)
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS samples (at INTEGER PRIMARY KEY, readings TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS minutes (at INTEGER PRIMARY KEY, readings TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS latest (id INTEGER PRIMARY KEY, sample TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cleanup_jobs (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, job TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS cleanup_protections (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            value TEXT NOT NULL,
            label TEXT,
            created_at TEXT NOT NULL,
            UNIQUE(kind, value)
        );
        CREATE TABLE IF NOT EXISTS benchmark_runs (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, run TEXT NOT NULL);
    `)
    const insert = db.prepare('INSERT OR REPLACE INTO samples VALUES (?, ?)')
    const readLatest = db.prepare('SELECT sample FROM latest WHERE id = 1')
    const saveLatest = db.prepare('INSERT OR REPLACE INTO latest VALUES (1, ?)')
    const rollup = db.prepare(`
        INSERT OR REPLACE INTO minutes
        SELECT at, json_group_object(key, json_array(total, n, low, high))
        FROM (
            SELECT samples.at / 60000 * 60000 AS at, reading.key,
                   sum(reading.value) AS total, count(*) AS n, min(reading.value) AS low, max(reading.value) AS high
            FROM samples, json_each(samples.readings) AS reading
            WHERE samples.at >= ? AND samples.at < ?
            GROUP BY 1, 2
        )
        GROUP BY at
    `)
    const trimSamples = db.prepare('DELETE FROM samples WHERE at < ?')
    const trimMinutes = db.prepare('DELETE FROM minutes WHERE at < ?')
    const insertCleanupJob = db.prepare('INSERT OR REPLACE INTO cleanup_jobs VALUES (?, ?, ?)')
    const trimCleanupJobs = db.prepare(
        'DELETE FROM cleanup_jobs WHERE id NOT IN (SELECT id FROM cleanup_jobs ORDER BY created_at DESC, id DESC LIMIT ?)',
    )
    const selectCleanupJobs = db.prepare('SELECT job FROM cleanup_jobs ORDER BY created_at DESC, id DESC')
    const selectCleanupProtections = db.prepare(
        'SELECT id, kind, value, label, created_at FROM cleanup_protections ORDER BY created_at DESC, id DESC',
    )
    const selectCleanupProtectionByRule = db.prepare(
        'SELECT id, kind, value, label, created_at FROM cleanup_protections WHERE kind = ? AND value = ?',
    )
    const upsertCleanupProtection = db.prepare(`
        INSERT INTO cleanup_protections (id, kind, value, label, created_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(kind, value) DO UPDATE SET
            label = COALESCE(excluded.label, cleanup_protections.label)
    `)
    const deleteCleanupProtection = db.prepare('DELETE FROM cleanup_protections WHERE id = ?')
    const insertBenchmarkRun = db.prepare('INSERT OR REPLACE INTO benchmark_runs VALUES (?, ?, ?)')
    const trimBenchmarkRuns = db.prepare(
        'DELETE FROM benchmark_runs WHERE id NOT IN (SELECT id FROM benchmark_runs ORDER BY created_at DESC, id DESC LIMIT ?)',
    )
    const selectBenchmarkRuns = db.prepare('SELECT run FROM benchmark_runs ORDER BY created_at DESC, id DESC')
    const series = prepareSeriesReader(db)
    let rolledThrough = (db.prepare('SELECT max(at) AS at FROM minutes').get().at ?? -minute) + minute
    let workloadSlot = Math.floor((db.prepare('SELECT max(at) AS at FROM samples').get().at ?? -10_000) / 10_000)

    return {
        latest: () => JSON.parse(readLatest.get()?.sample ?? 'null'),
        append(sample) {
            const at = Date.parse(sample.at)
            if (!Number.isFinite(at)) return
            const slot = Math.floor(at / 10_000)
            const readings = Object.create(null)
            for (const metric of sample.metrics) {
                const { key, value } = metric
                if (!Number.isFinite(value)) continue
                if (key.startsWith('workload.') && (slot <= workloadSlot || !workloadHistoryMetric(metric))) continue
                readings[key] = value
            }
            const encodedReadings = JSON.stringify(readings)
            const encodedSample = JSON.stringify(sample)
            const current = Math.floor(at / minute) * minute
            const shouldRollUp = current > rolledThrough
            db.exec('BEGIN')
            try {
                insert.run(at, encodedReadings)
                saveLatest.run(encodedSample)
                if (shouldRollUp) {
                    rollup.run(rolledThrough, current)
                    trimSamples.run(current - day)
                    trimMinutes.run(current - 30 * day)
                }
                db.exec('COMMIT')
            } catch (error) {
                if (db.isTransaction) db.exec('ROLLBACK')
                throw error
            }
            workloadSlot = Math.max(workloadSlot, slot)
            if (shouldRollUp) rolledThrough = current
        },
        series,
        /**
         * Keeps one local cleanup job, replacing an earlier version of the same job, and drops the oldest jobs
         * beyond the 50 that are kept.
         *
         * @param {{ id: string, createdAt: string }} job The job as the cleanup module describes it.
         */
        saveCleanupJob(job) {
            const createdAt = Date.parse(job.createdAt)
            db.exec('BEGIN')
            try {
                insertCleanupJob.run(job.id, Number.isFinite(createdAt) ? createdAt : Date.now(), JSON.stringify(job))
                trimCleanupJobs.run(cleanupJobsKept)
                db.exec('COMMIT')
            } catch (error) {
                if (db.isTransaction) db.exec('ROLLBACK')
                throw error
            }
        },
        /**
         * Reads the kept local cleanup jobs.
         *
         * @returns {object[]} The jobs, newest first.
         */
        cleanupJobs: () => selectCleanupJobs.all().map(({ job }) => JSON.parse(job)),
        /**
         * Reads the explicit pins and pattern protections stored for local cleanup.
         *
         * @returns {{ id: string, kind: string, value: string, label: string | null, createdAt: string }[]}
         */
        cleanupProtections: () =>
            selectCleanupProtections.all().map((row) => ({
                id: row.id,
                kind: row.kind,
                value: row.value,
                label: row.label,
                createdAt: row.created_at,
            })),
        /**
         * Stores one local cleanup protection, updating only the label when the same `(kind, value)` already exists.
         *
         * @param {{ id: string, kind: string, value: string, label: string | null, createdAt: string }} protection
         * @returns {{ id: string, kind: string, value: string, label: string | null, createdAt: string }}
         */
        saveCleanupProtection(protection) {
            upsertCleanupProtection.run(
                protection.id,
                protection.kind,
                protection.value,
                protection.label ?? null,
                protection.createdAt,
            )
            const row = selectCleanupProtectionByRule.get(protection.kind, protection.value)
            return {
                id: row.id,
                kind: row.kind,
                value: row.value,
                label: row.label,
                createdAt: row.created_at,
            }
        },
        /**
         * Deletes one local cleanup protection by id.
         *
         * @param {string} id Protection identifier.
         * @returns {boolean} `true` when a row was deleted.
         */
        deleteCleanupProtection: (id) => Number(deleteCleanupProtection.run(id).changes) > 0,
        /**
         * Keeps one local benchmark run, replacing an earlier version of the same run, and drops the oldest runs
         * beyond the 100 that are kept.
         *
         * @param {{ id: string, createdAt: string }} run The run as the benchmark module describes it.
         */
        saveBenchmarkRun(run) {
            const createdAt = Date.parse(run.createdAt)
            db.exec('BEGIN')
            try {
                insertBenchmarkRun.run(run.id, Number.isFinite(createdAt) ? createdAt : Date.now(), JSON.stringify(run))
                trimBenchmarkRuns.run(benchmarkRunsKept)
                db.exec('COMMIT')
            } catch (error) {
                if (db.isTransaction) db.exec('ROLLBACK')
                throw error
            }
        },
        /**
         * Reads the kept local benchmark runs.
         *
         * @returns {object[]} The runs, newest first.
         */
        benchmarkRuns: () => selectBenchmarkRuns.all().map(({ run }) => JSON.parse(run)),
        close: () => db.close(),
    }
}

module.exports = {
    openLocalHistory,
    openLocalHistoryReader,
    CLEANUP_JOBS_KEPT: cleanupJobsKept,
    BENCHMARK_RUNS_KEPT: benchmarkRunsKept,
}
