'use client'

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { MONITOR_REFRESH_DEFAULT_MS } from '@fullstack-starter/shared'
import { useWorkspaceVisibility } from '@/components/monitor/useWorkspaceVisibility'
import { useSession } from '@/lib/use-session'
import { MIN_SECTION_POLL_MS } from './section-freshness'
import { sameScope, type Poller, type PollState } from './section-poller'

const SIGNED_OUT_SCOPE = 'signed-out'

/** Options shared by the section hooks. */
export interface SectionHookOptions {
    /** Stops polling while `false`, for example for a collapsed panel. Defaults to `true`. */
    enabled?: boolean
    /** Refresh interval of the visible node that the cadence follows. Defaults to the node default. */
    refreshMs?: number
    /** Reads the local desktop machine through the desktop shell instead of the section API. Defaults to `false`. */
    local?: boolean
}

/** Refresh settings a poller reads lazily, so a changed interval does not restart it. */
export interface PollSettings {
    /** Reads the delay of a healthy read. */
    baseDelayMs(): number
    /** Reads the refresh interval of the visible node. */
    refreshMs(): number
}

/**
 * Identity of the signed-in account. Section data is account bound, so a different account always starts
 * from a fresh poller and never sees the state of the previous one.
 */
export function useAccountScope(): string {
    const { data } = useSession()
    return data?.user.id ?? SIGNED_OUT_SCOPE
}

/**
 * Creates the poller of a scope and replaces it when the scope changes. A new poller starts in the `loading`
 * state, which is how an account or node switch drops the old data.
 * @param scope Values that identify the resource: transport, account, node and section.
 * @param create Builds the poller for the scope.
 */
export function useScopedPoller<Value>(scope: readonly unknown[], create: () => Poller<Value>): Poller<Value> {
    const [slot, setSlot] = useState(() => ({ scope, poller: create() }))
    if (sameScope(slot.scope, scope)) return slot.poller
    const next = { scope, poller: create() }
    setSlot(next)
    return next.poller
}

/**
 * Keeps the latest refresh interval in a ref and tells whether the poller may run: it may not while the
 * workspace is hidden, minimized or disabled by the caller.
 * @param options Options of the hook.
 */
export function usePollSettings(options: SectionHookOptions): { settings: PollSettings; enabled: boolean } {
    const refreshMs = options.refreshMs ?? MONITOR_REFRESH_DEFAULT_MS
    const latest = useRef(refreshMs)
    const visible = useWorkspaceVisibility()
    useEffect(() => {
        latest.current = refreshMs
    }, [refreshMs])
    const [settings] = useState<PollSettings>(() => ({
        refreshMs: () => latest.current,
        baseDelayMs: () => Math.max(latest.current, MIN_SECTION_POLL_MS),
    }))
    return { settings, enabled: (options.enabled ?? true) && visible }
}

/**
 * Runs a poller while it is enabled and returns its state.
 * @param poller Poller to run.
 * @param enabled Whether the poller may run.
 */
export function usePollerState<Value>(poller: Poller<Value>, enabled: boolean): PollState<Value> {
    useEffect(() => {
        if (!enabled) return
        poller.start()
        return () => poller.stop()
    }, [poller, enabled])
    return useSyncExternalStore(poller.subscribe, poller.getSnapshot, poller.getSnapshot)
}
