'use client'

import { useId } from 'react'
import { LuTrendingUp } from 'react-icons/lu'
import { formatMemoryBytes, type MemoryGrowthSuspect } from '@fullstack-starter/shared'
import { useSession } from '@/lib/use-session'
import { MemoryTrendLine } from './MemoryTrendLine'
import { useMemorySuspects } from './memory-growth-client'
import { fitQuality, growthLabel, workloadSuspect } from './memory-growth-format'

/** Label of the chip, shared with the palette wording. */
export const MEMORY_GROWTH_CHIP_LABEL = 'Possible memory growth'

/**
 * Chip that flags a workload whose memory keeps growing. It shows the growth per hour and the fitted window, a small
 * trend line, and explains the fit quality in a tooltip that opens on hover and on keyboard focus.
 * @param props.suspect Measured fit of the workload or process.
 */
export function MemoryGrowthChip({ suspect }: { suspect: MemoryGrowthSuspect }) {
    const tooltipId = useId()
    const { fit } = suspect
    return (
        <span className='group relative inline-flex'>
            <button
                type='button'
                aria-describedby={tooltipId}
                className='inline-flex items-center gap-2 rounded-full border border-[#ebc185]/40 bg-[#ebc185]/10 px-3 py-1 text-xs text-[#ebc185] outline-offset-2'
            >
                <LuTrendingUp aria-hidden='true' className='size-3.5' />
                <span>{MEMORY_GROWTH_CHIP_LABEL}</span>
                <strong className='font-medium'>{growthLabel(fit)}</strong>
                <MemoryTrendLine trend={suspect.trend} />
            </button>
            <span
                id={tooltipId}
                role='tooltip'
                className='pointer-events-none invisible absolute left-0 top-full z-10 mt-2 grid w-max max-w-[20rem] gap-1 rounded-lg border border-border bg-card px-3 py-2 text-xs text-foreground shadow-lg group-focus-within:visible group-hover:visible'
            >
                <span className='font-medium'>Linear fit of the memory in use</span>
                <span className='text-muted-foreground'>{fitQuality(fit)}</span>
                <span className='text-muted-foreground'>Latest reading {formatMemoryBytes(fit.latestBytes)}</span>
            </span>
        </span>
    )
}

/**
 * Shows the memory growth chip of one workload when the account's history flags it. It renders nothing for a
 * workload without growth, while the history loads, and when the server cannot answer.
 * @param props.nodeId Node that reports the workload.
 * @param props.workloadId Workload identifier such as `workload.docker.<id>`.
 */
export function MemoryGrowthBadge({ nodeId, workloadId }: { nodeId: string; workloadId: string }) {
    const suspect = workloadSuspect(useMemorySuspects(useSession().data?.user.id), nodeId, workloadId)
    return suspect ? (
        <div className='mb-3 flex'>
            <MemoryGrowthChip suspect={suspect} />
        </div>
    ) : null
}
