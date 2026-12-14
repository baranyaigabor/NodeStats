'use client'

import { LuCircleAlert, LuInfo, LuTriangleAlert } from 'react-icons/lu'
import type { NoticeTone, ViewerNotice } from './log-messages'

const ICONS = { info: LuInfo, warn: LuTriangleAlert, danger: LuCircleAlert } satisfies Record<NoticeTone, unknown>

/**
 * Message about the stream: why it ended, why it could not start, or what the viewer is doing to recover. A
 * blocking problem is announced as an alert, everything else politely.
 * @param props.notice Title, detail and tone.
 * @param props.onStartAgain Starts a new stream. The button shows only when starting again makes sense.
 */
export default function LogNotice({ notice, onStartAgain }: { notice: ViewerNotice; onStartAgain: () => void }) {
    const Icon = ICONS[notice.tone]
    return (
        <div className='log-notice' data-tone={notice.tone} role={notice.tone === 'danger' ? 'alert' : 'status'}>
            <Icon aria-hidden='true' />
            <div>
                <b>{notice.title}</b>
                <p>{notice.detail}</p>
            </div>
            {notice.canStartAgain && (
                <button type='button' className='outline-btn' onClick={onStartAgain}>
                    Start new stream
                </button>
            )}
        </div>
    )
}
