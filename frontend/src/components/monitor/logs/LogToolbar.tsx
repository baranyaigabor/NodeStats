'use client'

import { useEffect, useRef, useState } from 'react'
import { LuArrowDownToLine, LuCheck, LuCopy, LuDownload, LuPause, LuPlay, LuSquare, LuTrash2 } from 'react-icons/lu'
import { LOG_WINDOW_CHOICES_SECONDS } from './log-limits'

const COPIED_FLASH_MS = 1_500

function windowLabel(seconds: number): string {
    return seconds < 120 ? `${seconds} s` : `${seconds / 60} min`
}

/** What the toolbar shows and does. The viewer owns the state, the toolbar only draws it. */
export interface LogToolbarProps {
    /** Whether a stream is connecting, live or reconnecting. */
    readonly running: boolean
    /** Whether the view already holds lines that starting a new stream would clear. */
    readonly hasLines: boolean
    readonly paused: boolean
    readonly heldCount: number
    readonly follow: boolean
    readonly windowSeconds: number
    /** Whether there is anything to copy or export. */
    readonly hasVisible: boolean
    onStart(): void
    onStop(): void
    onPause(): void
    onResume(): void
    onFollowChange(follow: boolean): void
    onWindowChange(seconds: number): void
    onClear(): void
    /** Copies the visible lines, resolving to whether the browser accepted them. */
    onCopy(): Promise<boolean>
    onExport(): void
}

/**
 * Buttons of the log view: start or stop, window length, pause, follow, clear, copy and export.
 * @param props See {@link LogToolbarProps}.
 */
export default function LogToolbar(props: LogToolbarProps) {
    const { running, paused, follow } = props
    const [copied, setCopied] = useState<boolean | null>(null)
    const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
    useEffect(() => () => clearTimeout(timer.current), [])

    async function copy() {
        const accepted = await props.onCopy()
        setCopied(accepted)
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setCopied(null), COPIED_FLASH_MS)
    }

    return (
        <div className='log-toolbar' role='toolbar' aria-label='Log controls'>
            {running ? (
                <button type='button' className='outline-btn' onClick={props.onStop}>
                    <LuSquare aria-hidden='true' />
                    Stop
                </button>
            ) : (
                <>
                    <button
                        type='button'
                        className='primary-btn'
                        onClick={props.onStart}
                        title={props.hasLines ? 'Starting a new stream clears the lines in view' : undefined}
                    >
                        <LuPlay aria-hidden='true' />
                        {props.hasLines ? 'Start new stream' : 'Start streaming'}
                    </button>
                    <label className='log-window'>
                        <span>Window</span>
                        <select
                            className='outline-btn'
                            value={props.windowSeconds}
                            onChange={(event) => props.onWindowChange(Number(event.target.value))}
                        >
                            {LOG_WINDOW_CHOICES_SECONDS.map((seconds) => (
                                <option key={seconds} value={seconds}>
                                    {windowLabel(seconds)}
                                </option>
                            ))}
                        </select>
                    </label>
                </>
            )}
            <span className='log-toolbar-gap' aria-hidden='true' />
            <button
                type='button'
                className='outline-btn'
                aria-pressed={paused}
                onClick={paused ? props.onResume : props.onPause}
            >
                {paused ? <LuPlay aria-hidden='true' /> : <LuPause aria-hidden='true' />}
                {paused ? (props.heldCount > 0 ? `Resume (${props.heldCount} new)` : 'Resume') : 'Pause'}
            </button>
            <button
                type='button'
                className='outline-btn'
                aria-pressed={follow}
                onClick={() => props.onFollowChange(!follow)}
                title='Keep the view at the newest line'
            >
                <LuArrowDownToLine aria-hidden='true' />
                Follow
            </button>
            <button type='button' className='outline-btn' onClick={props.onClear} disabled={!props.hasLines}>
                <LuTrash2 aria-hidden='true' />
                Clear
            </button>
            <span className='log-toolbar-gap' aria-hidden='true' />
            <button type='button' className='outline-btn' onClick={() => void copy()} disabled={!props.hasVisible}>
                {copied === true ? <LuCheck aria-hidden='true' /> : <LuCopy aria-hidden='true' />}
                {copied === true ? 'Copied' : copied === false ? 'Copy failed' : 'Copy'}
            </button>
            <button type='button' className='outline-btn' onClick={props.onExport} disabled={!props.hasVisible}>
                <LuDownload aria-hidden='true' />
                Export
            </button>
        </div>
    )
}
