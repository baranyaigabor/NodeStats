import {
    CLEANUP_APPROVAL_WINDOW_MS,
    cleanupItemLabel,
    retryableCleanupItems,
    summarizeCleanupItems,
    type CleanupJob,
} from '@fullstack-starter/shared'
import type { CleanupItemRecord, CleanupJobRecord } from './cleanup-lifecycle.js'

/** What the view needs to know of the jobs around the one it shows. */
export type JobContext = {
    retryJobIds: readonly string[]
    approvedJobId: string | null
    nodeBusy: boolean
    now: Date
}

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null)

function approvableUntil(job: CleanupJobRecord, totalWouldRemove: number, context: JobContext): Date | null {
    const waiting = job.mode === 'dryRun' && job.status === 'succeeded' && context.approvedJobId === null
    if (!waiting || !job.finishedAt || totalWouldRemove === 0) return null
    return new Date(job.finishedAt.getTime() + CLEANUP_APPROVAL_WINDOW_MS)
}

/**
 * The account facing view of a stored job. A dry run can be approved while it is fresh, no job approved it
 * yet and the node is idle. A job can be retried while it has failed items that are worth another attempt.
 *
 * @param job The stored job.
 * @param items The items of the job.
 * @param context The links to other jobs and the clock.
 */
export function toCleanupJob(
    job: CleanupJobRecord,
    items: readonly CleanupItemRecord[],
    context: JobContext,
): CleanupJob {
    const totals = summarizeCleanupItems(items)
    const until = approvableUntil(job, totals.wouldRemove, context)
    const retryable = job.mode === 'execute' && (job.status === 'partial' || job.status === 'failed')
    return {
        id: job.id,
        nodeId: job.nodeId,
        mode: job.mode,
        status: job.status,
        retryOf: job.retryOf,
        dryRunId: job.dryRunId,
        approvedJobId: context.approvedJobId,
        retryJobIds: [...context.retryJobIds],
        failure: job.failure,
        totals,
        items: items.map((item) => ({
            id: item.id,
            kind: item.kind,
            name: item.name,
            instance: item.instance,
            status: item.status,
            attempts: item.attempts,
            retryable: item.retryable,
            estimatedBytes: item.estimatedBytes,
            reclaimedBytes: item.reclaimedBytes,
            reclaimedExact: item.reclaimedExact,
            message: item.message,
            label: cleanupItemLabel(item.status, item.message),
        })),
        canApprove: until !== null && until.getTime() > context.now.getTime() && !context.nodeBusy,
        canRetry: retryable && retryableCleanupItems(items).length > 0 && !context.nodeBusy,
        approvableUntil: iso(until),
        createdAt: job.createdAt.toISOString(),
        startedAt: iso(job.startedAt),
        finishedAt: iso(job.finishedAt),
    }
}
