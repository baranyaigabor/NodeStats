/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { DatabaseSync } = require('node:sqlite')

const minute = 60_000
const day = 1440 * minute
const resolutions = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600]
const presets = { 900: 1, 3600: 10, 86400: 120, 604800: 600, 2592000: 1800 }

function workloadHistoryMetric(key, scope) {
    return (
        /[.](allocated|host)$/.test(key) ||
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
    `)
    const insert = db.prepare('INSERT OR REPLACE INTO samples VALUES (?, ?)')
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
    const series = prepareSeriesReader(db)
    let rolledThrough = (db.prepare('SELECT max(at) AS at FROM minutes').get().at ?? -minute) + minute
    let workloadSlot = Math.floor((db.prepare('SELECT max(at) AS at FROM samples').get().at ?? -10_000) / 10_000)

    return {
        latest: () => JSON.parse(db.prepare('SELECT sample FROM latest WHERE id = 1').get()?.sample ?? 'null'),
        append(sample) {
            const at = Date.parse(sample.at)
            if (!Number.isFinite(at)) return
            const slot = Math.floor(at / 10_000)
            const readings = Object.fromEntries(
                sample.metrics
                    .filter(
                        ({ key, value, scope }) =>
                            Number.isFinite(value) &&
                            (!key.startsWith('workload.') ||
                                (slot > workloadSlot && workloadHistoryMetric(key, scope))),
                    )
                    .map(({ key, value }) => [key, value]),
            )
            workloadSlot = Math.max(workloadSlot, slot)
            insert.run(at, JSON.stringify(readings))
            saveLatest.run(JSON.stringify(sample))
            const current = Math.floor(at / minute) * minute
            if (current <= rolledThrough) return
            rollup.run(rolledThrough, current)
            rolledThrough = current
            trimSamples.run(current - day)
            trimMinutes.run(current - 30 * day)
        },
        series,
        close: () => db.close(),
    }
}

module.exports = { openLocalHistory, openLocalHistoryReader }
