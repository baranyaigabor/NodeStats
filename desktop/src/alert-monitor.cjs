/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { createAlertMonitor } = require('./workspace-panel.cjs')

/** Node id the desktop uses for its own machine in alert transitions. */
const LOCAL_NODE_ID = 'this-machine'
/** Key inside an alert event's `data` where firing evidence is nested (`ALERT_EVIDENCE_DATA_KEY` in shared). */
const EVIDENCE_KEY = 'evidence'
/** Top processes attached to one firing alert (`ALERT_EVIDENCE_MAX_PROCESSES` in shared). */
const MAX_PROCESSES = 3
/** Only process minutes that start within this many milliseconds before a live alert are used. */
const PROCESS_WINDOW_MS = 60_000
/** How far back an offline alert looks for the last known process minute. */
const OFFLINE_LOOKBACK_MS = 30 * 60_000
/** Maximum length of a process name in evidence (`ALERT_EVIDENCE_NAME_MAX_LEN` in shared). */
const NAME_MAX_LENGTH = 120

/**
 * Resource axis per host rule. Mirrors `HOST_RULE_RESOURCES` in the server evidence ranking, so the same
 * alert ranks the same way on the desktop and on the server.
 */
const RESOURCE_BY_RULE = Object.freeze({
    cpu: 'cpu',
    gpu: 'cpu',
    memory: 'memory',
    disk: 'disk',
    upload: 'network',
    download: 'network',
    offline: 'cpu',
})

const METRIC_BY_RESOURCE = Object.freeze({
    cpu: (process) => process.cpuPercent,
    memory: (process) => process.memoryBytes,
    disk: (process) => process.diskBytes,
    network: (process) => process.networkBytes,
})

function finiteNonNegative(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function nonNegativeInt(value) {
    return Math.round(finiteNonNegative(value))
}

/** Projects one stored process-minute row into the privacy-safe evidence shape. */
function candidateFromRow(row) {
    if (!row || typeof row.name !== 'string') return null
    const name = row.name.trim()
    if (!name) return null
    return {
        name: name.slice(0, NAME_MAX_LENGTH),
        cpuPercent: Math.round(Math.max(finiteNonNegative(row.cpuPeak), finiteNonNegative(row.cpuAvg)) * 100) / 100,
        memoryBytes: nonNegativeInt(row.memoryPeak),
        diskBytes: nonNegativeInt(row.diskBytes),
        networkBytes: nonNegativeInt(row.networkBytes),
        instances: Math.max(1, nonNegativeInt(row.maxProcesses)),
    }
}

/** Combines the rows of several minute buckets: peaks keep the largest value, byte counts add up. */
function mergeCandidates(buckets) {
    const byName = new Map()
    for (const bucket of buckets) {
        for (const row of Array.isArray(bucket.rows) ? bucket.rows : []) {
            const candidate = candidateFromRow(row)
            if (!candidate) continue
            const previous = byName.get(candidate.name)
            byName.set(
                candidate.name,
                previous
                    ? {
                          name: candidate.name,
                          cpuPercent: Math.max(previous.cpuPercent, candidate.cpuPercent),
                          memoryBytes: Math.max(previous.memoryBytes, candidate.memoryBytes),
                          diskBytes: previous.diskBytes + candidate.diskBytes,
                          networkBytes: previous.networkBytes + candidate.networkBytes,
                          instances: Math.max(previous.instances, candidate.instances),
                      }
                    : candidate,
            )
        }
    }
    return [...byName.values()]
}

/** Keeps the processes that used the resource, sorted like the server, and caps them at three. */
function rankTopProcesses(candidates, resource) {
    const metric = METRIC_BY_RESOURCE[resource]
    return candidates
        .filter((process) => metric(process) > 0)
        .sort(
            (a, b) =>
                metric(b) - metric(a) ||
                b.cpuPercent - a.cpuPercent ||
                b.memoryBytes - a.memoryBytes ||
                b.diskBytes - a.diskBytes ||
                b.networkBytes - a.networkBytes ||
                (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
        )
        .slice(0, MAX_PROCESSES)
        .map(({ name, cpuPercent, memoryBytes, diskBytes, networkBytes, instances }) => ({
            name,
            cpuPercent,
            memoryBytes,
            diskBytes,
            networkBytes,
            instances,
        }))
}

/**
 * Chooses the process minutes for one alert. A live alert uses the minutes that start within the 60 seconds before
 * it. An offline alert uses the latest minute within 30 minutes and reports how old that minute is.
 */
function readEvidenceBuckets(store, rule, at) {
    if (rule === 'offline') {
        const from = at - OFFLINE_LOOKBACK_MS
        const buckets = store
            .processBuckets(from, at)
            .filter((bucket) => bucket.bucketStartMs >= from && bucket.bucketStartMs <= at)
        if (!buckets.length) return null
        const latest = Math.max(...buckets.map((bucket) => bucket.bucketStartMs))
        return {
            buckets: buckets.filter((bucket) => bucket.bucketStartMs === latest),
            staleAgeSeconds: Math.max(0, Math.floor((at - latest) / 1000)),
        }
    }
    const from = at - PROCESS_WINDOW_MS
    return {
        buckets: store
            .processBuckets(from, at)
            .filter((bucket) => bucket.bucketStartMs >= from && bucket.bucketStartMs <= at),
    }
}

/** Builds the `AlertEvidence` for one firing transition, or `null` when there is nothing to show. */
function evidenceFor(transition, store, now) {
    if (!Object.prototype.hasOwnProperty.call(RESOURCE_BY_RULE, transition.rule)) return null
    const resource = RESOURCE_BY_RULE[transition.rule]
    if (!Number.isFinite(transition.at)) return null
    const found = readEvidenceBuckets(store, transition.rule, transition.at)
    if (!found) return null
    const topProcesses = rankTopProcesses(mergeCandidates(found.buckets), resource)
    if (!topProcesses.length) return null
    return {
        kind: 'evidence',
        collectedAt: new Date(now).toISOString(),
        resource,
        ...(found.staleAgeSeconds !== undefined ? { staleAgeSeconds: found.staleAgeSeconds } : {}),
        topProcesses,
        recentChanges: [],
    }
}

/**
 * Adds the top processes of the local machine to each firing host alert, under `data.evidence`.
 *
 * Fails open: a missing store, an error or empty history returns the transition unchanged, so the alert is never
 * delayed or dropped. Existing keys in `data` are kept, and transitions of other nodes are never touched.
 *
 * @param {object[]} transitions Alert transitions from the local evaluator.
 * @param {{ store?: { processBuckets: (fromMs: number, toMs: number) => object[] } | null, now?: number, localId?: string }} [options]
 *   `store` reads the local `process_minutes` buckets. `now` is the collection time.
 * @returns {object[]} The same transitions, with evidence attached where it was found.
 */
function attachLocalAlertEvidence(transitions, { store, now = Date.now(), localId = LOCAL_NODE_ID } = {}) {
    if (!Array.isArray(transitions)) return transitions
    return transitions.map((transition) => {
        try {
            if (
                !transition ||
                typeof transition !== 'object' ||
                transition.status !== 'firing' ||
                transition.id !== localId ||
                !store ||
                typeof store.processBuckets !== 'function'
            )
                return transition
            const data =
                transition.data && typeof transition.data === 'object' && !Array.isArray(transition.data)
                    ? transition.data
                    : {}
            if (Object.prototype.hasOwnProperty.call(data, EVIDENCE_KEY)) return transition
            const evidence = evidenceFor(transition, store, now)
            if (!evidence) return transition
            return { ...transition, data: { ...data, [EVIDENCE_KEY]: evidence } }
        } catch {
            return transition
        }
    })
}

module.exports = { createAlertMonitor, attachLocalAlertEvidence }
