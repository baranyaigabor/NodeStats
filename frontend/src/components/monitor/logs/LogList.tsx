'use client'

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { LogEntry, LogLineEntry } from './log-entries'
import { LOG_FOLLOW_THRESHOLD_PX, LOG_ROW_HEIGHT_PX, LOG_ROW_OVERSCAN } from './log-limits'
import { describeSkipped } from './log-messages'
import { isAtEnd, visibleWindow } from './virtual-window'

const DEFAULT_VIEWPORT_PX = 360
const SOURCE_HUE_SPREAD = 360
const SOURCE_SATURATION = '55%'
const SOURCE_LIGHTNESS = '68%'

function sourceColor(source: string): string {
    let hash = 0
    for (let index = 0; index < source.length; index++) hash = (hash * 31 + source.charCodeAt(index)) >>> 0
    return `hsl(${hash % SOURCE_HUE_SPREAD} ${SOURCE_SATURATION} ${SOURCE_LIGHTNESS})`
}

function pad(value: number, width: number): string {
    return String(value).padStart(width, '0')
}

function clockTime(timeMs: number): string {
    if (Number.isNaN(timeMs)) return '--:--:--.---'
    const at = new Date(timeMs)
    return `${pad(at.getHours(), 2)}:${pad(at.getMinutes(), 2)}:${pad(at.getSeconds(), 2)}.${pad(at.getMilliseconds(), 3)}`
}

function LineRow({ entry, showSource }: { entry: LogLineEntry; showSource: boolean }) {
    return (
        <div className='log-row' data-level={entry.level} data-stream={entry.stream} data-sequence={entry.sequence}>
            <span className='log-time'>{clockTime(entry.timeMs)}</span>
            {showSource && (
                <span className='log-source' style={{ color: sourceColor(entry.source) }} title={entry.source}>
                    {entry.source}
                </span>
            )}
            <span className='log-text'>{entry.text}</span>
            {entry.truncated && (
                <span className='log-cut' title='This line was shortened'>
                    …
                </span>
            )}
        </div>
    )
}

function Row({ entry, showSource }: { entry: LogEntry; showSource: boolean }) {
    if (entry.kind === 'skipped') {
        return (
            <div className='log-row log-row-skipped' role='note' data-reason={entry.reason}>
                {describeSkipped(entry)}
            </div>
        )
    }
    return <LineRow entry={entry} showSource={showSource} />
}

/**
 * Virtual list of log entries. Only the rows near the viewport exist in the page, so a full buffer costs the same
 * as a short one. With `follow` on, the list stays at the newest line, and scrolling up turns it off.
 * @param props.entries Entries to show, oldest first.
 * @param props.follow Whether the list sticks to the newest line.
 * @param props.onFollowChange Called when the user scrolls away from or back to the end.
 * @param props.showSources Whether each line carries its source label.
 * @param props.label Accessible name of the list.
 * @param props.empty Text shown while there is nothing to list.
 */
export default function LogList({
    entries,
    follow,
    onFollowChange,
    showSources,
    label,
    empty,
}: {
    entries: readonly LogEntry[]
    follow: boolean
    onFollowChange: (follow: boolean) => void
    showSources: boolean
    label: string
    empty: string
}) {
    const viewport = useRef<HTMLDivElement>(null)
    const [scrollTop, setScrollTop] = useState(0)
    const [height, setHeight] = useState(DEFAULT_VIEWPORT_PX)
    const rows = visibleWindow({
        count: entries.length,
        rowHeight: LOG_ROW_HEIGHT_PX,
        scrollTop,
        viewportHeight: height,
        overscan: LOG_ROW_OVERSCAN,
    })

    useEffect(() => {
        const element = viewport.current
        if (!element) return
        const measure = () => setHeight(element.clientHeight || DEFAULT_VIEWPORT_PX)
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(element)
        return () => observer.disconnect()
    }, [])

    useLayoutEffect(() => {
        const element = viewport.current
        if (!element || !follow) return
        element.scrollTop = element.scrollHeight
        setScrollTop(element.scrollTop)
    }, [follow, entries, height])

    const onScroll = useCallback(() => {
        const element = viewport.current
        if (!element) return
        setScrollTop(element.scrollTop)
        const atEnd = isAtEnd(
            { scrollTop: element.scrollTop, viewportHeight: element.clientHeight, scrollHeight: element.scrollHeight },
            LOG_FOLLOW_THRESHOLD_PX,
        )
        if (atEnd !== follow) onFollowChange(atEnd)
    }, [follow, onFollowChange])

    return (
        <div
            ref={viewport}
            className='log-viewport'
            role='log'
            aria-label={label}
            aria-live='off'
            aria-rowcount={entries.length}
            tabIndex={0}
            onScroll={onScroll}
        >
            {entries.length === 0 ? (
                <p className='log-empty'>{empty}</p>
            ) : (
                <div className='log-canvas' style={{ height: rows.totalHeight }}>
                    <div className='log-rows' style={{ transform: `translateY(${rows.offset}px)` }}>
                        {entries.slice(rows.start, rows.end).map((entry) => (
                            <Row key={entry.key} entry={entry} showSource={showSources} />
                        ))}
                    </div>
                </div>
            )}
        </div>
    )
}
