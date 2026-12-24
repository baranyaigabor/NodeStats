import type { MonitorTasks, WorkloadActions } from '@fullstack-starter/shared'
import { settleAt } from './command-lifecycle.js'
import { FailureCode, type CommandRecord } from './command-types.js'

/** Result of a force quit or workload action as the pre-channel HTTP API reported it. */
type LegacyOutcome = 'done' | 'failed' | 'unavailable' | 'queued' | 'sent' | 'expired' | 'unknown'

/** Log excerpts stay readable this long after the command finished, as before. */
export const LOG_EXCERPT_VISIBLE_MS = 60_000

function legacyOutcome(command: CommandRecord): LegacyOutcome {
    switch (command.state) {
        case 'queued':
            return 'queued'
        case 'sent':
        case 'acked':
        case 'running':
            return 'sent'
        case 'succeeded':
            return 'done'
        case 'failed':
            return failedOutcome(command.failureCode)
        case 'expired':
            return 'expired'
        case 'cancelled':
            return 'unavailable'
        default: {
            const unreachable: never = command.state
            return unreachable
        }
    }
}

function failedOutcome(failureCode: string | null): LegacyOutcome {
    switch (failureCode) {
        case FailureCode.timeout:
            return 'unknown'
        case FailureCode.targetUnavailable:
        case FailureCode.policyDenied:
            return 'unavailable'
        default:
            return 'failed'
    }
}

/** The process job shown by the Task Manager endpoint, derived from the latest process command. */
export function legacyTaskJob(record: CommandRecord | undefined, now: number): MonitorTasks['job'] {
    if (!record || (record.kind !== 'processForceQuit' && record.kind !== 'processAction')) return null
    const command = settleAt(record, new Date(now))
    const outcome = legacyOutcome(command)
    if (record.kind === 'processAction') {
        const typed = command.result?.processAction
        const status = typed?.status ?? (outcome === 'done' ? 'done' : outcome)
        return {
            id: command.id,
            name: command.label,
            pid: record.args.pid,
            started: record.args.started,
            action: record.args.action,
            scope: record.args.scope,
            ...(record.args.priority ? { priority: record.args.priority } : {}),
            status,
            ...(typed?.counts ? { counts: typed.counts } : {}),
            ...(typed?.reason
                ? { reason: typed.reason }
                : command.result?.error?.message
                  ? { reason: command.result.error.message }
                  : {}),
        }
    }
    return {
        id: command.id,
        name: command.label,
        pid: record.args.pid,
        status: outcome === 'done' ? 'stopped' : outcome,
    }
}

/** The workload job shown by the workload endpoint for one target, derived from the latest workload command. */
export function legacyWorkloadJob(
    record: CommandRecord | undefined,
    target: string,
    now: number,
): Omit<NonNullable<WorkloadActions['job']>, 'logs'> | null {
    if (!record || (record.kind !== 'workloadAction' && record.kind !== 'workloadLogs')) return null
    if (record.args.target !== target) return null
    const command = settleAt(record, new Date(now))
    return {
        id: command.id,
        operation: record.kind === 'workloadLogs' ? 'logs' : record.args.operation,
        target,
        status: legacyOutcome(command),
    }
}

/** True while the log excerpt of a finished log read is still worth showing. */
export function logExcerptVisible(command: CommandRecord, now: number): boolean {
    return (
        command.kind === 'workloadLogs' &&
        command.state === 'succeeded' &&
        command.finishedAt !== null &&
        command.finishedAt.getTime() + LOG_EXCERPT_VISIBLE_MS >= now
    )
}
