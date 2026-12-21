import {
    DEFAULT_HARDWARE_HEALTH_ALERT_NO_DATA,
    HARDWARE_HEALTH_ALERT_PREFERENCES,
    HEALTH_ALERTABLE_CHECK_IDS,
    HardwareHealthSectionSchema,
    computeSectionState,
    hardwareHealthRuleKey,
    type AlertNoDataBehavior,
    type HealthAlertableCheckId,
    type SectionFreshnessInput,
} from '@fullstack-starter/shared'
import type { AlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import type { AlertObservation, AlertRuleParams } from './state-machine.js'
import { MAX_EVALUATION_GAP_MS } from './host-observations.js'

/** The stored `hardwareHealth` section of one node as the evaluator reads it. */
export type HealthNodeSnapshot = {
    nodeId: string
    nodeName: string
    freshness: SectionFreshnessInput
    payload: unknown
}

/** Stored section row joined with its node. */
export type HealthSectionRow = {
    node_id: string
    node_name: string
    payload: unknown
    status: SectionFreshnessInput['status']
    tier: SectionFreshnessInput['tier']
    collected_at: Date | null
    interval_ms: number | null
}

const DETAIL_FALLBACK = 'The check reported a critical verdict.'
const RECOVERED_DETAIL = 'The check no longer reports a critical verdict.'

/**
 * Converts a stored section row into the snapshot the evaluator works on.
 * @param row Joined section and node row.
 */
export function toHealthSnapshot(row: HealthSectionRow): HealthNodeSnapshot {
    return {
        nodeId: row.node_id,
        nodeName: row.node_name,
        freshness: {
            status: row.status,
            tier: row.tier,
            collectedAt: row.collected_at,
            intervalMs: row.interval_ms,
        },
        payload: row.payload,
    }
}

/**
 * Lists the health checks whose alert rule a preference set enables.
 * @param preferences Normalized alert preferences of the account.
 */
export function enabledHealthChecks(preferences: AlertPreferences): HealthAlertableCheckId[] {
    return HEALTH_ALERTABLE_CHECK_IDS.filter((checkId) => preferences[HARDWARE_HEALTH_ALERT_PREFERENCES[checkId]])
}

/**
 * Lists the rule keys of the health checks a preference set leaves disabled, so their open incidents can be closed.
 * @param preferences Normalized alert preferences of the account.
 */
export function disabledHealthRules(preferences: AlertPreferences): string[] {
    const enabled = new Set(enabledHealthChecks(preferences))
    return HEALTH_ALERTABLE_CHECK_IDS.filter((checkId) => !enabled.has(checkId)).map(hardwareHealthRuleKey)
}

/**
 * Builds the state machine parameters of a health rule. A critical verdict is already the conclusion of the agent, so
 * the rule fires on the first observation. A section the server cannot read changes nothing.
 * @param noData No-data behavior of the rule.
 */
export function healthRuleParams(noData: AlertNoDataBehavior = DEFAULT_HARDWARE_HEALTH_ALERT_NO_DATA): AlertRuleParams {
    return { forDurationMs: 0, maxGapMs: MAX_EVALUATION_GAP_MS, noData }
}

/**
 * Evaluates one health rule on one node.
 *
 * Only a critical verdict breaches. An `ok` or `warning` verdict is healthy. A section that is not current, a payload
 * that cannot be read, a check that is missing and a check that could not run (`unavailable`) are unknown: they can
 * neither prove a failure nor prove the machine healthy.
 * @param checkId Check the rule watches.
 * @param snapshot Stored section of the node.
 * @param now Epoch milliseconds of the evaluation.
 */
export function observeHealthRule(
    checkId: HealthAlertableCheckId,
    snapshot: HealthNodeSnapshot,
    now: number,
): AlertObservation {
    if (computeSectionState(snapshot.freshness, now) !== 'current') return { kind: 'unknown', at: now }
    const parsed = HardwareHealthSectionSchema.safeParse(snapshot.payload)
    const check = parsed.success ? parsed.data.checks?.find(({ id }) => id === checkId) : undefined
    if (check === undefined) return { kind: 'unknown', at: now }
    switch (check.verdict) {
        case 'critical':
            return {
                kind: 'breached',
                at: now,
                detail: check.reason ?? DETAIL_FALLBACK,
                data: { kind: 'hardwareHealth', check: checkId },
            }
        case 'ok':
        case 'warning':
            return { kind: 'healthy', at: now, detail: RECOVERED_DETAIL }
        case 'unavailable':
        case 'unsupported':
            return { kind: 'unknown', at: now }
        default: {
            const unreachable: never = check.verdict
            return unreachable
        }
    }
}
