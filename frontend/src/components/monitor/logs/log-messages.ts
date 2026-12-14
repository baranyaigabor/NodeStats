/**
 * Wording of the log viewer: why a stream ended, why it could not open and what a skipped marker stands for.
 * Each message says what happened and what the user can do about it.
 * @module
 */
import type { LogEntry, SkippedEntry, SkipReason } from './log-entries'
import { sanitizeLogText } from './log-text'
import type { StreamEnd, StreamFailure, ViewerEndReason } from './log-stream-types'

/** Weight of a notice. */
export type NoticeTone = 'info' | 'warn' | 'danger'

/** What the viewer tells the user when a stream is over or could not start. */
export interface ViewerNotice {
    readonly tone: NoticeTone
    readonly title: string
    readonly detail: string
    /** Whether starting a new stream is a sensible next step. */
    readonly canStartAgain: boolean
}

const DETAIL_MAX_CHARS = 200

function withServerText(detail: string, message: string | undefined): string {
    if (!message) return detail
    const text = sanitizeLogText(message).text.slice(0, DETAIL_MAX_CHARS)
    return text === '' ? detail : `${detail} (${text})`
}

/**
 * Explains how a stream ended.
 * @param end The reason and the text the server or agent sent.
 */
export function describeEnd({ reason, message }: StreamEnd): ViewerNotice {
    const notice = endNotice(reason)
    return { ...notice, detail: withServerText(notice.detail, message) }
}

function endNotice(reason: ViewerEndReason): ViewerNotice {
    switch (reason) {
        case 'windowEnded':
            return {
                tone: 'info',
                title: 'The log window ended',
                detail: 'Streams run for a limited time. Start a new window to keep following the log.',
                canStartAgain: true,
            }
        case 'permissionRevoked':
            return {
                tone: 'danger',
                title: 'Log access was revoked',
                detail: 'This host no longer allows reading logs, so the stream was closed. The lines above stay.',
                canStartAgain: true,
            }
        case 'credentialRevoked':
            return {
                tone: 'danger',
                title: 'The host credentials were revoked',
                detail: 'The agent of this host can no longer be trusted, so the stream was closed.',
                canStartAgain: false,
            }
        case 'cancelled':
            return {
                tone: 'info',
                title: 'The stream was closed',
                detail: 'It was closed from another window or by an administrator.',
                canStartAgain: true,
            }
        case 'serverShutdown':
            return {
                tone: 'warn',
                title: 'The server is restarting',
                detail: 'The stream closed because the server shut down. Start it again in a moment.',
                canStartAgain: true,
            }
        case 'idle':
            return {
                tone: 'info',
                title: 'The stream closed after a quiet period',
                detail: 'Nothing was written for a while. Start it again to continue.',
                canStartAgain: true,
            }
        case 'nodeOffline':
            return {
                tone: 'warn',
                title: 'The agent went offline',
                detail: 'The host disconnected, so no more lines arrive. Start a new stream once it is back.',
                canStartAgain: true,
            }
        case 'slowConsumer':
            return {
                tone: 'warn',
                title: 'This connection was too slow',
                detail: 'The server closed the stream because the browser could not keep up. Lines were skipped.',
                canStartAgain: true,
            }
        case 'finished':
            return {
                tone: 'info',
                title: 'The log ended',
                detail: 'The workload stopped writing and closed its output.',
                canStartAgain: true,
            }
        case 'sourceGone':
            return {
                tone: 'warn',
                title: 'The log source disappeared',
                detail: 'The container or pod was removed or restarted. Start a new stream to follow its successor.',
                canStartAgain: true,
            }
        case 'denied':
            return {
                tone: 'danger',
                title: 'The agent may not read this log',
                detail: 'The agent has no permission for this workload on its host.',
                canStartAgain: false,
            }
        case 'unsupported':
            return {
                tone: 'warn',
                title: 'This workload cannot be streamed',
                detail: 'The agent cannot read the log of this kind of workload.',
                canStartAgain: false,
            }
        case 'error':
            return {
                tone: 'danger',
                title: 'The agent could not read the log',
                detail: 'The agent reported an error while reading the workload output.',
                canStartAgain: true,
            }
        case 'gone':
            return {
                tone: 'info',
                title: 'The stream is no longer available',
                detail: 'The server dropped it while the connection was down. Start a new stream to continue.',
                canStartAgain: true,
            }
        case 'stopped':
            return {
                tone: 'info',
                title: 'Streaming stopped',
                detail: 'The lines stay here until you clear them.',
                canStartAgain: true,
            }
        default: {
            const unreachable: never = reason
            throw new Error(`Unknown end reason ${String(unreachable)}`)
        }
    }
}

const CAPABILITY_DETAIL: Readonly<Record<string, string>> = {
    CAPABILITY_MISSING: 'The policy of this host does not allow reading logs. Allow log reading in the agent policy.',
    CAPABILITY_READ_ONLY: 'The agent of this host does not allow reading logs in its current mode.',
    CAPABILITY_STALE: 'The host has not confirmed its permissions recently. Wait for the agent to report, then retry.',
    CAPABILITY_UNKNOWN: 'The host has not reported its permissions yet. Try again in a moment.',
    NOT_SUPPORTED: 'The agent of this host does not offer log reading.',
}

/**
 * Explains why a stream could not open or could not be kept.
 * @param failure The error code and text of the refusal.
 */
export function describeFailure({ code, message, status }: StreamFailure): ViewerNotice {
    const capability = CAPABILITY_DETAIL[code]
    if (capability !== undefined) {
        return { tone: 'danger', title: 'Log access is not available', detail: capability, canStartAgain: true }
    }
    switch (code) {
        case 'AGENT_OFFLINE':
            return {
                tone: 'warn',
                title: 'The agent is offline',
                detail: 'Live logs need a connected agent. Check that the agent runs on this host, then try again.',
                canStartAgain: true,
            }
        case 'LOG_STREAM_UNSUPPORTED':
            return {
                tone: 'warn',
                title: 'The agent is too old for live logs',
                detail: 'Update the agent on this host to stream logs. The recent log excerpt in the workload actions still works.',
                canStartAgain: true,
            }
        case 'TARGET_UNAVAILABLE':
            return {
                tone: 'warn',
                title: 'This workload cannot be streamed',
                detail: 'It may have stopped, been removed or be a kind of workload without a log.',
                canStartAgain: true,
            }
        case 'LOG_STREAM_LIMIT':
            return {
                tone: 'warn',
                title: 'Too many log streams are open',
                detail: 'Close another log view or wait for a window to end, then try again.',
                canStartAgain: true,
            }
        case 'ENGINE_UNAVAILABLE':
        case 'ENGINE_DENIED':
        case 'ENGINE_UNKNOWN':
            return {
                tone: 'warn',
                title: 'The container engine is not reachable',
                detail: 'The agent cannot talk to the container engine of this host right now.',
                canStartAgain: true,
            }
        case 'UNAUTHENTICATED':
            return {
                tone: 'danger',
                title: 'Your session ended',
                detail: 'Sign in again to read logs.',
                canStartAgain: false,
            }
        case 'CONNECTION_LOST':
            return {
                tone: 'warn',
                title: 'The connection was lost',
                detail: 'The viewer could not reconnect after several attempts. Check your network and start again.',
                canStartAgain: true,
            }
        case 'INVALID_RESPONSE':
        case 'NOT_A_STREAM':
            return {
                tone: 'danger',
                title: 'The server answered unexpectedly',
                detail: 'The log stream is not available from this server right now.',
                canStartAgain: true,
            }
        default:
            return {
                tone: 'danger',
                title: status === 404 ? 'The host or workload was not found' : 'The log stream could not be opened',
                detail: withServerText('The server refused the request.', message),
                canStartAgain: true,
            }
    }
}

const SKIP_REASONS: Readonly<Record<SkipReason, string>> = {
    rateLimit: 'the log was faster than the line limit',
    byteLimit: 'the byte limit was reached',
    accountLimit: 'the limit of your account was reached',
    overflow: 'the server buffer overflowed',
    late: 'they arrived too late to be ordered',
    agent: 'the agent skipped them',
    resumeGap: 'they were lost while reconnecting',
    pauseBuffer: 'the paused view was full',
}

/**
 * The text of a skipped marker, for example `42 lines skipped · the log was faster than the line limit`.
 * @param entry The marker.
 */
export function describeSkipped(entry: SkippedEntry): string {
    const noun = entry.count === 1 ? 'line' : 'lines'
    const where = entry.source ? ` from ${entry.source}` : ''
    return `${entry.count} ${noun} skipped${where} · ${SKIP_REASONS[entry.reason]}`
}

/**
 * The text of any entry as it is copied and exported.
 * @param entry A line or a marker.
 */
export function entryText(entry: LogEntry): string {
    if (entry.kind === 'skipped') return `-- ${describeSkipped(entry)} --`
    return `${entry.timestamp} [${entry.source}] ${entry.text}`
}
