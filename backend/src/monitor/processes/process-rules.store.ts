import { Injectable } from '@nestjs/common'
import {
    PROCESS_ALERT_RULE_PREFIX,
    WATCHED_PROCESSES_LIMIT,
    WATCHED_PROCESSES_SECTION,
    type AlertNoDataBehavior,
    type ProcessRuleKind,
    type SectionStatus,
    type SectionTier,
} from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import { DatabaseService } from '../../database/database.service.js'
import type { ProcessNodeSectionFacts, RestartState } from './process-rule-targets.js'

/** Database row shape for `monitor_process_rule`. */
export type ProcessRuleRecord = {
    id: string
    user_id: string
    node_id: string
    process_name: string
    kind: ProcessRuleKind
    threshold: number | null
    duration_minutes: number
    no_data: AlertNoDataBehavior
    enabled: boolean
    confirmed: boolean
    seen_at: Date | null
    restart_timestamps: unknown
    created_at: Date
    updated_at: Date
}

type NodeSectionRow = {
    node_id: string
    node_name: string
    platform: string
    last_seen: Date | null
    refresh_interval_ms: number | null
    section_status: SectionStatus | null
    section_tier: SectionTier | null
    section_collected_at: Date | null
    section_interval_ms: number | null
    section_payload: unknown
}

export const PROCESS_RULE_COLUMNS =
    'id, user_id, node_id, process_name, kind, threshold, duration_minutes, no_data, enabled, confirmed, seen_at, restart_timestamps, created_at, updated_at'

/** Data access layer for `monitor_process_rule`. */
@Injectable()
export class ProcessRulesStore {
    constructor(private readonly database: DatabaseService) {}

    /** Lists process rules for an account, optionally filtered to one node. */
    async list(userId: string, nodeId?: string): Promise<ProcessRuleRecord[]> {
        if (nodeId) {
            const { rows } = await this.database.pool.query<ProcessRuleRecord>(
                `SELECT ${PROCESS_RULE_COLUMNS} FROM monitor_process_rule
                 WHERE user_id = $1 AND node_id = $2
                 ORDER BY created_at, id`,
                [userId, nodeId],
            )
            return rows
        }
        const { rows } = await this.database.pool.query<ProcessRuleRecord>(
            `SELECT ${PROCESS_RULE_COLUMNS} FROM monitor_process_rule
             WHERE user_id = $1
             ORDER BY created_at, id`,
            [userId],
        )
        return rows
    }

    /** Loads one process rule owned by `userId`. */
    async find(userId: string, id: string): Promise<ProcessRuleRecord | null> {
        const { rows } = await this.database.pool.query<ProcessRuleRecord>(
            `SELECT ${PROCESS_RULE_COLUMNS} FROM monitor_process_rule WHERE id = $1 AND user_id = $2`,
            [id, userId],
        )
        return rows[0] ?? null
    }

    /** Counts rules owned by an account inside a transaction. */
    async countForUser(client: PoolClient, userId: string): Promise<number> {
        const { rows } = await client.query<{ count: string }>(
            'SELECT count(*) FROM monitor_process_rule WHERE user_id = $1',
            [userId],
        )
        return Number(rows[0]?.count ?? 0)
    }

    /** Inserts a new rule inside a transaction. */
    async insert(
        client: PoolClient,
        userId: string,
        values: {
            nodeId: string
            processName: string
            kind: ProcessRuleKind
            threshold: number | null
            durationMinutes: number
            noData: AlertNoDataBehavior
            enabled: boolean
            confirmed: boolean
        },
    ): Promise<ProcessRuleRecord> {
        const { rows } = await client.query<ProcessRuleRecord>(
            `INSERT INTO monitor_process_rule
                 (user_id, node_id, process_name, kind, threshold, duration_minutes, no_data, enabled, confirmed)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING ${PROCESS_RULE_COLUMNS}`,
            [
                userId,
                values.nodeId,
                values.processName,
                values.kind,
                values.threshold,
                values.durationMinutes,
                values.noData,
                values.enabled,
                values.confirmed,
            ],
        )
        return rows[0] as ProcessRuleRecord
    }

    /** Updates an existing owned rule. */
    async update(
        userId: string,
        id: string,
        values: {
            nodeId: string
            processName: string
            kind: ProcessRuleKind
            threshold: number | null
            durationMinutes: number
            noData: AlertNoDataBehavior
            enabled: boolean
            confirmed: boolean
            resetSeen: boolean
            resetRestarts: boolean
        },
    ): Promise<ProcessRuleRecord | null> {
        const { rows } = await this.database.pool.query<ProcessRuleRecord>(
            `UPDATE monitor_process_rule
             SET node_id = $3,
                 process_name = $4,
                 kind = $5,
                 threshold = $6,
                 duration_minutes = $7,
                 no_data = $8,
                 enabled = $9,
                 confirmed = $10,
                 seen_at = CASE WHEN $11::boolean THEN NULL ELSE seen_at END,
                 restart_timestamps = CASE WHEN $12::boolean THEN '{"lastCollectedAt":null,"events":[]}'::jsonb ELSE restart_timestamps END,
                 updated_at = now()
             WHERE id = $1 AND user_id = $2
             RETURNING ${PROCESS_RULE_COLUMNS}`,
            [
                id,
                userId,
                values.nodeId,
                values.processName,
                values.kind,
                values.threshold,
                values.durationMinutes,
                values.noData,
                values.enabled,
                values.confirmed,
                values.resetSeen,
                values.resetRestarts,
            ],
        )
        return rows[0] ?? null
    }

    /** Deletes an owned rule. */
    async remove(userId: string, id: string): Promise<void> {
        await this.database.pool.query('DELETE FROM monitor_process_rule WHERE id = $1 AND user_id = $2', [id, userId])
    }

    /**
     * Returns distinct enabled watched process names for a node so agents include them in `watchedProcesses`.
     * Designed for `MonitorService.registerProcessWatchProvider`.
     */
    async watchedProcessNames(client: PoolClient, nodeId: string): Promise<string[]> {
        const { rows } = await client.query<{ process_name: string }>(
            `SELECT DISTINCT process_name FROM monitor_process_rule
             WHERE node_id = $1 AND enabled
             ORDER BY process_name
             LIMIT $2`,
            [nodeId, WATCHED_PROCESSES_LIMIT],
        )
        return rows.map((row) => row.process_name)
    }

    /** Lists accounts after `after` that have enabled process rules or open `process:` incidents. */
    async accountsAfter(after: string, limit: number): Promise<string[]> {
        const { rows } = await this.database.pool.query<{ user_id: string }>(
            `SELECT user_id FROM (
                 SELECT user_id FROM monitor_process_rule WHERE enabled
                 UNION
                 SELECT user_id FROM monitor_alert_state
                 WHERE rule_key LIKE $3 AND state IN ('pending', 'firing')
             ) due WHERE user_id > $1 ORDER BY user_id LIMIT $2`,
            [after, limit, `${PROCESS_ALERT_RULE_PREFIX}%`],
        )
        return rows.map((row) => row.user_id)
    }

    /** Loads all enabled rules for one account. */
    async enabledRules(userId: string): Promise<ProcessRuleRecord[]> {
        const { rows } = await this.database.pool.query<ProcessRuleRecord>(
            `SELECT ${PROCESS_RULE_COLUMNS} FROM monitor_process_rule
             WHERE user_id = $1 AND enabled
             ORDER BY id`,
            [userId],
        )
        return rows
    }

    /** Loads all rule ids for one account. */
    async ruleIds(userId: string): Promise<Set<string>> {
        const { rows } = await this.database.pool.query<{ id: string }>(
            'SELECT id FROM monitor_process_rule WHERE user_id = $1',
            [userId],
        )
        return new Set(rows.map((row) => row.id))
    }

    /** Loads node online state and current `watchedProcesses` section rows for owned nodes. */
    async nodeSectionFacts(userId: string, nodeIds: readonly string[]): Promise<Map<string, ProcessNodeSectionFacts>> {
        const result = new Map<string, ProcessNodeSectionFacts>()
        if (!nodeIds.length) return result
        const { rows } = await this.database.pool.query<NodeSectionRow>(
            `SELECT n.id AS node_id,
                    n.name AS node_name,
                    n.platform,
                    n.last_seen,
                    n.refresh_interval_ms,
                    s.status AS section_status,
                    s.tier AS section_tier,
                    s.collected_at AS section_collected_at,
                    s.interval_ms AS section_interval_ms,
                    s.payload AS section_payload
             FROM monitor_node n
             LEFT JOIN monitor_node_section s
               ON s.node_id = n.id AND s.name = $3 AND s.user_id = n.user_id
             WHERE n.user_id = $1 AND n.id = ANY($2::uuid[])`,
            [userId, nodeIds, WATCHED_PROCESSES_SECTION],
        )
        for (const row of rows) {
            result.set(row.node_id, {
                nodeId: row.node_id,
                nodeName: row.node_name,
                platform: row.platform,
                lastSeen: row.last_seen,
                refreshIntervalMs: row.refresh_interval_ms,
                section: row.section_status
                    ? {
                          status: row.section_status,
                          tier: row.section_tier,
                          collectedAt: row.section_collected_at,
                          intervalMs: row.section_interval_ms,
                      }
                    : null,
                payload: row.section_payload,
            })
        }
        return result
    }

    /** Records the first time a watched process was observed running. */
    async markSeen(ruleId: string, seenAt: Date): Promise<void> {
        await this.database.pool.query(
            'UPDATE monitor_process_rule SET seen_at = COALESCE(seen_at, $2) WHERE id = $1 AND seen_at IS NULL',
            [ruleId, seenAt],
        )
    }

    /** Persists updated restart counting window state for a rule. */
    async saveRestartState(ruleId: string, state: RestartState): Promise<void> {
        await this.database.pool.query('UPDATE monitor_process_rule SET restart_timestamps = $2::jsonb WHERE id = $1', [
            ruleId,
            JSON.stringify(state),
        ])
    }
}
