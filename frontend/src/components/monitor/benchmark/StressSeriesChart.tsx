'use client'

import { useMemo } from 'react'
import { CartesianGrid, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { BenchmarkStressFigures } from '@fullstack-starter/shared'
import { buildAxis, extentOf } from '../chart-axis'
import { colors } from '../data'
import { formatDuration } from '../operation-format'
import { formatMetric } from './benchmark-model'
import {
    burstTexts,
    formatCelsius,
    formatPercent,
    formatRpm,
    sourceLabel,
    thermalStateLabel,
    type ChartMarker,
    type StressChartRow,
} from './stress-report-model'

const GRID = '#35363c'
const AXIS = '#a4a5ac'
const CHART_HEIGHT = 320
const THROTTLE_LIMIT_PERCENT = 90
const BURST_PERCENT = 100
const COOL_DOWN_LABEL = 'Cool-down'
const COOL_DOWN_COLOR = '#8bbbe9'
const THROTTLE_COLOR = '#ef6f8e'
const FAN_COLOR = '#57d9d4'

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

/** A workload the chart draws: its test, the unit of its raw figures and the burst its share is measured against. */
export type ChartWorkload = { case: string; unit: string; burst: number }

type ThermalSource = NonNullable<BenchmarkStressFigures['thermalStateReached']>['source']

/** What {@link StressSeriesChart} draws. */
export type StressSeriesChartProps = {
    rows: readonly StressChartRow[]
    workloads: readonly ChartWorkload[]
    markers: readonly ChartMarker[]
    temperatureGroups: readonly string[]
    fan: boolean
    thermalSource: ThermalSource | undefined
    firstSecond: number
    testId: string
}

/**
 * Names a second of the run on an axis or in a tooltip.
 * @param second Seconds since the load started.
 */
export function secondLabel(second: number): string {
    return formatDuration(second * 1000)
}

function markerColor(marker: ChartMarker): string {
    return marker.label === COOL_DOWN_LABEL ? COOL_DOWN_COLOR : THROTTLE_COLOR
}

function ChartTip({
    active,
    row,
    workloads,
    thermalSource,
}: {
    active: boolean | undefined
    row: StressChartRow | undefined
    workloads: readonly ChartWorkload[]
    thermalSource: ThermalSource | undefined
}) {
    if (!active || !row) return null
    return (
        <div className='chart-tip'>
            <small>
                {secondLabel(row.second)}
                {row.coolDown ? ' · cool-down' : ''}
            </small>
            {workloads.map((workload) => {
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
            {row.thermalLevel !== null && thermalSource && (
                <div>
                    <span>Thermal state</span>
                    <b>{thermalStateLabel({ source: thermalSource, level: row.thermalLevel })}</b>
                </div>
            )}
        </div>
    )
}

function Legend({
    workloads,
    temperatureGroups,
    fan,
}: Pick<StressSeriesChartProps, 'workloads' | 'temperatureGroups' | 'fan'>) {
    return (
        <ul aria-label='Chart legend' className='flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground'>
            {workloads.map((workload) => (
                <li key={workload.case} className='inline-flex items-center gap-1.5'>
                    <i
                        className='h-0.5 w-4 rounded-full'
                        style={{ background: WORKLOAD_COLORS[workload.case] ?? colors.system }}
                    />
                    {sourceLabel(workload.case)} throughput, share of burst
                </li>
            ))}
            {temperatureGroups.map((group) => (
                <li key={group} className='inline-flex items-center gap-1.5'>
                    <i
                        className='h-0.5 w-4 rounded-full'
                        style={{ background: TEMPERATURE_COLORS[group] ?? colors.temperature }}
                    />
                    {sourceLabel(group)} temperature
                </li>
            ))}
            {fan && (
                <li className='inline-flex items-center gap-1.5'>
                    <i className='h-0.5 w-4 rounded-full' style={{ background: FAN_COLOR }} />
                    Fan speed
                </li>
            )}
            {burstTexts(workloads).map((reference) => (
                <li key={reference.case}>{reference.text}</li>
            ))}
        </ul>
    )
}

/**
 * The chart of a stress run, finished or running. Throughput of every workload is drawn as a share of its burst on
 * the left axis, so workloads with different units share one scale: the burst is the 100% line and the dotted 90% line
 * is the limit under which the run counts as throttled. Temperature sits on the second axis and the fan speed, when the
 * machine has a readable fan, on a third. The markers name the throttle points and the start of the cool-down.
 * @param props The rows, the workloads with their burst, the markers and which signals exist.
 */
export function StressSeriesChart({
    rows,
    workloads,
    markers,
    temperatureGroups,
    fan,
    thermalSource,
    firstSecond,
    testId,
}: StressSeriesChartProps) {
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
    const last = rows.length > 0 ? rows[rows.length - 1]!.second : firstSecond + 1
    const visibleMarkers = markers.filter((marker) => marker.second >= firstSecond && marker.second <= last)
    return (
        <div data-testid={testId} className='grid gap-2'>
            <ResponsiveContainer width='100%' height={CHART_HEIGHT} minWidth={0}>
                <ComposedChart data={[...rows]} accessibilityLayer margin={{ top: 22, right: 8, bottom: 4, left: 0 }}>
                    <CartesianGrid stroke={GRID} strokeDasharray='3 5' vertical={false} />
                    <XAxis
                        dataKey='second'
                        type='number'
                        domain={[firstSecond, last]}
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
                    {temperatureGroups.length > 0 && (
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
                                workloads={workloads}
                                thermalSource={thermalSource}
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
                        stroke={THROTTLE_COLOR}
                        strokeDasharray='2 4'
                        label={{
                            value: `Throttle under ${THROTTLE_LIMIT_PERCENT}%`,
                            position: 'insideBottomLeft',
                            fill: THROTTLE_COLOR,
                            fontSize: 11,
                        }}
                    />
                    {visibleMarkers.map((marker) => (
                        <ReferenceLine
                            key={`${marker.label}:${marker.second}`}
                            yAxisId='throughput'
                            x={marker.second}
                            stroke={markerColor(marker)}
                            strokeDasharray='4 3'
                            label={{ value: marker.label, position: 'top', fill: markerColor(marker), fontSize: 11 }}
                        />
                    ))}
                    {workloads.map((workload) => (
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
                    {temperatureGroups.map((group) => (
                        <Line
                            key={group}
                            yAxisId='temperature'
                            name={`${sourceLabel(group)} temperature`}
                            dataKey={(row: StressChartRow) => row.temperature[group]}
                            stroke={TEMPERATURE_COLORS[group] ?? colors.temperature}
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
            <Legend workloads={workloads} temperatureGroups={temperatureGroups} fan={fan} />
        </div>
    )
}
