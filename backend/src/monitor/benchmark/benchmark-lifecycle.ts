import {
    BENCHMARK_CANCEL_GRACE_MS,
    BENCHMARK_HEARTBEAT_INTERVAL_MS,
    BENCHMARK_HEARTBEAT_LEASE_MS,
    BENCHMARK_LEASE_GRACE_MS,
    BENCHMARK_STOP_FAILURE_CODES,
    benchmarkFailureReason,
    benchmarkModeOf,
    benchmarkStopReason,
    benchmarkVerificationFailed,
    type BenchmarkFailure,
    type BenchmarkRunReport,
    type BenchmarkRunState,
    type BenchmarkRequestSettings,
    type ControlJobState,
} from '@fullstack-starter/shared'
import { PRESENCE_TTL_MS } from '../control/control.constants.js'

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
    nodeSeenAt?: Date | null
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
    benchmarkVerificationFailed: 'The machine computed or stored a result wrongly.',
    benchmarkResting: 'The machine has not rested long enough since its last stress or stability run.',
    benchmarkTemperature: 'The agent stopped the run because the machine got too hot.',
    benchmarkThermal: 'The agent stopped the run because the operating system reported a critical thermal state.',
    benchmarkSpeedLimit: 'The agent stopped the run because the processor was held far below its speed.',
    benchmarkBattery: 'The agent stopped the run because the machine switched to battery power.',
    benchmarkMemory: 'The agent stopped the run because the machine ran low on memory.',
    benchmarkDisk: 'The agent stopped the run because the disk ran low on free space.',
    benchmarkChannelLost: 'The agent stopped the run because it lost the control channel.',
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

/**
 * The latest end of the lease of a run that started at `startedAt`: its budget plus the time to deliver the report.
 * A run that holds a load for minutes never gets that far on a single grant, see {@link usesHeartbeat}.
 */
export function leaseFor(startedAt: Date, maxDurationMs: number): Date {
    return new Date(startedAt.getTime() + maxDurationMs + BENCHMARK_LEASE_GRACE_MS)
}

/**
 * True for the runs whose lease is renewed in small steps while the agent is connected: the stress and stability
 * runs, which are long enough that a lost agent must not hold the node for the whole budget.
 */
export function usesHeartbeat(run: Pick<BenchmarkRunRecord, 'requestedSettings'>): boolean {
    return benchmarkModeOf(run.requestedSettings) !== 'standard'
}

function firstLease(run: BenchmarkRunRecord, startedAt: Date): Date {
    const latest = leaseFor(startedAt, run.maxDurationMs)
    if (!usesHeartbeat(run)) return latest
    return new Date(Math.min(latest.getTime(), startedAt.getTime() + BENCHMARK_HEARTBEAT_LEASE_MS))
}

function agentConnected(command: RunCommand, now: Date): boolean {
    return command.nodeSeenAt != null && now.getTime() - command.nodeSeenAt.getTime() <= PRESENCE_TTL_MS
}

/**
 * Renews the lease of a heartbeat run, at most every heartbeat interval, while the control channel of the agent
 * is alive and the hard limit of the run is not reached, and expires it otherwise.
 */
function settledByLease(run: BenchmarkRunRecord, command: RunCommand, now: Date): RunPatch | null {
    if (run.leaseUntil === null) return null
    if (usesHeartbeat(run) && agentConnected(command, now)) {
        const hardLimit = leaseFor(run.startedAt ?? run.createdAt, run.maxDurationMs)
        if (now.getTime() < hardLimit.getTime()) {
            const renewed = Math.min(hardLimit.getTime(), now.getTime() + BENCHMARK_HEARTBEAT_LEASE_MS)
            const gained = renewed - run.leaseUntil.getTime()
            return gained >= BENCHMARK_HEARTBEAT_INTERVAL_MS ? { leaseUntil: new Date(renewed) } : null
        }
    }
    return run.leaseUntil.getTime() <= now.getTime() ? ended('failed', 'leaseExpired', now) : null
}

function settledFromReportStatus(run: BenchmarkRunRecord, report: BenchmarkRunReport): RunPatch {
    const reason = benchmarkStopReason(report)
    const stopCode = reason === null ? null : BENCHMARK_STOP_FAILURE_CODES[reason]
    const message = benchmarkFailureReason(report)
    switch (report.status) {
        case 'completed':
            return { status: 'succeeded', failure: null }
        case 'cancelled': {
            const code = run.cancelRequestedAt !== null ? 'cancelledByUser' : (stopCode ?? 'timeBudget')
            return { status: code === 'cancelledByUser' ? 'cancelled' : 'failed', failure: failure(code, message) }
        }
        case 'failed': {
            const code = benchmarkVerificationFailed(report)
                ? 'benchmarkVerificationFailed'
                : stopCode && stopCode !== 'cancelledByUser' && stopCode !== 'timeBudget'
                  ? stopCode
                  : 'benchmarkFailed'
            return { status: 'failed', failure: failure(code, message) }
        }
        default: {
            const unreachable: never = report.status
            return unreachable
        }
    }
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
    return { ...common, ...settledFromReportStatus(run, report) }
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
    return { status: 'running', startedAt, leaseUntil: firstLease(run, startedAt) }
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
    return settledByLease(run, command, now)
}

/** The note a cancellation request leaves on an active run, or `null` when it was requested before. */
export function requestCancel(run: BenchmarkRunRecord, now: Date): RunPatch | null {
    return isActive(run.status) && run.cancelRequestedAt === null ? { cancelRequestedAt: now } : null
}
