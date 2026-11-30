'use client'

import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { MonitorWorkload } from '@fullstack-starter/shared'
import type { HostEvent, HostEventHistory } from './host-events'
import { canManageWorkload } from './workload-hierarchy'

export default function HostEvents({
    history,
    host,
    start,
    end,
    gaps,
    metricLabel,
    workloads,
    openWorkload,
}: {
    history: HostEventHistory
    host: string
    start: number
    end: number
    gaps: { from: number; at: number }[]
    metricLabel?: string
    workloads: MonitorWorkload[]
    openWorkload: (item: MonitorWorkload) => void
}) {
    const prefix = useId()
    const [expanded, setExpanded] = useState(false)
    const [selected, setSelected] = useState('')
    const strip = useRef<HTMLDivElement>(null)
    const [stripWidth, setStripWidth] = useState(0)
    useEffect(() => {
        if (!strip.current) return
        const observer = new ResizeObserver(([entry]) => setStripWidth(entry.contentRect.width))
        observer.observe(strip.current)
        return () => observer.disconnect()
    }, [])
    const saved = useSyncExternalStore(
        history.subscribe,
        () => history.read(host),
        () => history.read(host),
    )
    const intersects = (from: number, at: number) => from <= end && at >= start
    const events = saved.filter((event) =>
        intersects(event.kind === 'gap' ? (event.from ?? event.at) : event.at, event.at),
    )
    const historyGaps: HostEvent[] = gaps
        .filter(
            (gap) =>
                intersects(gap.from, gap.at) && !events.some((event) => event.kind === 'gap' && event.at === gap.at),
        )
        .map((gap) => ({
            ...gap,
            id: 'metric-gap:' + gap.at,
            kind: 'gap',
            message: (metricLabel ?? 'Metric') + ' readings unavailable during this interval.',
        }))
    const ordered = [...events, ...historyGaps].sort((a, b) => a.at - b.at)
    const markers: { at: number; events: HostEvent[] }[] = []
    for (const event of ordered) {
        const at = Math.min(end, event.at)
        const previous = markers.at(-1)
        const spacing = previous ? ((at - previous.at) / Math.max(1, end - start)) * stripWidth : Infinity
        if (previous && spacing < 20) previous.events.push(event)
        else markers.push({ at, events: [event] })
    }
    const stamp = (at: number) => new Date(at).toLocaleString()
    function inspect(id: string) {
        setSelected(id)
        setExpanded(true)
        requestAnimationFrame(() => document.getElementById(prefix + id)?.focus())
    }
    return (
        <section aria-label='Host events' className='border-t border-border px-4 py-2 text-xs'>
            <div
                aria-label='Event markers on the chart time axis'
                role='group'
                ref={strip}
                className={
                    'host-event-strip relative ' + (ordered.length && end > start ? 'h-6 border-b border-border' : '')
                }
            >
                {end > start &&
                    markers.map(({ at, events: group }) => {
                        const event = group[0]
                        const label =
                            (event.from != null ? stamp(event.from) + ' – ' : '') +
                            stamp(event.at) +
                            ' · ' +
                            (group.length > 1 ? group.length + ' nearby events' : event.message)
                        return (
                            <button
                                key={event.id}
                                type='button'
                                title={label}
                                aria-label={label}
                                style={{ left: ((at - start) / Math.max(1, end - start)) * 100 + '%' }}
                                className='absolute top-0 h-6 w-[16px] -translate-x-1/2 text-primary focus:z-10'
                                onClick={() => inspect(event.id)}
                            >
                                ◆
                            </button>
                        )
                    })}
            </div>
            <button
                type='button'
                aria-expanded={expanded}
                aria-controls={prefix + 'list'}
                className='py-2 font-semibold hover:underline'
                onClick={() => setExpanded(!expanded)}
            >
                Host events ({ordered.length}) {expanded ? '▴' : '▾'}
            </button>
            <div id={prefix + 'list'} hidden={!expanded}>
                {ordered.length ? (
                    <ol className='max-h-56 space-y-2 overflow-auto'>
                        {ordered.map((event) => {
                            const item = event.workloadId
                                ? workloads.find((item) => item.id === event.workloadId)
                                : undefined
                            return (
                                <li
                                    key={event.id}
                                    id={prefix + event.id}
                                    tabIndex={-1}
                                    className={selected === event.id ? 'rounded bg-accent p-1' : 'p-1'}
                                >
                                    <time dateTime={new Date(event.at).toISOString()} className='text-muted-foreground'>
                                        {event.from != null && stamp(event.from) + ' – '}
                                        {stamp(event.at)}
                                    </time>{' '}
                                    {event.message}{' '}
                                    {item && (
                                        <button className='underline' onClick={() => openWorkload(item)}>
                                            Open {item.name} {canManageWorkload(item) ? 'details and logs' : 'details'}
                                        </button>
                                    )}
                                </li>
                            )
                        })}
                    </ol>
                ) : (
                    <p className='text-muted-foreground'>No events observed in this range.</p>
                )}
                <p className='pt-2 text-muted-foreground'>
                    State changes are recorded while viewing this host. Unobserved intervals have unknown state.
                </p>
            </div>
        </section>
    )
}
