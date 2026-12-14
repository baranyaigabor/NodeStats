import { PROMETHEUS_ALERT_RULE_PREFIX, type ServerHostAlertRule } from '@fullstack-starter/shared'

export type AlertMessageCause = 'condition' | 'no-data' | 'snooze-expired'
export type AlertMessageTransition = 'firing' | 'resolved' | 'reminder'

export type AlertMessageFacts = {
    rule: string
    transition: AlertMessageTransition
    cause: AlertMessageCause
    nodeName: string | null
    ruleName?: string | null
    detail?: string | null
}

const NODE_NAME_LIMIT = 100
const DETAIL_LIMIT = 300
const MAX_ASCII_CONTROL = 0x1f
const DELETE_CONTROL = 0x7f
const MAX_C1_CONTROL = 0x9f
const BIDI_EMBEDDING_FIRST = 0x202a
const BIDI_EMBEDDING_LAST = 0x202e
const BIDI_ISOLATE_FIRST = 0x2066
const BIDI_ISOLATE_LAST = 0x2069

const hostRuleLabels: Record<ServerHostAlertRule, string> = {
    cpu: 'CPU usage',
    gpu: 'GPU usage',
    memory: 'Memory usage',
    disk: 'Disk usage',
    upload: 'Upload rate',
    download: 'Download rate',
    offline: 'Node availability',
}

function isControlCharacter(codePoint: number): boolean {
    return (
        codePoint <= MAX_ASCII_CONTROL ||
        (codePoint >= DELETE_CONTROL && codePoint <= MAX_C1_CONTROL) ||
        (codePoint >= BIDI_EMBEDDING_FIRST && codePoint <= BIDI_EMBEDDING_LAST) ||
        (codePoint >= BIDI_ISOLATE_FIRST && codePoint <= BIDI_ISOLATE_LAST)
    )
}

/**
 * Replaces control and bidirectional override characters so a user supplied name cannot spoof a notification.
 * @param value Untrusted text.
 * @param limit Maximum number of characters kept.
 */
export function sanitizeText(value: string, limit: number): string {
    return Array.from(value, (character) => (isControlCharacter(character.codePointAt(0) ?? 0) ? ' ' : character))
        .join('')
        .slice(0, limit)
}

function ruleLabel(facts: AlertMessageFacts): string {
    if (facts.rule.startsWith(PROMETHEUS_ALERT_RULE_PREFIX))
        return sanitizeText(facts.ruleName ?? 'Prometheus alert', NODE_NAME_LIMIT)
    return hostRuleLabels[facts.rule as ServerHostAlertRule] ?? sanitizeText(facts.rule, NODE_NAME_LIMIT)
}

function defaultDetail(facts: AlertMessageFacts): string {
    if (facts.cause === 'no-data')
        return facts.transition === 'resolved' ? 'No data. Treated as recovered.' : 'No data received.'
    if (facts.transition === 'reminder') return 'Still firing after the snooze ended.'
    return facts.transition === 'resolved' ? 'Back to normal.' : 'Threshold exceeded.'
}

function titleSuffix(transition: AlertMessageTransition): string {
    switch (transition) {
        case 'firing':
            return ' alert'
        case 'resolved':
            return ' alert resolved'
        case 'reminder':
            return ' alert still firing'
        default: {
            const unreachable: never = transition
            return unreachable
        }
    }
}

/**
 * Builds the human readable title and body of an alert event. Output is sanitized for every provider.
 * @param facts Rule, transition and the context captured when the event was created.
 */
export function formatAlertEvent(facts: AlertMessageFacts): { title: string; body: string } {
    const node = facts.nodeName ? sanitizeText(facts.nodeName, NODE_NAME_LIMIT) : null
    const detail = sanitizeText(facts.detail?.trim() || defaultDetail(facts), DETAIL_LIMIT)
    return {
        title: ruleLabel(facts) + titleSuffix(facts.transition),
        body: node ? node + ' · ' + detail : detail,
    }
}
