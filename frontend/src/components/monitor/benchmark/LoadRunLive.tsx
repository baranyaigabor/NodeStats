'use client'

import { LuLoaderCircle, LuSquare } from 'react-icons/lu'
import { BENCHMARK_DEFAULT_LOAD_SECONDS, type BenchmarkRun } from '@fullstack-starter/shared'
import type { NodeSection } from '@/lib/monitor/sections/section-model'
import { formatDuration } from '../operation-format'
import { runModeOf } from './benchmark-modes'
import { liveFindings, liveWindowCutsTheStart } from './live-record'
import { liveProgress } from './load-live'
import { LiveReadingsChart, LiveThroughputChart } from './StressCharts'
import { useLiveReadings } from './useLiveReadings'
import { useLiveRecord } from './useLiveRecord'
import { useNow } from './useNow'

const LIVE_NOTE_STRESS =
    'The throughput, the burst reference and the throttle point appear here as soon as the agent reports them, about every 10 seconds. An agent without the live series shows them in the report when the run ends.'

const STALE_NOTE =
    'The agent has not refreshed the live figures for a while. The run may still be going: the report follows when it ends.'

const WINDOW_NOTE = 'The chart shows the last 5 minutes of the run.'

const NO_READINGS =
    'This host reports no temperature or fan reading to chart. The report shows the throughput when the run ends.'

/**
 * The live view of a running stress or stability run: the phase, the time elapsed and left, a Stop button and a
 * chart of the temperature and fan speed read from the metric history of the host. A run that was asked to stop
 * says so and cannot be stopped again.
 * @param nodeId The node.
 * @param local Whether the node is the local desktop machine.
 * @param run The queued or running run.
 * @param section The `benchmark` section of the node, which carries the live record of a stress test.
 * @param busy Whether another request is in flight.
 * @param onStop Called when the user presses Stop.
 */
export default function LoadRunLive({
    nodeId,
    local,
    run,
    section,
    busy,
    onStop,
}: {
    nodeId: string
    local: boolean
    run: BenchmarkRun
    section: NodeSection | undefined
    busy: boolean
    onStop: (runId: string) => void
}) {
    const now = useNow(1000, true)
    const { record, stale } = useLiveRecord(section, run, now)
    const progress = liveProgress(run, now, record)
    const readings = useLiveReadings(nodeId, local, run.status === 'running' && !record ? run : undefined)
    const percent = progress.fraction === null ? null : Math.round(progress.fraction * 100)
    const mode = runModeOf(run)
    const workloads = run.requestedSettings.workloads?.join(', ')
    return (
        <div
            className='grid gap-2.5 border-t border-[#262830] bg-[#121317]/90 px-3.5 py-3'
            data-testid='load-run-live'
            data-phase={progress.phase}
        >
            <div className='flex flex-wrap items-center justify-between gap-2'>
                <p role='status' className='inline-flex flex-wrap items-center gap-2 text-xs text-[#e2e3e8]'>
                    <LuLoaderCircle className='size-3.5 shrink-0 animate-spin text-primary' aria-hidden='true' />
                    <span className='rounded-full border border-primary/40 bg-primary/12 px-2 py-0.5 text-[11px] font-medium text-primary'>
                        {progress.phaseLabel}
                    </span>
                    <span>{progress.label}</span>
                </p>
                <button
                    type='button'
                    disabled={busy || run.cancelRequested}
                    onClick={() => onStop(run.id)}
                    className='inline-flex h-7 items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 text-xs text-rose-200 transition-colors hover:bg-rose-500/20 disabled:opacity-50'
                >
                    <LuSquare className='size-3' aria-hidden='true' />
                    <span>{run.cancelRequested ? 'Stopping…' : 'Stop'}</span>
                </button>
            </div>
            <div
                role='progressbar'
                aria-label={`${mode === 'stress' ? 'Stress test' : 'Stability check'} progress`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent ?? undefined}
                className='h-1.5 overflow-hidden rounded-full bg-[#23252c]'
            >
                <div
                    className={`h-full rounded-full bg-primary transition-[width] ${percent === null ? 'w-1/3 animate-pulse' : ''}`}
                    style={percent === null ? undefined : { width: `${percent}%` }}
                />
            </div>
            <p className='text-xs text-muted-foreground'>
                {mode === 'stress' ? 'Stress test' : 'Stability check'}
                {workloads ? ` of ${workloads}` : ''}, load phase of{' '}
                {formatDuration((run.requestedSettings.durationSeconds ?? BENCHMARK_DEFAULT_LOAD_SECONDS) * 1000)}.
            </p>
            {record && <LiveThroughputChart live={record} />}
            {record && (
                <ul className='grid gap-0.5 text-xs text-[#e2e3e8]' data-testid='live-findings'>
                    {liveFindings(record).map((finding) => (
                        <li key={finding}>{finding}</li>
                    ))}
                </ul>
            )}
            {record && liveWindowCutsTheStart(record) && <p className='text-xs text-muted-foreground'>{WINDOW_NOTE}</p>}
            {record && stale && (
                <p role='status' className='text-xs text-amber-300' data-testid='live-stale'>
                    {STALE_NOTE}
                </p>
            )}
            {!record && readings.rows.length > 0 && <LiveReadingsChart rows={readings.rows} />}
            {!record && !readings.available && (
                <p className='text-xs text-muted-foreground' data-testid='live-unavailable'>
                    {NO_READINGS}
                </p>
            )}
            {!record && mode === 'stress' && <p className='text-xs text-muted-foreground'>{LIVE_NOTE_STRESS}</p>}
        </div>
    )
}
