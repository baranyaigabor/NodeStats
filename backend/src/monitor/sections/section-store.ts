import { Inject, Injectable } from '@nestjs/common'
import type { SectionStatus, SectionTier, SectionValidation } from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import type { Queryable } from '../control/command-store.js'
import { SECTION_POLICY, type SectionPolicy } from './section-policy.js'

/** Most rows one purge statement deletes. */
const PURGE_BATCH = 500

/** One section as the ingest writes it. A missing `payload` records a status without a value. */
export type SectionWrite = {
    nodeId: string
    userId: string
    name: string
    payload?: Record<string, unknown>
    kind: SectionValidation
    status: SectionStatus
    tier?: SectionTier
    collectedAt?: Date
    intervalMs?: number
    partial: boolean
    receivedAt: Date
    sectionVersion: number
}

/** What happened to a write: stored, ignored because a newer value is stored, or refused by a size limit. */
export type SectionUpsert = { outcome: 'stored'; previousStatus?: SectionStatus } | { outcome: 'ignored' | 'budget' }

/** A stored section row. */
export type StoredSection = {
    name: string
    payload: Record<string, unknown> | null
    payload_kind: SectionValidation
    status: SectionStatus
    tier: SectionTier | null
    collected_at: Date | null
    interval_ms: number | null
    partial: boolean
    received_at: Date
    section_version: number
}

const UPSERT = `
WITH previous AS (
    SELECT status FROM monitor_node_section WHERE node_id = $1 AND name = $3
), room AS (
    SELECT (SELECT coalesce(sum(size_bytes), 0) FROM monitor_node_section WHERE node_id = $1 AND name <> $3) + $6::int <= $14::bigint
       AND (EXISTS (SELECT 1 FROM previous) OR (SELECT count(*) FROM monitor_node_section WHERE node_id = $1) < $15::int) AS ok
), written AS (
    INSERT INTO monitor_node_section AS s (node_id, user_id, name, payload, payload_kind, size_bytes, status, tier,
        collected_at, interval_ms, partial, received_at, section_version)
    SELECT $1, $2, $3, $4::jsonb, $5, $6::int, $7, $8, $9::timestamptz, $10::int, $11, $12::timestamptz, $13::int
    WHERE (SELECT ok FROM room)
    ON CONFLICT (node_id, name) DO UPDATE SET
        user_id = EXCLUDED.user_id,
        payload = CASE WHEN s.user_id <> EXCLUDED.user_id THEN EXCLUDED.payload ELSE coalesce(EXCLUDED.payload, s.payload) END,
        payload_kind = CASE WHEN EXCLUDED.payload IS NULL AND s.user_id = EXCLUDED.user_id THEN s.payload_kind ELSE EXCLUDED.payload_kind END,
        size_bytes = CASE WHEN EXCLUDED.payload IS NULL AND s.user_id = EXCLUDED.user_id THEN s.size_bytes ELSE EXCLUDED.size_bytes END,
        status = EXCLUDED.status,
        tier = coalesce(EXCLUDED.tier, s.tier),
        collected_at = CASE WHEN s.user_id <> EXCLUDED.user_id THEN EXCLUDED.collected_at
                            WHEN EXCLUDED.payload IS NULL AND s.payload IS NOT NULL THEN s.collected_at
                            ELSE coalesce(greatest(s.collected_at, EXCLUDED.collected_at), s.collected_at, EXCLUDED.collected_at) END,
        interval_ms = coalesce(EXCLUDED.interval_ms, s.interval_ms),
        partial = CASE WHEN EXCLUDED.payload IS NULL AND s.payload IS NOT NULL AND s.user_id = EXCLUDED.user_id
                       THEN s.partial ELSE EXCLUDED.partial END,
        received_at = EXCLUDED.received_at,
        section_version = EXCLUDED.section_version
    WHERE s.user_id <> EXCLUDED.user_id OR EXCLUDED.collected_at IS NULL OR s.collected_at IS NULL
       OR EXCLUDED.collected_at >= s.collected_at
    RETURNING 1
)
SELECT (SELECT status FROM previous) AS previous_status, (SELECT ok FROM room) AS room, EXISTS (SELECT 1 FROM written) AS stored`

const COLUMNS = `s.name, s.payload, s.payload_kind, s.status, s.tier, s.collected_at, s.interval_ms, s.partial,
    s.received_at, s.section_version`

/** Reads and writes the latest value of every section of a node. */
@Injectable()
export class SectionStore {
    constructor(
        private readonly database: DatabaseService,
        @Inject(SECTION_POLICY) private readonly policy: SectionPolicy,
    ) {}

    /**
     * Writes the latest value of a section idempotently. A value collected before the stored one is ignored,
     * a write without payload only changes the status, and a section the account does not own anymore is
     * replaced. The write is refused when it would exceed the size budget or the section count of the node.
     * The caller holds the node row lock, so the budget check cannot race.
     *
     * @param db The ingest transaction client.
     * @param write The section to store.
     * @returns The outcome, with the previously stored status when a value was stored.
     */
    async upsert(db: Queryable, write: SectionWrite): Promise<SectionUpsert> {
        const size = write.payload ? Buffer.byteLength(JSON.stringify(write.payload)) : 0
        const { rows } = await db.query<{ previous_status: SectionStatus | null; room: boolean; stored: boolean }>(
            UPSERT,
            [
                write.nodeId,
                write.userId,
                write.name,
                write.payload ? JSON.stringify(write.payload) : null,
                write.kind,
                size,
                write.status,
                write.tier ?? null,
                write.collectedAt ?? null,
                write.intervalMs ?? null,
                write.partial,
                write.receivedAt,
                write.sectionVersion,
                this.policy.nodeBudgetBytes,
                this.policy.maxSectionsPerNode,
            ],
        )
        const row = rows[0]
        if (row?.stored)
            return { outcome: 'stored', ...(row.previous_status ? { previousStatus: row.previous_status } : {}) }
        return { outcome: row?.room ? 'ignored' : 'budget' }
    }

    /**
     * Deletes the values of opt-in sections whose capability the policy of the node switched off. The rows stay as
     * `denied` without a payload, so the section reads as withheld and a later delivery starts from nothing.
     *
     * @param db The ingest transaction client.
     * @param nodeId The node.
     * @param names The names of the sections to clear.
     * @returns The number of cleared rows.
     */
    async withdraw(db: Queryable, nodeId: string, names: readonly string[]): Promise<number> {
        if (names.length === 0) return 0
        const { rowCount } = await db.query(
            `UPDATE monitor_node_section SET payload = NULL, size_bytes = 0, status = 'denied'
             WHERE node_id = $1 AND name = ANY($2::text[]) AND (payload IS NOT NULL OR status <> 'denied')`,
            [nodeId, names],
        )
        return rowCount ?? 0
    }

    /**
     * Every stored section of a node of the account. A row written for another account is never returned,
     * even when the node changed its owner since.
     *
     * @param userId The account.
     * @param nodeId The node.
     * @returns The rows ordered by name.
     */
    async list(userId: string, nodeId: string): Promise<StoredSection[]> {
        const { rows } = await this.database.pool.query<StoredSection>(
            `SELECT ${COLUMNS} FROM monitor_node_section s
             JOIN monitor_node n ON n.id = s.node_id AND n.user_id = s.user_id
             WHERE n.id = $1 AND n.user_id = $2 ORDER BY s.name`,
            [nodeId, userId],
        )
        return rows
    }

    /**
     * One stored section of a node of the account.
     *
     * @param userId The account.
     * @param nodeId The node.
     * @param name The section name.
     * @returns The row, or `undefined` when the node never reported it.
     */
    async find(userId: string, nodeId: string, name: string): Promise<StoredSection | undefined> {
        const { rows } = await this.database.pool.query<StoredSection>(
            `SELECT ${COLUMNS} FROM monitor_node_section s
             JOIN monitor_node n ON n.id = s.node_id AND n.user_id = s.user_id
             WHERE n.id = $1 AND n.user_id = $2 AND s.name = $3`,
            [nodeId, userId, name],
        )
        return rows[0]
    }

    /**
     * Deletes the sections that were not received again within their retention window, and the sections a
     * previous owner of a moved node left behind. Those are never read, so deleting them only frees space.
     *
     * @param now The reference time.
     * @param limit Most rows one statement deletes.
     * @returns The number of deleted rows.
     */
    async purgeExpired(now: Date, limit = PURGE_BATCH): Promise<number> {
        const overridden = [...this.policy.overridesMs.keys()]
        let deleted = await this.purgeForeign(limit)
        for (const [name, retentionMs] of this.policy.overridesMs) {
            deleted += await this.purge('name = $1', [name], new Date(now.getTime() - retentionMs), limit)
        }
        const cutoff = new Date(now.getTime() - this.policy.retentionMs)
        return deleted + (await this.purge('name <> ALL($1::text[])', [overridden], cutoff, limit))
    }

    private async purgeForeign(limit: number): Promise<number> {
        const { rowCount } = await this.database.pool.query(
            `DELETE FROM monitor_node_section WHERE ctid IN (
                SELECT s.ctid FROM monitor_node_section s
                JOIN monitor_node n ON n.id = s.node_id
                WHERE n.user_id <> s.user_id LIMIT $1)`,
            [limit],
        )
        return rowCount ?? 0
    }

    private async purge(condition: string, parameters: unknown[], cutoff: Date, limit: number): Promise<number> {
        const { rowCount } = await this.database.pool.query(
            `DELETE FROM monitor_node_section WHERE ctid IN (
                SELECT ctid FROM monitor_node_section
                WHERE ${condition} AND received_at < $${parameters.length + 1} LIMIT $${parameters.length + 2})`,
            [...parameters, cutoff, limit],
        )
        return rowCount ?? 0
    }
}
