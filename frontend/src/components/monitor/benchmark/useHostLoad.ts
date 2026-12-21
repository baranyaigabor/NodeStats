import { useEffect, useState } from 'react'
import { liveMetricsFor } from './benchmark-series'
import { hostLoadOf, type HostLoad } from './host-load'

/** Time between two reads of the live sample while the start dialog is open. */
export const HOST_LOAD_POLL_MS = 5_000

/** What the start dialog knows about the load of the host. */
export type HostLoadState = { status: 'loading' } | { status: 'ready'; load: HostLoad } | { status: 'unavailable' }

const LOADING: HostLoadState = { status: 'loading' }

type Keyed = { key: string; state: HostLoadState }

/**
 * Reads the load of a host from its live sample while the start dialog is open, and again every few seconds, so the
 * dialog states what the host does at the moment the user decides. A host whose live sample cannot be read reads as
 * unavailable, never as idle.
 * @param nodeId The node.
 * @param local Whether the node is the local desktop machine.
 * @param enabled Whether the dialog is open.
 */
export function useHostLoad(nodeId: string, local: boolean, enabled: boolean): HostLoadState {
    const key = `${nodeId}:${local}`
    const [held, setHeld] = useState<Keyed>({ key, state: LOADING })

    useEffect(() => {
        if (!enabled) return
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        async function read() {
            const metrics = await liveMetricsFor(nodeId, local, controller.signal).catch(() => undefined)
            if (controller.signal.aborted) return
            setHeld({
                key,
                state: metrics ? { status: 'ready', load: hostLoadOf(metrics) } : { status: 'unavailable' },
            })
            timer = setTimeout(() => void read(), HOST_LOAD_POLL_MS)
        }
        void read()
        return () => {
            controller.abort()
            clearTimeout(timer)
        }
    }, [nodeId, local, enabled, key])

    return enabled && held.key === key ? held.state : LOADING
}
