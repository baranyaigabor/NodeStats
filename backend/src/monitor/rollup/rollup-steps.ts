import type { PoolClient } from 'pg'
import { expireAlertRecords } from '../alerts/alert-retention.js'
import { expireMemoryHistory } from '../anomaly/memory-retention.js'
import { expireProcessHistory } from '../processes/process-history.store.js'
import { HOUR_BUCKET_MS, MINUTE_BUCKET_MS, aggregateReadings, regroupBuckets } from './bucket-stats.js'
import type { TierCutoffs } from './retention-policy.js'
import {
    consumeLegacyMinutes,
    consumeMinuteHour,
    consumeRawSamples,
    expireBuckets,
    legacyMinuteBuckets,
    mergeBucketsIntoTier,
} from './tier-store.js'

/** Most raw samples that one transfer moves into minute buckets. */
export const RAW_BATCH_ROWS = 600

/** Most minute bucket rows that one transfer moves into hour buckets. */
export const MINUTE_BATCH_ROWS = 20_000

/** Most legacy minute documents that one transfer moves into hour buckets. */
export const LEGACY_BATCH_ROWS = 500

/** Most hour bucket rows that one cleanup deletes. */
export const EXPIRY_BATCH_ROWS = 10_000

/** Hours a backfill segment receipt is kept before pruning. */
export const BACKFILL_RECEIPT_RETENTION_HOURS = 48

/** Most backfill segment receipts that one cleanup pass deletes. */
export const BACKFILL_RECEIPT_PRUNE_BATCH = 5_000

/** Seconds a remote task list snapshot is kept before pruning. */
export const TASK_LIST_RETENTION_SECONDS = 60

/** Most stale remote task list snapshots that one cleanup pass deletes. */
export const TASK_LIST_PRUNE_BATCH = 1_000

/**
 * One bounded unit of retention work. It runs inside a transaction that holds the retention lock and
 * returns how many source rows it consumed, so zero means there was nothing to do.
 */
export type RollupStep = (client: PoolClient, cutoffs: TierCutoffs) => Promise<number>

/**
 * Moves raw samples older than the hot window into 1 minute buckets of the same node. The samples are
 * deleted and merged in one transaction, so a failure leaves the raw samples untouched.
 */
export const rollRawIntoMinutes: RollupStep = async (client, cutoffs) => {
    const consumed = await consumeRawSamples(client, cutoffs.rawToMinute, RAW_BATCH_ROWS)
    if (!consumed) return 0
    await mergeBucketsIntoTier(client, 'minute', consumed.nodeId, aggregateReadings(consumed.rows, MINUTE_BUCKET_MS))
    return consumed.rows.length
}

/**
 * Moves minute buckets older than the warm window into 1 hour buckets. Distributions are merged, so the
 * hour keeps a true 95th percentile.
 */
export const rollMinutesIntoHours: RollupStep = async (client, cutoffs) => {
    const consumed = await consumeMinuteHour(client, cutoffs.minuteToHour, MINUTE_BATCH_ROWS)
    if (!consumed) return 0
    await mergeBucketsIntoTier(client, 'hour', consumed.nodeId, regroupBuckets(consumed.rows, HOUR_BUCKET_MS))
    return consumed.rows.length
}

/**
 * Moves legacy minute documents older than the warm window into 1 hour buckets. They predate the
 * distribution, so the resulting statistics carry no sketch and report the 95th percentile as missing.
 */
export const rollLegacyIntoHours: RollupStep = async (client, cutoffs) => {
    const consumed = await consumeLegacyMinutes(client, cutoffs.minuteToHour, LEGACY_BATCH_ROWS)
    if (!consumed) return 0
    const buckets = regroupBuckets(legacyMinuteBuckets(consumed.rows), HOUR_BUCKET_MS)
    await mergeBucketsIntoTier(client, 'hour', consumed.nodeId, buckets)
    return consumed.rows.length
}

/** Deletes hour buckets that are older than the cold window. */
export const expireHours: RollupStep = (client, cutoffs) =>
    expireBuckets(client, 'hour', cutoffs.hourExpiry, EXPIRY_BATCH_ROWS)

/** Deletes pairing requests that have expired. Reports no work because it never needs a follow-up pass. */
export const expirePairings: RollupStep = async (client) => {
    await client.query('DELETE FROM monitor_pair WHERE expires_at<=now()')
    return 0
}

/**
 * Deletes backfill segment receipts older than 48 hours in bounded batches. Reports the deleted rows so a large
 * backlog is drained by quick follow-up passes.
 */
export const expireBackfillReceipts: RollupStep = async (client) => {
    const { rowCount } = await client.query(
        `DELETE FROM monitor_backfill_receipt WHERE ctid IN (
             SELECT ctid FROM monitor_backfill_receipt
             WHERE received_at < now() - make_interval(hours => $1)
             LIMIT $2
         )`,
        [BACKFILL_RECEIPT_RETENTION_HOURS, BACKFILL_RECEIPT_PRUNE_BATCH],
    )
    return rowCount ?? 0
}

/**
 * Deletes remote task list snapshots older than 60 seconds in bounded batches. Reports the deleted rows so a
 * backlog is drained by quick follow-up passes.
 */
export const expireTaskLists: RollupStep = async (client) => {
    const { rowCount } = await client.query(
        `DELETE FROM monitor_node_task_list WHERE ctid IN (
             SELECT ctid FROM monitor_node_task_list
             WHERE collected_at < now() - make_interval(secs => $1)
             LIMIT $2
         )`,
        [TASK_LIST_RETENTION_SECONDS, TASK_LIST_PRUNE_BATCH],
    )
    return rowCount ?? 0
}

/** Retention steps in the order they run. */
export const rollupSteps: readonly RollupStep[] = [
    expirePairings,
    expireBackfillReceipts,
    expireTaskLists,
    expireAlertRecords,
    expireMemoryHistory,
    expireProcessHistory,
    rollRawIntoMinutes,
    rollMinutesIntoHours,
    rollLegacyIntoHours,
    expireHours,
]
