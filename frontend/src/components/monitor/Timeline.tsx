'use client'
import { timelineCsvTraces } from './export-data'
import ChartMetricsExport from './ChartMetricsExport'

import { useEffect, useMemo, useRef, useState } from 'react'
import { Area, AreaChart, CartesianGrid, ReferenceArea, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { LuChartNoAxesCombined, LuClock3 } from 'react-icons/lu'
import {
    describeHistoryResolution,
    MONITOR_REFRESH_DEFAULT_MS,
    MONITOR_REFRESH_LOCAL_DEFAULT_MS,
    type MonitorHistoryRange,
    type MonitorSeries,
} from '@fullstack-starter/shared'
import { clock, colors, fmt, groupNames, monitor, networkReadings, overview, primary, type Reading } from './data'
import { desktopPlatform } from '@/lib/native/desktop'
import TimeRangePicker from './TimeRangePicker'
import ChartZoom from './ChartZoom'
import { isMovingRange, timeRangeBounds, zoomOutTimeRange } from './timeRange'
import type { MetricEventGap } from './event-presentation'
import { activeIntervals, mergeMarkerPoints, type MarkerSource } from './chart-markers'
import { buildAxis, extentOf } from './chart-axis'
import { PING_KEY } from './paired-ping'
import { formatBackfillNotes } from './backlog-status'

export type Batch = MonitorSeries

type ChartPoint = {
    t: number
    value: number | null
    peak: number | null
    values: Record<string, number>
}

const emptyLivePoints: readonly LiveSamplePoint[] = []

export type LiveSamplePoint = {
    at: string
    t: number
    values: Record<string, number>
}

export function appendLiveSamplePoint(
    previous: readonly LiveSamplePoint[],
    sample: { at: string | null; metrics: ReadonlyArray<{ key: string; value: number | null }> } | null | undefined,
    maxPoints = 1500,
): LiveSamplePoint[] {
    if (!sample?.at) return previous as LiveSamplePoint[]
    const t = Date.parse(sample.at)
    if (!Number.isFinite(t)) return previous as LiveSamplePoint[]
    const last = previous.at(-1)
    if (last && t <= last.t) return previous as LiveSamplePoint[]
    const values: Record<string, number> = {}
    for (const reading of sample.metrics) {
        if (reading.value != null && Number.isFinite(reading.value)) values[reading.key] = reading.value
    }
    const next = [...previous, { at: sample.at, t, values }]
    return next.length > maxPoints ? next.slice(next.length - maxPoints) : next
}

function metricGaps(
    historyRows: readonly ChartPoint[],
    buffered: readonly LiveSamplePoint[],
    key: string,
    start: number,
    end: number,
    gapMs: number,
    liveEnd: boolean,
    canDetectOngoing: boolean,
) {
    const fetched = historyRows.map((point) => point.t).filter(Number.isFinite)
    const live = buffered.filter((point) => Number.isFinite(point.values[key])).map((point) => point.t)
    const times = [...new Set([...fetched, ...live])].sort((a, b) => a - b)
    const gaps: MetricEventGap[] = []
    for (let index = 1; index < times.length; index++) {
        const from = times[index - 1]
        const at = times[index]
        if (at < start || from > end || at - from <= gapMs) continue
        // A fixed query in the past and a disjoint live buffer cannot establish coverage between them.
        const withinFetched = from >= fetched[0] && at <= fetched[fetched.length - 1]
        const withinBuffer = from >= live[0] && at <= live[live.length - 1]
        if (withinFetched || withinBuffer || (liveEnd && from === fetched.at(-1) && at === live[0])) {
            gaps.push({ from, at })
        }
    }
    const latestReading = times.at(-1)
    if (canDetectOngoing && latestReading != null && end - latestReading > gapMs) {
        gaps.push({ from: latestReading, at: null })
    }
    return gaps
}

/** A card above a network chart: the name of the direction and the reading it plots. */
export interface NetworkCard {
    readonly name: string
    readonly reading?: Reading
}

const NETWORK_CARD_COLUMNS: Readonly<Record<number, string>> = {
    1: 'sm:grid-cols-1',
    2: 'sm:grid-cols-2',
    3: 'sm:grid-cols-3',
    4: 'sm:grid-cols-4',
}

export default function Timeline({
    active = true,
    nodeId,
    local,
    showPing = !local,
    networkCards,
    metric,
    metrics,
    refreshIntervalMs,
    liveSample,
    seriesReadings,
    onSeries,
    range,
    onRangeChange,
    onZoom,
    onZoomOut,
    renderEvents,
    onMetricChange,
    onShowProcessesAt,
    markers,
}: {
    active?: boolean
    nodeId: string
    local: boolean
    /** Whether the network cards include the ping. A local view shows it only when a paired node measures it. */
    showPing?: boolean
    /** Cards that replace the host network cards while a network metric is plotted, such as a workload's receive and send. */
    networkCards?: readonly NetworkCard[]
    metric: Reading
    metrics: Reading[]
    refreshIntervalMs?: number
    liveSample?: { at: string | null; metrics: Reading[] } | null
    seriesReadings?: readonly Reading[]
    onSeries: (batch: Batch | null) => void
    range: MonitorHistoryRange
    onRangeChange: (range: MonitorHistoryRange) => void
    onZoom: (range: { from: string; to: string }) => void
    onZoomOut?: () => void
    renderEvents?: (
        start: number,
        end: number,
        gaps: MetricEventGap[],
        historyStatus?: 'loading' | 'unavailable',
    ) => React.ReactNode
    onMetricChange: (key: string) => void
    onShowProcessesAt?: (timestampMs: number) => void
    markers?: readonly MarkerSource[]
}) {
    const [batch, setBatch] = useState<Batch | null>(null)
    const [error, setError] = useState('')
    const [liveBuffer, setLiveBuffer] = useState<{ scope: string; points: LiveSamplePoint[] }>({
        scope: '',
        points: [],
    })
    const [focusedTimeMs, setFocusedTimeMs] = useState<number | null>(null)
    const network = metric.group === 'network' ? (networkCards ?? networkReadings(metrics, showPing)) : null
    const related = seriesReadings
        ? seriesReadings.filter(({ key }) => key !== metric.key)
        : overview
              .map((g) => primary(g, metrics))
              .filter((m): m is Reading => !!m && m.value != null && m.key !== metric.key)
    const keys = [
        ...new Set([
            metric.key,
            ...related.map((m) => m.key),
            ...(markers?.map(({ key }) => key) ?? []),
            ...(network?.flatMap(({ reading }) =>
                reading && !(local && reading.key === PING_KEY) ? [reading.key] : [],
            ) ?? []),
        ]),
    ]
        .sort()
        .join(',')
    const moving = isMovingRange(range)
    const liveEnd = typeof range === 'string' || range.to === 'now'
    const rangeKey = typeof range === 'string' ? range : `${range.from}/${range.to}`
    const sampleScope = `${nodeId}:${Number(local)}:${keys}`
    const effectiveMs = refreshIntervalMs ?? (local ? MONITOR_REFRESH_LOCAL_DEFAULT_MS : MONITOR_REFRESH_DEFAULT_MS)
    const hasLiveSample = liveSample !== undefined
    const seriesScope = `${sampleScope}:${rangeKey}`
    const previousSeriesScope = useRef('')
    const liveKeys = useMemo(() => new Set(keys.split(',')), [keys])

    useEffect(() => {
        if (!active || !liveSample?.at) return
        const sample = { at: liveSample.at, metrics: liveSample.metrics.filter((reading) => liveKeys.has(reading.key)) }
        setLiveBuffer((current) => {
            const base = current.scope === sampleScope ? current.points : []
            const next = appendLiveSamplePoint(base, sample)
            return current.scope === sampleScope && next === base ? current : { scope: sampleScope, points: next }
        })
    }, [active, liveSample, liveKeys, sampleScope])

    useEffect(() => {
        if (!active) return
        const controller = new AbortController()
        let timeout: ReturnType<typeof setTimeout>
        const scopeChanged = previousSeriesScope.current !== seriesScope
        previousSeriesScope.current = seriesScope
        if (scopeChanged) {
            setBatch(null)
            onSeries(null)
        }
        setError('')
        async function read() {
            try {
                const { start, end } = timeRangeBounds(range)
                if (end <= start) throw new Error('The selected time window is empty.')
                const query = new URLSearchParams(
                    typeof range === 'string'
                        ? { range, keys }
                        : { from: new Date(start).toISOString(), to: new Date(end).toISOString(), keys },
                )
                const result = local
                    ? await desktopPlatform()!.localSeries(start, end, keys.split(','), typeof range === 'string')
                    : await monitor<Batch>(
                          '/nodes/' + nodeId + '/history/batch?' + query,
                          'GET',
                          undefined,
                          controller.signal,
                      )
                if (!controller.signal.aborted) {
                    setBatch(result)
                    onSeries(result)
                    setError('')
                }
                if (moving && !controller.signal.aborted) {
                    const minLiveDelay = hasLiveSample ? (local ? 5000 : 1000) : 250
                    const liveDelay =
                        end - start <= 900_000
                            ? Math.min(60_000, Math.max(minLiveDelay, effectiveMs))
                            : Math.max(15_000, effectiveMs)
                    timeout = setTimeout(read, liveDelay)
                }
            } catch (e) {
                if (!controller.signal.aborted) {
                    setError(
                        local
                            ? 'Could not read local history.'
                            : e instanceof Error
                              ? e.message
                              : 'Could not load history.',
                    )
                    timeout = setTimeout(read, Math.max(5_000, Math.min(60_000, effectiveMs)))
                }
            }
        }
        void read()
        return () => {
            controller.abort()
            clearTimeout(timeout)
        }
    }, [active, nodeId, local, keys, range, moving, onSeries, effectiveMs, seriesScope, hasLiveSample])

    const buffered = liveBuffer.scope === sampleScope ? liveBuffer.points : emptyLivePoints
    const activeLivePoints = liveEnd ? buffered : emptyLivePoints
    const latestLiveT = activeLivePoints.at(-1)?.t
    const bounds = timeRangeBounds(range)
    const baseEnd = batch?.to ? Date.parse(batch.to) : bounds.end
    const baseStart = batch?.from ? Date.parse(batch.from) : bounds.start
    const baseDuration = Math.max(1, baseEnd - baseStart)
    const end = liveEnd && latestLiveT != null ? Math.max(baseEnd, latestLiveT) : baseEnd
    const start = moving && liveEnd && end > baseEnd ? end - baseDuration : baseStart
    const duration = end - start

    const metricKey = metric.key
    const history = useMemo(() => {
        const points = batch?.series[metricKey] ?? []
        const valuesByTime = new Map<string, Record<string, number>>()
        for (const [key, series] of Object.entries(batch?.series ?? {})) {
            for (const point of series) {
                let values = valuesByTime.get(point.at)
                if (!values) {
                    values = {}
                    valuesByTime.set(point.at, values)
                }
                values[key] = point.value
            }
        }

        let max: number | null = null
        const rows: ChartPoint[] = []
        for (const point of points) {
            max = max === null ? point.max : Math.max(max, point.max)
            rows.push({
                t: Date.parse(point.at),
                value: point.value,
                peak: point.max,
                values: valuesByTime.get(point.at) ?? {},
            })
        }
        return { rows, max, lastValue: points.at(-1)?.value, lastTime: rows.at(-1)?.t ?? -Infinity }
    }, [batch, metricKey])

    const gapMs = Math.max((batch?.resolutionSeconds || 1) * 1000, effectiveMs) * 1.8
    const { data, max, latestValue } = useMemo(() => {
        const data: ChartPoint[] = []
        let max = history.max
        let latestValue: number | undefined
        function append(point: ChartPoint) {
            const last = data.at(-1)
            if (last && point.t - last.t > gapMs)
                data.push({ t: (last.t + point.t) / 2, value: null, peak: null, values: {} })
            data.push(point)
        }

        for (const point of history.rows) {
            if (point.t < start) continue
            append(point)
        }
        for (const point of activeLivePoints) {
            if (!(point.t > history.lastTime && point.t >= start)) continue
            const value = point.values[metricKey]
            if (value == null) continue
            append({ t: point.t, value, peak: value, values: point.values })
            max = max === null ? value : Math.max(max, value)
            latestValue = value
        }
        return { data, max, latestValue }
    }, [activeLivePoints, gapMs, history, metricKey, start])

    const axis = useMemo(
        () =>
            buildAxis(
                extentOf(data.flatMap(({ value, peak }) => [value, peak])),
                metric.unit === '%' ? { unit: '%', range: [0, 100] } : { unit: metric.unit },
            ),
        [data, metric.unit],
    )

    const markerBands = useMemo(
        () =>
            (markers ?? []).flatMap((source) =>
                activeIntervals(
                    mergeMarkerPoints(batch?.series[source.key], activeLivePoints, source.key, start),
                    source,
                    {
                        gapMs,
                        end,
                        minSpanMs: gapMs / 1.8,
                    },
                ),
            ),
        [markers, batch, activeLivePoints, start, end, gapMs],
    )
    const color = colors[metric.group]
    const isHostCpuOrMemory = metric.group === 'cpu' || metric.group === 'memory'
    const networkLabel = network?.find(({ reading }) => reading?.key === metric.key)?.name
    const resolutionLabel = batch ? describeHistoryResolution(batch.resolutionSeconds, batch.tier) : 'History'
    const backfillNotes = useMemo(() => formatBackfillNotes(batch?.backfilled), [batch?.backfilled])

    return (
        <section className='plot-panel chart-card' aria-label='Metric history'>
            <div className='plot-heading flex-wrap'>
                <div>
                    <div className='plot-kicker'>
                        <span className='trace-mark' style={{ background: color }} />
                        {groupNames[metric.group]}
                    </div>
                    <h2>{networkLabel || metric.label}</h2>
                    <strong className='trace-value'>
                        {fmt(liveEnd ? (latestValue ?? metric.value) : history.lastValue, metric.unit)}
                    </strong>
                </div>
                <div className='flex max-w-full flex-wrap items-center gap-2'>
                    <TimeRangePicker value={range} onChange={onRangeChange} onZoomOut={onZoomOut} />
                    <ChartMetricsExport
                        range={range}
                        disabled={!data.length}
                        readTraces={() =>
                            timelineCsvTraces(
                                nodeId,
                                metric,
                                related,
                                data,
                                Boolean(batch && batch.resolutionSeconds > 2),
                            )
                        }
                    />
                </div>
            </div>
            {network && (
                <div
                    className={`grid grid-cols-2 gap-2 px-4 pb-2 sm:px-5 ${NETWORK_CARD_COLUMNS[Math.min(network.length, 4)] ?? 'sm:grid-cols-4'}`}
                    aria-label='Network metrics'
                    role='group'
                >
                    {network.map(({ name, reading }) => {
                        const previous = reading && batch?.series[reading.key]?.at(-1)?.value
                        const value = liveEnd ? reading?.value : previous
                        const chartable = !(local && reading?.key === PING_KEY)
                        return (
                            <button
                                key={name}
                                type='button'
                                disabled={!reading}
                                aria-pressed={reading?.key === metric.key}
                                title={
                                    chartable
                                        ? (reading?.reason ??
                                          reading?.scope ??
                                          'This collector does not report this metric')
                                        : 'Measured by the collector paired with your account. Its history is on that node.'
                                }
                                className='grid min-w-0 gap-1 rounded-md border border-border bg-background px-2 py-1.5 text-left hover:bg-accent aria-pressed:border-primary disabled:opacity-70'
                                onClick={() => reading && chartable && onMetricChange(reading.key)}
                            >
                                <span className='text-xs text-muted-foreground'>{name}</span>
                                <span className='break-words font-mono text-xs text-foreground'>
                                    {fmt(value, reading?.unit)}
                                </span>
                            </button>
                        )
                    })}
                </div>
            )}
            {data.length > 0 ? (
                <div
                    className='chart-surface'
                    onContextMenu={(event) => {
                        event.preventDefault()
                        if (onZoomOut) onZoomOut()
                        else {
                            const widerRange = zoomOutTimeRange(range)
                            if (widerRange) onRangeChange(widerRange)
                        }
                    }}
                >
                    <ResponsiveContainer width='100%' height='100%' minWidth={0} minHeight={120}>
                        <AreaChart
                            data={data}
                            margin={{ top: 9, right: 34, bottom: 0, left: 0 }}
                            accessibilityLayer
                            onMouseMove={(state) => {
                                const label = state?.activeLabel
                                const parsed = typeof label === 'number' ? label : Number(label)
                                if (Number.isFinite(parsed)) setFocusedTimeMs(parsed)
                            }}
                            onClick={(state) => {
                                const label = state?.activeLabel
                                const parsed = typeof label === 'number' ? label : Number(label)
                                if (Number.isFinite(parsed)) setFocusedTimeMs(parsed)
                            }}
                        >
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
                                allowDataOverflow
                                ticks={Array.from({ length: 6 }, (_, i) => start + ((end - start) * i) / 5)}
                                tickFormatter={(v) =>
                                    new Date(v).toLocaleString(
                                        undefined,
                                        duration >= 5 * 86_400_000
                                            ? { month: 'short', day: 'numeric' }
                                            : {
                                                  ...(duration >= 86_400_000
                                                      ? ({ month: 'short', day: 'numeric' } as const)
                                                      : {}),
                                                  hour: '2-digit',
                                                  minute: '2-digit',
                                                  ...(duration < 360_000 ? ({ second: '2-digit' } as const) : {}),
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
                                width={axis.width}
                                domain={axis.domain}
                                ticks={axis.ticks}
                                interval={0}
                                tickFormatter={axis.format}
                                axisLine={false}
                                tickLine={false}
                                tickMargin={8}
                                stroke='#a4a5ac'
                            />
                            <Tooltip
                                isAnimationActive={false}
                                cursor={{ stroke: '#94949e', strokeDasharray: '3 4' }}
                                content={({ active, payload }) => {
                                    const row = payload?.[0]?.payload as (typeof data)[number] | undefined
                                    if (!active || !row || row.value == null) return null
                                    return (
                                        <div className='chart-tip'>
                                            <small>{clock(row.t, duration >= 86_400_000)}</small>
                                            {[metric, ...related]
                                                .filter((m) => row.values[m.key] != null)
                                                .map((m) => (
                                                    <div key={m.key}>
                                                        <span>
                                                            <i style={{ background: colors[m.group] }} />
                                                            {m.key === metric.key
                                                                ? (networkLabel ?? metric.label)
                                                                : m.group === 'network'
                                                                  ? m.label
                                                                  : groupNames[m.group]}
                                                        </span>
                                                        <b>{fmt(row.values[m.key], m.unit)}</b>
                                                    </div>
                                                ))}
                                        </div>
                                    )
                                }}
                            />
                            {markerBands.map((band) => (
                                <ReferenceArea
                                    key={band.key + ':' + band.from}
                                    x1={band.from}
                                    x2={band.to}
                                    fill={band.color}
                                    fillOpacity={0.16}
                                    stroke={band.color}
                                    strokeOpacity={0.4}
                                    ifOverflow='hidden'
                                />
                            ))}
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
                                dot={data.length === 1 ? { r: 3, fill: color } : false}
                                activeDot={{ r: 4, stroke: color, fill: '#17181c' }}
                            />
                            <ChartZoom
                                key={typeof range === 'string' ? range : range.from + '/' + range.to}
                                start={start}
                                end={end}
                                onZoom={onZoom}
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
            {backfillNotes.length > 0 && (
                <div
                    className='flex flex-wrap gap-x-3 gap-y-1 px-4 py-1.5 text-xs text-muted-foreground sm:px-5'
                    role='status'
                    data-backfill-note='true'
                >
                    {backfillNotes.map((note) => (
                        <span key={note.key}>{note.text}</span>
                    ))}
                </div>
            )}
            {renderEvents?.(
                start,
                end,
                metricGaps(
                    history.rows,
                    buffered,
                    metricKey,
                    start,
                    end,
                    gapMs,
                    liveEnd,
                    liveEnd && Boolean(batch) && !error,
                ),
                error ? 'unavailable' : batch ? undefined : 'loading',
            )}
            <footer className='plot-foot'>
                <span>
                    <i className='trace-mark' style={{ background: color }} />
                    {batch && batch.resolutionSeconds > 2 ? 'Bucket average' : 'Sampled value'}
                </span>
                <span>
                    Peak <b>{fmt(max, metric.unit)}</b>
                </span>
                {(markers ?? []).map((source) => {
                    const count = markerBands.filter((band) => band.key === source.key).length
                    return count > 0 ? (
                        <span key={source.key}>
                            <i className='trace-mark' style={{ background: source.color }} />
                            {source.label} <b>{count}</b>
                        </span>
                    ) : null
                })}
                {data.length > 0 && (
                    <span className='text-muted-foreground'>
                        Click twice or drag to zoom in · Right-click to zoom out
                    </span>
                )}
                {isHostCpuOrMemory && onShowProcessesAt && data.length > 0 && (
                    <button
                        type='button'
                        className='inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground hover:bg-accent'
                        onClick={() => {
                            const fallback = data.at(-1)?.t ?? end
                            const chosen = focusedTimeMs ?? fallback
                            onShowProcessesAt(Math.floor(chosen / 60_000) * 60_000)
                        }}
                    >
                        <LuClock3 className='size-3 text-primary' aria-hidden='true' />
                        <span>Show processes at this time</span>
                    </button>
                )}
                <span className='bucket'>
                    <LuClock3 />
                    {resolutionLabel}
                </span>
            </footer>
            {data.length > 0 && error && <p className='inline-error'>{error}</p>}
        </section>
    )
}
