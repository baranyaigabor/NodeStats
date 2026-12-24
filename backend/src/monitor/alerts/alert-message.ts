import {
    ALERT_EVIDENCE_BEFORE_LABEL,
    ALERT_EVIDENCE_DATA_KEY,
    ALERT_EVIDENCE_NAME_MAX_LEN,
    ALERT_EVIDENCE_SUBJECT_MAX_LEN,
    ALERT_EVIDENCE_SUMMARY_MAX_LEN,
    ALERT_EVIDENCE_TOP_LABEL,
    MEMORY_GROWTH_ALERT_RULE_PREFIX,
    PROCESS_ALERT_RULE_PREFIX,
    extractAlertEvidence,
    hardwareHealthRuleCheck,
    type AlertEvidence,
    type AlertEvidenceProcess,
    type HealthAlertableCheckId,
    PROMETHEUS_ALERT_RULE_PREFIX,
    AUDIT_ALERT_RULE_PREFIX,
    UPTIME_ALERT_RULE_PREFIX,
    type ServerHostAlertRule,
    withoutAlertEvidence,
} from '@fullstack-starter/shared'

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

const hardwareHealthLabels: Record<HealthAlertableCheckId, string> = {
    smart: 'Drive SMART failure',
    memoryEcc: 'Uncorrected memory error',
    stabilityFailure: 'Stability check failure',
}

const RESTART_RULE_LABEL = 'Workload stop/start rate'
const PROMETHEUS_RULE_LABEL = 'Prometheus alert'
const MEMORY_GROWTH_RULE_LABEL = 'Sustained memory growth'
const UPTIME_RULE_LABEL = 'Uptime check'
const AUDIT_RULE_LABEL = 'Failed authentication burst'
const PROCESS_RULE_LABEL = 'Process alert'

/**
 * Returns the display label of a rule key. Unknown keys are sanitized and shown as they are.
 * @param rule Rule key of an incident.
 * @param ruleName Name of a Prometheus rule, or the target label of an uptime, audit, or process rule.
 */
export function alertRuleLabel(rule: string, ruleName?: string | null): string {
    if (rule.startsWith(PROMETHEUS_ALERT_RULE_PREFIX))
        return sanitizeText(ruleName ?? PROMETHEUS_RULE_LABEL, NODE_NAME_LIMIT)
    if (rule.startsWith(UPTIME_ALERT_RULE_PREFIX)) return sanitizeText(ruleName ?? UPTIME_RULE_LABEL, NODE_NAME_LIMIT)
    if (rule.startsWith(AUDIT_ALERT_RULE_PREFIX)) return sanitizeText(ruleName ?? AUDIT_RULE_LABEL, NODE_NAME_LIMIT)
    if (rule.startsWith(PROCESS_ALERT_RULE_PREFIX)) return sanitizeText(ruleName ?? PROCESS_RULE_LABEL, NODE_NAME_LIMIT)
    if (rule.startsWith('restart:')) return RESTART_RULE_LABEL
    if (rule.startsWith(MEMORY_GROWTH_ALERT_RULE_PREFIX)) return MEMORY_GROWTH_RULE_LABEL
    const healthCheck = hardwareHealthRuleCheck(rule)
    if (healthCheck !== null) return hardwareHealthLabels[healthCheck]
    return hostRuleLabels[rule as ServerHostAlertRule] ?? sanitizeText(rule, NODE_NAME_LIMIT)
}

function defaultDetail(facts: AlertMessageFacts): string {
    const processTarget =
        facts.rule.startsWith(PROCESS_ALERT_RULE_PREFIX) && facts.ruleName
            ? sanitizeText(facts.ruleName, NODE_NAME_LIMIT)
            : null
    if (facts.cause === 'no-data') {
        if (processTarget) {
            return facts.transition === 'resolved'
                ? `No data for ${processTarget}. Treated as recovered.`
                : `No data received for ${processTarget}.`
        }
        return facts.transition === 'resolved' ? 'No data. Treated as recovered.' : 'No data received.'
    }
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
        title: alertRuleLabel(facts.rule, facts.ruleName) + titleSuffix(facts.transition),
        body: node ? node + ' · ' + detail : detail,
    }
}

/** Markdown markers that Discord and Slack would render, plus backslash and pipes. Replaced by a space. */
const MARKDOWN_MARKERS = /[\\*_~`[\]|<@]/g
const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB'] as const

/** Per-channel switch passed to the message builders. Missing means off. */
export type ChannelAlertOptions = { includeLikelyCause?: boolean }

/** Stored text and structured data of one alert event, before a channel adds its own switch. */
export type StoredAlertText = { title: string; body: string; data?: Record<string, unknown> | null }

/**
 * Makes an untrusted process name or change summary safe for every provider: control characters, bidirectional marks and
 * Markdown markers become spaces, the text stays on one line and is bounded.
 * @param value Untrusted text.
 * @param limit Maximum number of characters kept.
 */
export function safeEvidenceText(value: string, limit: number): string {
    return sanitizeText(value.replace(MARKDOWN_MARKERS, ' '), limit).replace(/\s+/g, ' ').trim()
}

function formatBytes(bytes: number): string {
    let value = bytes
    let unit = 0
    while (value >= 1024 && unit < BYTE_UNITS.length - 1) {
        value /= 1024
        unit++
    }
    const shown = unit === 0 || value >= 10 ? Math.round(value).toString() : value.toFixed(1)
    return `${shown} ${BYTE_UNITS[unit]}`
}

function processAmount(process: AlertEvidenceProcess, resource: AlertEvidence['resource']): string {
    switch (resource) {
        case 'cpu':
            return `${Math.round(process.cpuPercent)}%`
        case 'memory':
            return formatBytes(process.memoryBytes)
        case 'disk':
            return formatBytes(process.diskBytes)
        case 'network':
            return formatBytes(process.networkBytes)
        default: {
            const unreachable: never = resource
            return unreachable
        }
    }
}

function ageText(seconds: number): string {
    const whole = Math.max(0, Math.round(seconds))
    return whole < 60 ? `${whole} s` : `${Math.round(whole / 60)} min`
}

function topLine(evidence: AlertEvidence): string | null {
    const items = evidence.topProcesses.flatMap((process) => {
        const name = safeEvidenceText(process.name, ALERT_EVIDENCE_NAME_MAX_LEN)
        return name ? [`${name} ${processAmount(process, evidence.resource)}`] : []
    })
    if (!items.length) return null
    const age =
        evidence.staleAgeSeconds === undefined ? '' : ` (${ageText(evidence.staleAgeSeconds)} before going offline)`
    return `${ALERT_EVIDENCE_TOP_LABEL} ${items.join(', ')}${age}`
}

function changeLine(evidence: AlertEvidence): string | null {
    const collectedAt = Date.parse(evidence.collectedAt)
    const items = evidence.recentChanges.flatMap((change) => {
        const summary = safeEvidenceText(change.summary, ALERT_EVIDENCE_SUMMARY_MAX_LEN)
        if (!summary) return []
        return [`${summary} (${ageText((collectedAt - Date.parse(change.at)) / 1000)} earlier)`]
    })
    return items.length ? `${ALERT_EVIDENCE_BEFORE_LABEL} ${items.join('; ')}` : null
}

/**
 * Text lines of the likely cause of one alert for one channel. Empty unless the channel switch is on. Uses "Top:" and
 * "Shortly before:" only, because these are facts close in time and never a proven cause. Offline evidence carries the
 * age of its processes. The whole block is bounded by `DETAIL_LIMIT`.
 * @param evidence Validated evidence of the event, or `null`.
 * @param options Channel switch.
 */
export function formatLikelyCause(evidence: AlertEvidence | null, options: ChannelAlertOptions = {}): string | null {
    if (options.includeLikelyCause !== true || !evidence) return null
    const lines = [topLine(evidence), changeLine(evidence)].filter((line): line is string => line !== null)
    return lines.length ? lines.join('\n').slice(0, DETAIL_LIMIT) : null
}

function sanitizedEvidence(evidence: AlertEvidence): AlertEvidence {
    return {
        ...evidence,
        topProcesses: evidence.topProcesses.map((process) => ({
            ...process,
            name: sanitizeText(process.name, ALERT_EVIDENCE_NAME_MAX_LEN),
        })),
        recentChanges: evidence.recentChanges.map((change) => ({
            ...change,
            summary: sanitizeText(change.summary, ALERT_EVIDENCE_SUMMARY_MAX_LEN),
            ...(change.subject === undefined
                ? {}
                : { subject: sanitizeText(change.subject, ALERT_EVIDENCE_SUBJECT_MAX_LEN) }),
        })),
    }
}

/**
 * Builds what one channel receives for a stored alert event. The stored text never contains likely-cause evidence, so
 * every channel decides here: the evidence lines and `data.evidence` appear only when its switch is on. Other `data`
 * keys, the title and therefore the watched name of a process rule are kept in every case.
 * @param stored Title, body and data stored with the event.
 * @param options Channel switch.
 */
export function channelAlertText(
    stored: StoredAlertText,
    options: ChannelAlertOptions = {},
): { title: string; body: string; data?: Record<string, unknown> } {
    const evidence = extractAlertEvidence(stored.data)
    const block = formatLikelyCause(evidence, options)
    const body = block ? `${stored.body}\n${block}` : stored.body
    const data =
        evidence && options.includeLikelyCause === true
            ? { ...(stored.data ?? {}), [ALERT_EVIDENCE_DATA_KEY]: sanitizedEvidence(evidence) }
            : withoutAlertEvidence(stored.data)
    return { title: stored.title, body, ...(data ? { data } : {}) }
}

/**
 * Formats a transition reported by a client evaluator. Only the node name is shown because the client decides the rest.
 * @param rule Rule key reported by the client.
 * @param status Reported transition.
 * @param nodeName Name of the node as stored on the server.
 */
export function formatReportedAlert(
    rule: string,
    status: 'firing' | 'resolved',
    nodeName: string,
): { title: string; body: string } {
    return {
        title: alertRuleLabel(rule) + titleSuffix(status === 'firing' ? 'firing' : 'resolved'),
        body: sanitizeText(nodeName, NODE_NAME_LIMIT),
    }
}
