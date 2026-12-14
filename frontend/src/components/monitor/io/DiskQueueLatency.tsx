'use client'

import { useMemo, useState } from 'react'
import type { MonitorHistoryRange } from '@fullstack-starter/shared'
import { fmt, type Reading, type Sample } from '../data'
import MetricIcon from '../MetricIcon'
import Timeline, { type Batch } from '../Timeline'
import { isLiveRange } from '../timeRange'
import {
    hasIoReadings,
    ioReadings,
    latencySeriesKeys,
    operationPercentiles,
    percentileWording,
    type IoReadingView,
    type OperationPercentile,
    type PercentileReading,
} from './io-model'
import { useLatencyPercentiles, type LatencyPercentiles } from './use-latency-percentiles'

const GAP_NOTE =
    'A break in the line is a gap: the disk was reset or hot plugged, or the host did not sample it. Gaps are never drawn as zero.'

function PercentileRow({ label, explanation, value }: { label: string; explanation: string; value: string }) {
    return (
        <div className='flex flex-wrap items-baseline justify-between gap-2 px-3 py-2' title={explanation}>
            <dt className='min-w-0 break-words text-sm'>
                {label}
                <span className='block text-xs text-muted-foreground'>{explanation}</span>
            </dt>
            <dd className='text-right font-mono text-xs'>{value}</dd>
        </div>
    )
}

function intervalValue(percentile: PercentileReading | undefined): string | undefined {
    if (percentile === undefined || percentile.kind === 'absent') return undefined
    return percentile.kind === 'value' ? fmt(percentile.value, 'ms') : 'No distribution stored'
}

function percentileRows(
    operations: readonly OperationPercentile[],
    intervals: LatencyPercentiles,
    keys: readonly string[],
) {
    const fromOperations = operations.map(({ key, wording, reading }) => (
        <PercentileRow key={key} {...wording} value={fmt(reading.value, reading.unit)} />
    ))
    const fromIntervals = (['read', 'write'] as const).flatMap((direction, index) => {
        const value = intervalValue(intervals[keys[index]!])
        if (value === undefined) return []
        return [
            <PercentileRow
                key={`${direction}-intervals`}
                {...percentileWording(95, direction, 'intervalAverages')}
                value={value}
            />,
        ]
    })
    return [...fromOperations, ...fromIntervals]
}

function Percentiles({
    operations,
    intervals,
    keys,
}: {
    operations: readonly OperationPercentile[]
    intervals: LatencyPercentiles
    keys: readonly string[]
}) {
    const rows = percentileRows(operations, intervals, keys)
    if (rows.length === 0) return null
    return (
        <dl className='divide-y divide-border rounded-lg border border-border' aria-label='Latency percentiles'>
            {rows}
        </dl>
    )
}

function ReadingButton({
    view,
    selected,
    shown,
    onSelect,
}: {
    view: IoReadingView
    selected: boolean
    shown: string
    onSelect: () => void
}) {
    const { spec, reading, present } = view
    return (
        <button
            type='button'
            disabled={!present}
            aria-pressed={selected}
            data-field={spec.field}
            className='grid gap-1 rounded-lg border border-border p-3 text-left hover:bg-accent aria-pressed:border-primary disabled:cursor-default disabled:opacity-80 disabled:hover:bg-transparent'
            onClick={onSelect}
        >
            <span className='flex items-center gap-2 text-sm'>
                <MetricIcon group='storage' compact /> {spec.label}
            </span>
            <strong>{shown}</strong>
            <span className='text-xs text-muted-foreground'>{present ? spec.caption : reading.reason}</span>
        </button>
    )
}

/**
 * Queue depth and latency of one disk next to its throughput. The queue depth is the time average of the
 * operations in flight, the in flight count is the value at the moment of the sample, and a latency is an
 * average per completed operation, each worded as what it is. A percentile appears only with the label of its
 * basis. A missing reading explains itself, and a gap in the history stays a gap.
 * @param props.prefix Prefix of the disk, for example `storage.sda`.
 * @param props.metrics Latest readings of the node.
 * @param props.current Whether the readings belong to a fresh sample.
 */
export default function DiskQueueLatency({
    active,
    nodeId,
    local,
    prefix,
    metrics,
    current,
    liveSample,
    refreshIntervalMs,
    range,
    onRangeChange,
    onZoom,
    onZoomOut,
}: {
    active: boolean
    nodeId: string
    local: boolean
    prefix: string
    metrics: readonly Reading[]
    current: boolean
    liveSample?: Sample | null
    refreshIntervalMs?: number
    range: MonitorHistoryRange
    onRangeChange: (range: MonitorHistoryRange) => void
    onZoom: (range: { from: string; to: string }) => void
    onZoomOut?: () => void
}) {
    const [selected, setSelected] = useState('')
    const [history, setHistory] = useState<Batch | null>(null)
    const byKey = useMemo(() => new Map(metrics.map((reading) => [reading.key, reading])), [metrics])
    const views = ioReadings(byKey, prefix)
    const latencyKeys = latencySeriesKeys(prefix)
    const intervals = useLatencyPercentiles(nodeId, latencyKeys, range, active && !local && hasIoReadings(views))
    if (!hasIoReadings(views)) return null
    const plottable = views.filter(({ present }) => present).map(({ reading }) => reading)
    const plotted = plottable.find(({ key }) => key === selected) ?? plottable[0]!
    const live = isLiveRange(range)
    return (
        <section aria-label='Queue and latency' className='grid gap-3'>
            <div className='overview-title !mb-0'>
                <h2>Queue and latency</h2>
                <span>Latency is an average per completed operation</span>
            </div>
            <div
                className='grid gap-2 sm:grid-cols-2 xl:grid-cols-4'
                role='group'
                aria-label='Queue and latency readings'
            >
                {views.map((view) => {
                    const { reading } = view
                    const value = live ? (current ? reading.value : null) : history?.series[reading.key]?.at(-1)?.value
                    return (
                        <ReadingButton
                            key={reading.key}
                            view={view}
                            selected={view.present && plotted.key === reading.key}
                            shown={fmt(view.present ? value : null, reading.unit)}
                            onSelect={() => setSelected(reading.key)}
                        />
                    )
                })}
            </div>
            <Percentiles operations={operationPercentiles(byKey, prefix)} intervals={intervals} keys={latencyKeys} />
            <Timeline
                active={active}
                nodeId={nodeId}
                local={local}
                metric={plotted}
                metrics={plottable}
                seriesReadings={plottable}
                refreshIntervalMs={refreshIntervalMs}
                liveSample={current ? liveSample : null}
                onSeries={setHistory}
                range={range}
                onRangeChange={onRangeChange}
                onZoom={onZoom}
                onZoomOut={onZoomOut}
                onMetricChange={setSelected}
            />
            <p className='text-xs text-muted-foreground'>{GAP_NOTE}</p>
        </section>
    )
}
