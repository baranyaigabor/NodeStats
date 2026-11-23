import { apiFetch } from '@/lib/api/fetch'
import { apiUrl } from '@/lib/api/url'

import type {
    MonitorFolder,
    MonitorHistory,
    MonitorLive,
    MonitorMetric,
    MonitorNode,
    MonitorTree,
} from '@fullstack-starter/shared'
export type Group = MonitorMetric['group']
export type NodeInfo = MonitorNode
export type Folder = MonitorFolder
export type Tree = MonitorTree
export type Reading = MonitorMetric
export type Sample = MonitorLive
export type Point = MonitorHistory['points'][number]
export const ranges = ['15m', '1h', '24h', '7d', '30d'] as const
export type Range = (typeof ranges)[number]
export const groupNames: Record<Group, string> = {
    cpu: 'CPU',
    gpu: 'GPU',
    memory: 'Memory',
    power: 'Power',
    temperature: 'Thermals',
    storage: 'Storage',
    network: 'Network',
    system: 'System',
}
export const overview: Group[] = ['cpu', 'gpu', 'memory', 'power', 'temperature', 'storage']
export const colors: Record<Group, string> = {
    cpu: '#ff8248',
    gpu: '#b8a8ef',
    memory: '#8bbbe9',
    power: '#ebc185',
    temperature: '#ed9b94',
    storage: '#d9c4b6',
    network: '#a0bcdb',
    system: '#cbcad2',
}
export function primary(group: Group, metrics: Reading[]) {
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
    return measured[0] || canonical || items[0]
}
export function fmt(value: number | null | undefined, unit = '') {
    if (value == null || !Number.isFinite(value)) return '—'
    if (['B', 'bytes', 'B/s', 'bytes/s'].includes(unit)) {
        const i = Math.min(4, Math.max(0, Math.floor(Math.log(Math.max(1, Math.abs(value))) / Math.log(1024))))
        return (
            new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value / 1024 ** i) +
            ' ' +
            ['B', 'KiB', 'MiB', 'GiB', 'TiB'][i] +
            (unit.endsWith('/s') ? '/s' : '')
        )
    }
    return (
        new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value) +
        (unit ? (unit === '%' ? '' : ' ') + unit : '')
    )
}
export const online = (at: string | null) => !!at && Date.now() - Date.parse(at) < 16_000
export const clock = (at: string | number, day = false) =>
    new Date(at).toLocaleString(
        undefined,
        day
            ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
            : { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false },
    )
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
            window.location.assign('/login')
            throw new Error('Please log in again.')
        }
        const data = await res.json().catch(() => null)
        const msg = data?.message
        throw new Error(
            Array.isArray(msg) ? msg.join('. ') : typeof msg === 'string' ? msg : 'The request could not be completed.',
        )
    }
    const data = await res.text()
    return (data ? JSON.parse(data) : undefined) as T
}
