import { ApiError, parseRetryAfterMs } from '@/lib/api/errors'
import { apiFetch } from '@/lib/api/fetch'
import { apiUrl } from '@/lib/api/url'
import { isDesktop } from '@/lib/native/platform'

import {
    MONITOR_REFRESH_MAX_MS,
    MONITOR_REFRESH_MIN_MS,
    nodeOnlineTimeoutMs,
    type MonitorFolder,
    type MonitorHistory,
    type MonitorLive,
    type MonitorMetric,
    type MonitorNode,
    type MonitorTree,
} from '@fullstack-starter/shared'
export const refreshPresetsMs = [10, 100, 250, 500, 1000, 2000, 5000] as const
export function parseRefreshSecondsInput(raw: string): number | null {
    const trimmed = raw.trim().replace(/s$/i, '').trim().replace(',', '.')
    if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) return null
    const seconds = Number(trimmed)
    if (!Number.isFinite(seconds)) return null
    const ms = Math.round(seconds * 1000)
    return ms >= MONITOR_REFRESH_MIN_MS && ms <= MONITOR_REFRESH_MAX_MS ? ms : null
}
export function sanitizeRefreshSecondsInput(raw: string, previous: string): string {
    if (raw === '') return ''
    const normalized = raw.replace(',', '.')
    if (normalized === '.') return '0.'
    if (!/^\d*(?:\.\d{0,2})?$/.test(normalized)) {
        const pasted = normalized.trim().replace(/s$/i, '').trim()
        if (Math.abs(raw.length - previous.length) > 1 && /^\d+(?:\.\d+)?$/.test(pasted)) {
            const clamped = Math.max(
                MONITOR_REFRESH_MIN_MS / 1000,
                Math.min(MONITOR_REFRESH_MAX_MS / 1000, Number(pasted)),
            )
            return String(Number(clamped.toFixed(2)))
        }
        return previous
    }
    if (/^0{2,}/.test(normalized)) return previous
    const stripped = /^0[1-9]/.test(normalized) ? normalized.slice(1) : normalized
    if (stripped === '0.00') return previous
    if (stripped === '60.' || /^60\./.test(stripped)) return '60'
    const num = Number(stripped)
    if (!Number.isFinite(num)) return previous
    if (num > MONITOR_REFRESH_MAX_MS / 1000) return String(MONITOR_REFRESH_MAX_MS / 1000)
    return stripped
}
export function normalizeRefreshSecondsOnBlur(raw: string): string {
    const cleaned = raw.trim().replace(',', '.')
    if (cleaned === '') return ''
    if (cleaned === '0' || cleaned === '0.' || cleaned === '0.0' || cleaned === '0.00') return '0.01'
    const stripped = cleaned.endsWith('.') ? cleaned.slice(0, -1) : cleaned
    const ms = parseRefreshSecondsInput(stripped)
    if (ms !== null) return String(Number((ms / 1000).toFixed(2)))
    const num = Number(stripped)
    if (!Number.isFinite(num)) return ''
    const clamped = Math.max(MONITOR_REFRESH_MIN_MS / 1000, Math.min(MONITOR_REFRESH_MAX_MS / 1000, num))
    return String(Number(clamped.toFixed(2)))
}
export type Group = MonitorMetric['group']
export type NodeInfo = MonitorNode
export type Folder = MonitorFolder
export type Tree = MonitorTree
export type Reading = MonitorMetric
export type Sample = MonitorLive
export type Point = MonitorHistory['points'][number]
export const groupNames: Record<Group, string> = {
    cpu: 'CPU',
    gpu: 'GPU',
    memory: 'Memory',
    network: 'Network',
    power: 'Power',
    temperature: 'Thermals',
    storage: 'Storage',
    system: 'System',
}
/**
 * Builds the id of the element of a sensor group, so a link can scroll to it.
 * @param group Group of the readings.
 */
export const sensorGroupElementId = (group: Group) => `sensor-group-${group}`
export const overview: Group[] = ['cpu', 'gpu', 'memory', 'network', 'power', 'temperature', 'storage']
export const SENSOR_GROUP_TOP_RATIO = 0.1
export function sensorGroupScrollDistance(viewportTop: number, viewportHeight: number, groupTop: number) {
    if (!Number.isFinite(viewportTop) || !Number.isFinite(viewportHeight) || !Number.isFinite(groupTop)) return 0
    if (viewportHeight <= 0) return 0
    const targetTop = viewportTop + viewportHeight * SENSOR_GROUP_TOP_RATIO
    return Math.max(0, groupTop - targetTop)
}
export const colors: Record<Group, string> = {
    cpu: '#ff8248',
    gpu: '#b8a8ef',
    memory: '#8bbbe9',
    network: '#a0bcdb',
    power: '#ebc185',
    temperature: '#ed9b94',
    storage: '#d9c4b6',
    system: '#cbcad2',
}
export function networkReadings(metrics: Reading[], includePing = true) {
    // Older collectors have interface counters without a node-wide total.
    const rx = metrics
        .filter((metric) => /^network\.[a-f0-9]+\.rx$/.test(metric.key) && !/^(lo\d*|loopback)\b/i.test(metric.label))
        .sort((a, b) => a.label.localeCompare(b.label))[0]
    const tx = rx && metrics.find((metric) => metric.key === rx.key.replace(/\.rx$/, '.tx'))
    return [
        { name: 'Download', reading: metrics.find((metric) => metric.key === 'network.download') ?? rx },
        { name: 'Upload', reading: metrics.find((metric) => metric.key === 'network.upload') ?? tx },
        ...(includePing ? [{ name: 'Ping', reading: metrics.find((metric) => metric.key === 'network.ping') }] : []),
        { name: 'Net buffer', reading: metrics.find((metric) => metric.key === 'network.buffer') },
    ]
}
export function primary(group: Group, metrics: Reading[]) {
    if (group === 'network') return networkReadings(metrics).find(({ reading }) => reading)?.reading
    const items = metrics.filter((m) => m.group === group)
    const canonical = items.find((m) => m.key === group + '.usage')
    const measured = items.filter((m) => m.value != null)
    if (canonical?.value != null) return canonical
    if (group === 'power')
        return (
            measured.find((m) => m.key === 'power.system.load') ||
            measured.find((m) => m.unit === 'W') ||
            measured[0] ||
            items[0]
        )
    if (group === 'storage' || group === 'gpu')
        return measured.find((m) => m.key.endsWith('.usage') && m.unit === '%') || measured[0] || items[0]
    if (group === 'temperature') return measured.find((m) => m.unit === '°C') || measured[0] || canonical || items[0]
    return measured[0] || canonical || items[0]
}
const readingNumberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
const smallNumberFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 2 })

/**
 * Writes a reading number. A value of at least one keeps one decimal, and a smaller value keeps two significant
 * digits, so that 0.0061 cores does not read as "0 cores".
 * @param value A finite number.
 */
export function formatReadingNumber(value: number): string {
    return Math.abs(value) > 0 && Math.abs(value) < 1
        ? smallNumberFormat.format(value)
        : readingNumberFormat.format(value)
}

/**
 * Writes a reading with its unit.
 * @param value The reading, `null` or `undefined` when it is missing.
 * @param unit Unit of the reading. Byte units scale to KiB, MiB and so on.
 * @returns The wording, or a dash for a missing reading, which is never zero.
 */
export function fmt(value: number | null | undefined, unit = '') {
    if (value == null || !Number.isFinite(value)) return '—'
    if (['B', 'bytes', 'B/s', 'bytes/s'].includes(unit)) {
        const i = Math.min(4, Math.max(0, Math.floor(Math.log(Math.max(1, Math.abs(value))) / Math.log(1024))))
        return (
            formatReadingNumber(value / 1024 ** i) +
            ' ' +
            ['B', 'KiB', 'MiB', 'GiB', 'TiB'][i] +
            (unit.endsWith('/s') ? '/s' : '')
        )
    }
    return formatReadingNumber(value) + (unit ? (unit === '%' ? '' : ' ') + unit : '')
}
/** What `memory.used` counts on macOS, where it is not the value Activity Monitor calls Memory Used. */
export const MACOS_MEMORY_USED_DEFINITION =
    'Active, wired, compressed and speculative memory pages as macOS counts them. Close to the Memory Used of Activity Monitor (app, wired and compressed memory), but it also counts file cache that is in active use.'

/**
 * Says what a reading counts when its name alone would mislead.
 * @param key Key of the reading.
 * @param platform Platform of the node, such as `darwin`.
 * @returns The definition, or `undefined` when the label says it all.
 */
export function readingDefinition(key: string, platform: string | undefined): string | undefined {
    if (key === 'memory.used' && /darwin|mac/i.test(platform ?? '')) return MACOS_MEMORY_USED_DEFINITION
    return undefined
}
export const online = (at: string | null, refreshIntervalMs?: number | null) =>
    !!at && Date.now() - Date.parse(at) < nodeOnlineTimeoutMs(refreshIntervalMs)
export const clock = (at: string | number, day = false, subsecond = false) =>
    new Date(at).toLocaleString(
        undefined,
        day
            ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
            : {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                  ...(subsecond ? ({ fractionalSecondDigits: 2 } as const) : {}),
                  hour12: false,
              },
    )
/** A monitor request the server refused: its message plus the HTTP status and error code it answered with. */
export class MonitorRequestError extends Error {
    readonly status: number
    readonly code: string | undefined

    constructor(message: string, status: number, code?: string) {
        super(message)
        this.name = 'MonitorRequestError'
        this.status = status
        this.code = code
    }
}

export async function monitor<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await apiFetch(apiUrl('/monitor' + path), {
        method,
        cache: 'no-store',
        signal,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
    })
    if (!res.ok) {
        if (res.status === 401 && typeof window !== 'undefined') {
            if (!isDesktop) window.location.assign('/login')
            throw new Error('Please log in again.')
        }
        const data = await res.json().catch(() => null)
        const msg = data?.message
        const message = Array.isArray(msg)
            ? msg.join('. ')
            : typeof msg === 'string'
              ? msg
              : 'The request could not be completed.'
        if (res.status === 429) {
            throw new ApiError({
                kind: 'rate-limited',
                status: 429,
                message,
                retryAfterMs: parseRetryAfterMs(res.headers.get('retry-after')),
                retryable: true,
            })
        }
        throw new MonitorRequestError(message, res.status, typeof data?.code === 'string' ? data.code : undefined)
    }
    const data = await res.text()
    return (data ? JSON.parse(data) : undefined) as T
}
