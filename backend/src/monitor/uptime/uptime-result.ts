import {
    UPTIME_STALE_INTERVALS,
    UPTIME_STALE_MAX_SECONDS,
    UPTIME_STALE_MIN_SECONDS,
    type UptimeCheckKind,
    type UptimeCheckResult,
    type UptimeEventKind,
} from '@fullstack-starter/shared'
import { canonicalText } from '../drift/drift-facts.js'

/** One result of a check ready to be stored. */
export type NormalizedResult = {
    name: string
    kind: UptimeCheckKind | null
    target: string | null
    up: boolean
    sourceAt: Date
    checkedAt: Date
    latencyMs: number | null
    httpStatus: number | null
    failure: string | null
    tlsError: string | null
    certNotAfter: Date | null
    consecutiveFailures: number
    staleAfterSeconds: number
}

/** The timing the section itself reports: its delivery interval and the time it was collected. */
export type SectionTiming = { intervalMs?: number; collectedAt?: string }

/** What the server remembers of a check before a new result. */
export type StoredCheckState = {
    up: boolean
    sourceAt: Date
    tlsError: string | null
    certNotAfter: Date | null
}

/** A state transition that is recorded as an event. */
export type UptimeEventDraft = { kind: UptimeEventKind; at: Date; detail: string | null }

const MS_PER_SECOND = 1000
const MS_PER_DAY = 86_400_000
const MAX_CLOCK_LAG_MS = 7 * MS_PER_DAY
const TLS_ERROR_LIMIT = 256
const FAILURE_LIMIT = 256
const DETAIL_LIMIT = 300
const NAME_LIMIT = 64
const TARGET_LIMIT = 256
const RENEWAL_MIN_GAIN_MS = MS_PER_DAY

function withoutSecrets(target: string): string | null {
    try {
        const url = new URL(target)
        return url.host === '' ? null : `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`
    } catch {
        return null
    }
}

/**
 * Removes everything from a target that could be a secret: credentials, the query and the fragment of an address. A
 * target without an authority (`host:port`) is cleaned and kept as it is.
 * @param target Target as the agent reported it.
 */
export function safeTarget(target: string): string {
    return canonicalText(withoutSecrets(target) ?? target, TARGET_LIMIT)
}

/**
 * Number of seconds after which the result of a check counts as stale: three check intervals, but never less than five
 * minutes and never more than a day. The cadence of the section is used when the check names no interval.
 * @param intervalSeconds Interval of the check.
 * @param sectionIntervalMs Delivery interval of the section.
 */
export function staleAfterSeconds(intervalSeconds: number | undefined, sectionIntervalMs: number | undefined): number {
    const cadence = intervalSeconds ?? (sectionIntervalMs === undefined ? 0 : sectionIntervalMs / MS_PER_SECOND)
    return Math.min(
        UPTIME_STALE_MAX_SECONDS,
        Math.max(UPTIME_STALE_MIN_SECONDS, Math.ceil(cadence * UPTIME_STALE_INTERVALS)),
    )
}

function effectiveTime(reported: Date, receivedAt: Date): Date {
    const earliest = receivedAt.getTime() - MAX_CLOCK_LAG_MS
    return new Date(Math.min(Math.max(reported.getTime(), earliest), receivedAt.getTime()))
}

function optionalText(value: string | undefined, limit: number): string | null {
    const text = value === undefined ? '' : canonicalText(value, limit)
    return text === '' ? null : text
}

/**
 * Cleans the result of one check. The agent time is kept to recognize a repeated result, the time that is shown never
 * lies in the future and never lags more than a week behind the receive time. A check whose state is `unknown` has not
 * been judged yet and a result without any time cannot be ordered, so both yield `null` and change nothing.
 * @param result Validated result.
 * @param receivedAt Server receive time.
 * @param timing Delivery interval and collection time of the section.
 */
export function normalizeResult(
    result: UptimeCheckResult,
    receivedAt: Date,
    timing: SectionTiming,
): NormalizedResult | null {
    const reportedAt = result.checkedAt ?? timing.collectedAt
    if (result.state === 'unknown' || reportedAt === undefined) return null
    const up = result.state === 'up'
    const sourceAt = new Date(reportedAt)
    return {
        name: canonicalText(result.name, NAME_LIMIT),
        kind: result.kind ?? null,
        target: result.target === undefined ? null : safeTarget(result.target),
        up,
        sourceAt,
        checkedAt: effectiveTime(sourceAt, receivedAt),
        latencyMs: result.latencyMs ?? null,
        httpStatus: result.httpStatus ?? null,
        failure: optionalText(result.error, FAILURE_LIMIT),
        tlsError: optionalText(result.tls?.error, TLS_ERROR_LIMIT),
        certNotAfter: result.tls?.notAfter === undefined ? null : new Date(result.tls.notAfter),
        consecutiveFailures: result.consecutiveFailures ?? (up ? 0 : 1),
        staleAfterSeconds: staleAfterSeconds(result.intervalSeconds, timing.intervalMs),
    }
}

/**
 * Whole days until a certificate expires. A negative value means that it expired that many days ago.
 * @param notAfter Expiry instant, or null when no certificate is known.
 * @param now Current time.
 */
export function certificateDaysLeft(notAfter: Date | null, now: Date): number | null {
    return notAfter === null ? null : Math.floor((notAfter.getTime() - now.getTime()) / MS_PER_DAY)
}

/**
 * Tells whether the result of a check is too old to be trusted.
 * @param checkedAt Time of the latest result.
 * @param staleAfter Seconds after which the result counts as stale.
 * @param now Current time.
 */
export function resultIsStale(checkedAt: Date, staleAfter: number, now: Date): boolean {
    return now.getTime() - checkedAt.getTime() > staleAfter * MS_PER_SECOND
}

function downDetail(result: NormalizedResult): string | null {
    if (result.httpStatus !== null) return `HTTP ${result.httpStatus}`
    return result.failure ?? result.tlsError
}

/**
 * Derives the state transitions that a new result causes. A first result only reports a problem: a first `up` result is
 * the baseline. A certificate counts as renewed when its expiry moved at least a day later.
 * @param previous Stored state, or null for a check that was not seen before.
 * @param result Cleaned new result.
 */
export function deriveTransitions(previous: StoredCheckState | null, result: NormalizedResult): UptimeEventDraft[] {
    const at = result.checkedAt
    const drafts: UptimeEventDraft[] = []
    if (!result.up && (previous === null || previous.up)) drafts.push({ kind: 'down', at, detail: downDetail(result) })
    if (result.up && previous !== null && !previous.up)
        drafts.push({ kind: 'recovered', at, detail: result.latencyMs === null ? null : `${result.latencyMs} ms` })
    if (result.tlsError !== null && previous?.tlsError == null)
        drafts.push({ kind: 'tls_error', at, detail: result.tlsError })
    if (result.tlsError === null && previous?.tlsError != null && result.up)
        drafts.push({ kind: 'tls_ok', at, detail: null })
    const renewed =
        previous?.certNotAfter != null &&
        result.certNotAfter !== null &&
        result.certNotAfter.getTime() - previous.certNotAfter.getTime() >= RENEWAL_MIN_GAIN_MS
    if (renewed) drafts.push({ kind: 'certificate_renewed', at, detail: result.certNotAfter?.toISOString() ?? null })
    return drafts.map((draft) => ({
        ...draft,
        detail: draft.detail === null ? null : canonicalText(draft.detail, DETAIL_LIMIT),
    }))
}
