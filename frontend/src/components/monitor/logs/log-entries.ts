/**
 * Entries the log viewer holds: lines of the workload and markers for lines that never reached the view.
 * @module
 */
import type { LogDropReason, LogStreamDropped, LogStreamRecord } from '@fullstack-starter/shared'
import { detectLevel, sanitizeLogText, type LogLevel } from './log-text'

/** Why lines are missing: a reason of the server or one of the two buffers of the viewer. */
export type SkipReason = LogDropReason | 'pauseBuffer'

/** One line of the merged stream. */
export interface LogLineEntry {
    readonly kind: 'line'
    /** Number that grows with every entry the viewer creates. It orders entries and keys the rows. */
    readonly key: number
    /** Sequence the server gave the line. */
    readonly sequence: number
    readonly source: string
    /** Time the line was written, in epoch milliseconds. `NaN` when the server sent no usable time. */
    readonly timeMs: number
    readonly timestamp: string
    /** The text without escape sequences and control characters, cut to the display limit. */
    readonly text: string
    readonly stream?: 'stdout' | 'stderr'
    /** Whether the text was shortened by the agent, the server or the viewer. */
    readonly truncated: boolean
    readonly level: LogLevel
}

/** A gap in the view: `count` lines were skipped for `reason`. */
export interface SkippedEntry {
    readonly kind: 'skipped'
    readonly key: number
    readonly sequence: number
    readonly count: number
    readonly reason: SkipReason
    readonly source?: string
}

/** A line or a skipped marker. */
export type LogEntry = LogLineEntry | SkippedEntry

/**
 * Turns a record of the stream into a line of the view.
 * @param record Record the server sent.
 * @param key Key of the new entry.
 */
export function lineFromRecord(record: LogStreamRecord, key: number): LogLineEntry {
    const sanitized = sanitizeLogText(record.text)
    return {
        kind: 'line',
        key,
        sequence: record.sequence,
        source: record.source,
        timeMs: Date.parse(record.timestamp),
        timestamp: record.timestamp,
        text: sanitized.text,
        stream: record.stream,
        truncated: record.truncated === true || sanitized.truncated,
        level: detectLevel(sanitized.text),
    }
}

/**
 * Turns a dropped marker of the stream into a skipped entry.
 * @param dropped Marker the server sent.
 * @param key Key of the new entry.
 */
export function skippedFromDropped(dropped: LogStreamDropped, key: number): SkippedEntry {
    return {
        kind: 'skipped',
        key,
        sequence: dropped.sequence,
        count: dropped.count,
        reason: dropped.reason,
        source: dropped.source,
    }
}
