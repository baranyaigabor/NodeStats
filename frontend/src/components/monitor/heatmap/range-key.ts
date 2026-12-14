/**
 * Stable string form of a history range, used as an effect dependency.
 * @module
 */
import type { MonitorHistoryRange } from '@fullstack-starter/shared'

/**
 * Turns a range into a string that is equal whenever the range is equal, so effects do not restart when the
 * host view recreates an identical range object.
 * @param range Relative preset or absolute window.
 */
export function encodeRange(range: MonitorHistoryRange): string {
    return typeof range === 'string' ? range : JSON.stringify({ from: range.from, to: range.to })
}

/**
 * Reads a range back from {@link encodeRange}.
 * @param key Encoded range.
 */
export function decodeRange(key: string): MonitorHistoryRange {
    if (!key.startsWith('{')) return key
    const { from, to } = JSON.parse(key) as { from: string; to: string }
    return { from, to }
}
