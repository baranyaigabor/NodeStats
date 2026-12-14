'use client'

import { type CleanupJob } from '@fullstack-starter/shared'
import { totalsLine } from './cleanup-model'

const VISIBLE_JOBS = 6

const MODE_LABELS = { dryRun: 'Dry run', execute: 'Cleanup' } as const

/**
 * The recent cleanup jobs of a host, so the results of an earlier dry run or cleanup can be opened again.
 * @param jobs The jobs, newest first.
 * @param openId The job shown right now.
 * @param onOpen Called when the user opens a job.
 */
export default function CleanupJobHistory({
    jobs,
    openId,
    onOpen,
}: {
    jobs: readonly CleanupJob[]
    openId: string | undefined
    onOpen: (jobId: string) => void
}) {
    if (jobs.length === 0) return null
    return (
        <div className='border-t border-[#262830]'>
            <h3 className='px-3.5 pt-2.5 text-xs font-semibold tracking-tight text-foreground'>Recent jobs</h3>
            <ul aria-label='Cleanup jobs' className='divide-y divide-[#22242a]'>
                {jobs.slice(0, VISIBLE_JOBS).map((job) => (
                    <li
                        key={job.id}
                        data-job-id={job.id}
                        className='flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs'
                    >
                        <span className='grid gap-0.5'>
                            <span className='text-foreground'>
                                {MODE_LABELS[job.mode]} · {job.status} · {new Date(job.createdAt).toLocaleString()}
                            </span>
                            <span className='text-muted-foreground'>{totalsLine(job.totals)}</span>
                        </span>
                        <button
                            type='button'
                            disabled={job.id === openId}
                            onClick={() => onOpen(job.id)}
                            className='h-7 rounded-lg border border-[#33353e] bg-[#1d1f25] px-2.5 text-xs hover:bg-[#23252c] disabled:opacity-50'
                        >
                            {job.id === openId ? 'Shown' : 'Open'}
                        </button>
                    </li>
                ))}
            </ul>
        </div>
    )
}
