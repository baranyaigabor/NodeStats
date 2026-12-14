/**
 * View model of the uptime and certificate checks: the judged state of a check, how stale it is, the certificate
 * expiry in days, whether an alert rule already covers it, and the series of a check history. The agent judges the
 * state of a probe, this module never recounts failures. Everything here is pure, so the table only draws what
 * these functions compute.
 * @module
 */
import {
    UPTIME_STALE_INTERVALS,
    UPTIME_STALE_MAX_SECONDS,
    UPTIME_STALE_MIN_SECONDS,
    UPTIME_TLS_DEFAULT_DAYS,
    type UptimeCheck,
    type UptimeEventKind,
    type UptimeResult,
    type UptimeRule,
} from '@fullstack-starter/shared'
import { timestampMs, wholeDaysBetween } from '../insights/insight-format'
import type { AgentCheck } from './uptime-section'

const MS_PER_SECOND = 1000
const PERCENT = 100

/** Days left at or below which a certificate is shown as urgent. */
export const CERTIFICATE_URGENT_DAYS = 7

/** What a check is shown as. A check without a fresh result is `stale` and never `up`. */
export type CheckHealth = 'up' | 'down' | 'unknown' | 'stale'

/** Weight of a state. */
export type HealthTone = 'ok' | 'warn' | 'danger' | 'muted'

/** The certificate of a check, judged against the current time. */
export interface CertificateView {
    readonly notAfter?: string
    /** Whole days until expiry, negative when it expired. Absent when the expiry is unknown. */
    readonly daysLeft?: number
    readonly error?: string
    readonly tone: HealthTone
    readonly label: string
}

/** One check, merged from the live report of the agent and the record the server keeps. */
export interface UptimeRow {
    readonly name: string
    /** Identity at the server, absent until the server stored the check. */
    readonly serverId?: string
    readonly kind?: string
    readonly target?: string
    readonly health: CheckHealth
    /** The state the agent judged, kept when the row shows `stale`. */
    readonly reportedState: string
    readonly checkedAt?: string
    readonly since?: string
    readonly latencyMs?: number
    readonly httpStatus?: number
    readonly error?: string
    readonly consecutiveFailures?: number
    readonly intervalSeconds?: number
    readonly timeoutSeconds?: number
    readonly failureThreshold?: number
    readonly certificate?: CertificateView
    /** Whether the check can have a certificate, so a rule for it makes sense. */
    readonly hasCertificate: boolean
}

/** Counters of the checks of a node. */
export interface UptimeSummaryView {
    readonly total: number
    readonly up: number
    readonly down: number
    readonly unknown: number
    readonly stale: number
    readonly certificateWarnings: number
}

const HEALTH_RANK: Record<CheckHealth, number> = { down: 0, stale: 1, unknown: 2, up: 3 }

/** Wording of every health. */
export const HEALTH_VIEWS: Readonly<Record<CheckHealth, { label: string; tone: HealthTone; detail: string }>> = {
    up: { label: 'Up', tone: 'ok', detail: 'The last probe succeeded.' },
    down: { label: 'Down', tone: 'danger', detail: 'The probe failed as often as the failure threshold requires.' },
    unknown: {
        label: 'Unknown',
        tone: 'muted',
        detail: 'No probe has succeeded yet and the failure threshold is not reached.',
    },
    stale: {
        label: 'Stale',
        tone: 'warn',
        detail: 'No result arrived for three intervals, so the state is not known. A stale check is never shown as up.',
    },
}

/**
 * Seconds without a result after which a check counts as stale: three intervals, at least five minutes and at
 * most one day, the same rule the server applies.
 * @param intervalSeconds Interval of the check, when the agent reported it.
 */
export function staleAfterSeconds(intervalSeconds: number | undefined): number {
    const base = (intervalSeconds ?? 0) * UPTIME_STALE_INTERVALS
    return Math.min(UPTIME_STALE_MAX_SECONDS, Math.max(UPTIME_STALE_MIN_SECONDS, base))
}

/**
 * Whether the result of a check is too old to trust.
 * @param checkedAt Time of the last result.
 * @param intervalSeconds Interval of the check.
 * @param nowMs Current time in epoch milliseconds.
 */
export function isStaleResult(
    checkedAt: string | undefined,
    intervalSeconds: number | undefined,
    nowMs: number,
): boolean {
    const at = timestampMs(checkedAt)
    if (at === undefined) return false
    return nowMs - at > staleAfterSeconds(intervalSeconds) * MS_PER_SECOND
}

function certificateLabel(daysLeft: number): string {
    if (daysLeft < 0) return `Expired ${-daysLeft} d ago`
    if (daysLeft === 0) return 'Expires today'
    return `${daysLeft} d left`
}

function certificateTone(daysLeft: number, warnDays: number): HealthTone {
    if (daysLeft <= CERTIFICATE_URGENT_DAYS) return 'danger'
    return daysLeft <= warnDays ? 'warn' : 'ok'
}

/**
 * Judges the certificate of a check. The days are counted from the expiry and the current time, so they stay right
 * between two probes. A certificate that fails validation is a problem whatever its expiry says.
 * @param tls Certificate facts the agent reported.
 * @param nowMs Current time in epoch milliseconds.
 * @param warnDays Days left at or below which the certificate is a warning.
 */
export function judgeCertificate(
    tls: AgentCheck['tls'],
    nowMs: number,
    warnDays: number = UPTIME_TLS_DEFAULT_DAYS,
): CertificateView | undefined {
    if (tls === undefined) return undefined
    const expiry = timestampMs(tls.notAfter)
    const daysLeft = expiry === undefined ? tls.daysRemaining : wholeDaysBetween(nowMs, expiry)
    if (daysLeft === undefined) {
        const label = tls.error ? 'Invalid' : 'Expiry unknown'
        return { error: tls.error, tone: tls.error ? 'danger' : 'muted', label }
    }
    const expiryProblem = certificateTone(daysLeft, warnDays)
    return {
        notAfter: tls.notAfter,
        daysLeft,
        error: tls.error,
        tone: tls.error ? 'danger' : expiryProblem,
        label: tls.error ? `Invalid, ${certificateLabel(daysLeft)}` : certificateLabel(daysLeft),
    }
}

function isHttps(target: string | undefined): boolean {
    return target?.toLowerCase().startsWith('https://') === true
}

function healthOf(check: AgentCheck, nowMs: number): CheckHealth {
    if (isStaleResult(check.checkedAt, check.intervalSeconds, nowMs)) return 'stale'
    return check.state
}

function mergeRow(check: AgentCheck, stored: UptimeCheck | undefined, nowMs: number): UptimeRow {
    const certificate = judgeCertificate(check.tls, nowMs)
    return {
        name: check.name,
        serverId: stored?.id,
        kind: check.kind,
        target: check.target ?? stored?.target ?? undefined,
        health: healthOf(check, nowMs),
        reportedState: check.state,
        checkedAt: check.checkedAt ?? stored?.checkedAt,
        since: stored?.stateSince ?? check.changedAt,
        latencyMs: check.latencyMs,
        httpStatus: check.httpStatus,
        error: check.error,
        consecutiveFailures: check.consecutiveFailures,
        intervalSeconds: check.intervalSeconds,
        timeoutSeconds: check.timeoutSeconds,
        failureThreshold: check.failureThreshold,
        certificate,
        hasCertificate: certificate !== undefined || isHttps(check.target ?? stored?.target ?? undefined),
    }
}

/**
 * Merges the live checks of the agent with the record of the server and orders them: down first, then stale,
 * unknown and up, and by name inside each group.
 * @param checks Checks the agent reports.
 * @param stored Checks the server keeps, matched by name.
 * @param nowMs Current time in epoch milliseconds.
 */
export function buildRows(
    checks: readonly AgentCheck[],
    stored: readonly UptimeCheck[] | undefined,
    nowMs: number,
): UptimeRow[] {
    const byName = new Map((stored ?? []).map((check) => [check.name, check]))
    return checks
        .map((check) => mergeRow(check, byName.get(check.name), nowMs))
        .sort(
            (left, right) =>
                HEALTH_RANK[left.health] - HEALTH_RANK[right.health] || left.name.localeCompare(right.name),
        )
}

/**
 * Counts the checks of a node.
 * @param rows Rows of the node.
 */
export function summarizeRows(rows: readonly UptimeRow[]): UptimeSummaryView {
    const countOf = (health: CheckHealth) => rows.filter((row) => row.health === health).length
    return {
        total: rows.length,
        up: countOf('up'),
        down: countOf('down'),
        unknown: countOf('unknown'),
        stale: countOf('stale'),
        certificateWarnings: rows.filter((row) => row.certificate !== undefined && row.certificate.tone !== 'ok')
            .length,
    }
}

/**
 * Whether an enabled certificate rule already covers a check at the default warning time or earlier. A rule
 * without a node covers every node, and a rule without a check name covers every check.
 * @param rules Rules of the account.
 * @param nodeId Node of the check.
 * @param checkName Name of the check.
 */
export function coveringCertificateRule(
    rules: readonly UptimeRule[],
    nodeId: string,
    checkName: string,
): UptimeRule | undefined {
    return rules.find(
        (rule) =>
            rule.kind === 'tls-expiry' &&
            rule.enabled &&
            (rule.daysBefore ?? 0) >= UPTIME_TLS_DEFAULT_DAYS &&
            (rule.nodeId === null || rule.nodeId === nodeId) &&
            (rule.checkName === null || rule.checkName === checkName),
    )
}

/** One point of a check history. */
export interface HistoryPoint {
    readonly atMs: number
    readonly state: UptimeResult['state']
    /** Latency of the probe. Absent for a failed probe, because a missing value is not zero. */
    readonly latencyMs?: number
}

/**
 * Orders stored results oldest first and keeps the latency only where the probe measured one.
 * @param results Results the server returned, newest first.
 */
export function toHistoryPoints(results: readonly UptimeResult[]): HistoryPoint[] {
    return results
        .flatMap((result) => {
            const atMs = timestampMs(result.at)
            return atMs === undefined ? [] : [{ atMs, state: result.state, latencyMs: result.latencyMs ?? undefined }]
        })
        .sort((left, right) => left.atMs - right.atMs)
}

/** Share of the probes of a history that succeeded, or `undefined` when there is none. */
export function availabilityPercent(points: readonly HistoryPoint[]): number | undefined {
    const judged = points.filter((point) => point.state !== 'unknown')
    if (judged.length === 0) return undefined
    return (judged.filter((point) => point.state === 'up').length / judged.length) * PERCENT
}

/** Whether a certificate alert rule exists for a check, as far as the rules could be read. */
export type RuleCoverage =
    | { readonly state: 'checking' }
    | { readonly state: 'unavailable'; readonly message: string }
    | { readonly state: 'covered'; readonly rule: UptimeRule }
    | { readonly state: 'missing' }

/** What is known about the rules of the account. */
export interface RulesReading {
    readonly status: 'loading' | 'ready' | 'error'
    readonly rules?: readonly UptimeRule[]
    readonly error?: string
}

/**
 * Decides what the rule action of a check shows. While the rules are unknown the action does not offer a rule, so
 * a second click can never create a duplicate of one that exists.
 * @param reading What is known about the rules.
 * @param nodeId Node of the check.
 * @param checkName Name of the check.
 */
export function ruleCoverage(reading: RulesReading, nodeId: string, checkName: string): RuleCoverage {
    switch (reading.status) {
        case 'loading':
            return { state: 'checking' }
        case 'error':
            return { state: 'unavailable', message: reading.error ?? 'The rules could not be read.' }
        case 'ready': {
            const rule = coveringCertificateRule(reading.rules ?? [], nodeId, checkName)
            return rule ? { state: 'covered', rule } : { state: 'missing' }
        }
        default: {
            const unreachable: never = reading.status
            return unreachable
        }
    }
}

/** Wording of a recorded state change of a check. */
export const EVENT_VIEWS: Readonly<Record<UptimeEventKind, { label: string; tone: HealthTone }>> = {
    down: { label: 'Went down', tone: 'danger' },
    recovered: { label: 'Recovered', tone: 'ok' },
    tls_error: { label: 'Certificate problem', tone: 'danger' },
    tls_ok: { label: 'Certificate valid again', tone: 'ok' },
    certificate_renewed: { label: 'Certificate renewed', tone: 'ok' },
}
