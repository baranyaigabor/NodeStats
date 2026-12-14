'use client'

import { LuLoaderCircle, LuSquare } from 'react-icons/lu'
import { type BenchmarkRun } from '@fullstack-starter/shared'
import { runProgress } from './benchmark-model'
import { useNow } from './useNow'

/**
 * Shows how far an active run is and offers to cancel it. The bar fills with the time budget used, because the
 * agent does not report finer progress. A run that was asked to stop says so and cannot be cancelled again.
 * @param run The queued or running run.
 * @param busy Whether another request is in flight.
 * @param onCancel Called when the user cancels the run.
 */
export default function BenchmarkProgress({
    run,
    busy,
    onCancel,
}: {
    run: BenchmarkRun
    busy: boolean
    onCancel: (runId: string) => void
}) {
    const now = useNow(1000, true)
    const progress = runProgress(run, now)
    const percent = progress.fraction === null ? null : Math.round(progress.fraction * 100)
    return (
        <div className='border-t border-[#262830] bg-[#121317]/90 px-3.5 py-2.5' data-testid='benchmark-progress'>
            <div className='flex flex-wrap items-center justify-between gap-2'>
                <p role='status' className='inline-flex items-center gap-2 text-xs text-[#e2e3e8]'>
                    <LuLoaderCircle className='size-3.5 shrink-0 animate-spin text-primary' aria-hidden='true' />
                    <span>{progress.label}</span>
                </p>
                <button
                    type='button'
                    disabled={busy || run.cancelRequested}
                    onClick={() => onCancel(run.id)}
                    className='inline-flex h-7 items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 text-xs text-rose-200 transition-colors hover:bg-rose-500/20 disabled:opacity-50'
                >
                    <LuSquare className='size-3' aria-hidden='true' />
                    <span>{run.cancelRequested ? 'Cancelling…' : 'Cancel run'}</span>
                </button>
            </div>
            <div
                role='progressbar'
                aria-label='Benchmark progress'
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent ?? undefined}
                className='mt-2 h-1.5 overflow-hidden rounded-full bg-[#23252c]'
            >
                <div
                    className={`h-full rounded-full bg-primary transition-[width] ${percent === null ? 'w-1/3 animate-pulse' : ''}`}
                    style={percent === null ? undefined : { width: `${percent}%` }}
                />
            </div>
        </div>
    )
}
