import { monitorRangeLimit, monitorRangeSeconds, type MonitorHistoryRange } from '@fullstack-starter/shared'

export const RELATIVE_PRESETS = [
    '5m',
    '15m',
    '30m',
    '1h',
    '3h',
    '6h',
    '12h',
    '24h',
    '2d',
    '7d',
    '30d',
    '60d',
    '90d',
] as const

const LONGEST_PRESET = RELATIVE_PRESETS[RELATIVE_PRESETS.length - 1]

const presetUnits: Record<string, string> = { s: 'second', m: 'minute', h: 'hour', d: 'day', w: 'week' }

export type QuickRangeOption = {
    id: string
    label: string
    range: MonitorHistoryRange
    group: 'relative' | 'calendar'
    keywords?: string
}

export function formatPresetLabel(preset: string): string {
    const count = Number(preset.slice(0, -1))
    const unit = presetUnits[preset.slice(-1)] ?? 'minute'
    return `Last ${count} ${unit}${count === 1 ? '' : 's'}`
}

export const QUICK_RANGES: readonly QuickRangeOption[] = [
    ...RELATIVE_PRESETS.map((preset) => ({
        id: preset,
        label: formatPresetLabel(preset),
        range: preset as MonitorHistoryRange,
        group: 'relative' as const,
        keywords: `now-${preset} ${preset}`,
    })),
    {
        id: 'today',
        label: 'Today so far',
        range: { from: 'now/d', to: 'now' },
        group: 'calendar',
        keywords: 'now/d today day',
    },
    {
        id: 'yesterday',
        label: 'Yesterday',
        range: { from: 'now-1d/d', to: 'now/d' },
        group: 'calendar',
        keywords: 'now-1d/d yesterday previous day',
    },
    {
        id: 'this-week',
        label: 'This week so far',
        range: { from: 'now/w', to: 'now' },
        group: 'calendar',
        keywords: 'now/w week',
    },
]

export function localTimestamp(date: Date) {
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
    return local.toISOString().slice(0, 19).replace('T', ' ')
}

export function isTimeExpression(value: string) {
    return value.startsWith('now')
}

export function parseTime(value: string, now: number) {
    const expression = /^now(?:([-+])([1-9]\d{0,6}[smhdw]))?(?:\/([dwMy])(?:([-+])([1-9]\d{0,6}[smhdw]))?)?$/.exec(
        value,
    )
    if (expression) {
        const [, direction, duration, rounding, afterDirection, afterDuration] = expression
        const offset = (sign: string, amount: string) => (sign === '-' ? -1 : 1) * monitorRangeSeconds(amount) * 1000
        const date = new Date(now + offset(direction, duration ?? ''))
        if (rounding) {
            date.setHours(0, 0, 0, 0)
            if (rounding === 'w') date.setDate(date.getDate() - ((date.getDay() + 6) % 7))
            if (rounding === 'M' || rounding === 'y') date.setDate(1)
            if (rounding === 'y') date.setMonth(0)
        }
        return date.getTime() + offset(afterDirection, afterDuration ?? '')
    }

    if (!/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(value))
        return NaN
    const day = value.slice(0, 10)
    const date = new Date(day + 'T00:00:00Z')
    if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(day)) return NaN
    return Date.parse(value.length === 10 ? value + 'T00:00:00' : value.replace(' ', 'T'))
}

export function isMovingRange(range: MonitorHistoryRange) {
    return typeof range === 'string' || isTimeExpression(range.from) || isTimeExpression(range.to)
}

export function isLiveRange(range: MonitorHistoryRange) {
    return typeof range === 'string' || range.to === 'now'
}

export function rangesEqual(a: MonitorHistoryRange, b: MonitorHistoryRange): boolean {
    if (typeof a === 'string' || typeof b === 'string') return a === b
    return a.from === b.from && a.to === b.to
}

export function timeRangeBounds(range: MonitorHistoryRange, now = Date.now()) {
    if (typeof range === 'string') return { start: now - monitorRangeSeconds(range) * 1000, end: now }
    const end = parseTime(range.to, now)
    const from = parseTime(range.from, now)
    // A fixed start with a moving end eventually exceeds the retained history window.
    let start = isMovingRange(range) ? Math.max(from, end - monitorRangeLimit * 1000) : from
    if (isMovingRange(range) && start >= end) start = end - 1000
    return { start, end }
}

export function shiftTimeRange(
    range: MonitorHistoryRange,
    direction: -1 | 1,
    now = Date.now(),
): MonitorHistoryRange | null {
    const { start, end } = timeRangeBounds(range, now)
    const duration = end - start
    if (!Number.isFinite(duration) || duration <= 0) return null
    const limitMs = monitorRangeLimit * 1000
    const boundedDuration = Math.min(duration, limitMs)
    const minStart = now - limitMs
    const step = Math.max(Math.round(boundedDuration / 2), 10_000)

    if (direction === -1) {
        if (start <= minStart + 1000) return null
        const nextStart = Math.max(minStart, start - step)
        const nextEnd = Math.min(now, nextStart + boundedDuration)
        if (nextEnd <= nextStart) return null
        return { from: new Date(nextStart).toISOString(), to: new Date(nextEnd).toISOString() }
    }

    if (isLiveRange(range) || end >= now - 1000) return null
    if (end + step >= now) {
        const matched = RELATIVE_PRESETS.find((preset) => {
            const presetMs = monitorRangeSeconds(preset) * 1000
            return Math.abs(boundedDuration - presetMs) / presetMs <= 0.05
        })
        if (matched) return matched
        return {
            from: new Date(Math.max(minStart, now - boundedDuration)).toISOString(),
            to: new Date(now).toISOString(),
        }
    }

    const nextEnd = end + step
    const nextStart = Math.max(minStart, nextEnd - boundedDuration)
    return { from: new Date(nextStart).toISOString(), to: new Date(nextEnd).toISOString() }
}

export function zoomOutTimeRange(range: MonitorHistoryRange, now = Date.now()): MonitorHistoryRange | null {
    const { start, end } = timeRangeBounds(range, now)
    const duration = end - start
    const limitMs = monitorRangeLimit * 1000
    if (!Number.isFinite(duration) || duration <= 0 || duration >= limitMs - 1000) return null

    if (isLiveRange(range)) {
        const nextPreset =
            RELATIVE_PRESETS.find((preset) => monitorRangeSeconds(preset) * 1000 >= duration * 1.5) ?? LONGEST_PRESET
        return rangesEqual(range, nextPreset) ? null : nextPreset
    }

    const nextDuration = Math.min(limitMs, duration * 2)
    const mid = start + duration / 2
    let nextStart = mid - nextDuration / 2
    let nextEnd = mid + nextDuration / 2
    if (nextEnd > now) {
        nextEnd = now
        nextStart = now - nextDuration
    }
    const minStart = now - limitMs
    if (nextStart < minStart) {
        nextStart = minStart
        nextEnd = Math.min(now, minStart + nextDuration)
    }
    if (nextEnd <= nextStart) return null
    return { from: new Date(Math.round(nextStart)).toISOString(), to: new Date(Math.round(nextEnd)).toISOString() }
}

export function formatUtcOffset(date = new Date()): string {
    const totalMinutes = -date.getTimezoneOffset()
    if (totalMinutes === 0) return 'UTC'
    const sign = totalMinutes > 0 ? '+' : '-'
    const abs = Math.abs(totalMinutes)
    const hours = String(Math.floor(abs / 60)).padStart(2, '0')
    const minutes = String(abs % 60).padStart(2, '0')
    return `UTC${sign}${hours}:${minutes}`
}
