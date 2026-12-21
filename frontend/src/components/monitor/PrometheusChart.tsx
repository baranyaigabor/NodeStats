'use client'

import { useMemo, useState } from 'react'
import {
    CartesianGrid,
    Legend,
    Line,
    LineChart,
    ReferenceLine,
    ResponsiveContainer,
    Tooltip,
    XAxis,
    YAxis,
} from 'recharts'
import ChartZoom from './ChartZoom'
import { buildAxis, extentOf } from './chart-axis'
import { colors } from './data'
import type { parsePrometheusRange } from './prometheus-query'

export const prometheusSeriesColors = [
    colors.cpu,
    colors.memory,
    colors.gpu,
    colors.network,
    colors.power,
    colors.storage,
    colors.system,
]
type RangeData = ReturnType<typeof parsePrometheusRange>
type ChartData = Pick<RangeData, 'points'> & {
    series: (RangeData['series'][number] & { color?: string })[]
    bounds: { start: number; end: number }
}
type Marker = { at: number; label: string; color: string }

type ChartProps = {
    data: ChartData
    unit?: string
    timeZone?: string
    markers?: Marker[]
    cursor?: number
}

export default function PrometheusChart(props: ChartProps) {
    const { start, end } = props.data.bounds
    return <ZoomablePrometheusChart key={start + '/' + end} {...props} />
}

function ZoomablePrometheusChart({ data, unit, timeZone, markers = [], cursor }: ChartProps) {
    const [ranges, setRanges] = useState<[number, number][]>([])
    const [start, end] = ranges.at(-1) ?? [data.bounds.start, data.bounds.end]
    const duration = end - start
    const axis = useMemo(
        () =>
            buildAxis(extentOf(data.points.flatMap((point) => data.series.map(({ key }) => point[key]))), { unit: '' }),
        [data.points, data.series],
    )
    const ticks = new Intl.DateTimeFormat('en-GB', {
        ...(duration >= 86_400_000 && { month: 'short', day: 'numeric' }),
        ...(duration < 5 * 86_400_000 && { hour: '2-digit', minute: '2-digit' }),
        ...(duration < 360_000 && { second: '2-digit' }),
        timeZone,
    })
    const tooltip = new Intl.DateTimeFormat('en-GB', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        timeZone,
    })
    const visibleMarkers = new Map<number, Marker>()
    for (const marker of markers) {
        if (marker.at < start || marker.at > end) continue
        const bucket = Math.min(7, Math.floor(((marker.at - start) / Math.max(1, duration)) * 8))
        const previous = visibleMarkers.get(bucket)
        visibleMarkers.set(
            bucket,
            previous
                ? { ...previous, label: 'Host events' }
                : { ...marker, label: marker.label.length > 23 ? 'Host event' : marker.label },
        )
    }
    const series = data.series.map((item, index) => ({
        ...item,
        color: item.color ?? prometheusSeriesColors[index % prometheusSeriesColors.length],
    }))
    return (
        <ResponsiveContainer width='100%' height={340} minWidth={0}>
            <LineChart
                data={data.points}
                onContextMenu={(_, event) => {
                    event.preventDefault()
                    setRanges((previous) => previous.slice(0, -1))
                }}
                accessibilityLayer
                margin={{ top: markers.length ? 24 : 8, right: 24, bottom: 4, left: 0 }}
            >
                <CartesianGrid stroke='#35363c' strokeDasharray='3 5' vertical={false} />
                <XAxis
                    dataKey='at'
                    type='number'
                    scale='time'
                    domain={[start, end]}
                    allowDataOverflow
                    ticks={Array.from({ length: 6 }, (_, index) => start + (duration * index) / 5)}
                    tickFormatter={(value: number) => ticks.format(value)}
                    stroke='#a4a5ac'
                    axisLine={false}
                    tickLine={false}
                    tickMargin={12}
                    minTickGap={38}
                    height={35}
                />
                <YAxis
                    width={axis.width}
                    domain={axis.domain}
                    ticks={axis.ticks}
                    interval={0}
                    tickFormatter={axis.format}
                    stroke='#a4a5ac'
                    axisLine={false}
                    tickLine={false}
                    tickMargin={8}
                />
                <Tooltip
                    isAnimationActive={false}
                    cursor={{ stroke: '#94949e', strokeDasharray: '3 4' }}
                    content={({ active, payload }) => {
                        const row = payload?.[0]?.payload as RangeData['points'][number] | undefined
                        if (!active || !row) return null
                        return (
                            <div className='chart-tip'>
                                <small>{tooltip.format(row.at)}</small>
                                {series
                                    .filter(({ key }) => row[key] != null)
                                    .map(({ key, label, color }) => (
                                        <div key={key}>
                                            <span className='min-w-0 break-all'>
                                                <i className='shrink-0' style={{ background: color }} />
                                                {label}
                                            </span>
                                            <b className='shrink-0'>
                                                {row[key]?.toLocaleString('en-GB', { maximumSignificantDigits: 6 })}
                                                {unit}
                                            </b>
                                        </div>
                                    ))}
                            </div>
                        )
                    }}
                />
                <Legend
                    verticalAlign='bottom'
                    wrapperStyle={{ overflowWrap: 'anywhere' }}
                    formatter={(label: string) => (
                        <span className='font-mono text-xs text-muted-foreground'>{label}</span>
                    )}
                />
                {[...visibleMarkers].map(([bucket, { at, label, color }]) => (
                    <ReferenceLine
                        key={bucket}
                        x={at}
                        label={{ value: label, position: 'top', fill: color, fontSize: 11 }}
                        stroke={color}
                        strokeDasharray='4 4'
                    />
                ))}
                {cursor !== undefined && <ReferenceLine x={cursor} stroke='#94949e' strokeDasharray='3 4' />}
                {series.map(({ key, label, color }) => (
                    <Line
                        key={key}
                        dataKey={key}
                        name={label}
                        stroke={color}
                        strokeWidth={2}
                        dot={data.points.length === 1}
                        isAnimationActive={false}
                    />
                ))}
                <ChartZoom
                    key={start + '/' + end}
                    start={start}
                    end={end}
                    onValueZoom={(range) => setRanges((previous) => [...previous, range])}
                />
            </LineChart>
        </ResponsiveContainer>
    )
}
