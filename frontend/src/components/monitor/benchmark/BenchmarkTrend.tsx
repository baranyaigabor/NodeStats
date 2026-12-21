'use client'

import { useId, useState } from 'react'
import { LuTrendingDown, LuTrendingUp } from 'react-icons/lu'
import { formatMetric } from './benchmark-model'
import {
    MIN_EARLIER_RUNS,
    NOISE_BASELINE_RUNS,
    SLOWDOWN_THRESHOLD_PERCENT,
    type MetricTrend,
    type SlowdownCause,
    type TrendAnalysis,
} from './benchmark-trend'
import { trendGeometry, type ChartBox } from './benchmark-trend-chart'

const BOX: ChartBox = { width: 640, height: 180, left: 12, right: 12, top: 12, bottom: 22 }

const STATE_TEXT: Record<TrendAnalysis['state'], string> = {
    empty: 'No successful run yet.',
    building: `Building the baseline: a verdict needs at least ${MIN_EARLIER_RUNS + 1} runs of the same test version.`,
    steady: `No slowdown: the newest run is within ${SLOWDOWN_THRESHOLD_PERCENT}% of the median of the earlier runs.`,
    slowdown: 'Slowdown',
}

function changeText(trend: MetricTrend): string {
    if (trend.median === null || trend.degradationPercent === null) return 'No baseline yet'
    const better = trend.degradationPercent <= 0
    const size = Math.abs(Math.round(trend.degradationPercent))
    return `${size}% ${better ? 'better' : 'worse'} than the median of ${formatMetric(trend.median, trend.unit)}`
}

function dateText(at: string): string {
    return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function TrendChart({ trend }: { trend: MetricTrend }) {
    const geometry = trendGeometry(trend, BOX)
    const last = geometry.points[geometry.points.length - 1]
    const first = geometry.points[0]
    return (
        <svg
            role='img'
            aria-label={`${trend.title} over ${trend.points.length} runs`}
            viewBox={`0 0 ${BOX.width} ${BOX.height}`}
            className='h-auto w-full'
        >
            {geometry.band && (
                <rect
                    data-testid='benchmark-trend-noise'
                    x={BOX.left}
                    width={BOX.width - BOX.left - BOX.right}
                    y={geometry.band.y}
                    height={Math.max(1, geometry.band.height)}
                    className='fill-primary/12'
                />
            )}
            {geometry.medianY !== null && (
                <line
                    x1={BOX.left}
                    x2={BOX.width - BOX.right}
                    y1={geometry.medianY}
                    y2={geometry.medianY}
                    strokeDasharray='4 4'
                    className='stroke-muted-foreground/60'
                />
            )}
            <path d={geometry.path} fill='none' strokeWidth={2} className='stroke-primary' />
            {geometry.points.map((point) => (
                <circle
                    key={point.runId}
                    cx={point.x}
                    cy={point.y}
                    r={point === last ? 4 : 2.5}
                    className={point === last && trend.slowdown ? 'fill-rose-400' : 'fill-primary'}
                >
                    <title>{`${new Date(point.at).toLocaleString()}: ${formatMetric(point.value, trend.unit)}`}</title>
                </circle>
            ))}
            {first && (
                <text x={BOX.left} y={BOX.height - 6} className='fill-muted-foreground text-[10px]'>
                    {dateText(first.at)}
                </text>
            )}
            {last && first !== last && (
                <text
                    x={BOX.width - BOX.right}
                    y={BOX.height - 6}
                    textAnchor='end'
                    className='fill-muted-foreground text-[10px]'
                >
                    {dateText(last.at)}
                </text>
            )}
        </svg>
    )
}

/**
 * The slowdown trend of the standard benchmark of a node: one line per metric over the runs of the compared test
 * version, the band of normal run-to-run noise measured from the first five runs, the median of the earlier runs
 * and the verdict on the newest run with its likely causes.
 * @param analysis The trend built from the history.
 * @param causes The likely reasons for a slowdown.
 * @param inspecting Whether the history around the runs is still being read for more causes.
 */
export default function BenchmarkTrend({
    analysis,
    causes,
    inspecting,
}: {
    analysis: TrendAnalysis
    causes: readonly SlowdownCause[]
    inspecting: boolean
}) {
    const [chosen, setChosen] = useState<string | undefined>()
    const headingId = useId()
    if (analysis.state === 'empty') return null
    const worstKey = analysis.slowdown?.worst.key
    const trend =
        analysis.metrics.find(({ key }) => key === chosen) ??
        analysis.metrics.find(({ key }) => key === worstKey) ??
        analysis.metrics.find(({ points }) => points.length > 1) ??
        analysis.metrics[0]
    const slow = analysis.state === 'slowdown'
    const Icon = slow ? LuTrendingDown : LuTrendingUp
    return (
        <section aria-labelledby={headingId} data-testid='benchmark-trend' className='border-t border-[#262830]'>
            <div className='flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5'>
                <h3 id={headingId} className='text-xs font-medium text-foreground'>
                    Trend over time
                </h3>
                <span
                    data-state={analysis.state}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                        slow
                            ? 'border-rose-500/35 bg-rose-500/12 text-rose-300'
                            : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                    }`}
                >
                    <Icon className='size-3' aria-hidden='true' />
                    {slow ? 'Slowdown' : analysis.state === 'steady' ? 'Steady' : 'Building'}
                </span>
            </div>
            <div className='grid gap-3 px-3.5 pb-3'>
                <p role='status' className='text-xs text-foreground'>
                    {analysis.slowdown ? analysis.slowdown.summary : STATE_TEXT[analysis.state]}
                </p>
                {analysis.metrics.length > 1 && (
                    <div role='group' aria-label='Metric of the trend' className='flex flex-wrap gap-1.5'>
                        {analysis.metrics.map((metric) => (
                            <button
                                key={metric.key}
                                type='button'
                                aria-pressed={metric.key === trend?.key}
                                onClick={() => setChosen(metric.key)}
                                className={`rounded-md border px-2 py-0.5 text-[11px] transition-colors ${
                                    metric.key === trend?.key
                                        ? 'border-primary/40 bg-primary/12 text-primary'
                                        : 'border-[#33353e] text-muted-foreground hover:text-foreground'
                                } ${metric.slowdown ? 'ring-1 ring-rose-500/40' : ''}`}
                            >
                                {metric.title}
                            </button>
                        ))}
                    </div>
                )}
                {trend && (
                    <div className='grid gap-1'>
                        <TrendChart trend={trend} />
                        <p className='text-[11px] text-muted-foreground'>
                            {trend.title}: latest {formatMetric(trend.latest, trend.unit)}, {changeText(trend)}.
                            {trend.noise
                                ? ` The shaded band is the range of the first ${trend.noise.runs} of at most ${NOISE_BASELINE_RUNS} runs.`
                                : ''}
                        </p>
                    </div>
                )}
                {slow && (
                    <div
                        data-testid='benchmark-causes'
                        className='grid gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-100'
                    >
                        <p className='font-medium'>Likely causes</p>
                        <ul className='grid list-disc gap-1 pl-4'>
                            {causes.map((cause) => (
                                <li key={cause.id}>{cause.text}</li>
                            ))}
                        </ul>
                        {inspecting && (
                            <p className='text-amber-200/80'>
                                Checking temperatures, throttling and load around the runs…
                            </p>
                        )}
                    </div>
                )}
                {analysis.notes.map((note) => (
                    <p key={note} className='text-[11px] text-muted-foreground'>
                        {note}
                    </p>
                ))}
            </div>
        </section>
    )
}
