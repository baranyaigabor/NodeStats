'use client'

import { useState } from 'react'
import { LuChevronRight, LuClock3 } from 'react-icons/lu'
import { Card, CardContent } from '@/components/ui/card'
import { Combobox } from '@/components/ui/combobox'
import PrometheusChart, { prometheusSeriesColors } from './PrometheusChart'
import snapshot from './prometheus-showcase-data.json'

const metrics = {
    latency: { label: 'p95 latency', unit: ' ms' },
    errors: { label: 'Error rate', unit: '%' },
    traffic: { label: 'Request rate', unit: ' req/s' },
    cpu: { label: 'CPU usage', unit: '%' },
}
const markers = [
    { at: snapshot.rollout, label: 'Rollout', color: 'var(--primary)' },
    { at: snapshot.rollback, label: 'Rollback', color: 'var(--online)' },
]
const times = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })
const metricOptions = [
    { value: 'latency', label: metrics.latency.label },
    { value: 'errors', label: metrics.errors.label },
    { value: 'traffic', label: metrics.traffic.label },
    { value: 'cpu', label: metrics.cpu.label },
] as const
const rangeOptions = [
    { value: 30, label: 'Last 30 minutes' },
    { value: 60, label: 'Last hour' },
    { value: 180, label: 'Last 3 hours' },
]
const hostOptions = [
    { value: 'all', label: 'All hosts' },
    ...snapshot.metrics.latency.series.map(({ name }) => ({ value: name, label: name })),
]
const hostColors = new Map(
    snapshot.metrics.latency.series.map(({ name }, index) => [name, prometheusSeriesColors[index]]),
)
const after = (minute: number) => snapshot.start + minute * snapshot.step
const minuteAt = (at: number) => Math.round((at - snapshot.start) / snapshot.step)
const lastMinute = minuteAt(snapshot.end)
const startRollout = minuteAt(snapshot.rollout)
const finishRollout = minuteAt(snapshot.rollback)

export default function PrometheusShowcase() {
    const [metric, setMetric] = useState<keyof typeof metrics>('latency')
    const [host, setHost] = useState('all')
    const [minutes, setMinutes] = useState(60)
    const [minute, setMinute] = useState(lastMinute)
    const first = lastMinute - minutes
    const focus = Math.max(first, minute)
    const { expression, series } = snapshot.metrics[metric]
    const selected = series.filter(({ name }) => host === 'all' || host === name)
    const latency = snapshot.metrics.latency.series.filter(({ name }) => host === 'all' || host === name)
    const stats = [
        ['p95 before rollout', Math.max(...latency.map(({ values }) => values[startRollout - 1]))],
        ['Peak p95', Math.max(...latency.flatMap(({ values }) => values.slice(startRollout, finishRollout)))],
        ['p95 after recovery', Math.max(...latency.map(({ values }) => values[lastMinute]))],
    ] as const
    const data = {
        bounds: { start: after(first), end: snapshot.end },
        series: selected.map(({ name }) => ({ key: name, label: name, color: hostColors.get(name) })),
        points: Array.from({ length: minutes + 1 }, (_, index) => ({
            at: after(first + index),
            ...Object.fromEntries(selected.map(({ name, values }) => [name, values[first + index]])),
        })),
    }
    const display = (value: number) =>
        value.toLocaleString('en-GB', { maximumFractionDigits: 2 }) + metrics[metric].unit

    return (
        <>
            <Card className='py-0'>
                <dl className='grid grid-cols-3 divide-x divide-border'>
                    {stats.map(([label, value], index) => (
                        <div className='grid gap-1 p-3 sm:p-4' key={label}>
                            <dt className='tile-head'>{label}</dt>
                            <dd
                                className={
                                    'font-mono text-sm tabular-nums sm:text-xl' + (index === 1 ? ' text-primary' : '')
                                }
                            >
                                {Math.round(value)} ms
                            </dd>
                        </div>
                    ))}
                </dl>
            </Card>
            <section aria-labelledby='prometheus-demo-chart' className='min-w-0'>
                <Card className='chart-card ring-0'>
                    <CardContent className='grid min-w-0 gap-4'>
                        <div className='grid grid-cols-[repeat(auto-fit,minmax(min(150px,100%),1fr))] gap-3 sm:max-w-xl'>
                            <Combobox label='Metric' value={metric} options={metricOptions} onChange={setMetric} />
                            <Combobox label='Host' value={host} options={hostOptions} onChange={setHost} />
                            <Combobox label='Range' value={minutes} options={rangeOptions} onChange={setMinutes} />
                        </div>
                        <div>
                            <div className='overview-title flex items-center'>
                                <h2 id='prometheus-demo-chart'>{metrics[metric].label}</h2>
                                <span>
                                    <LuClock3 aria-hidden='true' />
                                    UTC
                                </span>
                            </div>
                            <PrometheusChart
                                data={data}
                                unit={metrics[metric].unit}
                                timeZone='UTC'
                                markers={markers}
                                cursor={after(focus)}
                            />
                        </div>
                        <div className='grid gap-2'>
                            <label className='flex flex-wrap items-center gap-3 text-xs text-muted-foreground'>
                                <span>Inspect time</span>
                                <input
                                    type='range'
                                    min={first}
                                    max={lastMinute}
                                    value={focus}
                                    onChange={(event) => setMinute(Number(event.target.value))}
                                    className='min-w-16 grow accent-primary focus-visible:ring-2 focus-visible:ring-ring'
                                    aria-valuetext={times.format(after(focus)) + ' UTC'}
                                />
                                <span className='font-mono text-muted-foreground'>
                                    {times.format(after(focus))} UTC
                                </span>
                            </label>
                            <ul className='flex flex-wrap gap-3 font-mono text-xs'>
                                {selected.map(({ name, values }) => (
                                    <li key={name}>
                                        {name} <span className='text-muted-foreground'>{display(values[focus])}</span>
                                    </li>
                                ))}
                            </ul>
                        </div>
                        <div className='flex flex-wrap gap-2' aria-label='Incident timeline events'>
                            {markers.map(({ at, label }) => (
                                <button
                                    className='outline-btn'
                                    type='button'
                                    key={label}
                                    onClick={() => {
                                        if (minuteAt(at) < first) setMinutes(60)
                                        setMinute(minuteAt(at))
                                    }}
                                >
                                    {label}{' '}
                                    <time
                                        className='ml-1 font-mono text-xs text-muted-foreground'
                                        dateTime={new Date(at).toISOString()}
                                    >
                                        {times.format(at)}
                                    </time>
                                </button>
                            ))}
                        </div>
                        <details className='group border-t border-border pt-3'>
                            <summary className='outline-btn w-fit cursor-pointer list-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden'>
                                <LuChevronRight aria-hidden='true' className='group-open:rotate-90' />
                                Show PromQL
                            </summary>
                            <div className='command !mb-0'>
                                <code>{expression}</code>
                            </div>
                        </details>
                    </CardContent>
                </Card>
            </section>
            <p className='text-xs text-muted-foreground'>
                Generated checkout telemetry · Recorded from Prometheus 3.17.0
            </p>
        </>
    )
}
