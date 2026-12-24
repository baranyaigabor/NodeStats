import { TERMINAL_JOB_STATES, type ControlJobState, type ControlResultStatus } from '@fullstack-starter/shared'
import {
    FailureCode,
    type CommandEvent,
    type CommandPatch,
    type CommandRecord,
    type CommandResult,
    type Transition,
} from './command-types.js'

const IN_FLIGHT_STATES: readonly ControlJobState[] = ['sent', 'acked', 'running']

/** True for the states a command never leaves again, apart from the late result correction of a timed out run. */
export function isTerminal(state: ControlJobState): boolean {
    return (TERMINAL_JOB_STATES as readonly string[]).includes(state)
}

/** True while an agent holds the command: delivered, acknowledged or running. */
export function isInFlight(state: ControlJobState): boolean {
    return IN_FLIGHT_STATES.includes(state)
}

/** True when the command failed only because no result arrived in time. A late result may still correct it. */
export function isTimedOut(command: Pick<CommandRecord, 'state' | 'failureCode'>): boolean {
    return command.state === 'failed' && command.failureCode === FailureCode.timeout
}

const invalid: Transition = { applied: false, reason: 'invalid' }
const terminal: Transition = { applied: false, reason: 'terminal' }
const duplicate: Transition = { applied: false, reason: 'duplicate' }

function finish(
    at: Date,
    state: ControlJobState,
    failureCode: string | null,
    result: CommandResult | null = null,
): Transition {
    return { applied: true, patch: { state, finishedAt: at, failureCode, result } }
}

function outcomeOf(
    command: CommandRecord,
    status: ControlResultStatus,
    errorCode?: string,
): { state: ControlJobState; failureCode: string | null } {
    switch (status) {
        case 'succeeded':
            return { state: 'succeeded', failureCode: null }
        case 'failed':
            return { state: 'failed', failureCode: errorCode ?? FailureCode.agentError }
        case 'unavailable':
            return { state: 'failed', failureCode: FailureCode.targetUnavailable }
        case 'denied':
            return { state: 'failed', failureCode: FailureCode.policyDenied }
        case 'expired':
            return command.state === 'sent'
                ? { state: 'expired', failureCode: null }
                : { state: 'failed', failureCode: FailureCode.commandExpired }
        default: {
            const unreachable: never = status
            return unreachable
        }
    }
}

function deliver(command: CommandRecord, event: Extract<CommandEvent, { type: 'deliver' }>): Transition {
    if (command.state !== 'queued' || command.expiresAt.getTime() <= event.at.getTime()) return invalid
    return {
        applied: true,
        patch: {
            state: 'sent',
            channel: event.channel,
            attempts: command.attempts + 1,
            sentAt: event.at,
            timeoutAt: new Date(event.at.getTime() + event.timeoutMs),
        },
    }
}

function acknowledge(command: CommandRecord, event: Extract<CommandEvent, { type: 'ack' }>): Transition {
    if (isTerminal(command.state)) return terminal
    if (command.state === 'queued') return invalid
    if (event.status === 'accepted') {
        return command.state === 'sent' ? { applied: true, patch: { state: 'acked', ackedAt: event.at } } : duplicate
    }
    if (command.state === 'running') return duplicate
    return {
        applied: true,
        patch: { state: 'running', startedAt: event.at, ackedAt: command.ackedAt ?? event.at },
    }
}

function report(command: CommandRecord, event: Extract<CommandEvent, { type: 'result' }>): Transition {
    if (command.state === 'queued') return invalid
    if (isTerminal(command.state) && !isTimedOut(command)) return terminal
    const { state, failureCode } = outcomeOf(command, event.status, event.error?.code)
    const result: CommandResult = {
        status: event.status,
        ...(event.error ? { error: event.error } : {}),
        ...(event.logChars === undefined ? {} : { logChars: event.logChars }),
        ...(event.processAction ? { processAction: event.processAction } : {}),
        ...(event.startupItemAction ? { startupItemAction: event.startupItemAction } : {}),
        ...(event.processDetails ? { processDetails: event.processDetails } : {}),
    }
    return finish(event.at, state, failureCode, result)
}

function requeue(command: CommandRecord, at: Date): Transition {
    if (command.state !== 'sent') return invalid
    if (command.expiresAt.getTime() <= at.getTime()) return finish(at, 'expired', null)
    const patch: CommandPatch = { state: 'queued', channel: null, sentAt: null, timeoutAt: null }
    return { applied: true, patch }
}

/**
 * Decides what an event does to a command. Pure: the store persists the returned patch under a row lock,
 * so concurrent deliveries, duplicate results and late acknowledgements resolve to exactly one outcome.
 */
export function applyEvent(command: CommandRecord, event: CommandEvent): Transition {
    switch (event.type) {
        case 'deliver':
            return deliver(command, event)
        case 'ack':
            return acknowledge(command, event)
        case 'result':
            return report(command, event)
        case 'expire':
            return command.state === 'queued' && command.expiresAt.getTime() <= event.at.getTime()
                ? finish(event.at, 'expired', null)
                : invalid
        case 'timeout':
            return isInFlight(command.state) && command.timeoutAt && command.timeoutAt.getTime() <= event.at.getTime()
                ? finish(event.at, 'failed', FailureCode.timeout)
                : invalid
        case 'cancel':
            if (isTerminal(command.state)) return terminal
            return command.state === 'queued' ? finish(event.at, 'cancelled', event.code) : invalid
        case 'reject':
            return command.state === 'queued'
                ? finish(event.at, 'failed', event.code, { status: 'unavailable' })
                : invalid
        case 'requeue':
            return requeue(command, event.at)
        case 'abandon':
            return command.state === 'acked' || command.state === 'running'
                ? finish(event.at, 'failed', FailureCode.agentRestarted)
                : invalid
        default: {
            const unreachable: never = event
            return unreachable
        }
    }
}

/** The command as it stands at the given instant: past its deadline it counts as expired or timed out, whether or not a sweep ran. */
export function settleAt(command: CommandRecord, at: Date): CommandRecord {
    for (const event of [
        { type: 'expire', at },
        { type: 'timeout', at },
    ] as const) {
        const transition = applyEvent(command, event)
        if (transition.applied) return { ...command, ...transition.patch } as CommandRecord
    }
    return command
}
