import {
    ALERT_EVIDENCE_CHANGE_WINDOW_MS,
    ALERT_EVIDENCE_PROCESS_WINDOW_MS,
    ProcessSampleSchema,
    type ProcessHistoryRow,
} from '@fullstack-starter/shared'
import type { Pool } from 'pg'
import {
    processCandidateFromHistoryRow,
    processCandidatesFromSample,
    type EvidenceChangeCandidate,
    type EvidenceProcessCandidate,
} from './evidence-ranking.js'

const MAX_DRIFT_ROWS = 20
const MAX_COMMAND_ROWS = 20
const MAX_CLEANUP_ROWS = 10
const MAX_UPTIME_ROWS = 10

type QueryablePool = Pick<Pool, 'query'>

type ProcessMinuteRow = {
    bucket_start: Date
    sample_count: number
    rows: ProcessHistoryRow[] | null
}

type ProcessSampleSectionRow = {
    payload: unknown
    status: string
    collected_at: Date | null
    received_at: Date
}

type DriftRow = {
    category: string
    subject: string | null
    attribute: string
    change: string
    old_value: string | null
    new_value: string | null
    detected_at: Date
}

type CommandRow = {
    kind: string
    label: string
    state: string
    event_at: Date
}

type CleanupRow = {
    mode: string
    status: string
    event_at: Date
}

type UptimeRow = {
    kind: string
    at: Date
    check_name: string
}

export type ProcessSourceResult = {
    candidates: EvidenceProcessCandidate[]
    staleAgeSeconds?: number
}

const COMMAND_KIND_LABELS: Readonly<Record<string, string>> = {
    processForceQuit: 'Force quit process',
    processAction: 'Process action',
    workloadAction: 'Workload action',
    workloadLogs: 'Read workload logs',
    selfUpdate: 'Agent update',
    runBenchmark: 'Benchmark',
    cancelBenchmark: 'Cancel benchmark',
    cleanup: 'Cleanup',
}

function asDate(value: Date | string | null | undefined): Date | null {
    if (!value) return null
    const date = value instanceof Date ? value : new Date(value)
    return Number.isNaN(date.getTime()) ? null : date
}

function shortDriftSubject(category: string, subject: string | null): string | undefined {
    if (!subject) return undefined
    const trimmed = subject.trim()
    if (!trimmed) return undefined
    if (category === 'docker') {
        const parts = trimmed.split('/')
        return parts[parts.length - 1] || trimmed
    }
    if (category === 'kubernetes') {
        const parts = trimmed.split('/')
        return parts[parts.length - 1] || trimmed
    }
    return trimmed
}

function formatDriftCandidate(row: DriftRow): EvidenceChangeCandidate | null {
    const at = asDate(row.detected_at)
    if (!at) return null
    const subject = shortDriftSubject(row.category, row.subject)
    const isRestart = row.attribute.toLowerCase().includes('restart')
    const kind = isRestart ? 'containerRestart' : 'drift'

    let label: string
    if (row.category === 'docker') {
        label = subject ? `container ${subject}` : 'container'
    } else if (row.category === 'kubernetes') {
        label = subject ? `deployment ${subject}` : 'deployment'
    } else if (row.category === 'engine') {
        label = subject ? `${subject} engine` : 'container engine'
    } else {
        label = subject ? `${row.category} ${subject}` : row.category
    }

    let summary: string
    if (isRestart) {
        summary = row.new_value ? `${label} restarted (${row.new_value})` : `${label} restarted`
    } else if (row.change === 'added') {
        summary = row.new_value ? `${label} added (${row.new_value})` : `${label} added`
    } else if (row.change === 'removed') {
        summary = row.old_value ? `${label} removed (${row.old_value})` : `${label} removed`
    } else if (row.old_value && row.new_value) {
        summary = `${label} ${row.attribute} updated ${row.old_value} → ${row.new_value}`
    } else if (row.new_value) {
        summary = `${label} ${row.attribute} changed to ${row.new_value}`
    } else {
        summary = `${label} ${row.attribute} changed`
    }

    return {
        kind,
        atMs: at.getTime(),
        summary,
        ...(subject ? { subject } : {}),
    }
}

/**
 * Queries TM6's `monitor_process_minute` strictly scoped to `(userId, nodeId)`.
 * Non-offline rules accept only buckets within 60 s before `alertAtMs`; offline rules
 * read the latest bucket up to `alertAtMs` and report its age in seconds.
 */
export async function queryProcessHistoryCandidates(
    pool: QueryablePool,
    userId: string,
    nodeId: string,
    alertAtMs: number,
    isOffline: boolean,
): Promise<ProcessSourceResult | null> {
    const query = isOffline
        ? pool.query<ProcessMinuteRow>(
              `SELECT pm.bucket_start, pm.sample_count, pm.rows
               FROM monitor_process_minute pm
               JOIN monitor_node n ON n.id = pm.node_id
               WHERE n.user_id = $1
                 AND pm.node_id = $2
                 AND pm.bucket_start <= $3
               ORDER BY pm.bucket_start DESC
               LIMIT 1`,
              [userId, nodeId, new Date(alertAtMs)],
          )
        : pool.query<ProcessMinuteRow>(
              `SELECT pm.bucket_start, pm.sample_count, pm.rows
               FROM monitor_process_minute pm
               JOIN monitor_node n ON n.id = pm.node_id
               WHERE n.user_id = $1
                 AND pm.node_id = $2
                 AND pm.bucket_start >= $3
                 AND pm.bucket_start <= $4
               ORDER BY pm.bucket_start DESC
               LIMIT 1`,
              [userId, nodeId, new Date(alertAtMs - ALERT_EVIDENCE_PROCESS_WINDOW_MS), new Date(alertAtMs)],
          )

    const { rows } = await query
    const bucket = rows[0]
    if (!bucket || !Array.isArray(bucket.rows)) return null
    const bucketAt = asDate(bucket.bucket_start)
    if (!bucketAt) return null
    const ageMs = alertAtMs - bucketAt.getTime()
    if (ageMs < 0) return null
    if (!isOffline && ageMs > ALERT_EVIDENCE_PROCESS_WINDOW_MS) return null

    const candidates: EvidenceProcessCandidate[] = []
    for (const rawRow of bucket.rows) {
        const candidate = processCandidateFromHistoryRow(rawRow)
        if (candidate) candidates.push(candidate)
    }
    if (!candidates.length) return null

    return isOffline ? { candidates, staleAgeSeconds: Math.max(0, Math.round(ageMs / 1000)) } : { candidates }
}

/**
 * Fallback process source reading the current `processSample` section from
 * `monitor_node_section`, strictly scoped to `(userId, nodeId)`.
 */
export async function queryProcessSampleCandidates(
    pool: QueryablePool,
    userId: string,
    nodeId: string,
    alertAtMs: number,
    isOffline: boolean,
): Promise<ProcessSourceResult | null> {
    const { rows } = await pool.query<ProcessSampleSectionRow>(
        `SELECT s.payload, s.status, s.collected_at, s.received_at
         FROM monitor_node_section s
         JOIN monitor_node n ON n.id = s.node_id
         WHERE n.user_id = $1
           AND s.user_id = $1
           AND s.node_id = $2
           AND s.name = 'processSample'
           AND s.status = 'ok'
           AND s.payload IS NOT NULL
         LIMIT 1`,
        [userId, nodeId],
    )
    const section = rows[0]
    if (!section || section.status !== 'ok' || !section.payload) return null
    const refDate = asDate(section.collected_at) ?? asDate(section.received_at)
    if (!refDate) return null
    const ageMs = alertAtMs - refDate.getTime()
    if (ageMs < 0) return null
    if (!isOffline && ageMs > ALERT_EVIDENCE_PROCESS_WINDOW_MS) return null

    const parsed = ProcessSampleSchema.safeParse(section.payload)
    if (!parsed.success) return null
    const candidates = processCandidatesFromSample(parsed.data.processes)
    if (!candidates.length) return null

    return isOffline ? { candidates, staleAgeSeconds: Math.max(0, Math.round(ageMs / 1000)) } : { candidates }
}

/**
 * Queries drift events (and container restarts) for `(userId, nodeId)` within
 * the 30 minutes preceding `alertAtMs`.
 */
export async function queryDriftChangeCandidates(
    pool: QueryablePool,
    userId: string,
    nodeId: string,
    alertAtMs: number,
    windowMs: number = ALERT_EVIDENCE_CHANGE_WINDOW_MS,
): Promise<EvidenceChangeCandidate[]> {
    const { rows } = await pool.query<DriftRow>(
        `SELECT d.category, d.subject, d.attribute, d.change, d.old_value, d.new_value, d.detected_at
         FROM monitor_drift_event d
         JOIN monitor_node n ON n.id = d.node_id
         WHERE n.user_id = $1
           AND d.node_id = $2
           AND d.detected_at >= $3
           AND d.detected_at <= $4
         ORDER BY d.detected_at DESC
         LIMIT $5`,
        [userId, nodeId, new Date(alertAtMs - windowMs), new Date(alertAtMs), MAX_DRIFT_ROWS],
    )
    const changes: EvidenceChangeCandidate[] = []
    for (const row of rows) {
        const candidate = formatDriftCandidate(row)
        if (candidate) changes.push(candidate)
    }
    return changes
}

/**
 * Queries NodeStats commands run on `(userId, nodeId)` within the 30 minutes preceding
 * `alertAtMs`. Selects only safe metadata (`kind`, `label`, `state`), never `args` or `result`.
 */
export async function queryCommandChangeCandidates(
    pool: QueryablePool,
    userId: string,
    nodeId: string,
    alertAtMs: number,
    windowMs: number = ALERT_EVIDENCE_CHANGE_WINDOW_MS,
): Promise<EvidenceChangeCandidate[]> {
    const { rows } = await pool.query<CommandRow>(
        `SELECT c.kind, c.label, c.state, COALESCE(c.started_at, c.created_at) AS event_at
         FROM monitor_command c
         JOIN monitor_node n ON n.id = c.node_id
         WHERE c.user_id = $1
           AND n.user_id = $1
           AND c.node_id = $2
           AND COALESCE(c.started_at, c.created_at) >= $3
           AND COALESCE(c.started_at, c.created_at) <= $4
         ORDER BY COALESCE(c.started_at, c.created_at) DESC
         LIMIT $5`,
        [userId, nodeId, new Date(alertAtMs - windowMs), new Date(alertAtMs), MAX_COMMAND_ROWS],
    )
    const changes: EvidenceChangeCandidate[] = []
    for (const row of rows) {
        const at = asDate(row.event_at)
        if (!at) continue
        const kindLabel = COMMAND_KIND_LABELS[row.kind] ?? row.kind
        const label = typeof row.label === 'string' ? row.label.trim() : ''
        changes.push({
            kind: 'command',
            atMs: at.getTime(),
            summary: label ? `${kindLabel}: ${label}` : `${kindLabel} (${row.state})`,
            ...(label ? { subject: label } : {}),
        })
    }
    return changes
}

/**
 * Queries cleanup jobs on `(userId, nodeId)` within the 30 minutes preceding `alertAtMs`.
 */
export async function queryCleanupChangeCandidates(
    pool: QueryablePool,
    userId: string,
    nodeId: string,
    alertAtMs: number,
    windowMs: number = ALERT_EVIDENCE_CHANGE_WINDOW_MS,
): Promise<EvidenceChangeCandidate[]> {
    const { rows } = await pool.query<CleanupRow>(
        `SELECT j.mode, j.status, COALESCE(j.finished_at, j.started_at, j.created_at) AS event_at
         FROM monitor_cleanup_job j
         JOIN monitor_node n ON n.id = j.node_id
         WHERE j.user_id = $1
           AND n.user_id = $1
           AND j.node_id = $2
           AND COALESCE(j.finished_at, j.started_at, j.created_at) >= $3
           AND COALESCE(j.finished_at, j.started_at, j.created_at) <= $4
         ORDER BY COALESCE(j.finished_at, j.started_at, j.created_at) DESC
         LIMIT $5`,
        [userId, nodeId, new Date(alertAtMs - windowMs), new Date(alertAtMs), MAX_CLEANUP_ROWS],
    )
    const changes: EvidenceChangeCandidate[] = []
    for (const row of rows) {
        const at = asDate(row.event_at)
        if (!at) continue
        const modeLabel = row.mode === 'dryRun' ? 'Cleanup dry run' : 'Cleanup run'
        changes.push({
            kind: 'cleanup',
            atMs: at.getTime(),
            summary: `${modeLabel} (${row.status})`,
            subject: 'cleanup',
        })
    }
    return changes
}

/**
 * Queries uptime failure events (`down`, `tls_error`) on `(userId, nodeId)` within
 * the 30 minutes preceding `alertAtMs`.
 */
export async function queryUptimeFailureCandidates(
    pool: QueryablePool,
    userId: string,
    nodeId: string,
    alertAtMs: number,
    windowMs: number = ALERT_EVIDENCE_CHANGE_WINDOW_MS,
): Promise<EvidenceChangeCandidate[]> {
    const { rows } = await pool.query<UptimeRow>(
        `SELECT e.kind, e.at, c.name AS check_name
         FROM monitor_uptime_event e
         JOIN monitor_node n ON n.id = e.node_id
         JOIN monitor_uptime_check c ON c.id = e.check_id AND c.node_id = e.node_id
         WHERE n.user_id = $1
           AND e.node_id = $2
           AND e.kind IN ('down', 'tls_error')
           AND e.at >= $3
           AND e.at <= $4
         ORDER BY e.at DESC
         LIMIT $5`,
        [userId, nodeId, new Date(alertAtMs - windowMs), new Date(alertAtMs), MAX_UPTIME_ROWS],
    )
    const changes: EvidenceChangeCandidate[] = []
    for (const row of rows) {
        const at = asDate(row.at)
        if (!at) continue
        const checkName = typeof row.check_name === 'string' ? row.check_name.trim() : ''
        const reason = row.kind === 'tls_error' ? 'TLS error' : 'down'
        changes.push({
            kind: 'uptimeFailure',
            atMs: at.getTime(),
            summary: checkName ? `Uptime check ${checkName} ${reason}` : `Uptime check ${reason}`,
            ...(checkName ? { subject: checkName } : {}),
        })
    }
    return changes
}
