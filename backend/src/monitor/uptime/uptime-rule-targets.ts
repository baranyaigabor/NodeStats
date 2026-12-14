import { UPTIME_ALERT_RULE_PREFIX, type AlertNoDataBehavior, type UptimeRuleKind } from '@fullstack-starter/shared'
import type { AlertTarget } from '../alerts/alert-types.js'
import type { AlertObservation } from '../alerts/state-machine.js'
import { certificateDaysLeft, resultIsStale } from './uptime-result.js'

/** An uptime alert rule as the evaluator needs it. */
export type UptimeRuleSpec = {
    id: string
    kind: UptimeRuleKind
    threshold: number
    nodeId: string | null
    checkName: string | null
    noData: AlertNoDataBehavior
}

/** The state of one check as the evaluator needs it. */
export type UptimeCheckFacts = {
    id: string
    nodeId: string
    nodeName: string
    name: string
    up: boolean
    checkedAt: Date
    staleAfterSeconds: number
    httpStatus: number | null
    tlsError: string | null
    certNotAfter: Date | null
}

/** Longest pause between two observations of an incident before its pending window starts over. */
export const UPTIME_RULE_MAX_GAP_MS = 300_000

const MS_PER_MINUTE = 60_000
const MS_PER_DAY = 86_400_000
const KEY_PART_COUNT = 3

/**
 * Builds the rule key under which the alert engine tracks one rule on one check.
 * @param ruleId Id of the rule.
 * @param checkId Id of the check.
 */
export function uptimeRuleKey(ruleId: string, checkId: string): string {
    return `${UPTIME_ALERT_RULE_PREFIX}${ruleId}:${checkId}`
}

/**
 * Reads the rule id out of a rule key.
 * @param key Rule key of an incident.
 * @returns The rule id, or null when the key is not an uptime rule key.
 */
export function ruleIdOfKey(key: string): string | null {
    const parts = key.split(':')
    return parts.length === KEY_PART_COUNT && `${parts[0]}:` === UPTIME_ALERT_RULE_PREFIX ? (parts[1] ?? null) : null
}

/**
 * Tells whether a rule watches a check.
 * @param rule Rule.
 * @param check Check.
 */
export function ruleCovers(rule: UptimeRuleSpec, check: UptimeCheckFacts): boolean {
    return (
        (rule.nodeId === null || rule.nodeId === check.nodeId) &&
        (rule.checkName === null || rule.checkName === check.name)
    )
}

function pluralDays(days: number): string {
    return days === 1 ? '1 day' : `${days} days`
}

function certificateDetail(check: UptimeCheckFacts, daysLeft: number, notAfter: Date): string {
    const date = notAfter.toISOString().slice(0, 10)
    if (daysLeft < 0) return `Certificate of "${check.name}" expired ${pluralDays(-daysLeft)} ago (${date}).`
    if (daysLeft === 0) return `Certificate of "${check.name}" expires today (${date}).`
    return `Certificate of "${check.name}" expires in ${pluralDays(daysLeft)} (${date}).`
}

/**
 * Observes the TLS rule. A certificate that fails validation or expires within the configured days is a breach, and a
 * certificate that is valid for longer is healthy. A stale check or a check without certificate data is unknown.
 * @param check State of the check.
 * @param thresholdDays Days before the expiry at which the rule fires.
 * @param now Epoch milliseconds.
 */
export function observeTlsExpiry(check: UptimeCheckFacts, thresholdDays: number, now: number): AlertObservation {
    if (resultIsStale(check.checkedAt, check.staleAfterSeconds, new Date(now))) return { kind: 'unknown', at: now }
    if (check.tlsError !== null)
        return { kind: 'breached', at: now, detail: `Certificate of "${check.name}" is not valid: ${check.tlsError}.` }
    if (check.certNotAfter === null) return { kind: 'unknown', at: now }
    const daysLeft = certificateDaysLeft(check.certNotAfter, new Date(now)) ?? 0
    const breached = check.certNotAfter.getTime() - now <= thresholdDays * MS_PER_DAY
    const detail = breached
        ? certificateDetail(check, daysLeft, check.certNotAfter)
        : `Certificate of "${check.name}" is valid for ${pluralDays(daysLeft)}.`
    return { kind: breached ? 'breached' : 'healthy', at: now, value: daysLeft, detail }
}

/**
 * Observes the down rule. A stale check is unknown, so an agent that stopped reporting never fires or resolves it.
 * @param check State of the check.
 * @param now Epoch milliseconds.
 */
export function observeCheckDown(check: UptimeCheckFacts, now: number): AlertObservation {
    if (resultIsStale(check.checkedAt, check.staleAfterSeconds, new Date(now))) return { kind: 'unknown', at: now }
    if (check.up) return { kind: 'healthy', at: now, detail: `"${check.name}" is up.` }
    const status = check.httpStatus === null ? '' : ` (HTTP ${check.httpStatus})`
    return { kind: 'breached', at: now, detail: `"${check.name}" is down${status}.` }
}

function ruleLabel(rule: UptimeRuleSpec, check: UptimeCheckFacts): string {
    return rule.kind === 'tls-expiry' ? `TLS certificate · ${check.name}` : `Uptime check · ${check.name}`
}

/**
 * Builds the alert engine target of one rule on one check.
 * @param rule Rule.
 * @param check Check the rule covers.
 */
export function uptimeTarget(rule: UptimeRuleSpec, check: UptimeCheckFacts): AlertTarget {
    const down = rule.kind === 'check-down'
    return {
        rule: uptimeRuleKey(rule.id, check.id),
        nodeId: check.nodeId,
        nodeName: check.nodeName,
        ruleName: ruleLabel(rule, check),
        params: {
            forDurationMs: down ? rule.threshold * MS_PER_MINUTE : 0,
            maxGapMs: UPTIME_RULE_MAX_GAP_MS,
            noData: rule.noData,
        },
        observe: (_previous, now) =>
            down ? observeCheckDown(check, now) : observeTlsExpiry(check, rule.threshold, now),
    }
}

/**
 * Pairs every rule with the checks it covers.
 * @param rules Enabled rules.
 * @param checks Checks of the account.
 */
export function uptimeTargets(rules: readonly UptimeRuleSpec[], checks: readonly UptimeCheckFacts[]): AlertTarget[] {
    return rules.flatMap((rule) =>
        checks.filter((check) => ruleCovers(rule, check)).map((check) => uptimeTarget(rule, check)),
    )
}
