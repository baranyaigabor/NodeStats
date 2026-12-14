/**
 * Derives what the log view says from the state of the stream and the buffer: the status badge, the notice, the
 * counters and the text of an empty list. Keeping the wording here keeps the components free of decisions.
 * @module
 */
import type { LogBufferSnapshot } from './log-buffer'
import type { LogFilterSpec } from './log-filter'
import { describeEnd, describeFailure, type ViewerNotice } from './log-messages'
import type { StreamStatus, ViewerEndReason } from './log-stream-types'

const ANNOUNCED_END_REASONS: ReadonlySet<ViewerEndReason> = new Set(['permissionRevoked', 'credentialRevoked'])

/** A message that outlives the log view, for ends the user must not miss. */
export interface ViewerToast {
    readonly title: string
    readonly description: string
}

/** Colour family of the status badge. */
export type BadgeTone = 'idle' | 'ok' | 'warn' | 'danger' | 'info'

/** Text and tone of the status badge. */
export interface StatusBadge {
    readonly label: string
    readonly tone: BadgeTone
}

/**
 * Whether a stream is in progress, so the next action is to stop it and not to start one.
 * @param status Status of the connection.
 */
export function isRunning(status: StreamStatus): boolean {
    return status.phase === 'connecting' || status.phase === 'live' || status.phase === 'reconnecting'
}

/**
 * The badge of the status line.
 * @param status Status of the connection.
 */
export function describeStatus(status: StreamStatus): StatusBadge {
    switch (status.phase) {
        case 'idle':
            return { label: 'Not streaming', tone: 'idle' }
        case 'connecting':
            return { label: 'Connecting…', tone: 'info' }
        case 'live':
            return { label: status.resumed ? 'Live · resumed' : 'Live', tone: 'ok' }
        case 'reconnecting':
            return { label: `Reconnecting · attempt ${status.attempt}`, tone: 'warn' }
        case 'ended':
            return { label: 'Ended', tone: 'idle' }
        case 'failed':
            return { label: 'Not connected', tone: 'danger' }
        default: {
            const unreachable: never = status
            throw new Error(`Unknown status ${JSON.stringify(unreachable)}`)
        }
    }
}

/**
 * The notice that explains an ended or failed stream.
 * @param status Status of the connection.
 * @returns The notice, or `undefined` while there is nothing to explain.
 */
export function noticeFor(status: StreamStatus): ViewerNotice | undefined {
    if (status.phase === 'ended') return describeEnd(status.end)
    if (status.phase === 'failed') return describeFailure(status.failure)
    return undefined
}

/**
 * The counters of the status line.
 * @param buffer What the buffer holds.
 * @param filter The filter the user typed.
 */
export function summarize(buffer: LogBufferSnapshot, filter: LogFilterSpec): string[] {
    const parts = [`${buffer.lines} ${buffer.lines === 1 ? 'line' : 'lines'}`]
    if (filter.query !== '' || filter.source !== null) parts.push(`${buffer.visible.length} shown`)
    if (buffer.skippedLines > 0) parts.push(`${buffer.skippedLines} skipped`)
    if (buffer.evicted > 0) parts.push(`${buffer.evicted} older removed`)
    if (buffer.paused) parts.push(`paused, ${buffer.held + buffer.heldSkipped} new`)
    if (buffer.filtering) parts.push('filtering…')
    return parts
}

/**
 * The text of an empty list.
 * @param status Status of the connection.
 * @param buffer What the buffer holds.
 * @param workloadName Name of the workload.
 */
export function emptyText(status: StreamStatus, buffer: LogBufferSnapshot, workloadName: string): string {
    if (buffer.lines > 0) return 'No line matches the filter.'
    switch (status.phase) {
        case 'idle':
            return `Start streaming to read the live output of ${workloadName}.`
        case 'connecting':
        case 'live':
        case 'reconnecting':
            return 'Waiting for output…'
        case 'ended':
        case 'failed':
            return 'There are no lines in view.'
        default: {
            const unreachable: never = status
            throw new Error(`Unknown status ${JSON.stringify(unreachable)}`)
        }
    }
}

/**
 * The toast for a stream that was closed because access was taken away. The host detail hides the panel as soon as
 * the host reports the lost capability, so the notice in the panel alone could vanish before it is read.
 * @param status Status of the connection.
 * @returns The toast, or `undefined` for every other state.
 */
export function toastFor(status: StreamStatus): ViewerToast | undefined {
    if (status.phase !== 'ended' || !ANNOUNCED_END_REASONS.has(status.end.reason)) return undefined
    const { title, detail } = describeEnd(status.end)
    return { title, description: detail }
}
