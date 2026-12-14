import {
    SelfUpdateArgsSchema,
    type ControlJobState,
    type UpdateFailureCode,
    type UpdateJobOutcome,
    type UpdateJobStatus,
} from '@fullstack-starter/shared'
import { FailureCode } from '../control/command-types.js'

/** Command kind of a remote update. Commands of this kind are read without the typed control registry. */
export const UPDATE_COMMAND_KIND = 'selfUpdate'

const ROLLED_BACK: UpdateFailureCode = 'updateRolledBack'
const UNSUPPORTED: UpdateFailureCode = 'updateUnsupported'
const CANCELLED_CODE = 'cancelled'
const DEFAULT_REASON = 'The update failed'

const SERVER_REASONS: Readonly<Record<string, string>> = {
    [FailureCode.timeout]: 'The agent did not report the result of the update in time',
    [FailureCode.targetUnavailable]: 'The update is unavailable on this host',
    [FailureCode.policyDenied]: 'The agent policy does not allow remote updates',
    [FailureCode.commandExpired]: 'The agent did not pick up the update in time',
    [FailureCode.agentError]: 'The agent could not run the update',
    [FailureCode.agentRestarted]: 'The agent restarted before the update finished',
    [CANCELLED_CODE]: 'The update was cancelled before it started',
}

/** The stored result of a finished command, as far as an update job needs it. */
export type StoredUpdateResult = { status: string; error?: { code: string; message: string } } | null

/** The columns of one `selfUpdate` command that decide how its job is shown. */
export type UpdateCommandRow = {
    id: string
    args: unknown
    state: ControlJobState
    failureCode: string | null
    result: StoredUpdateResult
    createdAt: Date
    expiresAt: Date
    timeoutAt: Date | null
    finishedAt: Date | null
}

function outcomeOf(code: string): UpdateJobOutcome {
    switch (code) {
        case ROLLED_BACK:
            return 'rolledBack'
        case UNSUPPORTED:
            return 'unsupported'
        default:
            return 'failed'
    }
}

function base(row: UpdateCommandRow): Pick<UpdateJobStatus, 'commandId' | 'requestedAt' | 'channel' | 'version'> {
    const requested = SelfUpdateArgsSchema.safeParse(row.args)
    return {
        commandId: row.id,
        requestedAt: row.createdAt.toISOString(),
        ...(requested.success ? requested.data : {}),
    }
}

function failed(row: UpdateCommandRow, serverCode: string, finishedAt: Date | null): UpdateJobStatus {
    const code = row.result?.error?.code ?? serverCode
    const reason = row.result?.error?.message || SERVER_REASONS[code] || DEFAULT_REASON
    return {
        ...base(row),
        outcome: outcomeOf(code),
        code,
        reason,
        ...(finishedAt ? { finishedAt: finishedAt.toISOString() } : {}),
    }
}

function pending(row: UpdateCommandRow): UpdateJobStatus {
    return { ...base(row), outcome: 'pending' }
}

/**
 * Turns a stored `selfUpdate` command into the job an account sees. The agent's own error code wins over the
 * code the server assigned, because an agent that refused the update reports `unavailable` and the specific reason.
 * A command past its deadline that no sweep has settled yet is shown as failed instead of pending.
 */
export function toUpdateJobStatus(row: UpdateCommandRow, now: Date): UpdateJobStatus {
    switch (row.state) {
        case 'succeeded':
            return {
                ...base(row),
                outcome: 'succeeded',
                ...(row.finishedAt ? { finishedAt: row.finishedAt.toISOString() } : {}),
            }
        case 'failed':
            return failed(row, row.failureCode ?? FailureCode.agentError, row.finishedAt)
        case 'expired':
            return failed(row, FailureCode.commandExpired, row.finishedAt)
        case 'cancelled':
            return failed(row, row.failureCode ?? CANCELLED_CODE, row.finishedAt)
        case 'queued':
            return row.expiresAt <= now ? failed(row, FailureCode.commandExpired, row.expiresAt) : pending(row)
        case 'sent':
        case 'acked':
        case 'running':
            return row.timeoutAt && row.timeoutAt <= now
                ? failed(row, FailureCode.timeout, row.timeoutAt)
                : pending(row)
        default: {
            const unreachable: never = row.state
            return unreachable
        }
    }
}
