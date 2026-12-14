import {
    AUDIT_ALERT_RULE_PREFIX,
    AUDIT_STALE_AFTER_SECONDS,
    type AlertNoDataBehavior,
    type AuditBurstKind,
    type AuditCoverage,
    type AuditEventService,
    type SectionStatus,
} from '@fullstack-starter/shared'
import type { AlertTarget } from '../alerts/alert-types.js'
import type { AlertObservation } from '../alerts/state-machine.js'
import { ruleIdOfTemplateKey } from '../event-support/rule-incidents.js'

/** A failed authentication burst rule as the evaluator needs it. */
export type AuditRuleSpec = {
    id: string
    threshold: number
    windowMinutes: number
    kinds: readonly AuditBurstKind[]
    services: readonly AuditEventService[]
    nodeId: string | null
    noData: AlertNoDataBehavior
}

/** The state of the authentication event source of one node as the evaluator needs it. */
export type AuditNodeFacts = {
    nodeId: string
    nodeName: string
    coverage: AuditCoverage | null
    eventsStatus: SectionStatus
    updatedAt: Date
}

/** Longest pause between two observations of an incident before its pending window starts over. */
export const AUDIT_RULE_MAX_GAP_MS = 300_000

/** Label of the incidents of a burst rule. */
export const AUDIT_RULE_LABEL = 'Failed authentication burst'

const MS_PER_MINUTE = 60_000
const MS_PER_SECOND = 1000

/**
 * Builds the rule key under which the alert engine tracks one rule on one node.
 * @param ruleId Id of the rule.
 * @param nodeId Id of the node.
 */
export function auditRuleKey(ruleId: string, nodeId: string): string {
    return `${AUDIT_ALERT_RULE_PREFIX}${ruleId}:${nodeId}`
}

/**
 * Reads the rule id out of a rule key.
 * @param key Rule key of an incident.
 * @returns The rule id, or null when the key is not a burst rule key.
 */
export function auditRuleIdOfKey(key: string): string | null {
    return ruleIdOfTemplateKey(AUDIT_ALERT_RULE_PREFIX, key)
}

/**
 * Tells whether a rule watches a node.
 * @param rule Rule.
 * @param node Node.
 */
export function auditRuleCovers(rule: AuditRuleSpec, node: AuditNodeFacts): boolean {
    return rule.nodeId === null || rule.nodeId === node.nodeId
}

/**
 * Tells whether the counters of a node can be trusted: the agent reads a source, the last report was readable and it is
 * recent enough. Otherwise a quiet window says nothing about the logins of the node.
 * @param node State of the source.
 * @param now Epoch milliseconds.
 */
export function auditSourceIsReadable(node: AuditNodeFacts, now: number): boolean {
    const fresh = now - node.updatedAt.getTime() <= AUDIT_STALE_AFTER_SECONDS * MS_PER_SECOND
    return fresh && node.eventsStatus === 'ok' && node.coverage !== null && node.coverage !== 'none'
}

function burstDetail(rule: AuditRuleSpec, count: number): string {
    const noun = count === 1 ? 'event' : 'events'
    const services = rule.services.length ? ` on ${rule.services.join(', ')}` : ''
    return `${count} failed authentication ${noun}${services} in the last ${rule.windowMinutes} minutes (threshold ${rule.threshold}).`
}

/**
 * Observes the burst rule on one node. The rule is breached while the counted events inside the window reach the
 * threshold, and healthy while they stay below it. A node whose source cannot be read is unknown, so a silent agent
 * never fires or resolves an incident.
 * @param node State of the source of the node.
 * @param rule Rule.
 * @param count Counted events of the node inside the window.
 * @param now Epoch milliseconds.
 */
export function observeFailedAuthBurst(
    node: AuditNodeFacts,
    rule: AuditRuleSpec,
    count: number,
    now: number,
): AlertObservation {
    if (!auditSourceIsReadable(node, now)) return { kind: 'unknown', at: now }
    return {
        kind: count >= rule.threshold ? 'breached' : 'healthy',
        at: now,
        value: count,
        detail: burstDetail(rule, count),
    }
}

/**
 * Computes the start of the sliding window of a rule.
 * @param rule Rule.
 * @param now Epoch milliseconds.
 */
export function auditWindowStart(rule: AuditRuleSpec, now: number): number {
    return now - rule.windowMinutes * MS_PER_MINUTE
}

/**
 * Builds the alert engine target of one rule on one node.
 * @param rule Rule.
 * @param node Node the rule covers.
 * @param count Counted events of the node inside the window of the rule.
 */
export function auditTarget(rule: AuditRuleSpec, node: AuditNodeFacts, count: number): AlertTarget {
    return {
        rule: auditRuleKey(rule.id, node.nodeId),
        nodeId: node.nodeId,
        nodeName: node.nodeName,
        ruleName: AUDIT_RULE_LABEL,
        params: { forDurationMs: 0, maxGapMs: AUDIT_RULE_MAX_GAP_MS, noData: rule.noData },
        observe: (_previous, now) => observeFailedAuthBurst(node, rule, count, now),
    }
}

/**
 * Pairs every rule with the nodes it covers.
 * @param rules Enabled rules.
 * @param nodes Nodes of the account that report authentication events.
 * @param counts Counted events inside the window of the rule, by the rule key of the rule on the node. A missing entry
 * means that no event was counted.
 */
export function auditTargets(
    rules: readonly AuditRuleSpec[],
    nodes: readonly AuditNodeFacts[],
    counts: ReadonlyMap<string, number>,
): AlertTarget[] {
    return rules.flatMap((rule) =>
        nodes
            .filter((node) => auditRuleCovers(rule, node))
            .map((node) => auditTarget(rule, node, counts.get(auditRuleKey(rule.id, node.nodeId)) ?? 0)),
    )
}
