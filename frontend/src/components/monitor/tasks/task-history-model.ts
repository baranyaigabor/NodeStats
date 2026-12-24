import type { ProcessHistorySeriesPoint, ProcessHistorySummaryEntry } from '@fullstack-starter/shared'

export const NOT_AMONG_BUSIEST_LABEL = 'Not among the busiest'

export const HISTORY_RANGE_PRESETS = [
    { id: 'minute', label: '1m' },
    { id: '15m', label: '15m', ms: 15 * 60_000 },
    { id: '1h', label: '1h', ms: 60 * 60_000 },
    { id: '6h', label: '6h', ms: 6 * 60 * 60_000 },
    { id: '24h', label: '24h', ms: 24 * 60 * 60_000 },
    { id: '7d', label: '7d', ms: 7 * 24 * 60 * 60_000 },
] as const

export type HistoryRangePreset = (typeof HISTORY_RANGE_PRESETS)[number]['id']

export interface HistoryWindowBounds {
    fromMs: number
    toMs: number
}

const MINUTE_MS = 60_000

export function alignToMinuteMs(timestampMs: number): number {
    return Math.floor(timestampMs / MINUTE_MS) * MINUTE_MS
}

export function resolveHistoryWindow(
    preset: HistoryRangePreset,
    focusMinuteMs: number,
    nowMs: number = Date.now(),
): HistoryWindowBounds {
    if (preset === 'minute') {
        const start = alignToMinuteMs(focusMinuteMs)
        return { fromMs: start, toMs: start + MINUTE_MS - 1 }
    }
    const match = HISTORY_RANGE_PRESETS.find((item) => item.id === preset)
    const spanMs = match && 'ms' in match ? match.ms : 60 * MINUTE_MS
    const toMs = Math.min(nowMs, alignToMinuteMs(nowMs) + MINUTE_MS - 1)
    return { fromMs: Math.max(0, toMs - spanMs), toMs }
}

/** Converts epoch ms into a `datetime-local` input string (`YYYY-MM-DDTHH:mm`). */
export function toDateTimeLocalValue(timestampMs: number): string {
    const date = new Date(alignToMinuteMs(timestampMs))
    const pad = (value: number) => String(value).padStart(2, '0')
    return (
        `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
        `T${pad(date.getHours())}:${pad(date.getMinutes())}`
    )
}

/** Parses a `datetime-local` string or ISO string into an aligned UTC minute timestamp, or `null`. */
export function parseMinuteInput(value: string | undefined): number | null {
    if (!value || typeof value !== 'string') return null
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? alignToMinuteMs(parsed) : null
}

/** Formats sample coverage clearly so partial visibility is always transparent. */
export function formatProcessCoverage(seenSamples: number, totalSamples: number): string {
    if (totalSamples <= 0) return `${seenSamples} samples`
    const pct = Math.min(100, Math.round((seenSamples / totalSamples) * 100))
    return `${seenSamples} / ${totalSamples} (${pct}%)`
}

/** Formats a minute point's CPU value, explicitly refusing to render missing entries as zero. */
export function formatSeriesCpuLabel(point: ProcessHistorySeriesPoint): string {
    if (!point.present || point.cpuAvg == null) return NOT_AMONG_BUSIEST_LABEL
    const peakSuffix =
        point.cpuPeak != null && point.cpuPeak > point.cpuAvg ? ` (peak ${point.cpuPeak.toFixed(1)}%)` : ''
    return `${point.cpuAvg.toFixed(1)}%${peakSuffix}`
}

/** Formats a minute point's memory peak, explicitly refusing to render missing entries as zero. */
export function formatSeriesMemoryLabel(
    point: ProcessHistorySeriesPoint,
    formatBytes: (value: number) => string,
): string {
    if (!point.present || point.memoryPeak == null) return NOT_AMONG_BUSIEST_LABEL
    return formatBytes(point.memoryPeak)
}

/** Returns coverage summary counts for a series drilldown. */
export function summarizeSeriesPresence(series: readonly ProcessHistorySeriesPoint[]): {
    presentMinutes: number
    missingMinutes: number
    totalMinutes: number
} {
    let presentMinutes = 0
    for (const point of series) {
        if (point.present) presentMinutes += 1
    }
    const totalMinutes = series.length
    return { presentMinutes, missingMinutes: totalMinutes - presentMinutes, totalMinutes }
}

/** Builds a short human summary of the selection rule reported by the API. */
export function formatSelectionRule(selection: { cpu: number; memory: number; disk: number; network: number }): string {
    return `Top ${selection.cpu} CPU · ${selection.memory} memory · ${selection.disk} disk · ${selection.network} network per sample (up to 40 entries/min)`
}

/** Filters top history entries by a case-insensitive substring search. */
export function filterHistoryEntries(
    entries: readonly ProcessHistorySummaryEntry[],
    query: string,
): ProcessHistorySummaryEntry[] {
    const trimmed = query.trim().toLowerCase()
    if (!trimmed) return [...entries]
    return entries.filter((entry) => entry.name.toLowerCase().includes(trimmed))
}
