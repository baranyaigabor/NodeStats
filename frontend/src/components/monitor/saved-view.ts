import { MonitorRangeSchema, monitorRangeLimit, type MonitorHistoryRange } from '@fullstack-starter/shared'
import { parseTime } from './timeRange'

const fields = [
    'node',
    'view',
    'family',
    'workload',
    'sensor',
    'range',
    'from',
    'to',
    'folder',
    'peer',
    'prior',
    'baseline',
    'first',
    'second',
    'share',
    'page',
] as const
export function viewQuery(params: URLSearchParams) {
    const query = new URLSearchParams()
    for (const key of fields) {
        const value = params.get(key)
        if (value && value.length <= 256) query.set(key, value)
    }
    return query.toString()
}
export function readViewRange(params: Pick<URLSearchParams, 'get'>, now = Date.now()): MonitorHistoryRange {
    const from = params.get('from'),
        to = params.get('to')
    if (from && to) {
        const start = parseTime(from, now),
            end = parseTime(to, now)
        if (end > start && end - start <= monitorRangeLimit * 1000) return { from, to }
    }
    const result = MonitorRangeSchema.safeParse(params.get('range'))
    return result.success ? result.data : '15m'
}
export function writeViewRange(params: URLSearchParams, range: MonitorHistoryRange) {
    for (const key of ['range', 'from', 'to']) params.delete(key)
    if (typeof range === 'string') params.set('range', range)
    else {
        params.set('from', range.from)
        params.set('to', range.to)
    }
}
export type SavedView = { name: string; query: string }
export function readSavedViews(raw: string | null): SavedView[] {
    try {
        if (raw && raw.length > 512_000) return []
        const data: unknown = JSON.parse(raw ?? '[]')
        if (!Array.isArray(data)) return []
        return data
            .slice(0, 100)
            .filter(
                (v): v is SavedView =>
                    v && typeof v.name === 'string' && typeof v.query === 'string' && v.query.length <= 5000,
            )
            .map((v) => ({ name: v.name.slice(0, 100), query: viewQuery(new URLSearchParams(v.query)) }))
    } catch {
        return []
    }
}
