/**
 * View model of the drift log: windows the viewer can pick, filtering of the recorded changes, grouping by day, the
 * wording of a baseline and of an incomplete inventory. A change is only meaningful against an established baseline,
 * and a field a partial inventory leaves out is never a removal, so both are stated and not hidden. Everything here is
 * pure.
 * @module
 */
import {
    DRIFT_SCOPES,
    type DriftBaseline,
    type DriftCategory,
    type DriftChange,
    type DriftEvent,
    type DriftScope,
} from '@fullstack-starter/shared'
import { timestampMs } from '../insights/insight-format'

const MS_PER_DAY = 86_400_000

/** A window of the history the viewer can pick. */
export interface DriftRange {
    readonly id: '7d' | '30d' | '90d'
    readonly label: string
    readonly days: number
}

/** Windows the viewer can pick. The server accepts up to 400 days. */
export const DRIFT_RANGES: readonly DriftRange[] = [
    { id: '7d', label: '7 days', days: 7 },
    { id: '30d', label: '30 days', days: 30 },
    { id: '90d', label: '90 days', days: 90 },
]

/** The window shown first, the same one the server uses without `from`. */
export const DEFAULT_DRIFT_RANGE: DriftRange = DRIFT_RANGES[1]

/** Scope choices of the filter. */
export const SCOPE_FILTERS = ['all', 'host', 'workloads'] as const

/** Change choices of the filter. */
export const CHANGE_FILTERS = ['all', 'changed', 'added', 'removed'] as const

/** What the viewer filters by. The category is `all` or one category of the log. */
export interface DriftFilter {
    readonly query: string
    readonly scope: (typeof SCOPE_FILTERS)[number]
    readonly change: (typeof CHANGE_FILTERS)[number]
    readonly category: DriftCategory | 'all'
}

/** The filter that shows everything. */
export const NO_DRIFT_FILTER: DriftFilter = { query: '', scope: 'all', change: 'all', category: 'all' }

/** Wording of a scope. */
export const SCOPE_LABELS: Readonly<Record<DriftScope, string>> = {
    host: 'Host inventory',
    workloads: 'Workload inventory',
}

/** Wording and weight of a change. */
export const CHANGE_VIEWS: Readonly<Record<DriftChange, { label: string; tone: 'warn' | 'ok' | 'danger' }>> = {
    changed: { label: 'Changed', tone: 'warn' },
    added: { label: 'Added', tone: 'ok' },
    removed: { label: 'Removed', tone: 'danger' },
}

/**
 * Query string of a drift request.
 * @param range Window to read.
 * @param nowMs Current time in epoch milliseconds.
 * @param limit Most events to return.
 */
export function driftQuery(range: DriftRange, nowMs: number, limit: number): string {
    return new URLSearchParams({
        from: new Date(nowMs - range.days * MS_PER_DAY).toISOString(),
        to: new Date(nowMs).toISOString(),
        limit: String(limit),
    }).toString()
}

function matchesQuery(event: DriftEvent, query: string): boolean {
    const needle = query.trim().toLowerCase()
    if (needle === '') return true
    const haystack = [event.subject, event.attribute, event.oldValue, event.newValue, event.category]
        .filter((part): part is string => typeof part === 'string')
        .join(' ')
        .toLowerCase()
    return needle.split(/\s+/).every((term) => haystack.includes(term))
}

/**
 * Keeps the events that match every active filter.
 * @param events Events of the window.
 * @param filter What the viewer asked for.
 */
export function filterDriftEvents(events: readonly DriftEvent[], filter: DriftFilter): DriftEvent[] {
    return events.filter(
        (event) =>
            (filter.scope === 'all' || event.scope === filter.scope) &&
            (filter.change === 'all' || event.change === filter.change) &&
            (filter.category === 'all' || event.category === filter.category) &&
            matchesQuery(event, filter.query),
    )
}

/**
 * Categories that occur in the events, in the order the log defines them.
 * @param events Events of the window.
 * @param order Categories in display order.
 */
export function presentCategories(events: readonly DriftEvent[], order: readonly DriftCategory[]): DriftCategory[] {
    const present = new Set(events.map((event) => event.category))
    return order.filter((category) => present.has(category))
}

/** The events of one calendar day of the viewer. */
export interface DriftDay {
    /** Local calendar day as `YYYY-MM-DD`. */
    readonly day: string
    /** Time of the first event, for the heading. */
    readonly atMs: number
    readonly events: readonly DriftEvent[]
}

function localDay(ms: number): string {
    const date = new Date(ms)
    const month = String(date.getMonth() + 1).padStart(2, '0')
    const day = String(date.getDate()).padStart(2, '0')
    return `${date.getFullYear()}-${month}-${day}`
}

/**
 * Groups events by local day, newest day first and newest event first inside a day. An event with an unreadable
 * time is left out, because it cannot be placed.
 * @param events Events of the window.
 */
export function groupByDay(events: readonly DriftEvent[]): DriftDay[] {
    const timed = events.flatMap((event) => {
        const atMs = timestampMs(event.detectedAt)
        return atMs === undefined ? [] : [{ event, atMs }]
    })
    timed.sort((left, right) => right.atMs - left.atMs || left.event.id.localeCompare(right.event.id))
    const days = new Map<string, { atMs: number; events: DriftEvent[] }>()
    for (const { event, atMs } of timed) {
        const key = localDay(atMs)
        const group = days.get(key) ?? { atMs, events: [] }
        group.events.push(event)
        days.set(key, group)
    }
    return [...days].map(([day, { atMs, events: members }]) => ({ day, atMs, events: members }))
}

/** What a baseline means for the reading of the events of its scope. */
export interface BaselineView {
    readonly scope: DriftScope
    readonly label: string
    readonly tone: 'ok' | 'warn' | 'muted'
    readonly detail: string
}

/**
 * Words the state of the baseline of a scope. Without a complete baseline the absence of a change proves nothing.
 * @param baseline Baseline the server reports, or `undefined` when the server has none for the scope.
 * @param scope Scope to describe.
 */
export function baselineView(baseline: DriftBaseline | undefined, scope: DriftScope): BaselineView {
    if (baseline === undefined) {
        return {
            scope,
            label: 'No inventory yet',
            tone: 'muted',
            detail: 'The host has not sent an inventory for this scope, so no change can be detected yet.',
        }
    }
    if (!baseline.complete) {
        return {
            scope,
            label: 'Baseline incomplete',
            tone: 'warn',
            detail: `${baseline.facts} facts are known, but the inventory was never complete. A missing change means nothing until a complete inventory arrives.`,
        }
    }
    return {
        scope,
        label: 'Baseline established',
        tone: 'ok',
        detail: `${baseline.facts} facts are tracked. The first complete inventory is the baseline and raises no event.`,
    }
}

/**
 * Orders baselines by scope and fills the scopes the server did not report.
 * @param baselines Baselines the server reports.
 */
export function baselineViews(baselines: readonly DriftBaseline[]): BaselineView[] {
    return DRIFT_SCOPES.map((scope) =>
        baselineView(
            baselines.find((baseline) => baseline.scope === scope),
            scope,
        ),
    )
}

/**
 * Words the fields a partial inventory could not collect.
 * @param uncollected Field names the agent lists.
 * @returns The names, or an empty list when the inventory is complete.
 */
export function uncollectedFields(uncollected: readonly string[] | undefined): string[] {
    return [...new Set(uncollected ?? [])].sort()
}

/** Counters of a list of events. */
export interface DriftSummary {
    readonly total: number
    readonly changed: number
    readonly added: number
    readonly removed: number
}

/**
 * Counts events by kind of change.
 * @param events Events to count.
 */
export function summarizeDrift(events: readonly DriftEvent[]): DriftSummary {
    const countOf = (change: DriftChange) => events.filter((event) => event.change === change).length
    return { total: events.length, changed: countOf('changed'), added: countOf('added'), removed: countOf('removed') }
}
