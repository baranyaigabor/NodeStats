'use client'

import { fmt } from '../data'

export interface ProcessTransferProps {
    received?: number
    sent?: number
    receivedPartial?: boolean
    sentPartial?: boolean
    unit: 'B' | 'B/s'
    labels: readonly [string, string]
}

export default function ProcessTransfer({
    received,
    sent,
    receivedPartial = false,
    sentPartial = false,
    unit,
    labels,
}: ProcessTransferProps) {
    if (received == null && sent == null) {
        return (
            <span className='text-muted-foreground' title='Unavailable' aria-label='Unavailable'>
                —
            </span>
        )
    }

    const receivedPrefix = receivedPartial && received != null ? '≥' : ''
    const sentPrefix = sentPartial && sent != null ? '≥' : ''
    const receivedTitle = receivedPartial && received != null ? `${labels[0]} (lower bound; some missing)` : labels[0]
    const sentTitle = sentPartial && sent != null ? `${labels[1]} (lower bound; some missing)` : labels[1]

    return (
        <div className='flex items-center gap-1.5'>
            <span className='text-cyan-300' title={receivedTitle}>
                {receivedPrefix}↓{fmt(received, unit)}
            </span>
            <span className='text-amber-300' title={sentTitle}>
                {sentPrefix}↑{fmt(sent, unit)}
            </span>
        </div>
    )
}
