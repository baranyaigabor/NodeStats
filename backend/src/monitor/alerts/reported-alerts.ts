import { nodeOnlineTimeoutMs, type NotificationMessage } from '@fullstack-starter/shared'
import { randomUUID } from 'node:crypto'
import { formatReportedAlert } from './alert-message.js'

/** Transition observed by a client evaluator and reported to the server for delivery. */
export type ReportedAlert = { id: string; rule: string; status: 'firing' | 'resolved'; at: number }

export type ObservedNode = {
    id: string
    name: string
    last_seen: Date | null
    sample_at: Date | null
    refresh_interval_ms: number | null
}

const MILLISECONDS_PER_MINUTE = 60_000
const REPORT_MAX_AGE_MS = 5 * MILLISECONDS_PER_MINUTE
const REPORT_MAX_FUTURE_MS = 15_000
const MAX_LISTED_ALERTS = 6

/**
 * Tells whether a reported transition is recent enough to be trusted.
 * @param alert Reported transition.
 * @param now Epoch milliseconds.
 */
export function withinReportWindow(alert: ReportedAlert, now: number): boolean {
    return alert.at >= now - REPORT_MAX_AGE_MS && alert.at <= now + REPORT_MAX_FUTURE_MS
}

/**
 * Checks a reported transition against the telemetry the server holds. Sample values can advance between the client
 * observation and the request, especially on fast collectors, so a metric hint only needs an older sample.
 * @param alert Reported transition.
 * @param node Node row as stored on the server.
 * @param now Epoch milliseconds.
 */
export function supportedByTelemetry(alert: ReportedAlert, node: ObservedNode, now: number): boolean {
    if (alert.rule !== 'offline') return node.sample_at !== null && alert.at <= node.sample_at.getTime()
    if (!node.last_seen) return false
    const lastSeen = node.last_seen.getTime()
    const timeout = nodeOnlineTimeoutMs(node.refresh_interval_ms)
    return alert.status === 'firing'
        ? alert.at - lastSeen >= timeout
        : now - lastSeen < timeout || Math.abs(alert.at - lastSeen) < timeout
}

/**
 * Combines reported transitions into one notification. A single transition keeps its own title.
 * @param alerts Transitions that passed every check, at least one.
 * @param nodes Nodes of the transitions as stored on the server.
 */
export function buildReportedMessage(
    alerts: readonly ReportedAlert[],
    nodes: ReadonlyMap<string, ObservedNode>,
): NotificationMessage {
    const details = alerts
        .slice(0, MAX_LISTED_ALERTS)
        .map((alert) => formatReportedAlert(alert.rule, alert.status, nodes.get(alert.id)?.name ?? ''))
    const [first] = alerts
    if (alerts.length === 1) {
        const node = nodes.get(first.id)
        return {
            ...details[0],
            kind: first.status === 'firing' ? 'alert.firing' : 'alert.resolved',
            id: randomUUID(),
            at: first.at,
            rule: first.rule,
            node: node ? { id: node.id, name: details[0].body } : null,
        }
    }
    const hidden = alerts.length > details.length ? ['Open NodeStats for the full list.'] : []
    return {
        title: alerts.length + ' NodeStats alerts',
        body: [...details.map(({ title, body }) => title + ' · ' + body), ...hidden].join('\n'),
        kind: alerts.some(({ status }) => status === 'firing') ? 'alert.firing' : 'alert.resolved',
        id: randomUUID(),
        at: Math.max(...alerts.map(({ at }) => at)),
        rule: null,
        node: null,
    }
}
