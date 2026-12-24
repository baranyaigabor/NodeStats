'use client'

import { useId } from 'react'
import { fmt } from '../data'
import { buildSparklineGeometry, formatHistorySpan, type ProcessHistorySample } from './task-live-history'

const CHART_WIDTH = 240
const CHART_HEIGHT = 48

export interface TaskLiveChartProps {
    samples: readonly ProcessHistorySample[]
    processName: string
}

interface MiniSeriesCardProps {
    title: string
    currentLabel: string
    peakLabel: string
    spanLabel: string
    linePath: string
    areaPath: string
    stroke: string
    fillId: string
    fillColor: string
    ariaLabel: string
    waiting: boolean
    sampleCount: number
}

function MiniSeriesCard({
    title,
    currentLabel,
    peakLabel,
    spanLabel,
    linePath,
    areaPath,
    stroke,
    fillId,
    fillColor,
    ariaLabel,
    waiting,
    sampleCount,
}: MiniSeriesCardProps) {
    return (
        <div className='rounded-lg border border-[#272932] bg-[#121317] p-2.5'>
            <div className='flex items-baseline justify-between gap-2'>
                <span className='text-[11px] text-muted-foreground'>{title}</span>
                <span className='font-mono text-[11px] font-medium tabular-nums text-foreground'>{currentLabel}</span>
            </div>
            <div className='mt-2 h-12'>
                {waiting ? (
                    <div className='flex h-full items-center justify-center rounded border border-dashed border-[#2c2f3a] text-[10px] text-muted-foreground'>
                        Collecting live samples… ({sampleCount}/2)
                    </div>
                ) : (
                    <svg
                        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
                        preserveAspectRatio='none'
                        className='h-full w-full overflow-visible'
                        role='img'
                        aria-label={ariaLabel}
                    >
                        <defs>
                            <linearGradient id={fillId} x1='0' y1='0' x2='0' y2='1'>
                                <stop offset='0%' stopColor={fillColor} stopOpacity='0.32' />
                                <stop offset='100%' stopColor={fillColor} stopOpacity='0.02' />
                            </linearGradient>
                        </defs>
                        <path d={areaPath} fill={`url(#${fillId})`} />
                        <path
                            d={linePath}
                            fill='none'
                            stroke={stroke}
                            strokeWidth='1.75'
                            strokeLinecap='round'
                            strokeLinejoin='round'
                            vectorEffect='non-scaling-stroke'
                        />
                    </svg>
                )}
            </div>
            <div className='mt-1.5 flex items-center justify-between font-mono text-[10px] tabular-nums text-muted-foreground'>
                <span>{spanLabel}</span>
                <span>Peak {peakLabel}</span>
            </div>
        </div>
    )
}

export default function TaskLiveChart({ samples, processName }: TaskLiveChartProps) {
    const idPrefix = useId().replace(/:/g, '')
    const geometry = buildSparklineGeometry(samples, CHART_WIDTH, CHART_HEIGHT)
    const waiting = samples.length < 2
    const spanLabel = waiting ? '5m buffer' : `Last ${formatHistorySpan(geometry.spanMs)}`

    return (
        <div className='mt-2.5 grid gap-2.5 sm:grid-cols-2' aria-label={`Live 5-minute charts for ${processName}`}>
            <MiniSeriesCard
                title='CPU (live · 5m)'
                currentLabel={samples.length > 0 ? fmt(geometry.latestCpu, '%') : '—'}
                peakLabel={samples.length > 0 ? fmt(geometry.cpuMax, '%') : '—'}
                spanLabel={spanLabel}
                linePath={geometry.cpuPath}
                areaPath={geometry.cpuAreaPath}
                stroke='#ff8248'
                fillId={`${idPrefix}-cpu`}
                fillColor='#ff8248'
                ariaLabel={`Live CPU usage for ${processName}, current ${fmt(geometry.latestCpu, '%')}, peak ${fmt(geometry.cpuMax, '%')}`}
                waiting={waiting}
                sampleCount={samples.length}
            />
            <MiniSeriesCard
                title='Memory (live · 5m)'
                currentLabel={samples.length > 0 ? fmt(geometry.latestMem, 'B') : '—'}
                peakLabel={samples.length > 0 ? fmt(geometry.memMax, 'B') : '—'}
                spanLabel={spanLabel}
                linePath={geometry.memPath}
                areaPath={geometry.memAreaPath}
                stroke='#38bdf8'
                fillId={`${idPrefix}-mem`}
                fillColor='#38bdf8'
                ariaLabel={`Live memory usage for ${processName}, current ${fmt(geometry.latestMem, 'B')}, peak ${fmt(geometry.memMax, 'B')}`}
                waiting={waiting}
                sampleCount={samples.length}
            />
        </div>
    )
}
