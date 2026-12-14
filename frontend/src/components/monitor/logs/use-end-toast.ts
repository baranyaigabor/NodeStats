'use client'

import { useEffect } from 'react'
import { toast } from 'sonner'
import type { StreamStatus } from './log-stream-types'
import { toastFor } from './log-view-model'

const END_TOAST_MS = 10_000

/**
 * Announces a stream that was closed because access was taken away, in a toast that stays when the panel leaves.
 * One toast exists per view, so a repeated status never stacks messages.
 * @param scope Identifies the view, for example the node and the workload.
 * @param status Status of the connection.
 */
export function useEndToast(scope: string, status: StreamStatus): void {
    useEffect(() => {
        const message = toastFor(status)
        if (message)
            toast.error(message.title, {
                id: `log-end:${scope}`,
                description: message.description,
                duration: END_TOAST_MS,
            })
    }, [scope, status])
}
