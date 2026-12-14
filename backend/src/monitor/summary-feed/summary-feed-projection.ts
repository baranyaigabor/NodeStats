import {
    SUMMARY_FEED_MAX_ALERTS,
    SUMMARY_FEED_MAX_NODES,
    SUMMARY_FEED_VERSION,
    projectSummaryNode,
    summaryFeedNodeState,
    type SummaryFeedAlert,
    type SummaryFeedChange,
    type SummaryFeedNode,
    type SummaryFeedSelection,
    type SummaryFeedSnapshot,
} from '@fullstack-starter/shared'

/** A node as the summary API reports it, before the server stamps its state. */
export type FeedSourceNode = Omit<SummaryFeedNode, 'state'>

/** The state of one account at one instant. */
export type FeedReading = {
    at: number
    nodes: readonly FeedSourceNode[]
    alerts: readonly SummaryFeedAlert[]
}

const alertKey = (alerts: readonly SummaryFeedAlert[]) =>
    JSON.stringify(
        alerts
            .map(({ nodeId, rule }) => `${nodeId ?? ''}\u0000${rule}`)
            .sort()
            .map((entry) => entry.split('\u0000')),
    )

/**
 * What one client has been told so far. It turns readings into the frames of that client: a snapshot first, then only
 * what changed since the last frame it received. Skipping a reading loses nothing, because the next change is computed
 * against what was actually sent.
 */
export class FeedProjection {
    private seq = 0
    private readonly sent = new Map<string, string>()
    private sentAlerts = ''

    constructor(private readonly selection: SummaryFeedSelection) {}

    /**
     * Builds the snapshot that starts a connection and forgets everything sent before.
     *
     * @param reading Current state of the account.
     * @returns The snapshot frame with the sequence set to zero.
     */
    snapshot(reading: FeedReading): SummaryFeedSnapshot {
        this.seq = 0
        this.sent.clear()
        const nodes = this.project(reading)
        for (const [id, key] of nodes.keys) this.sent.set(id, key)
        const alerts = reading.alerts.slice(0, SUMMARY_FEED_MAX_ALERTS)
        this.sentAlerts = alertKey(alerts)
        return {
            v: SUMMARY_FEED_VERSION,
            type: 'snapshot',
            seq: 0,
            at: new Date(reading.at).toISOString(),
            nodes: nodes.items,
            alerts,
        }
    }

    /**
     * Builds the change since the last frame, or nothing when the client already knows the current state.
     *
     * @param reading Current state of the account.
     * @returns The next change frame, or `null` when nothing changed.
     */
    change(reading: FeedReading): SummaryFeedChange | null {
        const nodes = this.project(reading)
        const changed = nodes.items.filter((node) => this.sent.get(node.id) !== nodes.keys.get(node.id))
        const removed = [...this.sent.keys()].filter((id) => !nodes.keys.has(id))
        const alerts = reading.alerts.slice(0, SUMMARY_FEED_MAX_ALERTS)
        const nextAlerts = alertKey(alerts)
        const alertsChanged = nextAlerts !== this.sentAlerts
        if (changed.length === 0 && removed.length === 0 && !alertsChanged) return null
        for (const node of changed) this.sent.set(node.id, nodes.keys.get(node.id) ?? '')
        for (const id of removed) this.sent.delete(id)
        this.sentAlerts = nextAlerts
        this.seq += 1
        return {
            v: SUMMARY_FEED_VERSION,
            type: 'change',
            seq: this.seq,
            at: new Date(reading.at).toISOString(),
            ...(changed.length ? { nodes: changed } : {}),
            ...(removed.length ? { removed } : {}),
            ...(alertsChanged ? { alerts } : {}),
        }
    }

    private project(reading: FeedReading) {
        const items: SummaryFeedNode[] = []
        const keys = new Map<string, string>()
        for (const source of reading.nodes.slice(0, SUMMARY_FEED_MAX_NODES)) {
            const node = projectSummaryNode(
                { ...source, state: summaryFeedNodeState(source, reading.at) },
                this.selection,
            )
            items.push(node)
            keys.set(node.id, JSON.stringify(node))
        }
        return { items, keys }
    }
}
