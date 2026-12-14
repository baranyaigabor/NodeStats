'use client'
import { useEffect, useMemo, useState } from 'react'
import { CartesianGrid, Line, LineChart, ReferenceArea, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { LuGauge } from 'react-icons/lu'
import {
    MONITOR_REFRESH_LOCAL_DEFAULT_MS,
    type MonitorHistoryRange,
    type MonitorSeries,
} from '@fullstack-starter/shared'
import { desktopPlatform, useDesktopPreferences, useOverlayStatus } from '@/lib/native/desktop'
import { useSession } from '@/lib/use-session'
import { clock } from '../monitor/data'
import { activeIntervals, mergeMarkerPoints, throttleMarkers } from '../monitor/chart-markers'
import { isLiveRange, isMovingRange, timeRangeBounds } from '../monitor/timeRange'
import { appendLiveSamplePoint, type LiveSamplePoint } from '../monitor/Timeline'
import {
    formatFrameValue,
    frameCaptureHint,
    frameChartKeys,
    frameChartRows,
    frameTraces,
    type FrameRow,
} from './frame-chart-data'

const refreshFloorMs = 5000

type LiveSample = {
    at: string | null
    metrics: ReadonlyArray<{ key: string; value: number | null }>
}

const chartKeys = new Set(frameChartKeys)
const emptyLive: LiveSamplePoint[] = []

/**
 * Frame time percentiles with the 1 percent and 0.1 percent low frame rates of the local node.
 *
 * Until the Performance Monitor has measured frame intervals the card says why, for example that the HUD has to be
 * enabled. Thermal and power limit periods are shaded on the same time axis.
 *
 * @param props.active Whether the workspace is visible and should read data.
 * @param props.liveSample The newest local sample, used between history reads.
 * @param props.range The time range shared with the other charts.
 * @param props.refreshIntervalMs The local sampling interval.
 * @returns The chart card, an explanation while frame capture is off, or nothing when nothing can be done.
 */
export default function FrametimeChart({
    active,
    liveSample,
    range,
    refreshIntervalMs = MONITOR_REFRESH_LOCAL_DEFAULT_MS,
}: {
    active: boolean
    liveSample?: LiveSample | null
    range: MonitorHistoryRange
    refreshIntervalMs?: number
}) {
    const [series, setSeries] = useState<MonitorSeries | null>(null)
    const [live, setLive] = useState<LiveSamplePoint[]>([])
    const liveEnd = isLiveRange(range)
    const { data: session } = useSession()
    const preferences = useDesktopPreferences(session?.user.id)
    const overlay = useOverlayStatus()

    useEffect(() => {
        if (!active || !liveEnd || !liveSample?.at) return
        const sample = { at: liveSample.at, metrics: liveSample.metrics.filter(({ key }) => chartKeys.has(key)) }
        setLive((current) => appendLiveSamplePoint(current, sample))
    }, [active, liveEnd, liveSample])

    useEffect(() => {
        const platform = desktopPlatform()
        if (!active || !platform) return
        let cancelled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        const read = async () => {
            try {
                const { start, end } = timeRangeBounds(range)
                if (end > start) {
                    const result = await platform.localSeries(
                        start,
                        end,
                        [...frameChartKeys],
                        typeof range === 'string',
                    )
                    if (!cancelled) setSeries(result)
                }
            } catch {
                if (!cancelled) setSeries(null)
            }
            if (!cancelled && isMovingRange(range))
                timer = setTimeout(read, Math.max(refreshFloorMs, refreshIntervalMs))
        }
        void read()
        return () => {
            cancelled = true
            clearTimeout(timer)
        }
    }, [active, range, refreshIntervalMs])

    const bounds = timeRangeBounds(range)
    const baseStart = series?.from ? Date.parse(series.from) : bounds.start
    const baseEnd = series?.to ? Date.parse(series.to) : bounds.end
    const latestLive = liveEnd ? live.at(-1)?.t : undefined
    const end = latestLive != null ? Math.max(baseEnd, latestLive) : baseEnd
    const start = end > baseEnd ? end - (baseEnd - baseStart) : baseStart
    const gapMs = Math.max((series?.resolutionSeconds || 1) * 1000, refreshIntervalMs) * 1.8
    const livePoints = liveEnd ? live : emptyLive

    const rows = useMemo(
        () => frameChartRows(series?.series ?? {}, livePoints, start, gapMs),
        [series, livePoints, start, gapMs],
    )
    const bands = useMemo(
        () =>
            throttleMarkers.flatMap((source) =>
                activeIntervals(mergeMarkerPoints(series?.series[source.key], livePoints, source.key, start), source, {
                    gapMs,
                    end,
                    minSpanMs: gapMs / 1.8,
                }),
            ),
        [series, livePoints, start, end, gapMs],
    )

    if (rows.length === 0) {
        const hint = frameCaptureHint({
            platform: desktopPlatform()?.platform,
            overlay,
            metrics: preferences.overlay.metrics,
        })
        return hint ? (
            <section className='plot-panel chart-card' aria-label='Frame time history'>
                <div className='plot-heading flex-wrap'>
                    <div>
                        <div className='plot-kicker'>
                            <LuGauge aria-hidden='true' />
                            Frame time
                        </div>
                        <h2>Frame time and low frame rates</h2>
                        <p className='text-sm text-muted-foreground' role='status'>
                            {hint}
                        </p>
                    </div>
                </div>
            </section>
        ) : null
    }
    const latest = [...rows].reverse().find((row) => row['frame.time.avg'] != null || row['frame.fps.low1'] != null)
    const duration = end - start
    const usedTraces = frameTraces.filter(({ key }) => rows.some((row) => row[key] != null))
    const axes = new Set(usedTraces.map(({ axis }) => axis))

    return (
        <section className='plot-panel chart-card' aria-label='Frame time history'>
            <div className='plot-heading flex-wrap'>
                <div>
                    <div className='plot-kicker'>
                        <LuGauge aria-hidden='true' />
                        Frame time
                    </div>
                    <h2>Frame time and low frame rates</h2>
                    <strong className='trace-value'>
                        {formatFrameValue('time', latest?.['frame.time.avg'])}
                        {latest?.['frame.fps.low1'] != null &&
                            ` · ${formatFrameValue('fps', latest['frame.fps.low1'])} 1% low`}
                    </strong>
                </div>
            </div>
            <div className='chart-surface'>
                <ResponsiveContainer width='100%' height='100%' minWidth={0} minHeight={120}>
                    <LineChart data={rows} margin={{ top: 9, right: 34, bottom: 0, left: 0 }} accessibilityLayer>
                        <CartesianGrid vertical={false} stroke='#35363c' strokeDasharray='3 5' />
                        <XAxis
                            dataKey='t'
                            type='number'
                            scale='time'
                            domain={[start, end]}
                            allowDataOverflow
                            ticks={Array.from({ length: 6 }, (_, index) => start + ((end - start) * index) / 5)}
                            tickFormatter={(value) =>
                                new Date(value).toLocaleString(
                                    undefined,
                                    duration >= 86_400_000
                                        ? {
                                              month: 'short',
                                              day: 'numeric',
                                              hour: '2-digit',
                                              minute: '2-digit',
                                              hour12: false,
                                          }
                                        : { hour: '2-digit', minute: '2-digit', hour12: false },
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
                            yAxisId='time'
                            width={56}
                            domain={[0, 'auto']}
                            hide={!axes.has('time')}
                            tickFormatter={(value) => formatFrameValue('time', value)}
                            axisLine={false}
                            tickLine={false}
                            tickMargin={8}
                            stroke='#a4a5ac'
                            tickCount={5}
                        />
                        <YAxis
                            yAxisId='fps'
                            orientation='right'
                            width={56}
                            domain={[0, 'auto']}
                            hide={!axes.has('fps')}
                            tickFormatter={(value) => formatFrameValue('fps', value)}
                            axisLine={false}
                            tickLine={false}
                            tickMargin={8}
                            stroke='#a4a5ac'
                            tickCount={5}
                        />
                        <Tooltip
                            isAnimationActive={false}
                            cursor={{ stroke: '#94949e', strokeDasharray: '3 4' }}
                            content={({ active: hovering, payload }) => {
                                const row = payload?.[0]?.payload as FrameRow | undefined
                                if (!hovering || !row || usedTraces.every(({ key }) => row[key] == null)) return null
                                return (
                                    <div className='chart-tip'>
                                        <small>{clock(row.t, duration >= 86_400_000)}</small>
                                        {usedTraces
                                            .filter(({ key }) => row[key] != null)
                                            .map(({ key, label, axis, color }) => (
                                                <div key={key}>
                                                    <span>
                                                        <i style={{ background: color }} />
                                                        {label}
                                                    </span>
                                                    <b>{formatFrameValue(axis, row[key])}</b>
                                                </div>
                                            ))}
                                    </div>
                                )
                            }}
                        />
                        {bands.map((band) => (
                            <ReferenceArea
                                key={band.key + ':' + band.from}
                                yAxisId='time'
                                x1={band.from}
                                x2={band.to}
                                fill={band.color}
                                fillOpacity={0.16}
                                stroke={band.color}
                                strokeOpacity={0.4}
                                ifOverflow='hidden'
                            />
                        ))}
                        {usedTraces.map(({ key, axis, color }) => (
                            <Line
                                key={key}
                                yAxisId={axis}
                                dataKey={key}
                                type='linear'
                                stroke={color}
                                strokeWidth={2}
                                dot={false}
                                isAnimationActive={false}
                                connectNulls={false}
                            />
                        ))}
                    </LineChart>
                </ResponsiveContainer>
            </div>
            <footer className='plot-foot'>
                {usedTraces.map(({ key, label, color }) => (
                    <span key={key}>
                        <i className='trace-mark' style={{ background: color }} />
                        {label}
                    </span>
                ))}
                {throttleMarkers.map((source) => {
                    const count = bands.filter((band) => band.key === source.key).length
                    return count > 0 ? (
                        <span key={source.key}>
                            <i className='trace-mark' style={{ background: source.color }} />
                            {source.label} <b>{count}</b>
                        </span>
                    ) : null
                })}
                <span className='text-muted-foreground'>Measured from presented frames of the foreground app</span>
            </footer>
        </section>
    )
}
