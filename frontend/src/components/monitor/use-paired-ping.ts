'use client'

import { useEffect, useState } from 'react'
import { monitor, type Reading, type Sample } from './data'
import { pingOf } from './paired-ping'

/** Shortest wait between two reads of the paired node. */
const MIN_PING_POLL_MS = 2000

/**
 * Reads the ping of the node paired with the local machine while the workspace is active. The reading is dropped when
 * the paired node changes or goes away, so an old value never outlives its source.
 * @param pairedNodeId Id of the paired account node, `undefined` when there is none.
 * @param active Whether the workspace is visible and the view wants the reading.
 * @param refreshMs Refresh interval of the view.
 */
export function usePairedPing(
    pairedNodeId: string | undefined,
    active: boolean,
    refreshMs: number,
): Reading | undefined {
    const [read, setRead] = useState<{ nodeId: string; ping: Reading | undefined }>()
    useEffect(() => {
        if (!pairedNodeId || !active) return
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        async function poll(nodeId: string) {
            try {
                const sample = await monitor<Sample>(`/nodes/${nodeId}/live`, 'GET', undefined, controller.signal)
                if (!controller.signal.aborted) setRead({ nodeId, ping: pingOf(sample.metrics) })
            } catch {
                if (!controller.signal.aborted) setRead({ nodeId, ping: undefined })
            } finally {
                if (!controller.signal.aborted)
                    timer = setTimeout(() => void poll(nodeId), Math.max(MIN_PING_POLL_MS, refreshMs))
            }
        }
        void poll(pairedNodeId)
        return () => {
            controller.abort()
            if (timer !== undefined) clearTimeout(timer)
        }
    }, [pairedNodeId, active, refreshMs])
    return read && read.nodeId === pairedNodeId ? read.ping : undefined
}
