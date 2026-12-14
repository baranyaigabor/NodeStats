import { Injectable } from '@nestjs/common'
import type { ProcessSample } from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import type { Queryable } from '../control/command-store.js'

/** Age after which a stored process sample no longer counts as a picture of the node. */
export const PROCESS_SAMPLE_MAX_AGE_MS = 300_000

/** The latest bounded process snapshot of a node. It is partial: a missing process did not necessarily exit. */
export type StoredProcessSample = ProcessSample & { at: Date; partial: true }

/** Reads and writes the latest `processSample` of a node. */
@Injectable()
export class ProcessSampleStore {
    constructor(private readonly database: DatabaseService) {}

    /**
     * Replaces the stored sample unless a newer one is already stored.
     *
     * @param db The transaction client of the ingest.
     * @param nodeId The node the sample belongs to.
     * @param sample The validated snapshot.
     * @param at The time the server received it.
     * @returns Whether the sample was stored.
     */
    async record(db: Queryable, nodeId: string, sample: ProcessSample, at: Date): Promise<boolean> {
        const { rowCount } = await db.query(
            `UPDATE monitor_node SET process_sample = $2::jsonb, process_sample_at = $3
             WHERE id = $1 AND (process_sample_at IS NULL OR process_sample_at <= $3)`,
            [nodeId, JSON.stringify(sample), at],
        )
        return Boolean(rowCount)
    }

    /**
     * The latest sample of a node of the account. A sample older than {@link PROCESS_SAMPLE_MAX_AGE_MS} is
     * treated as absent, because a revoked task permission only shows as the section no longer arriving.
     *
     * @param userId The owner of the node.
     * @param nodeId The node to read.
     * @param now The reference time.
     * @returns The sample, or `undefined` when there is none or it is too old.
     */
    async latest(userId: string, nodeId: string, now: Date): Promise<StoredProcessSample | undefined> {
        const { rows } = await this.database.pool.query<{ process_sample: ProcessSample; process_sample_at: Date }>(
            `SELECT process_sample, process_sample_at FROM monitor_node
             WHERE id = $1 AND user_id = $2 AND process_sample IS NOT NULL`,
            [nodeId, userId],
        )
        const row = rows[0]
        if (!row || now.getTime() - row.process_sample_at.getTime() > PROCESS_SAMPLE_MAX_AGE_MS) return undefined
        return { ...row.process_sample, at: row.process_sample_at, partial: true }
    }
}
