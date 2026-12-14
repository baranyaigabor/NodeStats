'use client'

import { useCallback, useEffect, useRef, useState, type Ref } from 'react'
import { LuScrollText } from 'react-icons/lu'
import { copyText, downloadText, exportFileName, formatEntries } from './log-export'
import { LOG_DEFAULT_WINDOW_SECONDS } from './log-limits'
import { describeStatus, emptyText, isRunning, noticeFor, summarize } from './log-view-model'
import type { LogViewerController, LogViewerSnapshot } from './log-viewer-controller'
import LogFilterBar from './LogFilterBar'
import LogList from './LogList'
import LogNotice from './LogNotice'
import LogToolbar from './LogToolbar'
import './logs.css'

/** Props of {@link LogViewer}. */
export interface LogViewerProps {
    readonly controller: LogViewerController
    readonly snapshot: LogViewerSnapshot
    /** Name of the workload, for the empty text and the export file name. */
    readonly workloadName: string
    /** Increases to ask the viewer to start a stream, for example from the command palette. */
    readonly startSignal: number
    readonly rootRef?: Ref<HTMLDivElement>
}

function windowEndText(windowEndsAt: number | undefined): string | undefined {
    if (windowEndsAt === undefined) return undefined
    return `Window ends ${new Date(windowEndsAt).toLocaleTimeString()}`
}

/**
 * The log view of one workload: controls, filter, status and the virtual list of lines. All state lives in the
 * controller, the component only draws its snapshot and forwards the user's actions.
 * @param props See {@link LogViewerProps}.
 */
export default function LogViewer({ controller, snapshot, workloadName, startSignal, rootRef }: LogViewerProps) {
    const { status, buffer, filter, filterError } = snapshot
    const [follow, setFollow] = useState(true)
    const [windowSeconds, setWindowSeconds] = useState(LOG_DEFAULT_WINDOW_SECONDS)
    const running = isRunning(status)
    const handledSignal = useRef(startSignal)

    const start = useCallback(() => {
        setFollow(true)
        controller.start(windowSeconds)
    }, [controller, windowSeconds])

    useEffect(() => {
        if (startSignal === handledSignal.current) return
        handledSignal.current = startSignal
        if (!isRunning(controller.getSnapshot().status)) start()
    }, [startSignal, controller, start])

    const badge = describeStatus(status)
    const notice = noticeFor(status)
    const endsAt = status.phase === 'live' ? windowEndText(status.windowEndsAt) : undefined

    return (
        <div ref={rootRef} className='log-viewer' data-phase={status.phase}>
            <LogToolbar
                running={running}
                hasLines={buffer.lines > 0}
                paused={buffer.paused}
                heldCount={buffer.held + buffer.heldSkipped}
                follow={follow}
                windowSeconds={windowSeconds}
                hasVisible={buffer.visible.length > 0}
                onStart={start}
                onStop={() => controller.stop()}
                onPause={() => controller.pause()}
                onResume={() => controller.resume()}
                onFollowChange={setFollow}
                onWindowChange={setWindowSeconds}
                onClear={() => controller.clear()}
                onCopy={() => copyText(formatEntries(buffer.visible))}
                onExport={() => downloadText(exportFileName(workloadName, new Date()), formatEntries(buffer.visible))}
            />
            <LogFilterBar
                filter={filter}
                error={filterError}
                sources={buffer.sources}
                onChange={(next) => controller.setFilter(next)}
            />
            <div className='log-status' role='status'>
                <span className='log-badge' data-tone={badge.tone}>
                    <LuScrollText aria-hidden='true' />
                    {badge.label}
                </span>
                <span className='log-counts'>{summarize(buffer, filter).join(' · ')}</span>
                {endsAt && <span className='log-counts'>{endsAt}</span>}
            </div>
            {notice && <LogNotice notice={notice} onStartAgain={start} />}
            <LogList
                entries={buffer.visible}
                follow={follow}
                onFollowChange={setFollow}
                showSources={buffer.sources.length > 1}
                label={`Log of ${workloadName}`}
                empty={emptyText(status, buffer, workloadName)}
            />
        </div>
    )
}
