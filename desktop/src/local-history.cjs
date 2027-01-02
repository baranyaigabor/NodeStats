/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { DatabaseSync } = require('node:sqlite')
const {
    PROCESS_HISTORY_DEFAULT_DAYS,
    PROCESS_HISTORY_MAX_ENTRIES,
    mergeProcessSampleIntoBucket,
    processHistoryBucketStartMs,
    summarizeProcessHistoryBuckets,
} = require('./process-history.cjs')

const minute = 60_000
const day = 1440 * minute
const resolutions = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600]
const presets = { 900: 1, 3600: 10, 86400: 120, 604800: 600, 2592000: 1800 }
const cleanupJobsKept = 50
const cleanupObservationsKept = 1000
const cleanupRegretsKept = 200
const cleanupChoicesKept = 200
const benchmarkRunsKept = 100
const latestFlushIntervalMs = 10_000
const processFlushIntervalMs = 10_000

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
        PRAGMA cache_size = -2000;
        PRAGMA journal_size_limit = 8388608;
        PRAGMA wal_autocheckpoint = 100;
        PRAGMA temp_store = MEMORY;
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
        CREATE TABLE IF NOT EXISTS cleanup_observations (
            key TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            display_name TEXT NOT NULL,
            first_seen_at INTEGER NOT NULL,
            last_seen_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS cleanup_regrets (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            pattern TEXT NOT NULL,
            display_name TEXT,
            count INTEGER NOT NULL DEFAULT 1,
            removed_job_id TEXT,
            compose_project TEXT,
            last_removed_at INTEGER NOT NULL,
            last_reappeared_at INTEGER NOT NULL,
            UNIQUE(kind, pattern)
        );
        CREATE TABLE IF NOT EXISTS cleanup_choices (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            value TEXT NOT NULL,
            label TEXT,
            untick_count INTEGER NOT NULL DEFAULT 1,
            dismissed INTEGER NOT NULL DEFAULT 0,
            last_unticked_at TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE(kind, value)
        );
        CREATE TABLE IF NOT EXISTS benchmark_runs (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, run TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS process_minutes (
            bucket_start INTEGER PRIMARY KEY,
            sample_count INTEGER NOT NULL,
            rows TEXT NOT NULL
        );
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
    const upsertCleanupObservation = db.prepare(`
        INSERT INTO cleanup_observations (key, kind, display_name, first_seen_at, last_seen_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
            display_name = excluded.display_name,
            first_seen_at = min(cleanup_observations.first_seen_at, excluded.first_seen_at),
            last_seen_at = max(cleanup_observations.last_seen_at, excluded.last_seen_at)
    `)
    const trimCleanupObservations = db.prepare(
        'DELETE FROM cleanup_observations WHERE key NOT IN (SELECT key FROM cleanup_observations ORDER BY last_seen_at DESC, key ASC LIMIT ?)',
    )
    const selectCleanupObservations = db.prepare(
        'SELECT key, first_seen_at, last_seen_at FROM cleanup_observations ORDER BY last_seen_at DESC LIMIT ?',
    )
    const upsertCleanupRegret = db.prepare(`
        INSERT INTO cleanup_regrets
            (id, kind, pattern, display_name, count, removed_job_id, compose_project, last_removed_at, last_reappeared_at)
        VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)
        ON CONFLICT(kind, pattern) DO UPDATE SET
            display_name = COALESCE(excluded.display_name, cleanup_regrets.display_name),
            count = CASE
                WHEN cleanup_regrets.removed_job_id IS NOT excluded.removed_job_id
                THEN cleanup_regrets.count + 1
                ELSE cleanup_regrets.count
            END,
            removed_job_id = excluded.removed_job_id,
            compose_project = COALESCE(excluded.compose_project, cleanup_regrets.compose_project),
            last_removed_at = max(cleanup_regrets.last_removed_at, excluded.last_removed_at),
            last_reappeared_at = max(cleanup_regrets.last_reappeared_at, excluded.last_reappeared_at)
    `)
    const trimCleanupRegrets = db.prepare(
        'DELETE FROM cleanup_regrets WHERE id NOT IN (SELECT id FROM cleanup_regrets ORDER BY last_reappeared_at DESC, id DESC LIMIT ?)',
    )
    const selectCleanupRegrets = db.prepare(
        'SELECT kind, pattern, display_name, count, last_removed_at, last_reappeared_at FROM cleanup_regrets ORDER BY last_reappeared_at DESC LIMIT ?',
    )
    const upsertCleanupChoice = db.prepare(`
        INSERT INTO cleanup_choices (id, kind, value, label, untick_count, dismissed, last_unticked_at, created_at)
        VALUES (?, ?, ?, ?, 1, 0, ?, ?)
        ON CONFLICT(kind, value) DO UPDATE SET
            label = COALESCE(excluded.label, cleanup_choices.label),
            untick_count = cleanup_choices.untick_count + 1,
            last_unticked_at = excluded.last_unticked_at
    `)
    const selectCleanupChoiceByRule = db.prepare(
        'SELECT id, kind, value, label, untick_count, dismissed, last_unticked_at FROM cleanup_choices WHERE kind = ? AND value = ?',
    )
    const trimCleanupChoices = db.prepare(
        'DELETE FROM cleanup_choices WHERE id NOT IN (SELECT id FROM cleanup_choices ORDER BY last_unticked_at DESC, id DESC LIMIT ?)',
    )
    const selectCleanupChoices = db.prepare(
        'SELECT id, kind, value, label, untick_count, dismissed, last_unticked_at FROM cleanup_choices ORDER BY last_unticked_at DESC, id DESC LIMIT ?',
    )
    const dismissCleanupChoice = db.prepare('UPDATE cleanup_choices SET dismissed = 1 WHERE id = ?')
    const insertBenchmarkRun = db.prepare('INSERT OR REPLACE INTO benchmark_runs VALUES (?, ?, ?)')
    const trimBenchmarkRuns = db.prepare(
        'DELETE FROM benchmark_runs WHERE id NOT IN (SELECT id FROM benchmark_runs ORDER BY created_at DESC, id DESC LIMIT ?)',
    )
    const selectBenchmarkRuns = db.prepare('SELECT run FROM benchmark_runs ORDER BY created_at DESC, id DESC')
    const selectProcessMinute = db.prepare('SELECT sample_count, rows FROM process_minutes WHERE bucket_start = ?')
    const upsertProcessMinute = db.prepare(
        'INSERT OR REPLACE INTO process_minutes (bucket_start, sample_count, rows) VALUES (?, ?, ?)',
    )
    const trimProcessMinutes = db.prepare('DELETE FROM process_minutes WHERE bucket_start < ?')
    const selectProcessMinutesRange = db.prepare(
        'SELECT bucket_start, sample_count, rows FROM process_minutes WHERE bucket_start >= ? AND bucket_start <= ? ORDER BY bucket_start ASC',
    )
    const series = prepareSeriesReader(db)
    let rolledThrough = (db.prepare('SELECT max(at) AS at FROM minutes').get().at ?? -minute) + minute
    let workloadSlot = Math.floor((db.prepare('SELECT max(at) AS at FROM samples').get().at ?? -10_000) / 10_000)
    let latestInMemory = null
    let latestLoaded = false
    let latestDirty = false
    let latestFlushedAt = 0
    let pendingProcessBucket = null
    let cachedCleanupJobs = null

    function flushLatest(at = Date.now()) {
        if (!latestDirty || latestInMemory === null) return
        saveLatest.run(JSON.stringify(latestInMemory))
        latestDirty = false
        latestFlushedAt = at
    }

    function flushProcessBucket() {
        if (!pendingProcessBucket) return
        const { bucketStartMs, sampleCount, rows, cutoff } = pendingProcessBucket
        db.exec('BEGIN')
        try {
            upsertProcessMinute.run(bucketStartMs, sampleCount, JSON.stringify(rows))
            trimProcessMinutes.run(cutoff)
            db.exec('COMMIT')
            pendingProcessBucket = null
        } catch (error) {
            if (db.isTransaction) db.exec('ROLLBACK')
            throw error
        }
    }

    function readProcessBuckets(fromMs, toMs) {
        const start = processHistoryBucketStartMs(fromMs)
        const end = processHistoryBucketStartMs(toMs)
        if (pendingProcessBucket && pendingProcessBucket.bucketStartMs >= start && pendingProcessBucket.bucketStartMs <= end) {
            flushProcessBucket()
        }
        return selectProcessMinutesRange.all(start, end).map((row) => {
            let parsedRows = []
            try {
                const value = JSON.parse(row.rows)
                if (Array.isArray(value)) parsedRows = value
            } catch {
                parsedRows = []
            }
            return {
                bucketStartMs: row.bucket_start,
                sampleCount: row.sample_count,
                rows: parsedRows,
            }
        })
    }

    return {
        latest() {
            if (!latestLoaded) {
                latestInMemory = JSON.parse(readLatest.get()?.sample ?? 'null')
                latestLoaded = true
            }
            return latestInMemory
        },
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
            const shouldFlushLatest = latestFlushedAt === 0 || at - latestFlushedAt >= latestFlushIntervalMs
            const current = Math.floor(at / minute) * minute
            const shouldRollUp = current > rolledThrough
            db.exec('BEGIN')
            try {
                insert.run(at, encodedReadings)
                if (shouldFlushLatest) saveLatest.run(JSON.stringify(sample))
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
            latestInMemory = sample
            latestLoaded = true
            if (shouldFlushLatest) {
                latestDirty = false
                latestFlushedAt = at
            } else {
                latestDirty = true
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
                cachedCleanupJobs = null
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
        cleanupJobs() {
            if (!cachedCleanupJobs) {
                cachedCleanupJobs = selectCleanupJobs.all().map(({ job }) => JSON.parse(job))
            }
            return cachedCleanupJobs
        },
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
         * Records compact last-seen-running observations for local cleanup history and trims older entries.
         *
         * @param {{ key: string, kind: string, displayName: string, observedAt: number }[]} observations
         */
        recordCleanupObservations(observations) {
            if (!Array.isArray(observations) || observations.length === 0) return
            db.exec('BEGIN')
            try {
                for (const entry of observations) {
                    upsertCleanupObservation.run(
                        entry.key,
                        entry.kind,
                        entry.displayName,
                        entry.observedAt,
                        entry.observedAt,
                    )
                }
                trimCleanupObservations.run(cleanupObservationsKept)
                db.exec('COMMIT')
            } catch (error) {
                if (db.isTransaction) db.exec('ROLLBACK')
                throw error
            }
        },
        /**
         * Reads the last-seen-running observation map and earliest observed timestamp kept locally.
         *
         * @returns {{ lastSeenRunning: Record<string, number>, historySince: number | null }}
         */
        cleanupObservations() {
            const lastSeenRunning = {}
            let historySince = null
            for (const row of selectCleanupObservations.all(cleanupObservationsKept)) {
                lastSeenRunning[row.key] = row.last_seen_at
                if (historySince === null || row.first_seen_at < historySince) historySince = row.first_seen_at
            }
            return { lastSeenRunning, historySince }
        },
        /**
         * Records detected regrets for objects that reappeared within 48 hours after local cleanup.
         *
         * @param {{ id: string, kind: string, pattern: string, displayName: string | null, removedJobId: string | null, composeProject: string | null, lastRemovedAt: number, lastReappearedAt: number }[]} regrets
         */
        recordCleanupRegrets(regrets) {
            if (!Array.isArray(regrets) || regrets.length === 0) return
            db.exec('BEGIN')
            try {
                for (const entry of regrets) {
                    upsertCleanupRegret.run(
                        entry.id,
                        entry.kind,
                        entry.pattern,
                        entry.displayName ?? null,
                        entry.removedJobId ?? null,
                        entry.composeProject ?? null,
                        entry.lastRemovedAt,
                        entry.lastReappearedAt,
                    )
                }
                trimCleanupRegrets.run(cleanupRegretsKept)
                db.exec('COMMIT')
            } catch (error) {
                if (db.isTransaction) db.exec('ROLLBACK')
                throw error
            }
        },
        /**
         * Reads recorded local cleanup regrets, newest first.
         *
         * @returns {{ kind: string, pattern: string, displayName: string | null, count: number, reappearedAt: number }[]}
         */
        cleanupRegrets: () =>
            selectCleanupRegrets.all(cleanupRegretsKept).map((row) => ({
                kind: row.kind,
                pattern: row.pattern,
                displayName: row.display_name,
                count: row.count,
                reappearedAt: row.last_reappeared_at,
            })),
        /**
         * Records that the user unticked an object or pattern after using "Select recommended".
         *
         * @param {{ id: string, kind: string, value: string, label: string | null, at: string }} choice
         * @returns {{ id: string, kind: string, value: string, label: string | null, untickCount: number, dismissed: boolean, lastUntickedAt: string }}
         */
        recordCleanupUntick(choice) {
            db.exec('BEGIN')
            try {
                upsertCleanupChoice.run(
                    choice.id,
                    choice.kind,
                    choice.value,
                    choice.label ?? null,
                    choice.at,
                    choice.at,
                )
                trimCleanupChoices.run(cleanupChoicesKept)
                db.exec('COMMIT')
            } catch (error) {
                if (db.isTransaction) db.exec('ROLLBACK')
                throw error
            }
            const row = selectCleanupChoiceByRule.get(choice.kind, choice.value)
            return {
                id: row.id,
                kind: row.kind,
                value: row.value,
                label: row.label,
                untickCount: row.untick_count,
                dismissed: Boolean(row.dismissed),
                lastUntickedAt: row.last_unticked_at,
            }
        },
        /**
         * Reads local cleanup choice rows used for pin suggestions.
         *
         * @returns {{ id: string, kind: string, value: string, label: string | null, untickCount: number, dismissed: boolean, lastUntickedAt: string }[]}
         */
        cleanupChoices: () =>
            selectCleanupChoices.all(cleanupChoicesKept).map((row) => ({
                id: row.id,
                kind: row.kind,
                value: row.value,
                label: row.label,
                untickCount: row.untick_count,
                dismissed: Boolean(row.dismissed),
                lastUntickedAt: row.last_unticked_at,
            })),
        /**
         * Dismisses one local pin suggestion by id.
         *
         * @param {string} id Suggestion identifier.
         * @returns {boolean} `true` when updated.
         */
        dismissCleanupSuggestion: (id) => Number(dismissCleanupChoice.run(id).changes) > 0,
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
        /**
         * Merges one `processSample` snapshot into its UTC minute bucket in `process_minutes`
         * and prunes buckets older than 7 days using the shared aggregation logic.
         *
         * @param {object[]} processes Process rows from the `processSample` section.
         * @param {number} atMs Collection timestamp in epoch milliseconds.
         */
        recordProcessSample(processes, atMs) {
            if (!Array.isArray(processes) || !Number.isFinite(atMs)) return
            const bucketStart = processHistoryBucketStartMs(atMs)
            const cutoff = bucketStart - PROCESS_HISTORY_DEFAULT_DAYS * day
            if (pendingProcessBucket && pendingProcessBucket.bucketStartMs !== bucketStart) {
                flushProcessBucket()
            }
            let base = pendingProcessBucket
            if (!base) {
                const existing = selectProcessMinute.get(bucketStart)
                let parsedRows = []
                if (existing?.rows) {
                    try {
                        const value = JSON.parse(existing.rows)
                        if (Array.isArray(value)) parsedRows = value
                    } catch {
                        parsedRows = []
                    }
                }
                base = {
                    bucketStartMs: bucketStart,
                    sampleCount: existing?.sample_count ?? 0,
                    rows: parsedRows,
                    cutoff,
                    lastFlushAt: atMs,
                }
            }
            const merged = mergeProcessSampleIntoBucket(
                bucketStart,
                base.sampleCount > 0 ? { sampleCount: base.sampleCount, rows: base.rows } : null,
                processes,
                PROCESS_HISTORY_MAX_ENTRIES,
            )
            pendingProcessBucket = {
                bucketStartMs: merged.bucketStartMs,
                sampleCount: merged.sampleCount,
                rows: merged.rows,
                cutoff,
                lastFlushAt: base.lastFlushAt,
            }
            if (atMs - base.lastFlushAt >= processFlushIntervalMs) {
                flushProcessBucket()
            }
        },
        /**
         * Summarizes stored local `process_minutes` across `[fromMs, toMs]`, and optionally returns
         * the minute-by-minute series for a single app or process name.
         *
         * @param {number} fromMs Inclusive range start in epoch milliseconds.
         * @param {number} toMs Inclusive range end in epoch milliseconds.
         * @param {{ name?: string, limit?: number }} [options] Optional drilldown name and top limit.
         */
        /**
         * Reads the raw per-minute process buckets whose start lies in `[fromMs, toMs]`, oldest first.
         *
         * @param {number} fromMs Inclusive range start in epoch milliseconds.
         * @param {number} toMs Inclusive range end in epoch milliseconds.
         * @returns {{ bucketStartMs: number, sampleCount: number, rows: object[] }[]}
         */
        processBuckets: (fromMs, toMs) => readProcessBuckets(fromMs, toMs),
        processHistory(fromMs, toMs, options = {}) {
            const buckets = readProcessBuckets(fromMs, toMs)
            return summarizeProcessHistoryBuckets(buckets, {
                fromMs,
                toMs,
                name: options.name,
                limit: options.limit,
            })
        },
        close() {
            try {
                flushLatest()
            } finally {
                try {
                    flushProcessBucket()
                } finally {
                    db.close()
                }
            }
        },
    }
}

module.exports = {
    openLocalHistory,
    openLocalHistoryReader,
    CLEANUP_JOBS_KEPT: cleanupJobsKept,
    BENCHMARK_RUNS_KEPT: benchmarkRunsKept,
}
