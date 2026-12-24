import {
    CLEANUP_MAX_ATTEMPTS,
    cleanupStatusFromTotals,
    summarizeCleanupItems,
    type CleanupItemResult,
    type CleanupItemStatus,
    type CleanupJobMode,
    type CleanupJobStatus,
    type CleanupOutcome,
    type CleanupResourceKind,
    type ControlJobState,
} from '@fullstack-starter/shared'

/** Time after which a queued job without any command is given up, because its dispatch was lost. */
export const CLEANUP_DISPATCH_GRACE_MS = 120_000

/** The failure of a whole job, as opposed to the reasons of single items. */
export type CleanupJobFailure = { code: string; message: string }

/** One object of a job with what became of it. */
export type CleanupItemRecord = {
    id: string
    kind: CleanupResourceKind
    name: string
    instance: string
    position: number
    status: CleanupItemStatus
    attempts: number
    retryable: boolean
    estimatedBytes: number | null
    reclaimedBytes: number | null
    reclaimedExact: boolean
    composeProject?: string | null
    message: string | null
}

/** A stored cleanup job as the lifecycle sees it. */
export type CleanupJobRecord = {
    id: string
    userId: string
    nodeId: string
    mode: CleanupJobMode
    status: CleanupJobStatus
    retryOf: string | null
    dryRunId: string | null
    inventoryRevision: string
    failure: CleanupJobFailure | null
    createdAt: Date
    startedAt: Date | null
    finishedAt: Date | null
}

/** Column changes of a job. Absent keys stay as they are. */
export type CleanupJobPatch = Partial<Pick<CleanupJobRecord, 'status' | 'failure' | 'startedAt' | 'finishedAt'>>

/** What the lifecycle needs to know of the command that carries the job. */
export type CleanupCommand = {
    state: ControlJobState
    failureCode: string | null
    errorCode: string | null
    errorMessage: string | null
    startedAt: Date | null
    ackedAt: Date | null
}

/** The next state of a job: its column changes and the complete list of its items. */
export type JobSettlement = { patch: CleanupJobPatch; items: CleanupItemRecord[] }

const ACTIVE: readonly CleanupJobStatus[] = ['queued', 'running']

const CONTROL_CHARACTERS = /\p{Cc}/gu

const UNKNOWN_OUTCOME_CODES: readonly string[] = ['timeout', 'agentRestarted']

const UNRETRYABLE_CODES: readonly string[] = ['invalidOutcome', 'notSupported', 'invalidArguments']

const FAILURE_MESSAGES: Record<string, string> = {
    agentRestarted: 'The agent restarted while the job ran, so what happened to the items is unknown.',
    timeout: 'The agent did not report a result in time, so what happened to the items is unknown.',
    commandExpired: 'The agent did not pick the job up in time.',
    dispatchLost: 'The job was never handed to the control channel.',
    policyDenied: 'The local policy of the agent refused the job.',
    targetUnavailable: 'The agent could not reach the container engine or the cluster.',
    agentError: 'The agent reported an error.',
    invalidOutcome: 'The agent finished without a valid outcome.',
    capabilityRevoked: 'The cleanup capability was withdrawn before the job started.',
    cancelledByUser: 'The job was cancelled.',
}

const MISSING_RESULT_MESSAGE = 'The agent reported no result for this item'

/** True while the job is queued or running. */
export function isActive(status: CleanupJobStatus): boolean {
    return ACTIVE.includes(status)
}

/** True when a job failed without its outcome being known, so a late result of the agent may still fill it in. */
export function canCorrect(job: Pick<CleanupJobRecord, 'status' | 'failure'>): boolean {
    return job.status === 'failed' && job.failure !== null && UNKNOWN_OUTCOME_CODES.includes(job.failure.code)
}

/** Whether the outcome belongs to the kind of job it came for. */
export function outcomeMatches(job: Pick<CleanupJobRecord, 'mode'>, outcome: CleanupOutcome): boolean {
    return outcome.dryRun === (job.mode === 'dryRun')
}

function failure(code: string, message?: string | null): CleanupJobFailure {
    const text =
        message?.replace(CONTROL_CHARACTERS, ' ').trim() || FAILURE_MESSAGES[code] || FAILURE_MESSAGES.agentError!
    return { code, message: text.slice(0, 400) }
}

function applyResult(item: CleanupItemRecord, result: CleanupItemResult, dryRun: boolean): CleanupItemRecord {
    const removed = result.status === 'removed'
    return {
        ...item,
        status: result.status,
        attempts: dryRun ? item.attempts : Math.min(CLEANUP_MAX_ATTEMPTS, Math.max(item.attempts + 1, result.attempts)),
        retryable: result.status === 'failed' && result.retryable,
        estimatedBytes: result.estimatedBytes ?? item.estimatedBytes,
        reclaimedBytes: removed ? (result.reclaimedBytes ?? null) : null,
        reclaimedExact: removed && result.reclaimedBytes !== undefined && result.reclaimedExact === true,
        message: result.message?.replace(CONTROL_CHARACTERS, ' ').trim() || null,
    }
}

function withoutResult(item: CleanupItemRecord): CleanupItemRecord {
    return {
        ...item,
        status: 'failed',
        retryable: true,
        reclaimedBytes: null,
        reclaimedExact: false,
        message: MISSING_RESULT_MESSAGE,
    }
}

function finish(job: CleanupJobRecord, items: CleanupItemRecord[], now: Date): JobSettlement {
    const status = cleanupStatusFromTotals(summarizeCleanupItems(items))
    return { patch: { status, failure: null, startedAt: job.startedAt ?? now, finishedAt: now }, items }
}

/**
 * What the outcome of the agent does to a job. Every item gets the result the agent reported, an item the
 * agent did not mention fails retryably, and the job status follows from the items. A job that already
 * settled only accepts an outcome when it failed for lack of news.
 *
 * @returns The next state, or `null` when the outcome does not apply.
 */
export function settleFromOutcome(
    job: CleanupJobRecord,
    items: readonly CleanupItemRecord[],
    outcome: CleanupOutcome,
    now: Date,
): JobSettlement | null {
    if (!outcomeMatches(job, outcome)) return null
    if (!isActive(job.status) && !canCorrect(job)) return null
    const results = new Map(outcome.results.map((result) => [result.id, result]))
    const next = items.map((item) => {
        const result = results.get(item.id)
        return result ? applyResult(item, result, outcome.dryRun) : withoutResult(item)
    })
    return finish(job, next, now)
}

function pendingTo(
    items: readonly CleanupItemRecord[],
    status: Extract<CleanupItemStatus, 'failed' | 'cancelled'>,
    retryable: boolean,
    message: string,
): CleanupItemRecord[] {
    return items.map((item) =>
        item.status === 'pending'
            ? { ...item, status, retryable, reclaimedBytes: null, reclaimedExact: false, message }
            : item,
    )
}

function endedWith(
    job: CleanupJobRecord,
    items: readonly CleanupItemRecord[],
    status: Extract<CleanupJobStatus, 'failed' | 'expired' | 'cancelled'>,
    code: string,
    now: Date,
    message?: string | null,
    agentCode?: string | null,
): JobSettlement {
    const reason = failure(code, message)
    const itemStatus = status === 'failed' ? 'failed' : 'cancelled'
    const retryable = status === 'failed' && !UNRETRYABLE_CODES.includes(agentCode ?? code)
    return {
        patch: { status, failure: reason, startedAt: job.startedAt, finishedAt: now },
        items: pendingTo(items, itemStatus, retryable, reason.message),
    }
}

function settledByCommand(
    job: CleanupJobRecord,
    items: readonly CleanupItemRecord[],
    command: CleanupCommand,
    now: Date,
): JobSettlement | null {
    switch (command.state) {
        case 'queued':
        case 'sent':
            return null
        case 'acked':
        case 'running':
            return job.status === 'queued'
                ? {
                      patch: { status: 'running', startedAt: command.startedAt ?? command.ackedAt ?? now },
                      items: [...items],
                  }
                : null
        case 'succeeded':
            return endedWith(job, items, 'failed', 'invalidOutcome', now)
        case 'expired':
            return endedWith(job, items, 'expired', 'commandExpired', now)
        case 'cancelled':
            return endedWith(
                job,
                items,
                'cancelled',
                command.failureCode === 'cancelledByUser' ? 'cancelledByUser' : 'capabilityRevoked',
                now,
            )
        case 'failed':
            return command.failureCode === 'commandExpired'
                ? endedWith(job, items, 'expired', 'commandExpired', now)
                : endedWith(
                      job,
                      items,
                      'failed',
                      command.failureCode ?? 'agentError',
                      now,
                      command.errorMessage,
                      command.errorCode,
                  )
        default: {
            const unreachable: never = command.state
            return unreachable
        }
    }
}

/**
 * Advances a job from the state of its command and the clock. Items that never got a result end up failed
 * (retryable, when the agent may simply not have reached them) or cancelled (when the job never ran). A job
 * settles at most once here, a settled job only changes through {@link settleFromOutcome}.
 *
 * @returns The next state, or `null` when the job stays as it is.
 */
export function settleFromCommand(
    job: CleanupJobRecord,
    items: readonly CleanupItemRecord[],
    command: CleanupCommand | null,
    now: Date,
): JobSettlement | null {
    if (!isActive(job.status)) return null
    if (!command) {
        const lost = now.getTime() - job.createdAt.getTime() > CLEANUP_DISPATCH_GRACE_MS
        return lost ? endedWith(job, items, 'failed', 'dispatchLost', now) : null
    }
    return settledByCommand(job, items, command, now)
}

/**
 * Carries the results of a retry job over to the job it retried, so the original shows the final state of
 * every item and its status follows from them. Items the retry never ran stay as they were.
 *
 * @param source The job that was retried and its items.
 * @param retried The items of the retry job after it settled.
 * @returns The next state of the source job, or `null` when the retry decided nothing yet.
 */
export function carryRetryResults(
    source: CleanupJobRecord,
    sourceItems: readonly CleanupItemRecord[],
    retried: readonly CleanupItemRecord[],
): JobSettlement | null {
    const decided = new Map(
        retried
            .filter((item) => item.status !== 'pending' && item.status !== 'cancelled')
            .map((item) => [item.id, item]),
    )
    if (decided.size === 0) return null
    const items = sourceItems.map((item) => {
        const next = decided.get(item.id)
        return next ? { ...next, position: item.position } : item
    })
    const status = cleanupStatusFromTotals(summarizeCleanupItems(items))
    const settled = status === 'succeeded' || status === 'partial'
    return { patch: { status, failure: settled ? null : source.failure }, items }
}

function sameItem(left: CleanupItemRecord, right: CleanupItemRecord): boolean {
    return (
        left.status === right.status &&
        left.attempts === right.attempts &&
        left.retryable === right.retryable &&
        left.estimatedBytes === right.estimatedBytes &&
        left.reclaimedBytes === right.reclaimedBytes &&
        left.reclaimedExact === right.reclaimedExact &&
        left.message === right.message
    )
}

/**
 * The items whose rows have to be written back after a settlement.
 *
 * @param before The items as they are stored.
 * @param after The items after the settlement.
 */
export function changedItems(
    before: readonly CleanupItemRecord[],
    after: readonly CleanupItemRecord[],
): CleanupItemRecord[] {
    const previous = new Map(before.map((item) => [item.id, item]))
    return after.filter((item) => {
        const old = previous.get(item.id)
        return !old || !sameItem(old, item)
    })
}
