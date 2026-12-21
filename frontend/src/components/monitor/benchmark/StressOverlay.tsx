'use client'

import { useMemo, useState } from 'react'
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { type BenchmarkRun } from '@fullstack-starter/shared'
import { buildAxis, extentOf } from '../chart-axis'
import { overlayBlockedMessage, overlayChart, overlayOptions, overlayRuns, type OverlayRow } from './load-history'
import { secondLabel } from './StressSeriesChart'

const OVERLAY_COLORS = ['#ff8248', '#63e0a2', '#8bbbe9', '#f5c451'] as const

type ChartRow = { second: number; values: OverlayRow['values'] }

/**
 * Lays the same signal of the ticked stress runs over each other on one chart, second by second since the load
 * started, so two dates can be compared. Only runs of one test version are drawn: any other selection says why it
 * cannot be.
 * @param props.runs The stress runs of the history.
 * @param props.selected Ids of the ticked runs.
 * @param props.onRemove Called when a run is taken out of the overlay.
 * @param props.onClear Called when the whole selection is cleared.
 */
export default function StressOverlay({
    runs,
    selected,
    onRemove,
    onClear,
}: {
    runs: readonly BenchmarkRun[]
    selected: readonly string[]
    onRemove: (runId: string) => void
    onClear: () => void
}) {
    const [optionId, setOptionId] = useState('')
    const chosen = useMemo(() => runs.filter((run) => selected.includes(run.id)), [runs, selected])
    const blocked = overlayBlockedMessage(chosen)
    const lines = useMemo(() => overlayRuns(runs, selected), [runs, selected])
    const options = useMemo(() => overlayOptions(lines), [lines])
    const option = options.find((entry) => entry.id === optionId) ?? options[0]
    const chart = useMemo(
        () => (option && !blocked ? overlayChart(lines, option.metric) : undefined),
        [lines, option, blocked],
    )
    const rows: ChartRow[] = chart?.rows ?? []
    const axis = useMemo(
        () =>
            buildAxis(extentOf(rows.flatMap((row) => Object.values(row.values))), {
                unit: chart?.unit ?? '',
                includeZero: option?.metric.kind === 'throughput',
            }),
        [rows, chart, option],
    )
    const last = rows.length > 0 ? rows[rows.length - 1]!.second : 1
    return (
        <div className='grid gap-3 border-t border-[#262830] px-3.5 py-3' data-testid='stress-overlay'>
            <div className='flex flex-wrap items-center justify-between gap-2'>
                <h3 className='text-xs font-semibold tracking-tight text-foreground'>Overlay of stress runs</h3>
                {selected.length > 0 && (
                    <button
                        type='button'
                        onClick={onClear}
                        className='text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline'
                    >
                        Clear selection
                    </button>
                )}
            </div>
            {blocked && (
                <p role='status' data-testid='overlay-blocked' className='text-xs text-muted-foreground'>
                    {blocked}
                </p>
            )}
            {!blocked && chart && option && (
                <>
                    <label className='inline-flex w-fit items-center gap-2 text-xs'>
                        <span className='text-muted-foreground'>Signal</span>
                        <select
                            value={option.id}
                            onChange={(event) => setOptionId(event.target.value)}
                            className='h-7 rounded-lg border border-[#33353e] bg-[#1d1f25] px-2 text-xs'
                        >
                            {options.map((entry) => (
                                <option key={entry.id} value={entry.id}>
                                    {entry.label}
                                </option>
                            ))}
                        </select>
                    </label>
                    <ResponsiveContainer width='100%' height={300} minWidth={0}>
                        <LineChart data={rows} accessibilityLayer margin={{ top: 8, right: 16, bottom: 4, left: 0 }}>
                            <CartesianGrid stroke='#35363c' strokeDasharray='3 5' vertical={false} />
                            <XAxis
                                dataKey='second'
                                type='number'
                                domain={[0, last]}
                                tickFormatter={secondLabel}
                                stroke='#a4a5ac'
                                axisLine={false}
                                tickLine={false}
                                tickMargin={10}
                                minTickGap={38}
                                height={32}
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
                                    const row = payload?.[0]?.payload as ChartRow | undefined
                                    if (!active || !row) return null
                                    return (
                                        <div className='chart-tip'>
                                            <small>{secondLabel(row.second)}</small>
                                            {lines.map((line, index) => {
                                                const value = row.values[line.id]
                                                if (value === null || value === undefined) return null
                                                return (
                                                    <div key={line.id}>
                                                        <span className='min-w-0 break-all'>
                                                            <i
                                                                className='shrink-0'
                                                                style={{
                                                                    background:
                                                                        OVERLAY_COLORS[index % OVERLAY_COLORS.length],
                                                                }}
                                                            />
                                                            {line.label}
                                                        </span>
                                                        <b>{axis.format(value)}</b>
                                                    </div>
                                                )
                                            })}
                                        </div>
                                    )
                                }}
                            />
                            <Legend />
                            {lines.map((line, index) => (
                                <Line
                                    key={line.id}
                                    name={line.label}
                                    dataKey={(row: ChartRow) => row.values[line.id]}
                                    stroke={OVERLAY_COLORS[index % OVERLAY_COLORS.length]}
                                    strokeWidth={2}
                                    dot={false}
                                    connectNulls
                                    isAnimationActive={false}
                                />
                            ))}
                        </LineChart>
                    </ResponsiveContainer>
                    <ul aria-label='Runs in the overlay' className='flex flex-wrap gap-2 text-xs'>
                        {lines.map((line, index) => (
                            <li
                                key={line.id}
                                className='inline-flex items-center gap-1.5 rounded-full border border-[#33353e] bg-[#1d1f25] py-0.5 pl-2 pr-1'
                            >
                                <i
                                    className='size-2 rounded-full'
                                    style={{ background: OVERLAY_COLORS[index % OVERLAY_COLORS.length] }}
                                />
                                {line.label}
                                <button
                                    type='button'
                                    aria-label={`Remove ${line.label} from the overlay`}
                                    onClick={() => onRemove(line.id)}
                                    className='rounded-full px-1.5 text-muted-foreground hover:text-foreground'
                                >
                                    ×
                                </button>
                            </li>
                        ))}
                    </ul>
                </>
            )}
        </div>
    )
}
