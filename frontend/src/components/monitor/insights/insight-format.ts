/**
 * Small formatters the insight panels share. A value that is missing reads as the placeholder of the section
 * status model, and a real zero stays a zero.
 * @module
 */
import { formatAge, MISSING_VALUE } from '../sections/section-status-model'

const MS_PER_SECOND = 1000
const MS_PER_DAY = 86_400_000

const dateTime = new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
})

const timeOnly = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })

const dateOnly = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' })

/**
 * Epoch milliseconds of an ISO timestamp.
 * @param iso Timestamp, or `undefined` when none was reported.
 * @returns The time, or `undefined` for a missing or invalid value.
 */
export function timestampMs(iso: string | null | undefined): number | undefined {
    if (iso === null || iso === undefined) return undefined
    const parsed = Date.parse(iso)
    return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * Age of a timestamp as a short phrase such as `3 min ago`.
 * @param iso Timestamp, or `undefined` when none was reported.
 * @param nowMs Current time in epoch milliseconds.
 * @returns The phrase, or the placeholder when there is no valid timestamp.
 */
export function formatSince(iso: string | null | undefined, nowMs: number): string {
    const at = timestampMs(iso)
    return at === undefined ? MISSING_VALUE : formatAge(nowMs - at)
}

/**
 * Date and time of a timestamp in the locale of the viewer.
 * @param iso Timestamp, or `undefined` when none was reported.
 */
export function formatDateTime(iso: string | null | undefined): string {
    const at = timestampMs(iso)
    return at === undefined ? MISSING_VALUE : dateTime.format(at)
}

/**
 * Time of day of a timestamp in the locale of the viewer.
 * @param iso Timestamp, or `undefined` when none was reported.
 */
export function formatTime(iso: string | null | undefined): string {
    const at = timestampMs(iso)
    return at === undefined ? MISSING_VALUE : timeOnly.format(at)
}

/**
 * Calendar date of a timestamp in the locale of the viewer.
 * @param iso Timestamp, or `undefined` when none was reported.
 */
export function formatDate(iso: string | null | undefined): string {
    const at = timestampMs(iso)
    return at === undefined ? MISSING_VALUE : dateOnly.format(at)
}

/**
 * Latency in milliseconds. A reported zero stays `0 ms`.
 * @param ms Latency, or `undefined` when it was not measured.
 */
export function formatLatency(ms: number | null | undefined): string {
    if (ms === null || ms === undefined || !Number.isFinite(ms)) return MISSING_VALUE
    return `${Math.round(ms)} ms`
}

/**
 * Whole days between two instants, rounded down.
 * @param fromMs Start in epoch milliseconds.
 * @param toMs End in epoch milliseconds.
 */
export function wholeDaysBetween(fromMs: number, toMs: number): number {
    return Math.floor((toMs - fromMs) / MS_PER_DAY)
}

/**
 * Seconds as a short duration such as `5 min` or `3 h`.
 * @param seconds Duration in seconds.
 */
export function formatSeconds(seconds: number): string {
    const total = Math.max(0, Math.round(seconds))
    if (total < 60) return `${total} s`
    const minutes = Math.round(total / 60)
    if (minutes < 60) return `${minutes} min`
    const hours = Math.round(minutes / 60)
    if (hours < 48) return `${hours} h`
    return `${Math.round(hours / 24)} d`
}

/**
 * Milliseconds as a short duration, for an interval or a window.
 * @param ms Duration in milliseconds.
 */
export function formatMillisecondsAsDuration(ms: number): string {
    return formatSeconds(ms / MS_PER_SECOND)
}
