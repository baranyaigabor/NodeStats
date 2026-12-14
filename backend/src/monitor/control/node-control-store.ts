import { Injectable } from '@nestjs/common'
import type { AgentCapabilities } from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import type { Queryable } from './command-store.js'
import type { NodeControlRow } from './node-control-state.js'

const CONTROL_COLUMNS = `id, user_id, platform, workload, task_state, metrics, refresh_interval_ms, last_seen,
    capabilities, capabilities_seen_at, control_seen_at`

/** Maximum a stored report may lie in the future before a newer report is allowed to replace it. */
const FUTURE_REPORT_TOLERANCE = "interval '5 minutes'"

/** The node a connection authenticated as. */
export type NodeIdentity = {
    nodeId: string
    userId: string
    tokenHash: string
    refreshIntervalMs: number | null
}

/** Reads and writes the control related columns of `monitor_node`. */
@Injectable()
export class NodeControlStore {
    constructor(private readonly database: DatabaseService) {}

    /** Resolves a node credential hash to the node it belongs to. */
    async authenticate(tokenHash: string): Promise<NodeIdentity | undefined> {
        const { rows } = await this.database.pool.query<{
            id: string
            user_id: string
            token_hash: string
            refresh_interval_ms: number | null
        }>('SELECT id, user_id, token_hash, refresh_interval_ms FROM monitor_node WHERE token_hash = $1', [tokenHash])
        const row = rows[0]
        return (
            row && {
                nodeId: row.id,
                userId: row.user_id,
                tokenHash: row.token_hash,
                refreshIntervalMs: row.refresh_interval_ms,
            }
        )
    }

    /** Loads the control columns of a node, optionally locking the row for the surrounding transaction. */
    async load(db: Queryable, nodeId: string, lock = false): Promise<NodeControlRow | undefined> {
        const { rows } = await db.query<NodeControlRow>(
            `SELECT ${CONTROL_COLUMNS} FROM monitor_node WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`,
            [nodeId],
        )
        return rows[0]
    }

    /** Loads a node only when it belongs to the account. */
    async loadForUser(
        db: Queryable,
        userId: string,
        nodeId: string,
        lock = false,
    ): Promise<NodeControlRow | undefined> {
        const { rows } = await db.query<NodeControlRow>(
            `SELECT ${CONTROL_COLUMNS} FROM monitor_node WHERE id = $1 AND user_id = $2 ${lock ? 'FOR UPDATE' : ''}`,
            [nodeId, userId],
        )
        return rows[0]
    }

    /** Stores the latest capability report unless a newer one is already stored. Returns whether it was stored. */
    async recordCapabilities(
        db: Queryable,
        nodeId: string,
        capabilities: AgentCapabilities,
        seenAt: Date,
    ): Promise<boolean> {
        const { rowCount } = await db.query(
            `UPDATE monitor_node SET capabilities = $2::jsonb, capabilities_seen_at = $3
             WHERE id = $1 AND (
                 capabilities IS NULL
                 OR (capabilities->>'reportedAt')::timestamptz <= $4::timestamptz
                 OR (capabilities->>'reportedAt')::timestamptz > $3::timestamptz + ${FUTURE_REPORT_TOLERANCE})`,
            [nodeId, JSON.stringify(capabilities), seenAt, capabilities.reportedAt],
        )
        return Boolean(rowCount)
    }

    /** The policy revision of the stored report, if any. */
    async storedPolicyRevision(nodeId: string): Promise<string | null> {
        const { rows } = await this.database.pool.query<{ revision: string | null }>(
            "SELECT capabilities->>'policyRevision' AS revision FROM monitor_node WHERE id = $1",
            [nodeId],
        )
        return rows[0]?.revision ?? null
    }

    /** Marks the node as connected over the control channel. */
    async markConnected(nodeId: string, at: Date): Promise<void> {
        await this.database.pool.query('UPDATE monitor_node SET control_seen_at = $2 WHERE id = $1', [nodeId, at])
    }

    /** Refreshes the presence stamp of every node that holds a live connection on this process. */
    async touchPresence(nodeIds: readonly string[], at: Date): Promise<void> {
        if (nodeIds.length === 0) return
        await this.database.pool.query('UPDATE monitor_node SET control_seen_at = $2 WHERE id = ANY($1)', [nodeIds, at])
    }

    /** Clears the presence stamp only if no other connection refreshed it since. */
    async clearPresence(nodeId: string, stamp: Date): Promise<void> {
        await this.database.pool.query(
            'UPDATE monitor_node SET control_seen_at = NULL WHERE id = $1 AND control_seen_at = $2',
            [nodeId, stamp],
        )
    }

    /** Current credential hash per node. Missing entries belong to deleted nodes. */
    async credentialHashes(nodeIds: readonly string[]): Promise<Map<string, string>> {
        if (nodeIds.length === 0) return new Map()
        const { rows } = await this.database.pool.query<{ id: string; token_hash: string }>(
            'SELECT id, token_hash FROM monitor_node WHERE id = ANY($1)',
            [nodeIds],
        )
        return new Map(rows.map((row) => [row.id, row.token_hash]))
    }
}
