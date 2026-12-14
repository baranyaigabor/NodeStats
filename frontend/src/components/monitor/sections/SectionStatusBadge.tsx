import type { IconType } from 'react-icons'
import { LuPuzzle } from 'react-icons/lu'
import type { SectionState } from '@/lib/monitor/sections/section-model'
import { STATE_ICONS } from './section-icons'
import { PARTIAL_DETAIL, type SectionStatusView } from './section-status-model'
import './sections.css'

function Pill({
    state,
    tone,
    label,
    detail,
    Icon,
}: Pick<SectionStatusView, 'tone' | 'label' | 'detail'> & {
    state: SectionState | 'partial'
    Icon: IconType
}) {
    return (
        <span className='live-state section-badge' data-state={state} data-tone={tone} title={detail}>
            <Icon aria-hidden='true' />
            {label}
            <span className='sr-only'>. {detail}</span>
        </span>
    )
}

/**
 * Badge with the state of a section: current, stale, never reported, permission missing or not available on
 * this platform. A partial section gets a second badge. The state is spelled out, never only colored, and the
 * detail sentence is the tooltip and the screen reader text.
 * @param props.status How the state is described, from `describeState` or `describeSection`.
 */
export default function SectionStatusBadge({ status }: { status: SectionStatusView }) {
    return (
        <span className='section-badges'>
            <Pill {...status} Icon={STATE_ICONS[status.state]} />
            {status.partial && (
                <Pill state='partial' tone='warn' label='Partial' detail={PARTIAL_DETAIL} Icon={LuPuzzle} />
            )}
        </span>
    )
}
