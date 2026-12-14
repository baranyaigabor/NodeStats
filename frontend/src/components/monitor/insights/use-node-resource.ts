'use client'

import { useCallback, useMemo } from 'react'
import { createPoller, type PollState, type Poller } from '@/lib/monitor/sections/section-poller'
import { MIN_SECTION_POLL_MS } from '@/lib/monitor/sections/section-freshness'
import {
    useAccountScope,
    usePollerState,
    usePollSettings,
    useScopedPoller,
} from '@/lib/monitor/sections/use-polled-sections'

/** Cadence of the server backed insight views. They change slowly, so they are read far less often than a sample. */
export const INSIGHT_POLL_MS = 15_000

/** What a polled server resource shows. A failed refresh keeps the last value and sets `failure`. */
export interface NodeResource<Value> {
    readonly status: 'loading' | 'ready' | 'error'
    readonly value?: Value
    /** Time the value arrived in epoch milliseconds. */
    readonly fetchedAt?: number
    /** Message of the read that failed and left nothing to show. */
    readonly error?: string
    /** Message of a refresh that failed while the panel keeps the last value. */
    readonly failure?: string
    /** Reads the resource again now, for example after a change the viewer made. */
    readonly reload: () => void
}

/** Options of {@link useNodeResource}. */
export interface NodeResourceOptions {
    /** Stops polling while `false`. Nothing is read while the workspace is hidden either. */
    readonly enabled?: boolean
    /** Delay between two reads, {@link INSIGHT_POLL_MS} by default. */
    readonly intervalMs?: number
}

/**
 * Turns the state of a poller into the read model of a resource.
 * @param state State of the poller.
 * @param reload Function that reads the resource again.
 */
export function toNodeResource<Value>(state: PollState<Value>, reload: () => void): NodeResource<Value> {
    switch (state.status) {
        case 'loading':
            return { status: 'loading', reload }
        case 'error':
            return { status: 'error', error: state.message, reload }
        case 'ready':
            return {
                status: 'ready',
                value: state.last.value,
                fetchedAt: state.last.fetchedAt,
                failure: state.failure,
                reload,
            }
        default: {
            const unreachable: never = state
            return unreachable
        }
    }
}

function restart<Value>(poller: Poller<Value>, enabled: boolean): void {
    if (!enabled) return
    poller.stop()
    poller.start()
}

/**
 * Reads a server resource of the signed-in account and keeps it fresh. Nothing is read while the workspace is
 * hidden or the hook is disabled, a failed refresh keeps the last value, and a different account or scope starts
 * from an empty state.
 * @param scope Values that identify the resource, for example the node id and the query. The loader may use
 * only these values.
 * @param load Reads the resource once and honors the abort signal.
 * @param options Polling options.
 */
export function useNodeResource<Value>(
    scope: readonly unknown[],
    load: (signal: AbortSignal) => Promise<Value>,
    options: NodeResourceOptions = {},
): NodeResource<Value> {
    const account = useAccountScope()
    const delayMs = Math.max(options.intervalMs ?? INSIGHT_POLL_MS, MIN_SECTION_POLL_MS)
    const { enabled } = usePollSettings({ enabled: options.enabled })
    const poller = useScopedPoller([account, ...scope], () =>
        createPoller<Value>({ load, nextDelayMs: () => delayMs, baseDelayMs: () => delayMs }),
    )
    const state = usePollerState(poller, enabled)
    const reload = useCallback(() => restart(poller, enabled), [poller, enabled])
    return useMemo(() => toNodeResource(state, reload), [state, reload])
}
