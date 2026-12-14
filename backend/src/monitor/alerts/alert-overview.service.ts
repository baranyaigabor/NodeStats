import { Injectable } from '@nestjs/common'
import type { AlertEvent, AlertIncident, AlertOverview } from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { AlertMutesService } from './alert-mutes.service.js'

type IncidentRow = {
    node_id: string | null
    node_name: string
    rule_key: string
    state: AlertIncident['state']
    episode: number
    since: Date | null
    last_value: number | null
    announced: boolean
}
type EventRow = {
    id: string
    node_id: string | null
    node_name: string
    rule_key: string
    episode: number
    transition: AlertEvent['transition']
    reason: AlertEvent['reason']
    occurred_at: Date
    title: string
    body: string
    suppressed_reason: AlertEvent['suppressedReason']
    data: Record<string, unknown> | null
}

export const DEFAULT_EVENT_LIMIT = 50
export const MAX_EVENT_LIMIT = 100
const MAX_INCIDENTS = 200

/** Read model of the alert engine for the UI: open incidents, recent events and active snoozes. */
@Injectable()
export class AlertOverviewService {
    constructor(
        private readonly database: DatabaseService,
        private readonly mutes: AlertMutesService,
    ) {}

    /**
     * Builds the overview of an account.
     * @param userId Owner account.
     * @param eventLimit Number of recent events, clamped to the supported range.
     */
    async overview(userId: string, eventLimit = DEFAULT_EVENT_LIMIT): Promise<AlertOverview> {
        const limit = Math.max(1, Math.min(MAX_EVENT_LIMIT, eventLimit))
        const [incidents, events, { mutes, now }] = await Promise.all([
            this.incidents(userId),
            this.events(userId, limit),
            this.mutes.list(userId),
        ])
        return { incidents, events, mutes, now }
    }

    /**
     * Lists the incidents that are firing right now, without the pending ones.
     * @param userId Owner account.
     * @returns Node id and rule key of each firing incident, oldest first and bounded.
     */
    async firing(userId: string): Promise<Pick<AlertIncident, 'nodeId' | 'rule'>[]> {
        const { rows } = await this.database.pool.query<Pick<IncidentRow, 'node_id' | 'rule_key'>>(
            `SELECT node_id, rule_key FROM monitor_alert_state
             WHERE user_id=$1 AND state='firing'
             ORDER BY since NULLS LAST, rule_key, node_key LIMIT $2`,
            [userId, MAX_INCIDENTS],
        )
        return rows.map((row) => ({ nodeId: row.node_id, rule: row.rule_key }))
    }

    private async incidents(userId: string): Promise<AlertIncident[]> {
        const { rows } = await this.database.pool.query<IncidentRow>(
            `SELECT s.node_id, COALESCE(n.name, '') AS node_name, s.rule_key, s.state, s.episode, s.since, s.last_value,
                    (s.episode > 0 AND s.announced_episode >= s.episode) AS announced
             FROM monitor_alert_state s LEFT JOIN monitor_node n ON n.id = s.node_id
             WHERE s.user_id=$1 AND s.state IN ('pending','firing')
             ORDER BY s.since NULLS LAST, s.rule_key, s.node_key LIMIT $2`,
            [userId, MAX_INCIDENTS],
        )
        return rows.map((row) => ({
            nodeId: row.node_id,
            nodeName: row.node_name,
            rule: row.rule_key,
            state: row.state,
            episode: row.episode,
            since: row.since?.toISOString() ?? null,
            value: row.last_value,
            announced: row.announced,
        }))
    }

    private async events(userId: string, limit: number): Promise<AlertEvent[]> {
        const { rows } = await this.database.pool.query<EventRow>(
            `SELECT id, node_id, node_name, rule_key, episode, transition, reason, occurred_at, title, body, suppressed_reason, data
             FROM monitor_alert_event WHERE user_id=$1 ORDER BY occurred_at DESC, id DESC LIMIT $2`,
            [userId, limit],
        )
        return rows.map((row) => ({
            id: row.id,
            nodeId: row.node_id,
            nodeName: row.node_name,
            rule: row.rule_key,
            episode: row.episode,
            transition: row.transition,
            reason: row.reason,
            at: row.occurred_at.toISOString(),
            title: row.title,
            body: row.body,
            suppressedReason: row.suppressed_reason,
            ...(row.data ? { data: row.data } : {}),
        }))
    }
}
