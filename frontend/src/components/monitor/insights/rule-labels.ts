/**
 * Readable names for the alert rules a server template creates. A rule of the uptime or the failed authentication
 * template has no name of its own, only an id, so a list that shows a snooze of one rule describes the rule by what it
 * watches. The functions are pure, the rules come from the caller.
 * @module
 */
import {
    AUDIT_ALERT_RULE_PREFIX,
    UPTIME_ALERT_RULE_PREFIX,
    type AuditRule,
    type UptimeRule,
} from '@fullstack-starter/shared'

const MINUTES_PER_HOUR = 60
const SHORT_ID_LENGTH = 8
const EVERY_CHECK = 'every check'
const EVERY_NODE = 'every node'
const ONE_NODE = 'one node'

/** Names of the template rules by their snooze key, such as `uptime:<rule id>` or `auth:<rule id>`. */
export type RuleLabels = ReadonlyMap<string, string>

/** Names of the nodes by id. */
export type NodeNames = ReadonlyMap<string, string>

/** Labels of an account that has no template rules or whose rules are not known yet. */
export const NO_RULE_LABELS: RuleLabels = new Map()

/**
 * A duration in minutes as the rule wording uses it: whole hours as hours, everything else as minutes.
 * @param minutes Duration in minutes.
 */
export function formatRuleMinutes(minutes: number): string {
    const whole = minutes >= MINUTES_PER_HOUR && minutes % MINUTES_PER_HOUR === 0
    return whole ? `${minutes / MINUTES_PER_HOUR} h` : `${minutes} min`
}

function nodeText(nodeId: string | null, nodeNames: NodeNames): string {
    if (nodeId === null) return EVERY_NODE
    return nodeNames.get(nodeId) ?? ONE_NODE
}

function uptimeCondition(rule: UptimeRule): string {
    switch (rule.kind) {
        case 'tls-expiry':
            return rule.daysBefore === null ? 'certificate expiry' : `certificate expires within ${rule.daysBefore} d`
        case 'check-down':
            return rule.downMinutes === null ? 'check down' : `check down for ${formatRuleMinutes(rule.downMinutes)}`
        default: {
            const unreachable: never = rule.kind
            return unreachable
        }
    }
}

/**
 * Describes an uptime rule by its condition and what it covers, for example
 * `Uptime: check down for 5 min, api on web-1`.
 * @param rule Uptime rule.
 * @param nodeNames Names of the nodes, a node that is not listed is called `one node`.
 */
export function uptimeRuleLabel(rule: UptimeRule, nodeNames: NodeNames): string {
    const check = rule.checkName ?? EVERY_CHECK
    return `Uptime: ${uptimeCondition(rule)}, ${check} on ${nodeText(rule.nodeId, nodeNames)}`
}

/**
 * Describes a failed authentication burst rule by its threshold, window and what it covers, for example
 * `Failed logins: 20 in 10 min on web-1 (rdp, network)`.
 * @param rule Audit burst rule.
 * @param nodeNames Names of the nodes, a node that is not listed is called `one node`.
 */
export function auditRuleLabel(rule: AuditRule, nodeNames: NodeNames): string {
    const services = rule.services.length === 0 ? '' : ` (${rule.services.join(', ')})`
    const base = `Failed logins: ${rule.threshold} in ${formatRuleMinutes(rule.windowMinutes)}`
    return `${base} on ${nodeText(rule.nodeId, nodeNames)}${services}`
}

/**
 * Name shown for a snooze key that no known rule explains, for example a rule that was deleted after the snooze. The
 * start of the id tells two such snoozes apart.
 * @param key Snooze key such as `uptime:<rule id>`.
 * @returns The wording for a template key, or the key itself when it is not one.
 */
export function fallbackRuleLabel(key: string): string {
    const templates = [
        { prefix: UPTIME_ALERT_RULE_PREFIX, name: 'Uptime rule' },
        { prefix: AUDIT_ALERT_RULE_PREFIX, name: 'Failed login rule' },
    ]
    const template = templates.find(({ prefix }) => key.startsWith(prefix))
    if (template === undefined) return key
    return `${template.name} ${key.slice(template.prefix.length, template.prefix.length + SHORT_ID_LENGTH)}`
}

/** What {@link buildRuleLabels} reads. */
export interface RuleLabelSources {
    readonly uptime: readonly UptimeRule[]
    readonly audit: readonly AuditRule[]
    readonly nodeNames: NodeNames
}

/**
 * Maps the snooze key of every known template rule to its description.
 * @param sources Rules of the account and the names of its nodes.
 */
export function buildRuleLabels({ uptime, audit, nodeNames }: RuleLabelSources): RuleLabels {
    const labels = new Map<string, string>()
    for (const rule of uptime) labels.set(`${UPTIME_ALERT_RULE_PREFIX}${rule.id}`, uptimeRuleLabel(rule, nodeNames))
    for (const rule of audit) labels.set(`${AUDIT_ALERT_RULE_PREFIX}${rule.id}`, auditRuleLabel(rule, nodeNames))
    return labels
}

/**
 * The label of a rule snooze: a name the caller knows, then the description of a template rule, then the wording for
 * a template key that no rule explains, then the key.
 * @param key Snooze key of the rule.
 * @param labels Descriptions of the known template rules.
 */
export function resolveRuleLabel(key: string, labels: RuleLabels): string {
    return labels.get(key) ?? fallbackRuleLabel(key)
}
