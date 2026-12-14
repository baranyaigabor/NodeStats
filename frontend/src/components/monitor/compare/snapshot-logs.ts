/**
 * Collects the log excerpts of a snapshot. The export only reads the excerpt the live cache already holds for
 * a workload; it never asks an agent for logs. Every target ends with an explicit outcome, so a missing
 * excerpt is always explained in the manifest.
 * @module
 */
import type { SnapshotLogReason, WorkloadActions } from '@fullstack-starter/shared'
import type { ResolvedTarget } from './compare-selection'

/** Excerpt that made it into the snapshot, or the reason why it did not. */
export type LogOutcome =
    | { readonly status: 'included'; readonly targetId: string; readonly text: string }
    | { readonly status: 'unavailable'; readonly targetId: string; readonly reason: SnapshotLogReason }

/** Read access to the live log cache. */
export interface LogCacheIo {
    /** Latest workload job of a node for one workload, including cached log text of a finished log job. */
    actions(nodeId: string, workloadId: string, signal: AbortSignal): Promise<WorkloadActions>
}

/** Decides whether reading logs is allowed for a node. `undefined` means the node reports no policy. */
export type LogPolicy = (nodeId: string) => boolean | undefined

/** Options of {@link collectLogs}. */
export interface LogCollection {
    readonly targets: readonly ResolvedTarget[]
    readonly include: boolean
    readonly policy: LogPolicy
    readonly io: LogCacheIo
    readonly signal: AbortSignal
}

function unavailable(target: ResolvedTarget, reason: SnapshotLogReason): LogOutcome {
    return { status: 'unavailable', targetId: target.id, reason }
}

async function readWorkloadLog(target: ResolvedTarget, io: LogCacheIo, signal: AbortSignal): Promise<LogOutcome> {
    try {
        const { available, job } = await io.actions(target.nodeId, target.workloadId!, signal)
        if (job?.operation === 'logs' && job.status === 'done' && job.logs) {
            return { status: 'included', targetId: target.id, text: job.logs }
        }
        return unavailable(target, available ? 'not-cached' : 'host-unavailable')
    } catch (failure) {
        if (signal.aborted) throw failure
        return unavailable(target, 'failed')
    }
}

function settledWithoutRequest(target: ResolvedTarget, request: LogCollection): LogOutcome | null {
    if (target.kind === 'node') return unavailable(target, 'not-applicable')
    if (!request.include) return unavailable(target, 'excluded')
    if (request.policy(target.nodeId) === false) return unavailable(target, 'policy')
    return null
}

/**
 * Determines the log outcome of every target. Nodes have no workload log, a denied policy is respected before
 * any request is made, and failures degrade to an explained absence instead of failing the export.
 * @param request Targets, the person's choice, the node policy and the cache reader.
 * @returns One outcome per target, in target order.
 */
export async function collectLogs(request: LogCollection): Promise<LogOutcome[]> {
    return Promise.all(
        request.targets.map(
            async (target) =>
                settledWithoutRequest(target, request) ?? (await readWorkloadLog(target, request.io, request.signal)),
        ),
    )
}
