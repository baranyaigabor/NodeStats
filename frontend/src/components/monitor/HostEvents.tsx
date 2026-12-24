'use client'

import { useEffect, useId, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react'
import { LuSearch, LuX } from 'react-icons/lu'
import type { MonitorWorkload } from '@fullstack-starter/shared'
import { Combobox } from '@/components/ui/combobox'
import { localNodeId } from '@/lib/native/desktop'
import AlertEvidenceBlock from './AlertEvidenceBlock'
import ExportDialog from './ExportDialog'
import { ALERT_TIMELINE_WINDOW_MS, alertHistoryHref, openAlertHistory, type EvidenceNode } from './alert-evidence-model'
import {
    eventSeverityLabels,
    eventTypeLabels,
    filterPresentedEvents,
    presentHostEvents,
    type EventSeverity,
    type EventType,
    type MetricEventGap,
    type PresentedEvent,
} from './event-presentation'
import { eventsCsv, saveText } from './export-data'
import type { HostEventHistory } from './host-events'
import { canManageWorkload } from './workload-hierarchy'

const fieldClass = 'min-h-8 rounded-md border border-border bg-background px-2 text-xs text-foreground'
const buttonClass = fieldClass + ' inline-flex items-center justify-center gap-1.5 hover:bg-accent disabled:opacity-50'
const shortTime = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const fullTime = new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
})

function durationText(event: PresentedEvent) {
    if (event.status === 'instant') return 'Point event'
    if (event.end === null) return 'Ongoing'
    const seconds = (event.end - event.start) / 1000
    if (seconds < 1) return Math.round(seconds * 1000) + ' ms'
    if (seconds < 60) return Number(seconds.toFixed(1)) + ' s'
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) return minutes + 'm ' + Math.floor(seconds % 60) + 's'
    return Math.floor(minutes / 60) + 'h ' + (minutes % 60) + 'm'
}

function EventDetails({
    event,
    headingId,
    close,
    zoom,
    workload,
    openWorkload,
    node,
}: {
    event: PresentedEvent
    headingId: string
    close: () => void
    zoom?: (from: number, to: number) => void
    workload?: MonitorWorkload
    openWorkload: (item: MonitorWorkload) => void
    node: EvidenceNode
}) {
    const [copyStatus, setCopyStatus] = useState('')
    const startText = fullTime.format(event.start)
    const endText = event.end === null ? 'Ongoing' : fullTime.format(event.end)
    const facts = [
        [event.status === 'instant' ? 'Time' : 'Started', startText],
        ...(event.status === 'instant'
            ? []
            : [
                  ['Ended', endText],
                  ['Duration', durationText(event)],
              ]),
        ['Source', event.source],
        ['Resource', event.resource],
        ['Host', event.host],
    ]
    async function copyDetails() {
        try {
            await navigator.clipboard.writeText(
                [event.title, event.message, ...facts.map(([label, value]) => label + ': ' + value)].join('\n'),
            )
            setCopyStatus('Details copied.')
        } catch {
            setCopyStatus('Could not copy details.')
        }
    }

    return (
        <aside
            aria-labelledby={headingId}
            className='order-first min-w-0 rounded-lg border border-border bg-background p-3 lg:order-last'
            onKeyDown={(keyboardEvent) => {
                if (keyboardEvent.key === 'Escape') close()
            }}
        >
            <div className='flex items-center justify-between gap-2'>
                <h3 id={headingId} tabIndex={-1} className='text-sm font-semibold'>
                    Event details
                </h3>
                <button type='button' aria-label='Close event details' onClick={close} className={buttonClass}>
                    <LuX aria-hidden='true' />
                </button>
            </div>
            <p className='mt-3 break-words text-sm font-semibold'>{event.title}</p>
            <p className='mt-1 text-muted-foreground'>
                {eventSeverityLabels[event.severity]} · {eventTypeLabels[event.type]}
                {event.status !== 'instant' && ' · ' + (event.status === 'ongoing' ? 'Ongoing' : 'Resolved')}
            </p>
            {event.message !== event.title && <p className='mt-2 break-words'>{event.message}</p>}
            <dl className='my-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1.5 border-t border-border pt-3'>
                {facts.map(([label, value]) => (
                    <div className='contents' key={label}>
                        <dt className='text-muted-foreground'>{label}</dt>
                        <dd className='break-words'>{value}</dd>
                    </div>
                ))}
            </dl>
            {event.evidence && (
                <div className='mb-3'>
                    <AlertEvidenceBlock
                        evidence={event.evidence}
                        alertAt={event.start}
                        historyHref={alertHistoryHref(node, node.id === localNodeId, event.start)}
                        onOpenHistory={() => openAlertHistory(node, node.id === localNodeId, event.start)}
                        onShowTimeline={
                            zoom
                                ? () =>
                                      zoom(
                                          event.start - ALERT_TIMELINE_WINDOW_MS,
                                          event.start + ALERT_TIMELINE_WINDOW_MS,
                                      )
                                : undefined
                        }
                    />
                </div>
            )}
            <div className='flex flex-wrap gap-2'>
                {zoom && (
                    <button
                        type='button'
                        className={buttonClass}
                        onClick={() => zoom(event.start, event.end ?? event.start)}
                    >
                        Zoom to event
                    </button>
                )}
                <button type='button' className={buttonClass} onClick={() => void copyDetails()}>
                    Copy details
                </button>
                {workload && (
                    <button type='button' className={buttonClass} onClick={() => openWorkload(workload)}>
                        Open {workload.name} {canManageWorkload(workload) ? 'details and logs' : 'details'}
                    </button>
                )}
            </div>
            <p aria-live='polite' className={copyStatus ? 'mt-2 text-muted-foreground' : 'sr-only'}>
                {copyStatus}
            </p>
        </aside>
    )
}

export default function HostEvents({
    history,
    includeAlerts = false,
    host,
    hostLabel,
    start,
    end,
    gaps,
    metricLabel,
    metricKey,
    workloads,
    openWorkload,
    onZoomEvent,
    historyStatus,
}: {
    history: HostEventHistory
    includeAlerts?: boolean
    host: string
    hostLabel?: string
    start: number
    end: number
    gaps: readonly MetricEventGap[]
    metricLabel?: string
    metricKey?: string
    workloads: MonitorWorkload[]
    openWorkload: (item: MonitorWorkload) => void
    onZoomEvent?: (from: number, to: number) => void
    historyStatus?: 'loading' | 'unavailable'
}) {
    const prefix = useId()
    const detailHeadingId = prefix + '-details'
    const [query, setQuery] = useState('')
    const [type, setType] = useState<EventType | 'all'>('all')
    const [severity, setSeverity] = useState<EventSeverity | 'all'>('all')
    const [source, setSource] = useState('')
    const [oldestFirst, setOldestFirst] = useState(false)
    const [selectedId, setSelectedId] = useState('')
    const [clusterId, setClusterId] = useState('')
    const [exportOpen, setExportOpen] = useState(false)
    const [exporting, setExporting] = useState(false)
    const [exportError, setExportError] = useState('')
    const selectionTrigger = useRef<HTMLButtonElement>(null)
    const eventRows = useRef<HTMLOListElement>(null)
    const selectedRow = useRef<HTMLLIElement>(null)
    const strip = useRef<HTMLDivElement>(null)
    const [stripWidth, setStripWidth] = useState(0)

    useEffect(() => {
        if (!strip.current) return
        const observer = new ResizeObserver(([entry]) => setStripWidth(entry.contentRect.width))
        observer.observe(strip.current)
        return () => observer.disconnect()
    }, [])

    useEffect(() => {
        if (eventRows.current) eventRows.current.scrollTop = 0
    }, [host, query, severity, source, type, oldestFirst])

    const saved = useSyncExternalStore(
        history.subscribe,
        () => history.read(host),
        () => history.read(host),
    )
    const events = presentHostEvents({
        events: saved,
        gaps,
        start,
        end,
        host,
        hostLabel,
        metricLabel,
        metricKey,
        workloads,
        includeAlerts,
    })
    const filtered = filterPresentedEvents(events, { query, type, severity }).filter(
        (event) => !source || event.source === source,
    )
    const ordered = oldestFirst ? [...filtered].reverse() : filtered
    const sources = [...new Set([...(source ? [source] : []), ...events.map((event) => event.source)])].sort()
    const selected = filtered.find((event) => event.id === selectedId)
    const workload = selected?.workloadId ? workloads.find((item) => item.id === selected.workloadId) : undefined
    const filtering = Boolean(query.trim() || type !== 'all' || severity !== 'all' || source)
    const coverageGap = events.some((event) => event.type === 'coverage-gap')
    const intervals = filtered.filter((event) => event.status !== 'instant')
    const points = filtered.filter((event) => event.status === 'instant').reverse()
    const range = Math.max(1, end - start)
    const percent = (timestamp: number) => ((Math.max(start, Math.min(end, timestamp)) - start) / range) * 100
    const clusters: { at: number; events: PresentedEvent[] }[] = []
    for (const point of points) {
        const previous = clusters.at(-1)
        if (previous && ((point.start - previous.at) / range) * stripWidth < 26) previous.events.push(point)
        else clusters.push({ at: point.start, events: [point] })
    }
    const cluster = clusters.find(({ events }) => events.length > 1 && events[0].id === clusterId)

    function selectEvent(event: PresentedEvent, trigger: HTMLButtonElement) {
        selectionTrigger.current = trigger
        setSelectedId(event.id)
        requestAnimationFrame(() => {
            const row = selectedRow.current
            const list = eventRows.current
            if (row && list) {
                const top = row.offsetTop
                const bottom = top + row.offsetHeight
                if (top < list.scrollTop) list.scrollTop = top
                else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight
            }
            document.getElementById(detailHeadingId)?.focus()
        })
    }

    function closeDetails() {
        setSelectedId('')
        selectionTrigger.current?.focus()
    }

    function selectMarker(event: PresentedEvent, { currentTarget }: MouseEvent<HTMLButtonElement>) {
        setClusterId('')
        selectEvent(event, currentTarget)
    }

    function clearFilters() {
        setQuery('')
        setType('all')
        setSeverity('all')
        setSource('')
    }

    async function exportEvents() {
        setExportError('')
        setExporting(true)
        try {
            if (await saveText('nodestats-events.csv', 'text/csv;charset=utf-8', eventsCsv(ordered))) {
                setExportOpen(false)
            }
        } catch {
            setExportError('Could not export events. Try again.')
        } finally {
            setExporting(false)
        }
    }

    return (
        <section aria-label='Host events' className='border-t border-border px-4 py-3 text-xs'>
            <div
                aria-label='Event markers on the chart time axis'
                role='group'
                ref={strip}
                className='host-event-strip relative h-12 border-b border-border'
            >
                <div className='absolute inset-x-0 top-[23px] border-t border-border' aria-hidden='true' />
                {end > start &&
                    intervals.map((event) => {
                        const left = percent(event.start)
                        const right = percent(event.end ?? end)
                        const coverage = event.type === 'coverage-gap'
                        return (
                            <button
                                type='button'
                                key={event.id}
                                aria-label={event.title + ' · ' + fullTime.format(event.start)}
                                title={event.title + ' · ' + durationText(event)}
                                aria-pressed={selectedId === event.id}
                                onClick={(click) => selectMarker(event, click)}
                                className={
                                    'absolute top-0 h-6 min-w-3 rounded-sm focus-visible:z-10 aria-pressed:z-10 aria-pressed:ring-2 aria-pressed:ring-primary ' +
                                    (coverage
                                        ? 'border border-dashed border-muted-foreground bg-muted/40'
                                        : 'border border-primary/70 bg-primary/25')
                                }
                                style={{
                                    left: `min(${left}%, calc(100% - 0.75rem))`,
                                    width: `max(${right - left}%, 0.75rem)`,
                                }}
                            />
                        )
                    })}
                {end > start &&
                    clusters.map(({ at, events: group }) => {
                        const first = group[0]
                        const multiple = group.length > 1
                        const label = multiple ? 'Nearby events' : first.title + ' · ' + fullTime.format(at)
                        return (
                            <button
                                key={first.id}
                                type='button'
                                title={label}
                                aria-label={label}
                                aria-expanded={multiple ? clusterId === first.id : undefined}
                                aria-controls={multiple && clusterId === first.id ? prefix + '-cluster' : undefined}
                                aria-pressed={!multiple ? selectedId === first.id : undefined}
                                onClick={(click) => {
                                    if (!multiple) return selectMarker(first, click)
                                    setClusterId(clusterId === first.id ? '' : first.id)
                                }}
                                style={{ left: percent(at) + '%' }}
                                className={
                                    'absolute top-6 flex h-6 min-w-6 -translate-x-1/2 items-center justify-center rounded px-1 text-primary focus-visible:z-10 ' +
                                    (group.some((event) => selectedId === event.id)
                                        ? 'bg-primary/15 ring-1 ring-primary'
                                        : '')
                                }
                            >
                                <span aria-hidden='true' className='size-1.5 rounded-full bg-current' />
                            </button>
                        )
                    })}
            </div>
            <div className='flex flex-wrap gap-x-3 gap-y-1 py-2 text-muted-foreground' aria-label='Timeline legend'>
                <span>
                    <span className='inline-block size-1.5 rounded-full bg-primary align-middle' aria-hidden='true' />{' '}
                    Point event
                </span>
                <span>
                    <span className='text-primary' aria-hidden='true'>
                        ▬
                    </span>{' '}
                    Interval
                </span>
                {coverageGap && <span>▧ Coverage unknown</span>}
            </div>
            {cluster && (
                <div id={prefix + '-cluster'} className='mb-3 rounded-md border border-border bg-background p-2'>
                    <p className='mb-1 font-semibold'>Nearby events</p>
                    <ul className='flex flex-wrap gap-1.5'>
                        {cluster.events.map((event) => (
                            <li key={event.id}>
                                <button
                                    type='button'
                                    className={buttonClass}
                                    aria-pressed={selectedId === event.id}
                                    onClick={({ currentTarget }) => selectEvent(event, currentTarget)}
                                >
                                    {shortTime.format(event.start)} · {event.title}
                                </button>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            <div className='flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3'>
                <div className='flex items-center gap-2'>
                    <h2 className='text-sm font-semibold'>Event log</h2>
                    <span
                        aria-live='polite'
                        className='rounded-full border border-border px-2 py-0.5 text-muted-foreground'
                    >
                        {filtering
                            ? `${filtered.length} of ${events.length} events`
                            : `${events.length} ${events.length === 1 ? 'event' : 'events'}`}
                    </span>
                </div>
                <ExportDialog
                    title='Export events'
                    description='Save the current event results as a CSV file.'
                    disabled={!ordered.length}
                    open={exportOpen}
                    setOpen={setExportOpen}
                    pending={exporting}
                    error={exportError}
                    onOpen={() => setExportError('')}
                    runExport={exportEvents}
                >
                    <p className='!mt-0 text-xs'>
                        Includes all events matching the current filters, in the selected order.
                    </p>
                </ExportDialog>
            </div>
            <div className='my-3 flex flex-wrap items-center gap-2'>
                <label className='relative min-w-32 basis-44 grow'>
                    <span className='sr-only'>Search events</span>
                    <LuSearch
                        aria-hidden='true'
                        className='pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground'
                    />
                    <input
                        type='search'
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder='Search events'
                        className={fieldClass + ' h-10 w-full pl-7'}
                    />
                </label>
                <Combobox<EventSeverity | 'all'>
                    hideLabel
                    label='Event severity'
                    value={severity}
                    options={[
                        { value: 'all', label: 'All severities' },
                        ...(Object.keys(eventSeverityLabels) as EventSeverity[]).map((value) => ({
                            value,
                            label: eventSeverityLabels[value],
                        })),
                    ]}
                    onChange={setSeverity}
                />
                <Combobox
                    hideLabel
                    label='Event source'
                    value={source}
                    options={[
                        { value: '', label: 'All sources' },
                        ...sources.map((value) => ({ value, label: value })),
                    ]}
                    onChange={setSource}
                />
                <Combobox<EventType | 'all'>
                    hideLabel
                    label='Event type'
                    value={type}
                    options={[
                        { value: 'all', label: 'All types' },
                        ...(Object.keys(eventTypeLabels) as EventType[]).map((value) => ({
                            value,
                            label: eventTypeLabels[value],
                        })),
                    ]}
                    onChange={setType}
                />
                <Combobox
                    hideLabel
                    label='Event order'
                    value={oldestFirst ? 'oldest' : 'newest'}
                    options={[
                        { value: 'newest', label: 'Newest first' },
                        { value: 'oldest', label: 'Oldest first' },
                    ]}
                    onChange={(value) => setOldestFirst(value === 'oldest')}
                />
                {filtering && (
                    <button className={buttonClass} type='button' onClick={clearFilters}>
                        Clear filters
                    </button>
                )}
            </div>
            {historyStatus && (
                <p
                    role='status'
                    className='mb-3 rounded-md border border-border bg-muted/40 px-3 py-2 text-muted-foreground'
                >
                    {historyStatus === 'loading'
                        ? 'Loading metric history. Recorded host events are shown below.'
                        : 'Metric history is unavailable. Recorded host events are shown below.'}
                </p>
            )}
            <div className={'grid gap-3 ' + (selected ? 'lg:grid-cols-[minmax(0,1fr)_minmax(14rem,0.65fr)]' : '')}>
                <div className='@container min-w-0 self-start overflow-hidden rounded-lg border border-border'>
                    {ordered.length ? (
                        <>
                            <div
                                aria-hidden='true'
                                className='grid grid-cols-[5.5rem_minmax(0,1fr)] gap-2 border-b border-border bg-muted/40 px-3 py-2 font-semibold text-muted-foreground @xl:grid-cols-[5.5rem_minmax(0,1fr)_minmax(7rem,0.55fr)_5rem]'
                            >
                                <span>TIME {oldestFirst ? '↑' : '↓'}</span>
                                <span>EVENT</span>
                                <span className='hidden @xl:block'>SOURCE</span>
                                <span className='hidden @xl:block'>DURATION</span>
                            </div>
                            <ol ref={eventRows} className='relative max-h-[24.5rem] overflow-y-auto overscroll-contain'>
                                {ordered.map((event) => (
                                    <li
                                        key={event.id}
                                        ref={selectedId === event.id ? selectedRow : undefined}
                                        className='h-14 border-b border-border last:border-b-0'
                                    >
                                        <button
                                            type='button'
                                            className='grid h-full w-full grid-cols-[5.5rem_minmax(0,1fr)] gap-2 px-3 py-2 text-left hover:bg-accent focus-visible:relative focus-visible:z-10 aria-pressed:bg-primary/10 @xl:grid-cols-[5.5rem_minmax(0,1fr)_minmax(7rem,0.55fr)_5rem]'
                                            aria-pressed={selectedId === event.id}
                                            onClick={({ currentTarget }) => selectEvent(event, currentTarget)}
                                        >
                                            <time
                                                dateTime={new Date(event.start).toISOString()}
                                                title={fullTime.format(event.start)}
                                                className='font-mono text-muted-foreground'
                                            >
                                                {shortTime.format(event.start)}
                                            </time>
                                            <span className='grid min-w-0 content-start gap-1'>
                                                <span className='truncate font-medium'>{event.title}</span>
                                                <span className='truncate text-muted-foreground'>
                                                    {eventSeverityLabels[event.severity]}
                                                    <span className='@xl:hidden'>
                                                        {' · ' + event.source}
                                                        {event.resource &&
                                                            event.resource !== event.source &&
                                                            ' · ' + event.resource}
                                                        {' · ' + durationText(event)}
                                                    </span>
                                                </span>
                                            </span>
                                            <span className='hidden truncate text-muted-foreground @xl:block'>
                                                {event.source}
                                                {event.resource &&
                                                    event.resource !== event.source &&
                                                    ' · ' + event.resource}
                                            </span>
                                            <span className='hidden text-muted-foreground @xl:block'>
                                                {durationText(event)}
                                            </span>
                                        </button>
                                    </li>
                                ))}
                            </ol>
                        </>
                    ) : (
                        <div className='grid justify-items-start gap-1.5 p-4'>
                            <p className='font-semibold'>
                                {filtering ? 'No matching events' : 'No events observed in this range'}
                            </p>
                            <p className='text-muted-foreground'>
                                {filtering
                                    ? 'Try changing the filters or the time range.'
                                    : 'State changes outside observation periods are unknown.'}
                            </p>
                            {filtering && (
                                <button className={buttonClass} type='button' onClick={clearFilters}>
                                    Clear filters
                                </button>
                            )}
                        </div>
                    )}
                </div>
                {selected && (
                    <EventDetails
                        key={selected.id}
                        headingId={detailHeadingId}
                        event={selected}
                        close={closeDetails}
                        zoom={selected.status === 'ongoing' ? undefined : onZoomEvent}
                        workload={workload}
                        openWorkload={openWorkload}
                        node={{ id: host, name: hostLabel ?? host }}
                    />
                )}
            </div>
            <p className='pt-2 text-muted-foreground'>
                State changes are recorded while viewing this host. Unobserved intervals have unknown state.
            </p>
        </section>
    )
}
