'use client'

import { fmt } from '../data'

export interface ProcessTransferProps {
    received?: number
    sent?: number
    unit: 'B' | 'B/s'
    labels: readonly [string, string]
}

export default function ProcessTransfer({ received, sent, unit, labels }: ProcessTransferProps) {
    if (received == null && sent == null) {
        return (
            <span className='text-muted-foreground' title='Unavailable' aria-label='Unavailable'>
                —
            </span>
        )
    }

    return (
        <div className='flex items-center gap-1.5'>
            <span className='text-cyan-300' title={labels[0]}>
                ↓{fmt(received, unit)}
            </span>
            <span className='text-amber-300' title={labels[1]}>
                ↑{fmt(sent, unit)}
            </span>
        </div>
    )
}
