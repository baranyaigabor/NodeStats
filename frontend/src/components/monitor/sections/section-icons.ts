import type { IconType } from 'react-icons'
import { LuBan, LuCircleCheck, LuCircleHelp, LuClock, LuLock } from 'react-icons/lu'
import type { SectionState } from '@/lib/monitor/sections/section-model'

/** Icon of every section state. The record keeps the set exhaustive when a state is added. */
export const STATE_ICONS: Record<SectionState, IconType> = {
    current: LuCircleCheck,
    stale: LuClock,
    unknown: LuCircleHelp,
    denied: LuLock,
    unsupported: LuBan,
}
