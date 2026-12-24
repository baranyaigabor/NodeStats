import { extractAlertEvidence, type AlertEvidence } from '@fullstack-starter/shared'
import type { HostEvent } from './host-events'

export const eventTypeLabels = {
    availability: 'Availability',
    workload: 'Workload',
    operation: 'Operation',
    'coverage-gap': 'Observation gap',
    'metric-gap': 'Metric gap',
    alert: 'Alert',
} as const

export const eventSeverityLabels = {
    info: 'Info',
    warning: 'Warning',
    critical: 'Critical',
} as const

export type EventType = keyof typeof eventTypeLabels
export type EventSeverity = keyof typeof eventSeverityLabels
export type MetricEventGap = { from: number; at: number | null }

export type PresentedEvent = {
    id: string
    type: EventType
    severity: EventSeverity
    status: 'instant' | 'resolved' | 'ongoing'
    start: number
    end: number | null
    source: string
    resource: string
    host: string
    title: string
    message: string
    workloadId?: string
    /** Validated likely-cause evidence of a firing alert. */
    evidence?: AlertEvidence
}

const DRIFT_EVENT_ID_PREFIX = 'drift:'

const isTimestamp = (value: number) => Number.isFinite(value) && Math.abs(value) <= 8.64e15

function describeSavedEvent(event: HostEvent) {
    if (event.id.startsWith(DRIFT_EVENT_ID_PREFIX))
        return { title: 'Configuration changed', source: 'Drift log', severity: 'info' } as const
    switch (event.kind) {
        case 'gap':
            return { title: 'Observation coverage gap', source: 'Live observation', severity: 'warning' } as const
        case 'availability': {
            const state = event.message.match(/→\s*([^.]*)\.$/)?.[1]
            return {
                title: state ? 'Host ' + state.toLowerCase() : 'Host availability changed',
                source: 'Live observation',
                severity: state === 'Offline' || state === 'Unavailable' ? 'critical' : 'info',
            } as const
        }
        case 'workload':
            return {
                title: event.message.endsWith('stopped.') ? 'Workload stopped' : 'Workload state changed',
                source: 'Live observation',
                severity: 'info',
            } as const
        case 'operation': {
            const status = event.id.split(':').at(-1)
            return {
                title: 'Workload operation observed',
                source: 'Workload runtime',
                severity: status === 'failed' ? 'critical' : status === 'done' ? 'info' : 'warning',
            } as const
        }
        case 'alert': {
            const resolved = event.id.startsWith('alert:close:') || event.message.startsWith('Resolved · ')
            return {
                title: resolved ? 'Alert resolved' : 'Alert firing',
                source: 'Host alert rule',
                severity: resolved ? 'info' : 'warning',
            } as const
        }
    }
}

export function presentHostEvents({
    events,
    gaps,
    start,
    end,
    host,
    hostLabel = host,
    metricLabel = 'Metric',
    metricKey = metricLabel,
    workloads = [],
    includeAlerts = false,
}: {
    events: readonly HostEvent[]
    gaps: readonly MetricEventGap[]
    start: number
    end: number
    host: string
    hostLabel?: string
    metricLabel?: string
    metricKey?: string
    workloads?: ReadonlyArray<{ id: string; name: string }>
    includeAlerts?: boolean
}): PresentedEvent[] {
    if (!isTimestamp(start) || !isTimestamp(end) || start > end) return []

    const workloadNames = new Map(workloads.map(({ id, name }) => [id, name]))
    const presented = new Map<string, PresentedEvent>()
    const add = (event: PresentedEvent) => {
        const existing = presented.get(event.id)
        if (!existing || (existing.end === null && event.end !== null)) presented.set(event.id, event)
    }

    for (const event of events) {
        if (!isTimestamp(event.at) || (!includeAlerts && event.kind === 'alert')) continue
        const from = event.kind === 'gap' ? event.from : undefined
        const eventStart = from !== undefined && isTimestamp(from) && from < event.at ? from : event.at
        const evidence = event.kind === 'alert' ? extractAlertEvidence(event.data) : null
        add({
            id: event.id,
            type: event.kind === 'gap' ? 'coverage-gap' : event.kind,
            status: eventStart < event.at ? 'resolved' : 'instant',
            start: eventStart,
            end: event.at,
            host,
            resource: event.workloadId ? (workloadNames.get(event.workloadId) ?? event.workloadId) : hostLabel,
            message: event.message,
            workloadId: event.workloadId,
            ...describeSavedEvent(event),
            ...(evidence ? { evidence } : {}),
        })
    }

    for (const gap of gaps) {
        if (!isTimestamp(gap.from) || (gap.at !== null && (!isTimestamp(gap.at) || gap.at <= gap.from))) continue
        add({
            id: 'metric-gap:' + JSON.stringify([host, metricKey, gap.from]),
            type: 'metric-gap',
            severity: 'warning',
            status: gap.at === null ? 'ongoing' : 'resolved',
            start: gap.from,
            end: gap.at,
            source: 'Metric samples',
            resource: metricLabel,
            host,
            title: metricLabel + ' data gap',
            message:
                gap.at === null
                    ? metricLabel + ' readings are currently unavailable.'
                    : metricLabel + ' readings were unavailable during this interval.',
        })
    }

    return [...presented.values()]
        .filter((event) => event.start <= end && (event.end ?? Infinity) >= start)
        .sort((a, b) => b.start - a.start || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export function filterPresentedEvents(
    events: readonly PresentedEvent[],
    {
        query = '',
        type = 'all',
        severity = 'all',
    }: { query?: string; type?: EventType | 'all'; severity?: EventSeverity | 'all' },
): PresentedEvent[] {
    const search = query.trim().toLowerCase()
    return events.filter((event) => {
        if (type !== 'all' && event.type !== type) return false
        if (severity !== 'all' && event.severity !== severity) return false
        return (
            !search ||
            [event.title, event.message, event.resource, event.host, event.source, eventTypeLabels[event.type]].some(
                (value) => value.toLowerCase().includes(search),
            )
        )
    })
}
