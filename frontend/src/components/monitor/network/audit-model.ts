/**
 * View model of the authentication events: the wording of the kinds and of the coverage, the windows the viewer
 * can pick, the aggregation of counters into a timeline and the totals per kind and service. The counters come
 * from two places that share one shape, the live report of the agent and the history the server keeps, so the
 * same functions serve both.
 * @module
 */
import { AUDIT_EVENT_SERVICES, type AuditEventService, type SectionStatus } from '@fullstack-starter/shared'
import type { AuthBucketReading, AuthEventsReading } from './network-sections'

/** One counter of a time bucket, as the agent report and the server history both deliver it. */
export interface AuditCounter {
    readonly bucketStart: string
    readonly kind: string
    readonly service?: string | null
    readonly count: number
}

/** How a kind is worded and weighted. */
export interface AuditKindView {
    readonly label: string
    readonly tone: 'ok' | 'warn' | 'danger' | 'muted'
    readonly color: string
}

const KNOWN_KINDS: Readonly<Record<string, AuditKindView>> = {
    loginSuccess: { label: 'Login succeeded', tone: 'ok', color: '#6fcf97' },
    loginFailure: { label: 'Login failed', tone: 'danger', color: '#ff8f80' },
    invalidUser: { label: 'Invalid user', tone: 'warn', color: '#e8c36a' },
    privilegeUse: { label: 'Privilege use', tone: 'muted', color: '#8ab4f8' },
    logoff: { label: 'Logoff', tone: 'muted', color: '#b79cf2' },
    logCleared: { label: 'Event log cleared', tone: 'danger', color: '#f28fc2' },
    other: { label: 'Other', tone: 'muted', color: '#9c9da0' },
}

const OTHER_VALUE = 'other'
const ANY_SERVICE = 'any'
const KNOWN_SERVICES: ReadonlySet<string> = new Set([
    'sshd',
    'sudo',
    'su',
    'login',
    'console',
    'rdp',
    'network',
    'system',
    OTHER_VALUE,
])

/** Kinds in the order they are listed. A kind this version does not know is listed as `other`, last. */
export const KIND_ORDER: readonly string[] = Object.keys(KNOWN_KINDS)

/**
 * The kind a counter is shown under. The contract asks a reader to show a value it does not know as `other`.
 * @param kind Kind the source reported.
 */
export function normalizeKind(kind: string): string {
    return Object.hasOwn(KNOWN_KINDS, kind) ? kind : OTHER_VALUE
}

/**
 * Wording of a kind. A kind this version does not know reads as `other`.
 * @param kind Kind the source reported.
 */
export function kindView(kind: string): AuditKindView {
    return KNOWN_KINDS[normalizeKind(kind)]
}

/**
 * Wording of a service. A missing service reads as `any` and a service this version does not know as `other`.
 * @param service Service the source reported.
 */
export function serviceLabel(service: string | null | undefined): string {
    if (service === null || service === undefined) return ANY_SERVICE
    return KNOWN_SERVICES.has(service) ? service : OTHER_VALUE
}

/** A window of the history the viewer can pick. */
export interface AuditRange {
    readonly id: '24h' | '7d' | '30d'
    readonly label: string
    readonly hours: number
    readonly granularity: 'hour' | 'day'
}

/** Windows the viewer can pick. The server keeps 30 days. */
export const AUDIT_RANGES: readonly AuditRange[] = [
    { id: '24h', label: '24 hours', hours: 24, granularity: 'hour' },
    { id: '7d', label: '7 days', hours: 24 * 7, granularity: 'hour' },
    { id: '30d', label: '30 days', hours: 24 * 30, granularity: 'day' },
]

/** The window shown first. */
export const DEFAULT_AUDIT_RANGE: AuditRange = AUDIT_RANGES[1]

const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 86_400_000
const MAX_TIMELINE_BINS = 800

/** The time span of one history request. */
export interface AuditWindow {
    readonly from: string
    readonly to: string
}

/**
 * Time span of a range that ends now.
 * @param range Range to read.
 * @param nowMs Current time in epoch milliseconds.
 */
export function windowOf(range: AuditRange, nowMs: number): AuditWindow {
    return { from: new Date(nowMs - range.hours * MS_PER_HOUR).toISOString(), to: new Date(nowMs).toISOString() }
}

/** The filter value that keeps every service. */
export const EVERY_SERVICE = 'every'

/** The service filter of the history: every service, or exactly one. */
export type AuditServiceFilter = typeof EVERY_SERVICE | AuditEventService

/** The choices of the service filter, every service first and then the services of the contract in their order. */
export const AUDIT_SERVICE_OPTIONS: readonly { readonly value: AuditServiceFilter; readonly label: string }[] = [
    { value: EVERY_SERVICE, label: 'Every service' },
    ...AUDIT_EVENT_SERVICES.map((service) => ({ value: service, label: service })),
]

/**
 * Reads a filter value back from the text of a control.
 * @param text Value of the control.
 * @returns The filter, or every service when the text is not one of the choices.
 */
export function parseServiceFilter(text: string): AuditServiceFilter {
    return AUDIT_SERVICE_OPTIONS.find(({ value }) => value === text)?.value ?? EVERY_SERVICE
}

/**
 * Query string of a history request.
 * @param range Range to read.
 * @param nowMs Current time in epoch milliseconds.
 * @param service Service to keep, every service by default.
 */
export function auditQuery(range: AuditRange, nowMs: number, service: AuditServiceFilter = EVERY_SERVICE): string {
    const { from, to } = windowOf(range, nowMs)
    const query = new URLSearchParams({ from, to, granularity: range.granularity })
    if (service !== EVERY_SERVICE) query.set('service', service)
    return query.toString()
}

/**
 * Keeps the counters of one service. A counter without a service is not the counter of any service, and a service this
 * version does not know counts as `other`, like everywhere else.
 * @param counters Counters of the live report of the agent.
 * @param service Service to keep.
 */
export function filterByService<Counter extends AuditCounter>(
    counters: readonly Counter[],
    service: AuditServiceFilter,
): Counter[] {
    if (service === EVERY_SERVICE) return [...counters]
    return counters.filter(
        (counter) =>
            counter.service !== null && counter.service !== undefined && serviceLabel(counter.service) === service,
    )
}

/** One column of the timeline. */
export interface TimelineBin {
    readonly startMs: number
    readonly total: number
    readonly byKind: Readonly<Record<string, number>>
    /** Whether the source reported anything at or before this time. A bin before that is unknown, not zero. */
    readonly covered: boolean
}

/** The timeline of a window. */
export interface Timeline {
    readonly bins: readonly TimelineBin[]
    readonly stepMs: number
    /** What one bin spans. */
    readonly unit: AuditRange['granularity']
    readonly maxTotal: number
    /** Kinds that occur, in display order. */
    readonly kinds: readonly string[]
}

function binStepMs(range: AuditRange): number {
    return range.granularity === 'day' ? MS_PER_DAY : MS_PER_HOUR
}

function compareKinds(left: string, right: string): number {
    const rank = (kind: string) => {
        const index = KIND_ORDER.indexOf(kind)
        return index === -1 ? KIND_ORDER.length : index
    }
    return rank(left) - rank(right) || left.localeCompare(right)
}

/**
 * Orders kinds for display: the known ones in a fixed order, then the others by name.
 * @param kinds Kinds to order.
 */
export function orderKinds(kinds: Iterable<string>): string[] {
    return [...new Set(kinds)].sort(compareKinds)
}

function bucketTimes(counters: readonly AuditCounter[]): number[] {
    return counters.map((counter) => Date.parse(counter.bucketStart)).filter(Number.isFinite)
}

/**
 * Sums counters into evenly spaced bins. A bin before the first counter is marked as not covered, and a bin after it
 * without a counter is a real zero.
 * @param counters Counters of the window.
 * @param range Range that sets the bin width.
 * @param window Time span to cover.
 */
export function buildTimeline(counters: readonly AuditCounter[], range: AuditRange, window: AuditWindow): Timeline {
    const stepMs = binStepMs(range)
    const endMs = Date.parse(window.to)
    const startMs = Math.max(
        Math.floor(Date.parse(window.from) / stepMs) * stepMs,
        Math.floor(endMs / stepMs) * stepMs - (MAX_TIMELINE_BINS - 1) * stepMs,
    )
    const times = bucketTimes(counters)
    const firstMs = times.length > 0 ? Math.min(...times) : startMs
    const binCount = Math.max(1, Math.floor((endMs - startMs) / stepMs) + 1)
    const byKind: Record<string, number>[] = Array.from({ length: binCount }, () => ({}))
    for (const counter of counters) {
        const at = Date.parse(counter.bucketStart)
        const index = Math.floor((at - startMs) / stepMs)
        if (!Number.isFinite(at) || index < 0 || index >= binCount) continue
        const kind = normalizeKind(counter.kind)
        byKind[index][kind] = (byKind[index][kind] ?? 0) + counter.count
    }
    const bins = byKind.map((kinds, index) => {
        const binStart = startMs + index * stepMs
        const total = Object.values(kinds).reduce((sum, value) => sum + value, 0)
        return { startMs: binStart, total, byKind: kinds, covered: binStart + stepMs > firstMs }
    })
    return {
        bins,
        stepMs,
        unit: range.granularity,
        maxTotal: Math.max(0, ...bins.map((bin) => bin.total)),
        kinds: orderKinds(counters.map((counter) => normalizeKind(counter.kind))),
    }
}

/** Count of one kind split by service. */
export interface KindTotal {
    readonly kind: string
    readonly total: number
    readonly services: readonly { readonly service: string; readonly count: number }[]
}

/**
 * Sums counters per kind and service.
 * @param counters Counters of the window.
 */
export function totalsByKind(counters: readonly AuditCounter[]): KindTotal[] {
    const kinds = new Map<string, Map<string, number>>()
    for (const { kind: reported, service, count } of counters) {
        const kind = normalizeKind(reported)
        const services = kinds.get(kind) ?? new Map<string, number>()
        const label = serviceLabel(service)
        services.set(label, (services.get(label) ?? 0) + count)
        kinds.set(kind, services)
    }
    return orderKinds(kinds.keys()).map((kind) => {
        const services = [...(kinds.get(kind) ?? [])]
            .map(([service, count]) => ({ service, count }))
            .sort((left, right) => right.count - left.count || left.service.localeCompare(right.service))
        return { kind, total: services.reduce((sum, { count }) => sum + count, 0), services }
    })
}

/** Coverage of the sources, worded. */
export interface CoverageView {
    readonly label: string
    readonly detail: string
}

/**
 * Wording of where the events come from.
 * @param coverage Source the agent reported.
 */
export function coverageView(coverage: string | undefined): CoverageView {
    switch (coverage) {
        case 'journal':
            return { label: 'systemd journal', detail: 'Events are read from the journal with a persisted cursor.' }
        case 'authlog':
            return {
                label: 'auth.log',
                detail: 'The journal was not usable, so the log file is read, rotation included.',
            }
        case 'eventlog':
            return {
                label: 'Windows Event Log',
                detail: 'Events are read from the Security channel of the Windows Event Log.',
            }
        case 'unifiedlog':
            return { label: 'Unified log', detail: 'Events are read from the macOS unified log.' }
        case 'none':
            return { label: 'No readable source', detail: 'None of the event sources of this host could be read.' }
        case undefined:
            return { label: 'Source not reported', detail: 'The agent did not say where the events come from.' }
        default:
            return { label: coverage, detail: 'A source this version does not know.' }
    }
}

/** One name with its count, summed over the events. */
export interface SourceCount {
    readonly name: string
    readonly count: number
}

/** Users and addresses that caused events the viewer should look at. Empty unless the host shares them. */
export interface TopSources {
    readonly users: readonly SourceCount[]
    readonly addresses: readonly SourceCount[]
}

const SUSPICIOUS_KINDS: ReadonlySet<string> = new Set(['loginFailure', 'invalidUser'])
const TOP_SOURCE_LIMIT = 5

function sumNames(
    events: readonly AuthBucketReading[],
    pick: (event: AuthBucketReading) => AuthBucketReading['users'],
): SourceCount[] {
    const sums = new Map<string, number>()
    for (const event of events) {
        for (const { name, count } of pick(event) ?? []) sums.set(name, (sums.get(name) ?? 0) + (count ?? 1))
    }
    return [...sums]
        .map(([name, count]) => ({ name, count }))
        .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name))
        .slice(0, TOP_SOURCE_LIMIT)
}

/**
 * Users and addresses behind failed logins and invalid users. Only the report of an agent whose administrator
 * opted in to sources has any.
 * @param reading The `authEvents` reading.
 */
export function topSources(reading: AuthEventsReading): TopSources {
    const failures = reading.events.filter((event) => SUSPICIOUS_KINDS.has(event.kind))
    return {
        users: sumNames(failures, (event) => event.users),
        addresses: sumNames(failures, (event) => event.addresses),
    }
}

/**
 * Number of sessions that come from a remote host.
 * @param reading The `authEvents` reading.
 */
export function remoteSessionCount(reading: AuthEventsReading): number | undefined {
    const items = reading.sessions?.items
    return items === undefined ? undefined : items.filter((session) => session.remote === true).length
}

/** Title and sentence that explain why the counts of a delivery cannot be trusted. */
export interface EventsReasonView {
    readonly title: string
    readonly detail: string
}

/**
 * Wording of the reason the agent gave for a status that is not `ok`.
 * @param reason Reason the agent reported.
 */
export function eventsReasonView(reason: string): EventsReasonView {
    switch (reason) {
        case 'stateNotWritable':
            return {
                title: 'The agent cannot save its reading position',
                detail: 'The state directory of the agent is not writable, so a replayed read cannot be told from a new one and the counts of this delivery are not trusted. Make the state directory writable for the account of the agent.',
            }
        default:
            return {
                title: 'The agent gave a reason this version does not know',
                detail: `Reason: ${reason}. The counts of this delivery are not trusted.`,
            }
    }
}

/** What a delivery says about the source of its counters. */
export interface CounterSource {
    readonly status: SectionStatus
    readonly reason?: string | null
}

/**
 * Tells whether a delivery carries counters at all. A delivery whose status is `unknown` with a reason is current, so
 * the server stores its counters, while an `unknown` status without one, a denied or an unsupported source has none.
 * @param source Status and reason of the delivery.
 */
export function deliversCounters(source: CounterSource): boolean {
    switch (source.status) {
        case 'ok':
        case 'stale':
            return true
        case 'unknown':
            return hasReason(source)
        case 'denied':
        case 'unsupported':
            return false
        default: {
            const unreachable: never = source.status
            return unreachable
        }
    }
}

/**
 * Tells whether the counters of a delivery are not confirmed by the agent: the status is not `ok`, or the agent gave a
 * reason, for example that it cannot save its reading position.
 * @param source Status and reason of the delivery.
 */
export function countersUnconfirmed(source: CounterSource): boolean {
    return source.status !== 'ok' || hasReason(source)
}

function hasReason(source: CounterSource): boolean {
    return source.reason !== undefined && source.reason !== null && source.reason !== ''
}
