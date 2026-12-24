import { mergeBackfillWindows, type MonitorBackfillWindow, type MonitorBacklogStatus } from '@fullstack-starter/shared'

/** Fallback spacing between queued backlog samples when `oldestAt` is omitted. */
const ESTIMATED_SAMPLE_INTERVAL_MS = 10_000

/**
 * Formats the pending outage backlog duration as minutes (under 1 hour) or rounded hours.
 * Returns `null` when there are no pending samples.
 */
export function formatBacklogDuration(
    backlog: MonitorBacklogStatus | null | undefined,
    nowMs = Date.now(),
): string | null {
    if (!backlog || backlog.pendingSamples <= 0) return null
    let elapsedMs = backlog.pendingSamples * ESTIMATED_SAMPLE_INTERVAL_MS
    if (backlog.oldestAt) {
        const oldestMs = Date.parse(backlog.oldestAt)
        if (Number.isFinite(oldestMs)) elapsedMs = Math.max(0, nowMs - oldestMs)
    }
    const minutes = elapsedMs / 60_000
    if (minutes < 60) return `${Math.max(1, Math.round(minutes))} min`
    return `${Math.round(minutes / 60)} h`
}

/**
 * Formats the connection-view status line for a node uploading buffered readings.
 * Returns `null` when no buffered readings remain.
 */
export function formatBacklogStatus(
    backlog: MonitorBacklogStatus | null | undefined,
    nowMs = Date.now(),
): string | null {
    const duration = formatBacklogDuration(backlog, nowMs)
    return duration ? `Uploading ${duration} of stored readings` : null
}

function formatClockMinutes(isoTimestamp: string, timeZone?: string): string | null {
    const ms = Date.parse(isoTimestamp)
    if (!Number.isFinite(ms)) return null
    const formatter = new Intl.DateTimeFormat('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
        ...(timeZone ? { timeZone } : {}),
    })
    return formatter.format(new Date(ms))
}

/**
 * Formats one merged backfill delivery window as `"Readings of HH:MM to HH:MM were delivered later"`.
 */
export function formatBackfillNote(window: MonitorBackfillWindow, timeZone?: string): string | null {
    const from = formatClockMinutes(window.from, timeZone)
    const to = formatClockMinutes(window.to, timeZone)
    if (!from || !to) return null
    return `Readings of ${from} to ${to} were delivered later`
}

/**
 * Merges contiguous/nearby backfill delivery windows and returns timeline note entries.
 */
export function formatBackfillNotes(
    windows: readonly MonitorBackfillWindow[] | undefined,
    timeZone?: string,
): Array<{ key: string; text: string }> {
    if (!windows || windows.length === 0) return []
    const merged = mergeBackfillWindows(windows)
    const notes: Array<{ key: string; text: string }> = []
    for (const window of merged) {
        const text = formatBackfillNote(window, timeZone)
        if (text) notes.push({ key: `${window.from}/${window.to}`, text })
    }
    return notes
}
