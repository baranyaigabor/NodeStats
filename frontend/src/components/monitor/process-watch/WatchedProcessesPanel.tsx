'use client'

import { useMemo } from 'react'
import { LuEye, LuEyeOff } from 'react-icons/lu'
import { ProcessSampleSchema } from '@fullstack-starter/shared'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import { fmt } from '../data'
import PayloadNotice from '../sections/PayloadNotice'
import type { SectionPanelProps } from '../sections/section-types'
import { PROCESS_SAMPLE_SECTION } from './process-watch-panel'
import { WATCH_LIMIT_REASON, buildProcessSelector, type ProcessSelectorView } from './process-watch-model'
import { useProcessWatches, type ProcessWatchController } from './useProcessWatches'

const BUTTON_CLASS =
    'inline-flex h-7 items-center gap-1.5 rounded-lg border border-[#33353e] bg-[#1d1f25] px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-[#262830] disabled:cursor-not-allowed disabled:opacity-50'

function WatchButton({
    name,
    watchId,
    blockedReason,
    controller,
}: {
    name: string
    watchId: string | undefined
    blockedReason: string | undefined
    controller: ProcessWatchController
}) {
    const watched = watchId !== undefined
    const working = controller.pending === (watchId ?? name)
    const Icon = watched ? LuEyeOff : LuEye
    return (
        <button
            type='button'
            className={BUTTON_CLASS}
            disabled={controller.pending !== undefined || (!watched && blockedReason !== undefined)}
            aria-label={`${watched ? 'Stop watching' : 'Watch'} ${name}`}
            title={!watched ? blockedReason : undefined}
            onClick={() => void (watched ? controller.unwatch(watchId) : controller.watch(name))}
        >
            <Icon className='size-3.5' aria-hidden='true' />
            <span>{working ? 'Working…' : watched ? 'Stop watching' : 'Watch'}</span>
        </button>
    )
}

function SampleRows({ view, controller }: { view: ProcessSelectorView; controller: ProcessWatchController }) {
    const blockedReason = view.limitReached ? WATCH_LIMIT_REASON : undefined
    if (view.rows.length === 0) {
        return <p className='text-xs text-muted-foreground'>The latest sample lists no processes.</p>
    }
    return (
        <ul aria-label='Processes of the latest sample' className='grid gap-1'>
            {view.rows.map((row) => (
                <li
                    key={row.name}
                    data-process={row.name}
                    data-watched={row.watchId !== undefined}
                    className='flex items-center justify-between gap-3 rounded-lg border border-[#262830] bg-[#16171c]/80 px-3 py-1.5 text-xs'
                >
                    <span className='grid min-w-0'>
                        <b className='truncate font-medium text-foreground'>{row.name}</b>
                        <small className='text-muted-foreground'>
                            {fmt(row.memoryBytes, 'B')}
                            {row.instances > 1 ? ` · largest of ${row.instances} processes` : ''}
                        </small>
                    </span>
                    <WatchButton
                        name={row.name}
                        watchId={row.watchId}
                        blockedReason={blockedReason}
                        controller={controller}
                    />
                </li>
            ))}
        </ul>
    )
}

function UnseenRows({ view, controller }: { view: ProcessSelectorView; controller: ProcessWatchController }) {
    if (view.unseen.length === 0) return null
    return (
        <div className='grid gap-1'>
            <p className='text-xs text-muted-foreground'>
                Watched, but not among the busiest processes of the latest sample. A missing process is not treated as
                exited.
            </p>
            <ul aria-label='Watched processes outside the latest sample' className='grid gap-1'>
                {view.unseen.map((watch) => (
                    <li
                        key={watch.id}
                        data-process={watch.name}
                        data-watched='true'
                        className='flex items-center justify-between gap-3 rounded-lg border border-[#262830] bg-[#16171c]/80 px-3 py-1.5 text-xs'
                    >
                        <b className='truncate font-medium text-foreground'>{watch.name}</b>
                        <WatchButton
                            name={watch.name}
                            watchId={watch.id}
                            blockedReason={undefined}
                            controller={controller}
                        />
                    </li>
                ))}
            </ul>
        </div>
    )
}

/**
 * Selector of the processes whose memory growth is followed on a host. It lists the busiest processes of the
 * latest `processSample` by name, with a button to watch or stop watching each one, and keeps the watches of
 * names that left the sample visible so they can be removed. The frame around it is drawn by the panel registry.
 * @param props.nodeId The host.
 * @param props.sections The `processSample` section.
 * @param props.active Whether the workspace is visible and should keep the watches fresh.
 */
export default function WatchedProcessesPanel({ nodeId, sections, active }: SectionPanelProps) {
    const sample = parseSectionPayload(sections[PROCESS_SAMPLE_SECTION], ProcessSampleSchema)
    const controller = useProcessWatches(nodeId, active)
    const watches = controller.state.status === 'ready' ? controller.state.watches : undefined
    const view = useMemo(
        () => (sample && watches ? buildProcessSelector(sample.processes, watches, nodeId) : undefined),
        [sample, watches, nodeId],
    )
    if (!sample)
        return (
            <PayloadNotice title='The process sample cannot be read'>
                This host reports a format the app does not understand yet.
            </PayloadNotice>
        )
    return (
        <div className='grid gap-3'>
            <p className='text-xs text-foreground'>
                Choose the processes whose memory growth Nodestats follows. The list shows the busiest processes of the
                latest sample, and a process that is not listed may still be running.
            </p>
            {controller.actionError && (
                <p role='alert' className='text-xs text-rose-300'>
                    {controller.actionError}
                </p>
            )}
            {controller.state.status === 'loading' && (
                <p role='status' className='text-xs text-muted-foreground'>
                    Loading the watched processes…
                </p>
            )}
            {controller.state.status === 'error' && (
                <p role='alert' className='text-xs text-rose-300'>
                    {controller.state.message}
                </p>
            )}
            {view && (
                <>
                    <p className='text-xs text-muted-foreground' data-testid='watch-count'>
                        Watching {view.watchCount} {view.watchCount === 1 ? 'process' : 'processes'} on this host.
                        {view.limitReached ? ` ${WATCH_LIMIT_REASON}` : ''}
                    </p>
                    <SampleRows view={view} controller={controller} />
                    <UnseenRows view={view} controller={controller} />
                </>
            )}
        </div>
    )
}
