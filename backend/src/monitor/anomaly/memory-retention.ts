import type { RollupStep } from '../rollup/rollup-steps.js'
import { memoryHistoryPolicyFromEnvironment, type MemoryHistoryPolicy } from './memory-history-policy.js'

/** Most expired rows one pass deletes from each table. */
export const MEMORY_PRUNE_BATCH = 5000

let cachedPolicy: MemoryHistoryPolicy | undefined

function currentPolicy(): MemoryHistoryPolicy {
    cachedPolicy ??= memoryHistoryPolicyFromEnvironment(process.env)
    return cachedPolicy
}

/**
 * Enforces the retention of the memory history: points past it and series that stopped reporting. The point cap per
 * series holds by construction, because one slot holds one point and the policy rejects a cap that cannot hold the
 * retention. The step reports the deleted rows so a backlog is drained by quick follow-up passes.
 */
export const expireMemoryHistory: RollupStep = async (client) => {
    const policy = currentPolicy()
    const retentionSeconds = policy.retentionMs / 1000
    const expired = await client.query(
        `DELETE FROM monitor_memory_point WHERE ctid IN (
             SELECT ctid FROM monitor_memory_point
             WHERE bucket_at < now() - make_interval(secs => $1) LIMIT $2
         )`,
        [retentionSeconds, MEMORY_PRUNE_BATCH],
    )
    const stale = await client.query(
        `DELETE FROM monitor_memory_subject WHERE ctid IN (
             SELECT ctid FROM monitor_memory_subject
             WHERE updated_at < now() - make_interval(secs => $1) LIMIT $2
         )`,
        [retentionSeconds, MEMORY_PRUNE_BATCH],
    )
    return (expired.rowCount ?? 0) + (stale.rowCount ?? 0)
}
