import { Injectable } from '@nestjs/common'
import {
    PROCESS_HISTORY_MAX_ENTRIES,
    mergeProcessSampleIntoBucket,
    processHistoryBucketStartMs,
    type ProcessHistoryBucketInput,
    type ProcessHistoryRow,
    type ProcessSampleInput,
} from '@fullstack-starter/shared'
import type { Pool, PoolClient } from 'pg'
import type { RollupStep } from '../rollup/rollup-steps.js'
import { processHistoryDaysFromEnvironment } from './process-history-policy.js'

/** Most expired process-history rows deleted per retention pass. */
export const PROCESS_HISTORY_PRUNE_BATCH = 5_000

type BucketRow = {
    bucket_start: Date
    sample_count: number
    rows: ProcessHistoryRow[]
}

/** Persistence and pruning for per-node UTC minute buckets of busiest processes. */
@Injectable()
export class ProcessHistoryStore {
    /**
     * Merges one `processSample` snapshot into the node's UTC minute bucket inside the caller's transaction.
     *
     * Existing row locking (`FOR UPDATE`) ensures concurrent ingests for the same node and minute never drop updates.
     */
    async mergeSample(
        client: PoolClient,
        nodeId: string,
        at: Date,
        processes: readonly ProcessSampleInput[],
    ): Promise<void> {
        const bucketStartMs = processHistoryBucketStartMs(at.getTime())
        const bucketStart = new Date(bucketStartMs)
        const existing = await client.query<{ sample_count: number; rows: ProcessHistoryRow[] }>(
            `SELECT sample_count, rows
             FROM monitor_process_minute
             WHERE node_id = $1 AND bucket_start = $2
             FOR UPDATE`,
            [nodeId, bucketStart],
        )
        const row = existing.rows[0]
        const merged = mergeProcessSampleIntoBucket(
            bucketStartMs,
            row ? { sampleCount: row.sample_count, rows: Array.isArray(row.rows) ? row.rows : [] } : null,
            processes,
            PROCESS_HISTORY_MAX_ENTRIES,
        )
        await client.query(
            `INSERT INTO monitor_process_minute (node_id, bucket_start, sample_count, rows)
             VALUES ($1, $2, $3, $4::jsonb)
             ON CONFLICT (node_id, bucket_start) DO UPDATE SET
                 sample_count = EXCLUDED.sample_count,
                 rows = EXCLUDED.rows`,
            [nodeId, bucketStart, merged.sampleCount, JSON.stringify(merged.rows)],
        )
    }

    /** Reads minute buckets for a node across `[from, to]` aligned to UTC minute boundaries. */
    async readBuckets(pool: Pool, nodeId: string, from: Date, to: Date): Promise<ProcessHistoryBucketInput[]> {
        const start = new Date(processHistoryBucketStartMs(from.getTime()))
        const end = new Date(processHistoryBucketStartMs(to.getTime()))
        const { rows } = await pool.query<BucketRow>(
            `SELECT bucket_start, sample_count, rows
             FROM monitor_process_minute
             WHERE node_id = $1
               AND bucket_start >= $2
               AND bucket_start <= $3
             ORDER BY bucket_start ASC`,
            [nodeId, start, end],
        )
        return rows.map((row) => ({
            bucketStartMs: row.bucket_start.getTime(),
            sampleCount: row.sample_count,
            rows: Array.isArray(row.rows) ? row.rows : [],
        }))
    }
}

/**
 * Deletes `monitor_process_minute` rows older than `NODESTATS_PROCESS_HISTORY_DAYS` (default 7 days)
 * in bounded batches so the retention worker stays responsive.
 */
export const expireProcessHistory: RollupStep = async (client) => {
    const retentionDays = processHistoryDaysFromEnvironment(process.env)
    const { rowCount } = await client.query(
        `DELETE FROM monitor_process_minute WHERE ctid IN (
             SELECT ctid FROM monitor_process_minute
             WHERE bucket_start < now() - make_interval(days => $1)
             LIMIT $2
         )`,
        [retentionDays, PROCESS_HISTORY_PRUNE_BATCH],
    )
    return rowCount ?? 0
}
