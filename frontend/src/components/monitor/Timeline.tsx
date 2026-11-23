'use client'
import { useEffect, useState } from 'react'
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { LuChartNoAxesCombined, LuClock3 } from 'react-icons/lu'
import {
    clock,
    colors,
    fmt,
    groupNames,
    monitor,
    overview,
    primary,
    ranges,
    type Point,
    type Range,
    type Reading,
} from './data'
import { RangeMenu } from './Sidebar'

export type Batch = { resolutionSeconds: number; series: Record<string, Point[]> }
const labels: Record<Range, string> = {
    '15m': '15 minutes',
    '1h': '1 hour',
    '24h': '24 hours',
    '7d': '7 days',
    '30d': '30 days',
}
const seconds: Record<Range, number> = { '15m': 900, '1h': 3600, '24h': 86400, '7d': 604800, '30d': 2592000 }
export default function Timeline({
    nodeId,
    metric,
    metrics,
    onSeries,
}: {
    nodeId: string
    metric: Reading
    metrics: Reading[]
    onSeries: (batch: Batch | null) => void
}) {
    const [range, setRange] = useState<Range>('15m'),
        [batch, setBatch] = useState<Batch | null>(null),
        [error, setError] = useState('')
    const related = overview
        .map((g) => primary(g, metrics))
        .filter((m): m is Reading => !!m && m.value != null && m.key !== metric.key)
    const keys = [metric.key, ...related.map((m) => m.key)].join(',')
    useEffect(() => {
        const controller = new AbortController()
        let timeout: ReturnType<typeof setTimeout>
        setBatch(null)
        onSeries(null)
        setError('')
        async function read() {
            try {
                const result = await monitor<Batch>(
                    '/nodes/' + nodeId + '/history/batch?' + new URLSearchParams({ range, keys }),
                    'GET',
                    undefined,
                    controller.signal,
                )
                if (!controller.signal.aborted) {
                    setBatch(result)
                    onSeries(result)
                    setError('')
                }
            } catch (e) {
                if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load history.')
            } finally {
                if (!controller.signal.aborted) timeout = setTimeout(read, range === '15m' ? 2500 : 15000)
            }
        }
        void read()
        return () => {
            controller.abort()
            clearTimeout(timeout)
        }
    }, [nodeId, keys, range, onSeries])
    const points = batch?.series[metric.key] || []
    const seriesMap = new Map<string, Record<string, number>>()
    for (const [key, series] of Object.entries(batch?.series || {})) {
        for (const p of series) {
            let row = seriesMap.get(p.at)
            if (!row) {
                row = {}
                seriesMap.set(p.at, row)
            }
            row[key] = p.value
        }
    }
    const data: { t: number; value: number | null; peak: number | null; values: Record<string, number> }[] = []
    for (const p of points) {
        const t = Date.parse(p.at),
            last = data.at(-1)
        if (last && t - last.t > 1.6 * (batch?.resolutionSeconds || 2) * 1000)
            data.push({ t: (last.t + t) / 2, value: null, peak: null, values: {} })
        data.push({ t, value: p.value, peak: p.max, values: seriesMap.get(p.at) || {} })
    }
    const end = Date.now()
    // Fill the chart with recorded history as a freshly paired node starts reporting.
    const lowerBound = end - seconds[range] * 1000
    const start = data.length ? Math.max(lowerBound, Math.min(data[0].t, end - 30_000)) : lowerBound
    const max = points.length ? Math.max(...points.map((p) => p.max)) : null
    const color = colors[metric.group]
    return (
        <section className='plot-panel' aria-label='Metric history'>
            <div className='plot-heading'>
                <div>
                    <div className='plot-kicker'>
                        <span className='trace-mark' style={{ background: color }} />
                        {groupNames[metric.group]}
                    </div>
                    <h2>{metric.label}</h2>
                    <strong className='trace-value'>{fmt(metric.value, metric.unit)}</strong>
                </div>
                <RangeMenu value={range} items={ranges} labels={labels} onChange={setRange} />
            </div>
            {data.length > 0 ? (
                <div className='chart-surface'>
                    <ResponsiveContainer width='100%' height='100%' minWidth={0} minHeight={120}>
                        <AreaChart data={data} margin={{ top: 9, right: 10, bottom: 0, left: 0 }} accessibilityLayer>
                            <defs>
                                <linearGradient id='chart-fill' x1='0' y1='0' x2='0' y2='1'>
                                    <stop offset='0%' stopColor={color} stopOpacity='.25' />
                                    <stop offset='100%' stopColor={color} stopOpacity='.015' />
                                </linearGradient>
                            </defs>
                            <CartesianGrid vertical={false} stroke='#35363c' strokeDasharray='3 5' />
                            <XAxis
                                dataKey='t'
                                type='number'
                                scale='time'
                                domain={[start, end]}
                                ticks={Array.from({ length: 6 }, (_, i) => start + ((end - start) * i) / 5)}
                                tickFormatter={(v) =>
                                    new Date(v).toLocaleString(
                                        undefined,
                                        end - start >= 5 * 86_400_000
                                            ? { month: 'short', day: 'numeric' }
                                            : {
                                                  hour: '2-digit',
                                                  minute: '2-digit',
                                                  ...(end - start < 360_000 ? ({ second: '2-digit' } as const) : {}),
                                                  hour12: false,
                                              },
                                    )
                                }
                                tickLine={false}
                                axisLine={false}
                                tickMargin={12}
                                minTickGap={38}
                                stroke='#a4a5ac'
                                height={35}
                            />
                            <YAxis
                                width={56}
                                domain={metric.unit === '%' ? [0, 100] : ['auto', 'auto']}
                                tickFormatter={(v) => fmt(v, metric.unit)}
                                axisLine={false}
                                tickLine={false}
                                tickMargin={8}
                                stroke='#a4a5ac'
                                tickCount={5}
                            />
                            <Tooltip
                                isAnimationActive={false}
                                cursor={{ stroke: '#94949e', strokeDasharray: '3 4' }}
                                content={({ active, payload }) => {
                                    const row = payload?.[0]?.payload as (typeof data)[number] | undefined
                                    if (!active || !row || row.value == null) return null
                                    return (
                                        <div className='chart-tip'>
                                            <small>{clock(row.t, seconds[range] > 86400)}</small>
                                            {[metric, ...related]
                                                .filter((m) => row.values[m.key] != null)
                                                .map((m) => (
                                                    <div key={m.key}>
                                                        <span>
                                                            <i style={{ background: colors[m.group] }} />
                                                            {m.key === metric.key ? metric.label : groupNames[m.group]}
                                                        </span>
                                                        <b>{fmt(row.values[m.key], m.unit)}</b>
                                                    </div>
                                                ))}
                                        </div>
                                    )
                                }}
                            />
                            {batch && batch.resolutionSeconds > 2 && (
                                <Area
                                    dataKey='peak'
                                    type='linear'
                                    fill='none'
                                    stroke={color}
                                    strokeOpacity='.5'
                                    strokeDasharray='3 3'
                                    strokeWidth={1}
                                    isAnimationActive={false}
                                />
                            )}
                            <Area
                                dataKey='value'
                                type='linear'
                                stroke={color}
                                strokeWidth={2}
                                fill='url(#chart-fill)'
                                isAnimationActive={false}
                                dot={points.length === 1 ? { r: 3, fill: color } : false}
                                activeDot={{ r: 4, stroke: color, fill: '#17181c' }}
                            />
                        </AreaChart>
                    </ResponsiveContainer>
                </div>
            ) : (
                <div className='plot-empty' role='status'>
                    <LuChartNoAxesCombined />
                    <p>
                        {error ||
                            (!batch ? 'Loading history…' : metric.reason || 'Waiting for readings in this time range.')}
                    </p>
                </div>
            )}
            <footer className='plot-foot'>
                <span>
                    <i className='trace-mark' style={{ background: color }} />
                    {batch && batch.resolutionSeconds > 2 ? 'Bucket average' : 'Sampled value'}
                </span>
                <span>
                    Peak <b>{fmt(max, metric.unit)}</b>
                </span>
                <span className='bucket'>
                    <LuClock3 />
                    {batch ? batch.resolutionSeconds + 's resolution' : 'History'}
                </span>
            </footer>
            {data.length > 0 && error && <p className='inline-error'>{error}</p>}
        </section>
    )
}
