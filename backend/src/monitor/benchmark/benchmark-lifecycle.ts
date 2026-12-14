import {
    BENCHMARK_CANCEL_GRACE_MS,
    BENCHMARK_LEASE_GRACE_MS,
    benchmarkFailureReason,
    type BenchmarkFailure,
    type BenchmarkRunReport,
    type BenchmarkRunState,
    type BenchmarkRequestSettings,
    type ControlJobState,
} from '@fullstack-starter/shared'

/** Time after which a queued run without any command is given up, because its dispatch was lost. */
export const BENCHMARK_DISPATCH_GRACE_MS = 120_000

/** A stored benchmark run as the lifecycle sees it. */
export type BenchmarkRunRecord = {
    id: string
    userId: string
    nodeId: string
    status: BenchmarkRunState
    testVersion: string | null
    requestedSettings: BenchmarkRequestSettings
    maxDurationMs: number
    report: BenchmarkRunReport | null
    failure: BenchmarkFailure | null
    cancelRequestedAt: Date | null
    createdAt: Date
    startedAt: Date | null
    finishedAt: Date | null
    leaseUntil: Date | null
}

/** Column changes of a run. Absent keys stay as they are. */
export type RunPatch = Partial<
    Pick<
        BenchmarkRunRecord,
        | 'status'
        | 'testVersion'
        | 'report'
        | 'failure'
        | 'cancelRequestedAt'
        | 'startedAt'
        | 'finishedAt'
        | 'leaseUntil'
    >
>

/** What the lifecycle needs to know of the command that carries the run. */
export type RunCommand = {
    state: ControlJobState
    failureCode: string | null
    errorMessage: string | null
    startedAt: Date | null
    ackedAt: Date | null
    finishedAt: Date | null
    reportRejected: boolean
}

const ACTIVE: readonly BenchmarkRunState[] = ['queued', 'running']

const DEFAULT_FAILURE_CODE = 'agentError'

const FAILURE_MESSAGES: Record<string, string> = {
    agentRestarted: 'The agent restarted and lost the run.',
    timeout: 'The agent did not report a result in time.',
    leaseExpired: 'The run did not finish within its lease.',
    commandExpired: 'The agent did not pick the run up in time.',
    dispatchLost: 'The run was never handed to the control channel.',
    policyDenied: 'The local policy of the agent refused the run.',
    targetUnavailable: 'The agent could not run the benchmark.',
    agentError: 'The agent reported an error.',
    benchmarkFailed: 'The run failed.',
    invalidReport: 'The agent finished without a valid report.',
    capabilityRevoked: 'The benchmark capability was withdrawn before the run started.',
    cancelledByUser: 'The run was cancelled.',
    cancelUnconfirmed: 'The cancellation was requested but the agent never confirmed it.',
    timeBudget: 'The run used up its time budget.',
}

const CORRECTABLE_CODES: readonly string[] = [
    'timeout',
    'leaseExpired',
    'agentRestarted',
    'cancelUnconfirmed',
    'invalidReport',
]

/** True while the run is queued or running. */
export function isActive(status: BenchmarkRunState): boolean {
    return ACTIVE.includes(status)
}

/**
 * True when a report that arrives late may still complete a final run: the failure of a run that was settled
 * for lack of news, and a finished run whose numbers the agent has not delivered yet.
 */
export function canCorrect(run: Pick<BenchmarkRunRecord, 'status' | 'failure' | 'report'>): boolean {
    if (run.status === 'succeeded') return run.report === null
    return (
        (run.status === 'failed' || run.status === 'cancelled') &&
        run.failure !== null &&
        CORRECTABLE_CODES.includes(run.failure.code)
    )
}

function failure(code: string, message?: string | null): BenchmarkFailure {
    const text = message?.trim() || FAILURE_MESSAGES[code] || 'The agent reported an error.'
    return { code, message: text.slice(0, 400) }
}

function ended(
    status: Extract<BenchmarkRunState, 'failed' | 'cancelled' | 'expired'>,
    code: string,
    at: Date,
    message?: string | null,
): RunPatch {
    return { status, failure: failure(code, message), finishedAt: at, leaseUntil: null }
}

function parsedTime(value: string, fallback: Date): Date {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? fallback : parsed
}

/** The lease of a run that started at `startedAt`: its budget plus the time to deliver the report. */
export function leaseFor(startedAt: Date, maxDurationMs: number): Date {
    return new Date(startedAt.getTime() + maxDurationMs + BENCHMARK_LEASE_GRACE_MS)
}

/**
 * What the report of the agent does to a run. A report of another run changes nothing, and a final run only
 * accepts one when it failed for lack of news, so a late report corrects a timeout, a lost lease or a restart.
 *
 * @returns The changes, or `null` when the report does not apply.
 */
export function settleFromReport(run: BenchmarkRunRecord, report: BenchmarkRunReport, now: Date): RunPatch | null {
    if (report.runId !== run.id) return null
    if (!isActive(run.status) && !canCorrect(run)) return null
    const finishedAt = parsedTime(report.finishedAt, now)
    const common: RunPatch = {
        report,
        testVersion: report.testVersion,
        startedAt: run.startedAt ?? parsedTime(report.startedAt, now),
        finishedAt,
        leaseUntil: null,
    }
    switch (report.status) {
        case 'completed':
            return { ...common, status: 'succeeded', failure: null }
        case 'cancelled': {
            const requested = run.cancelRequestedAt !== null
            return {
                ...common,
                status: requested ? 'cancelled' : 'failed',
                failure: failure(requested ? 'cancelledByUser' : 'timeBudget', benchmarkFailureReason(report)),
            }
        }
        case 'failed':
            return { ...common, status: 'failed', failure: failure('benchmarkFailed', benchmarkFailureReason(report)) }
        default: {
            const unreachable: never = report.status
            return unreachable
        }
    }
}

function settledByCommand(run: BenchmarkRunRecord, command: RunCommand, now: Date): RunPatch | null {
    const at = command.finishedAt ?? now
    switch (command.state) {
        case 'queued':
        case 'sent':
            return null
        case 'acked':
        case 'running':
            return run.status === 'queued' ? started(run, command, now) : null
        case 'succeeded':
            return command.reportRejected
                ? ended('failed', 'invalidReport', at)
                : finishedWithoutNumbers(run, command, at)
        case 'expired':
            return ended('expired', 'commandExpired', at)
        case 'cancelled':
            return ended(
                'cancelled',
                command.failureCode === 'cancelledByUser' ? 'cancelledByUser' : 'capabilityRevoked',
                at,
            )
        case 'failed':
            return failedByCommand(run, command, at)
        default: {
            const unreachable: never = command.state
            return unreachable
        }
    }
}

function started(run: BenchmarkRunRecord, command: RunCommand, now: Date): RunPatch {
    const startedAt = command.startedAt ?? command.ackedAt ?? now
    return { status: 'running', startedAt, leaseUntil: leaseFor(startedAt, run.maxDurationMs) }
}

function finishedWithoutNumbers(run: BenchmarkRunRecord, command: RunCommand, at: Date): RunPatch {
    return {
        status: 'succeeded',
        failure: null,
        startedAt: run.startedAt ?? command.startedAt ?? command.ackedAt ?? at,
        finishedAt: at,
        leaseUntil: null,
    }
}

function failedByCommand(run: BenchmarkRunRecord, command: RunCommand, at: Date): RunPatch {
    switch (command.failureCode) {
        case 'commandExpired':
            return ended('expired', 'commandExpired', at)
        case 'benchmarkCancelled':
            return run.cancelRequestedAt === null
                ? ended('failed', 'timeBudget', at, command.errorMessage)
                : ended('cancelled', 'cancelledByUser', at, command.errorMessage)
        default:
            return ended('failed', command.failureCode ?? DEFAULT_FAILURE_CODE, at, command.errorMessage)
    }
}

/**
 * Advances a run from the state of its command and the clock. A run settles at most once: final runs only
 * change through {@link settleFromReport}. A cancellation the agent never confirms and a lease that ran out are
 * settled here as well, so no run stays active forever.
 *
 * @returns The changes, or `null` when the run stays as it is.
 */
export function settleFromCommand(run: BenchmarkRunRecord, command: RunCommand | null, now: Date): RunPatch | null {
    if (!isActive(run.status)) return null
    if (!command) {
        const lost = now.getTime() - run.createdAt.getTime() > BENCHMARK_DISPATCH_GRACE_MS
        return lost ? ended('failed', 'dispatchLost', now) : null
    }
    const settled = settledByCommand(run, command, now)
    if (settled) return settled
    const unconfirmed =
        run.cancelRequestedAt !== null && now.getTime() - run.cancelRequestedAt.getTime() >= BENCHMARK_CANCEL_GRACE_MS
    if (unconfirmed) return ended('cancelled', 'cancelUnconfirmed', now)
    const expired = run.leaseUntil !== null && run.leaseUntil.getTime() <= now.getTime()
    return expired ? ended('failed', 'leaseExpired', now) : null
}

/** The note a cancellation request leaves on an active run, or `null` when it was requested before. */
export function requestCancel(run: BenchmarkRunRecord, now: Date): RunPatch | null {
    return isActive(run.status) && run.cancelRequestedAt === null ? { cancelRequestedAt: now } : null
}
