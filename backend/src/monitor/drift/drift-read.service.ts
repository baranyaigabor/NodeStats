import { Injectable } from '@nestjs/common'
import {
    DRIFT_DEFAULT_RANGE_DAYS,
    DRIFT_MAX_RANGE_DAYS,
    type AccountDrift,
    type DriftBaseline,
    type DriftCategory,
    type DriftChange,
    type DriftEvent,
    type DriftQuery,
    type DriftScope,
    type NodeDrift,
} from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { toIso, toIsoOrNull } from '../event-support/iso.js'
import { requireOwnedNode } from '../event-support/owned-node.js'
import { resolveWindow, type TimeWindow } from '../event-support/time-window.js'

type EventRow = {
    id: string
    node_id: string
    node_name: string
    scope: DriftScope
    category: DriftCategory
    subject: string | null
    attribute: string
    change: DriftChange
    old_value: string | null
    new_value: string | null
    detected_at: Date
}

type BaselineRow = {
    scope: DriftScope
    baseline_complete: boolean
    facts: number
    updated_at: Date
    complete_at: Date | null
}

const WINDOW_RULE = { defaultDays: DRIFT_DEFAULT_RANGE_DAYS, maxDays: DRIFT_MAX_RANGE_DAYS }

function toEvent(row: EventRow): DriftEvent {
    return {
        id: String(row.id),
        nodeId: row.node_id,
        nodeName: row.node_name,
        scope: row.scope,
        category: row.category,
        subject: row.subject,
        attribute: row.attribute,
        change: row.change,
        oldValue: row.old_value,
        newValue: row.new_value,
        detectedAt: toIso(row.detected_at),
    }
}

function toBaseline(row: BaselineRow): DriftBaseline {
    return {
        scope: row.scope,
        complete: row.baseline_complete,
        facts: row.facts,
        updatedAt: toIso(row.updated_at),
        completeAt: toIsoOrNull(row.complete_at),
    }
}

/** Reads the drift log of the account. Every query is bound to the owner of the node. */
@Injectable()
export class DriftReadService {
    constructor(private readonly database: DatabaseService) {}

    /**
     * Lists the drift events of one node together with the state of its baselines.
     * @param userId Owner account.
     * @param nodeId Node id.
     * @param query Validated query.
     * @param now Current time, injectable for tests.
     * @throws NotFoundException When the node is not the account's.
     */
    async nodeDrift(userId: string, nodeId: string, query: DriftQuery, now = new Date()): Promise<NodeDrift> {
        await requireOwnedNode(this.database.pool, userId, nodeId)
        const window = resolveWindow(query, WINDOW_RULE, now)
        const [events, baselines] = await Promise.all([
            this.events(userId, window, query, nodeId),
            this.baselines(nodeId),
        ])
        return { from: toIso(window.from), to: toIso(window.to), baselines, ...events }
    }

    /**
     * Lists the drift events of every node of the account.
     * @param userId Owner account.
     * @param query Validated query.
     * @param now Current time, injectable for tests.
     */
    async accountDrift(userId: string, query: DriftQuery, now = new Date()): Promise<AccountDrift> {
        const window = resolveWindow(query, WINDOW_RULE, now)
        const events = await this.events(userId, window, query, null)
        return { from: toIso(window.from), to: toIso(window.to), ...events }
    }

    private async events(
        userId: string,
        window: TimeWindow,
        query: DriftQuery,
        nodeId: string | null,
    ): Promise<{ events: DriftEvent[]; truncated: boolean }> {
        const { rows } = await this.database.pool.query<EventRow>(
            `SELECT e.id, e.node_id, n.name AS node_name, e.scope, e.category, e.subject, e.attribute, e.change,
                    e.old_value, e.new_value, e.detected_at
             FROM monitor_drift_event e
             JOIN monitor_node n ON n.id = e.node_id
             WHERE n.user_id = $1
               AND ($2::uuid IS NULL OR e.node_id = $2::uuid)
               AND ($3::text IS NULL OR e.scope = $3::text)
               AND e.detected_at >= $4 AND e.detected_at <= $5
             ORDER BY e.detected_at DESC, e.id DESC
             LIMIT $6`,
            [userId, nodeId, query.scope ?? null, window.from, window.to, query.limit + 1],
        )
        return { events: rows.slice(0, query.limit).map(toEvent), truncated: rows.length > query.limit }
    }

    private async baselines(nodeId: string): Promise<DriftBaseline[]> {
        const { rows } = await this.database.pool.query<BaselineRow>(
            `SELECT scope, baseline_complete, complete_at, updated_at,
                    (SELECT count(*)::int FROM jsonb_object_keys(facts)) AS facts
             FROM monitor_drift_state WHERE node_id = $1 ORDER BY scope`,
            [nodeId],
        )
        return rows.map(toBaseline)
    }
}
