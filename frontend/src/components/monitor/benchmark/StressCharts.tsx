'use client'

import { useMemo } from 'react'
import { CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { BenchmarkLive, BenchmarkStressReport } from '@fullstack-starter/shared'
import { buildAxis, extentOf } from '../chart-axis'
import { colors } from '../data'
import { liveChart, type LiveChart } from './live-record'
import type { LiveRow } from './load-live'
import { secondLabel, StressSeriesChart } from './StressSeriesChart'
import { chartMarkers, formatCelsius, formatRpm, hasFanSeries, seriesToChartRows } from './stress-report-model'

const GRID = '#35363c'
const AXIS = '#a4a5ac'
const FAN_COLOR = '#57d9d4'

/**
 * The chart of a finished stress run, with its throttle points and the start of the cool-down marked.
 * @param report The stress part of a report.
 */
export function StressReportChart({ report }: { report: BenchmarkStressReport }) {
    const chart = useMemo<LiveChart>(
        () => ({
            rows: seriesToChartRows(report.series, report.figures),
            markers: chartMarkers(report),
            workloads: report.figures.workloads,
            temperatureGroups: report.series.temperatureCelsius
                .filter((entry) => entry.values.some((value) => value !== null))
                .map((entry) => entry.group),
            fan: hasFanSeries(report.series),
            firstSecond: 0,
        }),
        [report],
    )
    return (
        <StressSeriesChart
            {...chart}
            thermalSource={report.figures.thermalStateReached?.source}
            testId='stress-chart'
        />
    )
}

/**
 * The chart of a stress test that is measuring: the last seconds of the throughput as a share of the burst, the
 * burst and throttle references, the throttle point once it is known, and the temperature and fan on their own axes.
 * @param live The live record of the agent.
 */
export function LiveThroughputChart({ live }: { live: BenchmarkLive }) {
    const chart = useMemo(() => liveChart(live), [live])
    return <StressSeriesChart {...chart} thermalSource={undefined} testId='live-throughput-chart' />
}

/**
 * The chart of a running load run that has no live record: the hottest temperature and the fastest fan from the metric
 * history of the host, for an agent that does not publish the series and for the first seconds of a run.
 * @param rows The live readings in seconds since the run started.
 */
export function LiveReadingsChart({ rows }: { rows: readonly LiveRow[] }) {
    const temperatureAxis = useMemo(
        () => buildAxis(extentOf(rows.map((row) => row.temperature)), { unit: '°C' }),
        [rows],
    )
    const fanAxis = useMemo(
        () => buildAxis(extentOf(rows.map((row) => row.fanRpm)), { unit: 'rpm', includeZero: true }),
        [rows],
    )
    const hasTemperature = rows.some((row) => row.temperature !== null)
    const hasFan = rows.some((row) => row.fanRpm !== null)
    const last = rows.length > 0 ? rows[rows.length - 1]!.second : 1
    return (
        <div data-testid='live-chart'>
            <ResponsiveContainer width='100%' height={220} minWidth={0}>
                <ComposedChart data={[...rows]} accessibilityLayer margin={{ top: 8, right: 8, bottom: 4, left: 0 }}>
                    <CartesianGrid stroke={GRID} strokeDasharray='3 5' vertical={false} />
                    <XAxis
                        dataKey='second'
                        type='number'
                        domain={[0, last]}
                        tickFormatter={secondLabel}
                        stroke={AXIS}
                        axisLine={false}
                        tickLine={false}
                        tickMargin={10}
                        minTickGap={38}
                        height={32}
                    />
                    <YAxis
                        yAxisId='temperature'
                        width={temperatureAxis.width}
                        domain={temperatureAxis.domain}
                        ticks={temperatureAxis.ticks}
                        interval={0}
                        tickFormatter={temperatureAxis.format}
                        stroke={AXIS}
                        axisLine={false}
                        tickLine={false}
                        tickMargin={8}
                    />
                    {hasFan && (
                        <YAxis
                            yAxisId='fan'
                            orientation='right'
                            width={fanAxis.width}
                            domain={fanAxis.domain}
                            ticks={fanAxis.ticks}
                            interval={0}
                            tickFormatter={fanAxis.format}
                            stroke={FAN_COLOR}
                            axisLine={false}
                            tickLine={false}
                            tickMargin={8}
                        />
                    )}
                    <Tooltip
                        isAnimationActive={false}
                        cursor={{ stroke: '#94949e', strokeDasharray: '3 4' }}
                        content={({ active, payload }) => {
                            const row = payload?.[0]?.payload as LiveRow | undefined
                            if (!active || !row) return null
                            return (
                                <div className='chart-tip'>
                                    <small>{secondLabel(row.second)}</small>
                                    {row.temperature !== null && (
                                        <div>
                                            <span>Temperature</span>
                                            <b>{formatCelsius(row.temperature)}</b>
                                        </div>
                                    )}
                                    {row.fanRpm !== null && (
                                        <div>
                                            <span>Fan</span>
                                            <b>{formatRpm(row.fanRpm)}</b>
                                        </div>
                                    )}
                                </div>
                            )
                        }}
                    />
                    {hasTemperature && (
                        <Line
                            yAxisId='temperature'
                            name='Temperature'
                            dataKey='temperature'
                            stroke={colors.temperature}
                            strokeWidth={2}
                            dot={false}
                            connectNulls
                            isAnimationActive={false}
                        />
                    )}
                    {hasFan && (
                        <Line
                            yAxisId='fan'
                            name='Fan'
                            dataKey='fanRpm'
                            stroke={FAN_COLOR}
                            strokeWidth={1.5}
                            dot={false}
                            connectNulls
                            isAnimationActive={false}
                        />
                    )}
                </ComposedChart>
            </ResponsiveContainer>
        </div>
    )
}
