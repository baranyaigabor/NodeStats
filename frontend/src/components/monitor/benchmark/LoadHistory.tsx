'use client'

import { useState } from 'react'
import { type BenchmarkRun, type BenchmarkRunState } from '@fullstack-starter/shared'
import { formatDuration } from '../operation-format'
import { statusLabel } from './benchmark-model'
import { canOverlay, loadHeadlines, loadOutcomeText, overlayBlockedReason } from './load-history'
import type { LoadMode } from './load-choice'

const VISIBLE_ROWS = 8

const STATUS_TONES: Record<BenchmarkRunState, string> = {
    queued: 'border-[#33353e] bg-[#1d1f25] text-muted-foreground',
    running: 'border-primary/40 bg-primary/12 text-primary',
    succeeded: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
    failed: 'border-rose-500/35 bg-rose-500/12 text-rose-300',
    cancelled: 'border-amber-500/35 bg-amber-500/12 text-amber-200',
    expired: 'border-[#33353e] bg-[#1d1f25] text-muted-foreground',
}

const EMPTY_TEXT: Record<LoadMode, string> = {
    stress: 'No stress test has run on this host yet.',
    stability: 'No stability check has run on this host yet.',
}

function runDuration(run: BenchmarkRun): string {
    if (!run.startedAt || !run.finishedAt) return '—'
    return formatDuration(Date.parse(run.finishedAt) - Date.parse(run.startedAt))
}

/**
 * The runs of one load mode as a table, newest first, kept apart from the standard benchmark: when each run
 * started, how it ended, its test version line, how long it took and its first figures. A run with a report can be
 * opened, and finished stress runs can be ticked to be laid over each other.
 * @param mode The kind of test the table lists.
 * @param runs The runs of that mode, newest first.
 * @param viewedId The run whose report is open.
 * @param onView Called when a report is opened.
 * @param overlaySelected Ids of the stress runs ticked for the overlay.
 * @param onToggleOverlay Called when a run is ticked or unticked, absent for a mode without an overlay.
 */
export default function LoadHistory({
    mode,
    runs,
    viewedId,
    onView,
    overlaySelected,
    onToggleOverlay,
}: {
    mode: LoadMode
    runs: readonly BenchmarkRun[]
    viewedId: string | undefined
    onView: (runId: string) => void
    overlaySelected?: readonly string[]
    onToggleOverlay?: (runId: string) => void
}) {
    const [expanded, setExpanded] = useState(false)
    if (runs.length === 0) {
        return <p className='px-3.5 py-3 text-xs text-muted-foreground'>{EMPTY_TEXT[mode]}</p>
    }
    const shown = expanded ? runs : runs.slice(0, VISIBLE_ROWS)
    return (
        <div className='border-t border-[#262830]' data-testid={`load-history-${mode}`}>
            <div className='overflow-x-auto'>
                <table
                    aria-label={mode === 'stress' ? 'Stress test history' : 'Stability check history'}
                    className='w-full min-w-[720px] border-collapse text-left text-xs'
                >
                    <thead className='border-b border-[#282a31] text-[11px] font-medium uppercase tracking-wider text-muted-foreground'>
                        <tr>
                            {onToggleOverlay && (
                                <th scope='col' className='w-8 px-3 py-2 font-medium'>
                                    <span className='sr-only'>Overlay</span>
                                </th>
                            )}
                            <th scope='col' className='px-2 py-2 font-medium'>
                                Started
                            </th>
                            <th scope='col' className='px-2 py-2 font-medium'>
                                Status
                            </th>
                            <th scope='col' className='px-2 py-2 font-medium'>
                                Test version
                            </th>
                            <th scope='col' className='px-2 py-2 font-medium'>
                                Took
                            </th>
                            <th scope='col' className='px-2 py-2 font-medium'>
                                Outcome
                            </th>
                            <th scope='col' className='px-2 py-2 font-medium'>
                                <span className='sr-only'>Report</span>
                            </th>
                        </tr>
                    </thead>
                    <tbody className='divide-y divide-[#22242a]'>
                        {shown.map((run) => {
                            const headlines = loadHeadlines(run)
                            return (
                                <tr
                                    key={run.id}
                                    data-run-id={run.id}
                                    data-status={run.status}
                                    aria-selected={run.id === viewedId}
                                    className={`align-top ${run.id === viewedId ? 'bg-[#1b1d23]' : ''}`}
                                >
                                    {onToggleOverlay && (
                                        <td className='px-3 py-2'>
                                            <input
                                                type='checkbox'
                                                aria-label={`Overlay the run of ${new Date(run.startedAt ?? run.createdAt).toLocaleString()}`}
                                                checked={overlaySelected?.includes(run.id) ?? false}
                                                disabled={!canOverlay(run)}
                                                title={overlayBlockedReason(run)}
                                                onChange={() => onToggleOverlay(run.id)}
                                                className='size-3.5 accent-primary'
                                            />
                                        </td>
                                    )}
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
                                        <div>{loadOutcomeText(run)}</div>
                                        {headlines.length > 0 && (
                                            <div className='mt-0.5 text-muted-foreground'>{headlines.join(' · ')}</div>
                                        )}
                                    </td>
                                    <td className='px-2 py-2'>
                                        {run.report && (
                                            <button
                                                type='button'
                                                aria-pressed={run.id === viewedId}
                                                onClick={() => onView(run.id)}
                                                className='h-7 rounded-lg border border-[#33353e] bg-[#1d1f25] px-2.5 text-xs transition-colors hover:bg-[#23252c]'
                                            >
                                                {run.id === viewedId ? 'Showing' : 'Show report'}
                                            </button>
                                        )}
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
