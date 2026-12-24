import {
    ALERT_EVIDENCE_CHANGE_WINDOW_MS,
    ALERT_EVIDENCE_MAX_CHANGES,
    ALERT_EVIDENCE_MAX_PROCESSES,
    ALERT_EVIDENCE_NAME_MAX_LEN,
    ALERT_EVIDENCE_SUBJECT_MAX_LEN,
    ALERT_EVIDENCE_SUMMARY_MAX_LEN,
    processGroupName,
    type AlertEvidenceChange,
    type AlertEvidenceChangeKind,
    type AlertEvidenceProcess,
    type AlertEvidenceResource,
    type MonitorTaskProcess,
    type ProcessHistoryRow,
} from '@fullstack-starter/shared'

export const PROCESS_ALERT_RULE_PREFIX = 'process:'

/** Process-match boost added to normalized recency score `[0, 1]`. */
const PROCESS_MATCH_BOOST = 0.6

const HOST_RULE_RESOURCES: Readonly<Record<string, AlertEvidenceResource>> = {
    cpu: 'cpu',
    gpu: 'cpu',
    memory: 'memory',
    disk: 'disk',
    upload: 'network',
    download: 'network',
    offline: 'cpu',
}

/** Resolved evidence collection plan for one alert rule. */
export type EvidenceRulePlan = {
    resource: AlertEvidenceResource
    isOffline: boolean
    watchedProcessName?: string
}

/** Raw process candidate before privacy projection, sorting, and capping. */
export type EvidenceProcessCandidate = {
    name: string
    cpuPercent: number
    memoryBytes: number
    diskBytes: number
    networkBytes: number
    instances?: number
}

/** Raw change candidate before window filtering, ranking, and capping. */
export type EvidenceChangeCandidate = {
    kind: AlertEvidenceChangeKind
    atMs: number
    summary: string
    subject?: string
}

function finiteNonNegative(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function nonNegativeInt(value: unknown): number {
    return Math.round(finiteNonNegative(value))
}

function round2(value: number): number {
    return Math.round(value * 100) / 100
}

function truncate(text: string, maxLen: number): string {
    return text.length > maxLen ? text.slice(0, maxLen) : text
}

function readWatchedProcessName(
    ruleName: string | null | undefined,
    data: Record<string, unknown> | undefined,
): string | undefined {
    const candidates: unknown[] = [
        data?.processName,
        data?.name,
        data?.process && typeof data.process === 'object' && !Array.isArray(data.process)
            ? (data.process as Record<string, unknown>).name
            : undefined,
        ruleName,
    ]
    for (const candidate of candidates) {
        if (typeof candidate === 'string') {
            const trimmed = candidate.trim()
            if (trimmed) return truncate(trimmed, ALERT_EVIDENCE_NAME_MAX_LEN)
        }
    }
    return undefined
}

function readProcessRuleResource(data: Record<string, unknown> | undefined): AlertEvidenceResource {
    if (!data) return 'cpu'
    for (const key of ['resource', 'metric', 'condition', 'ruleKind']) {
        const value = data[key]
        if (typeof value === 'string') {
            const lower = value.toLowerCase()
            if (lower.includes('memory')) return 'memory'
            if (lower.includes('disk')) return 'disk'
            if (lower.includes('network') || lower.includes('upload') || lower.includes('download')) return 'network'
            if (lower.includes('cpu')) return 'cpu'
        }
    }
    return 'cpu'
}

/**
 * Determines whether a rule collects firing evidence and how to rank top processes.
 * Returns `null` for non-host, non-process rules (e.g. `prometheus:*`, `memory_growth:*`, `uptime:*`, `auth:*`).
 */
export function resolveEvidenceRule(
    rule: string,
    hint?: { ruleName?: string | null; observationData?: Record<string, unknown> },
): EvidenceRulePlan | null {
    const hostResource = HOST_RULE_RESOURCES[rule]
    if (hostResource) {
        return { resource: hostResource, isOffline: rule === 'offline' }
    }
    if (rule.startsWith(PROCESS_ALERT_RULE_PREFIX)) {
        const watchedProcessName = readWatchedProcessName(hint?.ruleName, hint?.observationData)
        return {
            resource: readProcessRuleResource(hint?.observationData),
            isOffline: false,
            ...(watchedProcessName ? { watchedProcessName } : {}),
        }
    }
    return null
}

/** Projects a TM6 `ProcessHistoryRow` into a privacy-safe evidence candidate. */
export function processCandidateFromHistoryRow(row: Partial<ProcessHistoryRow>): EvidenceProcessCandidate | null {
    if (!row || typeof row.name !== 'string') return null
    const name = row.name.trim()
    if (!name) return null
    const cpuPeak = finiteNonNegative(row.cpuPeak)
    const cpuAvg = finiteNonNegative(row.cpuAvg)
    const instances = nonNegativeInt(row.maxProcesses)
    return {
        name: truncate(name, ALERT_EVIDENCE_NAME_MAX_LEN),
        cpuPercent: round2(Math.max(cpuPeak, cpuAvg)),
        memoryBytes: nonNegativeInt(row.memoryPeak),
        diskBytes: nonNegativeInt(row.diskBytes),
        networkBytes: nonNegativeInt(row.networkBytes),
        ...(instances >= 1 ? { instances } : {}),
    }
}

/**
 * Groups live `processSample` rows by `appName || name` and drops all sensitive fields
 * (`exe`, `command`, `pid`, `user`, `parentPid`, `virtualMemory`).
 */
export function processCandidatesFromSample(
    processes: readonly Partial<MonitorTaskProcess>[],
): EvidenceProcessCandidate[] {
    const grouped = new Map<string, EvidenceProcessCandidate & { instances: number }>()
    for (const proc of processes) {
        if (!proc || typeof proc !== 'object') continue
        const name = processGroupName(proc)
        if (!name) continue
        const cpu = finiteNonNegative(proc.cpu)
        const memory = finiteNonNegative(proc.memory)
        const disk = finiteNonNegative(proc.diskRead) + finiteNonNegative(proc.diskWritten)
        const network = finiteNonNegative(proc.networkReceivedPerSec) + finiteNonNegative(proc.networkSentPerSec)
        const existing = grouped.get(name)
        if (existing) {
            existing.cpuPercent = round2(existing.cpuPercent + cpu)
            existing.memoryBytes = nonNegativeInt(existing.memoryBytes + memory)
            existing.diskBytes = nonNegativeInt(existing.diskBytes + disk)
            existing.networkBytes = nonNegativeInt(existing.networkBytes + network)
            existing.instances += 1
        } else {
            grouped.set(name, {
                name: truncate(name, ALERT_EVIDENCE_NAME_MAX_LEN),
                cpuPercent: round2(cpu),
                memoryBytes: nonNegativeInt(memory),
                diskBytes: nonNegativeInt(disk),
                networkBytes: nonNegativeInt(network),
                instances: 1,
            })
        }
    }
    return [...grouped.values()]
}

function resourceMetric(process: AlertEvidenceProcess, resource: AlertEvidenceResource): number {
    switch (resource) {
        case 'cpu':
            return process.cpuPercent
        case 'memory':
            return process.memoryBytes
        case 'disk':
            return process.diskBytes
        case 'network':
            return process.networkBytes
        default: {
            const unreachable: never = resource
            return unreachable
        }
    }
}

/**
 * Sorts and caps process candidates for the target resource axis, projecting each row
 * strictly to the privacy-safe `AlertEvidenceProcess` shape.
 */
export function selectTopProcesses(
    candidates: readonly EvidenceProcessCandidate[],
    resource: AlertEvidenceResource,
    limit: number = ALERT_EVIDENCE_MAX_PROCESSES,
): AlertEvidenceProcess[] {
    const clean: AlertEvidenceProcess[] = []
    for (const candidate of candidates) {
        if (!candidate || typeof candidate.name !== 'string') continue
        const name = candidate.name.trim()
        if (!name) continue
        const instances = candidate.instances === undefined ? undefined : nonNegativeInt(candidate.instances)
        clean.push({
            name: truncate(name, ALERT_EVIDENCE_NAME_MAX_LEN),
            cpuPercent: round2(finiteNonNegative(candidate.cpuPercent)),
            memoryBytes: nonNegativeInt(candidate.memoryBytes),
            diskBytes: nonNegativeInt(candidate.diskBytes),
            networkBytes: nonNegativeInt(candidate.networkBytes),
            ...(instances !== undefined && instances >= 1 ? { instances } : {}),
        })
    }

    clean.sort((a, b) => {
        const primary = resourceMetric(b, resource) - resourceMetric(a, resource)
        if (primary !== 0) return primary
        if (b.cpuPercent !== a.cpuPercent) return b.cpuPercent - a.cpuPercent
        if (b.memoryBytes !== a.memoryBytes) return b.memoryBytes - a.memoryBytes
        if (b.diskBytes !== a.diskBytes) return b.diskBytes - a.diskBytes
        if (b.networkBytes !== a.networkBytes) return b.networkBytes - a.networkBytes
        return a.name.localeCompare(b.name)
    })

    return clean.slice(0, Math.max(0, limit))
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Checks whether `text` references any of `processNames` on a non-alphanumeric boundary
 * (case-insensitive), avoiding false hits such as `"api"` inside `"capital"`.
 */
export function matchesProcessName(text: string | null | undefined, processNames: readonly string[]): boolean {
    if (!text) return false
    const lowerText = text.toLowerCase()
    for (const rawName of processNames) {
        const name = rawName.trim().toLowerCase()
        if (!name) continue
        if (lowerText === name) return true
        const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(name)}(?:$|[^a-z0-9])`)
        if (pattern.test(lowerText)) return true
    }
    return false
}

/**
 * Filters changes to `[alertAtMs - windowMs, alertAtMs]`, scores by closeness in time plus
 * a boost when `subject` or `summary` matches a top or watched process, and caps at `limit`.
 */
export function rankRecentChanges(
    candidates: readonly EvidenceChangeCandidate[],
    options: {
        alertAtMs: number
        topProcessNames: readonly string[]
        watchedProcessName?: string
        windowMs?: number
        limit?: number
    },
): AlertEvidenceChange[] {
    const windowMs = options.windowMs ?? ALERT_EVIDENCE_CHANGE_WINDOW_MS
    const limit = Math.max(0, options.limit ?? ALERT_EVIDENCE_MAX_CHANGES)
    const minAtMs = options.alertAtMs - windowMs
    const matchNames = [
        ...options.topProcessNames,
        ...(options.watchedProcessName ? [options.watchedProcessName] : []),
    ].filter((name) => name.trim().length > 0)

    const scored: { score: number; atMs: number; change: AlertEvidenceChange }[] = []
    for (const candidate of candidates) {
        if (!Number.isFinite(candidate.atMs)) continue
        if (candidate.atMs < minAtMs || candidate.atMs > options.alertAtMs) continue
        const rawSummary = typeof candidate.summary === 'string' ? candidate.summary.trim() : ''
        if (!rawSummary) continue
        const rawSubject = typeof candidate.subject === 'string' ? candidate.subject.trim() : ''
        const subject = rawSubject ? truncate(rawSubject, ALERT_EVIDENCE_SUBJECT_MAX_LEN) : undefined
        const summary = truncate(rawSummary, ALERT_EVIDENCE_SUMMARY_MAX_LEN)
        const ageMs = options.alertAtMs - candidate.atMs
        const recency = windowMs > 0 ? 1 - ageMs / windowMs : 1
        const matched =
            matchNames.length > 0 &&
            (matchesProcessName(subject, matchNames) || matchesProcessName(summary, matchNames))
        scored.push({
            score: recency + (matched ? PROCESS_MATCH_BOOST : 0),
            atMs: candidate.atMs,
            change: {
                kind: candidate.kind,
                at: new Date(candidate.atMs).toISOString(),
                summary,
                ...(subject ? { subject } : {}),
            },
        })
    }

    scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score
        if (b.atMs !== a.atMs) return b.atMs - a.atMs
        const kindOrder = a.change.kind.localeCompare(b.change.kind)
        if (kindOrder !== 0) return kindOrder
        return a.change.summary.localeCompare(b.change.summary)
    })

    return scored.slice(0, limit).map((entry) => entry.change)
}
