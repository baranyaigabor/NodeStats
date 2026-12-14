'use client'

import { useState } from 'react'
import { type BenchmarkRun, type BenchmarkRunState } from '@fullstack-starter/shared'
import {
    canCompare,
    compareBlockedReason,
    headlineMetrics,
    ioModeLabel,
    outcomeText,
    settingsSummary,
    statusLabel,
} from './benchmark-model'
import { formatDuration } from '../operation-format'

const VISIBLE_ROWS = 8

const STATUS_TONES: Record<BenchmarkRunState, string> = {
    queued: 'border-[#33353e] bg-[#1d1f25] text-muted-foreground',
    running: 'border-primary/40 bg-primary/12 text-primary',
    succeeded: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
    failed: 'border-rose-500/35 bg-rose-500/12 text-rose-300',
    cancelled: 'border-amber-500/35 bg-amber-500/12 text-amber-200',
    expired: 'border-[#33353e] bg-[#1d1f25] text-muted-foreground',
}

function runDuration(run: BenchmarkRun): string {
    if (!run.startedAt || !run.finishedAt) return '—'
    return formatDuration(Date.parse(run.finishedAt) - Date.parse(run.startedAt))
}

/**
 * The benchmark history of a node as a table: when each run started, how it ended, its test version, the
 * settings it ran with and a first figure per test. Successful runs can be ticked for the comparison.
 * @param runs The history, newest first.
 * @param selected Ids of the runs ticked for the comparison.
 * @param onToggle Called when a run is ticked or unticked.
 */
export default function BenchmarkHistory({
    runs,
    selected,
    onToggle,
}: {
    runs: readonly BenchmarkRun[]
    selected: readonly string[]
    onToggle: (runId: string) => void
}) {
    const [expanded, setExpanded] = useState(false)
    if (runs.length === 0) {
        return <p className='px-3.5 py-3 text-xs text-muted-foreground'>No benchmark has run on this host yet.</p>
    }
    const shown = expanded ? runs : runs.slice(0, VISIBLE_ROWS)
    return (
        <div className='border-t border-[#262830]'>
            <div className='overflow-x-auto'>
                <table
                    aria-label='Benchmark history'
                    className='w-full min-w-[760px] border-collapse text-left text-xs'
                >
                    <thead className='border-b border-[#282a31] text-[11px] font-medium uppercase tracking-wider text-muted-foreground'>
                        <tr>
                            <th scope='col' className='w-9 px-3 py-2'>
                                <span className='sr-only'>Compare</span>
                            </th>
                            <th scope='col' className='px-2 py-2'>
                                Started
                            </th>
                            <th scope='col' className='px-2 py-2'>
                                Status
                            </th>
                            <th scope='col' className='px-2 py-2'>
                                Test
                            </th>
                            <th scope='col' className='px-2 py-2'>
                                Took
                            </th>
                            <th scope='col' className='px-2 py-2'>
                                Result
                            </th>
                            <th scope='col' className='px-2 py-2'>
                                Settings
                            </th>
                        </tr>
                    </thead>
                    <tbody className='divide-y divide-[#22242a]'>
                        {shown.map((run) => {
                            const io = ioModeLabel(run)
                            const figures = headlineMetrics(run)
                            return (
                                <tr key={run.id} data-run-id={run.id} data-status={run.status} className='align-top'>
                                    <td className='px-3 py-2'>
                                        <input
                                            type='checkbox'
                                            aria-label={`Compare the run of ${new Date(run.createdAt).toLocaleString()}`}
                                            checked={selected.includes(run.id)}
                                            disabled={!canCompare(run)}
                                            title={compareBlockedReason(run)}
                                            onChange={() => onToggle(run.id)}
                                            className='size-3.5 accent-primary'
                                        />
                                    </td>
                                    <td className='whitespace-nowrap px-2 py-2 tabular-nums'>
                                        {new Date(run.startedAt ?? run.createdAt).toLocaleString()}
                                    </td>
                                    <td className='px-2 py-2'>
                                        <span
                                            className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium ${STATUS_TONES[run.status]}`}
                                        >
                                            {statusLabel(run.status)}
                                        </span>
                                    </td>
                                    <td className='px-2 py-2 tabular-nums'>{run.testVersion ?? '—'}</td>
                                    <td className='whitespace-nowrap px-2 py-2 tabular-nums'>{runDuration(run)}</td>
                                    <td className='px-2 py-2'>
                                        <div>{outcomeText(run)}</div>
                                        {figures.length > 0 && (
                                            <div className='mt-0.5 text-muted-foreground'>{figures.join(' · ')}</div>
                                        )}
                                    </td>
                                    <td className='px-2 py-2 text-muted-foreground'>
                                        <div>{settingsSummary(run.report?.settings ?? run.requestedSettings)}</div>
                                        {io && <div className='mt-0.5'>{io}</div>}
                                    </td>
                                </tr>
                            )
                        })}
                    </tbody>
                </table>
            </div>
            {runs.length > VISIBLE_ROWS && (
                <div className='border-t border-[#22242a] px-3.5 py-1.5'>
                    <button
                        type='button'
                        onClick={() => setExpanded((open) => !open)}
                        className='text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline'
                    >
                        {expanded ? 'Show fewer runs' : `Show all ${runs.length} runs`}
                    </button>
                </div>
            )}
        </div>
    )
}
