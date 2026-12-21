'use client'

import { useMemo } from 'react'
import { CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { BenchmarkStressReport } from '@fullstack-starter/shared'
import { buildAxis, extentOf } from '../chart-axis'
import { colors } from '../data'
import { formatDuration } from '../operation-format'
import { formatMetric } from './benchmark-model'
import type { LiveRow } from './load-live'
import {
    burstReferences,
    chartMarkers,
    formatCelsius,
    formatPercent,
    formatRpm,
    hasFanSeries,
    seriesToChartRows,
    sourceLabel,
    thermalStateLabel,
    type StressChartRow,
} from './stress-report-model'

const GRID = '#35363c'
const AXIS = '#a4a5ac'
const CHART_HEIGHT = 320
const THROTTLE_LIMIT_PERCENT = 90
const BURST_PERCENT = 100

const WORKLOAD_COLORS: Record<string, string> = {
    cpu: colors.cpu,
    memory: colors.memory,
    disk: colors.storage,
}

const TEMPERATURE_COLORS: Record<string, string> = {
    cpu: '#ed9b94',
    gpu: '#c69ef5',
    soc: '#f5c451',
}

const FAN_COLOR = '#57d9d4'

/**
 * Names a second of the run on an axis or in a tooltip.
 * @param second Seconds since the load started.
 */
export function secondLabel(second: number): string {
    return formatDuration(second * 1000)
}

function ChartTip({
    active,
    row,
    report,
}: {
    active: boolean | undefined
    row: StressChartRow | undefined
    report: BenchmarkStressReport
}) {
    if (!active || !row) return null
    const { figures } = report
    return (
        <div className='chart-tip'>
            <small>
                {secondLabel(row.second)}
                {row.coolDown ? ' · cool-down' : ''}
            </small>
            {figures.workloads.map((workload) => {
                const value = row.throughput[workload.case]
                const share = row.percentOfBurst[workload.case]
                if (value === null || value === undefined) return null
                return (
                    <div key={workload.case}>
                        <span>{sourceLabel(workload.case)}</span>
                        <b>
                            {formatMetric(value, workload.unit)}
                            {share === null || share === undefined ? '' : ` · ${formatPercent(share)} of burst`}
                        </b>
                    </div>
                )
            })}
            {Object.entries(row.temperature).map(([group, value]) =>
                value === null ? null : (
                    <div key={group}>
                        <span>{sourceLabel(group)} temperature</span>
                        <b>{formatCelsius(value)}</b>
                    </div>
                ),
            )}
            {row.fanRpm !== null && (
                <div>
                    <span>Fan</span>
                    <b>{formatRpm(row.fanRpm)}</b>
                </div>
            )}
            {row.thermalLevel !== null && figures.thermalStateReached && (
                <div>
                    <span>Thermal state</span>
                    <b>{thermalStateLabel({ ...figures.thermalStateReached, level: row.thermalLevel })}</b>
                </div>
            )}
        </div>
    )
}

/**
 * The chart of a finished stress run. Throughput of every workload is drawn as a share of its burst on the left
 * axis, so workloads with different units share one scale: the burst is the 100% line and the dotted 90% line is the
 * limit under which the run counts as throttled. Temperature sits on the second axis and the fan speed, when the
 * machine has a readable fan, on a third. The throttle points and the start of the cool-down are marked.
 * @param report The stress part of a report.
 */
export function StressReportChart({ report }: { report: BenchmarkStressReport }) {
    const rows = useMemo(() => seriesToChartRows(report.series, report.figures), [report])
    const markers = useMemo(() => chartMarkers(report), [report])
    const groups = report.series.temperatureCelsius.filter((entry) => entry.values.some((value) => value !== null))
    const fan = hasFanSeries(report.series)
    const throughputAxis = useMemo(
        () =>
            buildAxis(extentOf([...rows.flatMap((row) => Object.values(row.percentOfBurst)), BURST_PERCENT]), {
                unit: '%',
                includeZero: true,
            }),
        [rows],
    )
    const temperatureAxis = useMemo(
        () => buildAxis(extentOf(rows.flatMap((row) => Object.values(row.temperature))), { unit: '°C' }),
        [rows],
    )
    const fanAxis = useMemo(
        () => buildAxis(extentOf(rows.map((row) => row.fanRpm)), { unit: 'rpm', includeZero: true }),
        [rows],
    )
    const last = rows.length > 0 ? rows[rows.length - 1]!.second : 1
    return (
        <div data-testid='stress-chart' className='grid gap-2'>
            <ResponsiveContainer width='100%' height={CHART_HEIGHT} minWidth={0}>
                <ComposedChart data={rows} accessibilityLayer margin={{ top: 22, right: 8, bottom: 4, left: 0 }}>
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
                        yAxisId='throughput'
                        width={throughputAxis.width}
                        domain={throughputAxis.domain}
                        ticks={throughputAxis.ticks}
                        interval={0}
                        tickFormatter={throughputAxis.format}
                        stroke={AXIS}
                        axisLine={false}
                        tickLine={false}
                        tickMargin={8}
                    />
                    {groups.length > 0 && (
                        <YAxis
                            yAxisId='temperature'
                            orientation='right'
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
                    )}
                    {fan && (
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
                        content={({ active, payload }) => (
                            <ChartTip
                                active={active}
                                row={payload?.[0]?.payload as StressChartRow | undefined}
                                report={report}
                            />
                        )}
                    />
                    <ReferenceLine
                        yAxisId='throughput'
                        y={BURST_PERCENT}
                        stroke='#e2e3e8'
                        strokeDasharray='6 4'
                        label={{ value: 'Burst', position: 'insideTopLeft', fill: AXIS, fontSize: 11 }}
                    />
                    <ReferenceLine
                        yAxisId='throughput'
                        y={THROTTLE_LIMIT_PERCENT}
                        stroke='#ef6f8e'
                        strokeDasharray='2 4'
                        label={{
                            value: `Throttle under ${THROTTLE_LIMIT_PERCENT}%`,
                            position: 'insideBottomLeft',
                            fill: '#ef6f8e',
                            fontSize: 11,
                        }}
                    />
                    {markers.map((marker) => (
                        <ReferenceLine
                            key={`${marker.label}:${marker.second}`}
                            yAxisId='throughput'
                            x={marker.second}
                            stroke={marker.label === 'Cool-down' ? '#8bbbe9' : '#ef6f8e'}
                            strokeDasharray='4 3'
                            label={{
                                value: marker.label,
                                position: 'top',
                                fill: marker.label === 'Cool-down' ? '#8bbbe9' : '#ef6f8e',
                                fontSize: 11,
                            }}
                        />
                    ))}
                    {report.figures.workloads.map((workload) => (
                        <Line
                            key={workload.case}
                            yAxisId='throughput'
                            name={`${sourceLabel(workload.case)} throughput`}
                            dataKey={(row: StressChartRow) => row.percentOfBurst[workload.case]}
                            stroke={WORKLOAD_COLORS[workload.case] ?? colors.system}
                            strokeWidth={2}
                            dot={false}
                            connectNulls
                            isAnimationActive={false}
                        />
                    ))}
                    {groups.map((entry) => (
                        <Line
                            key={entry.group}
                            yAxisId='temperature'
                            name={`${sourceLabel(entry.group)} temperature`}
                            dataKey={(row: StressChartRow) => row.temperature[entry.group]}
                            stroke={TEMPERATURE_COLORS[entry.group] ?? colors.temperature}
                            strokeWidth={1.5}
                            strokeDasharray='5 3'
                            dot={false}
                            connectNulls
                            isAnimationActive={false}
                        />
                    ))}
                    {fan && (
                        <Line
                            yAxisId='fan'
                            name='Fan'
                            dataKey={(row: StressChartRow) => row.fanRpm}
                            stroke={FAN_COLOR}
                            strokeWidth={1.5}
                            dot={false}
                            connectNulls
                            isAnimationActive={false}
                        />
                    )}
                </ComposedChart>
            </ResponsiveContainer>
            <ul aria-label='Chart legend' className='flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground'>
                {report.figures.workloads.map((workload) => (
                    <li key={workload.case} className='inline-flex items-center gap-1.5'>
                        <i
                            className='h-0.5 w-4 rounded-full'
                            style={{ background: WORKLOAD_COLORS[workload.case] ?? colors.system }}
                        />
                        {sourceLabel(workload.case)} throughput, share of burst
                    </li>
                ))}
                {groups.map((entry) => (
                    <li key={entry.group} className='inline-flex items-center gap-1.5'>
                        <i
                            className='h-0.5 w-4 rounded-full'
                            style={{ background: TEMPERATURE_COLORS[entry.group] ?? colors.temperature }}
                        />
                        {sourceLabel(entry.group)} temperature
                    </li>
                ))}
                {fan && (
                    <li className='inline-flex items-center gap-1.5'>
                        <i className='h-0.5 w-4 rounded-full' style={{ background: FAN_COLOR }} />
                        Fan speed
                    </li>
                )}
                {burstReferences(report).map((reference) => (
                    <li key={reference.case}>{reference.text}</li>
                ))}
            </ul>
        </div>
    )
}

/**
 * The live chart of a running load run. The agent delivers the throughput with its report at the end, so while the
 * run is going this shows what the metric history of the host has: the hottest temperature and the fastest fan.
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
