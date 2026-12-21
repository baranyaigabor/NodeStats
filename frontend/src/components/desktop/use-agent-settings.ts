'use client'

import { useCallback, useEffect, useState } from 'react'
import { desktopPlatform } from '@/lib/native/desktop'
import type {
    AgentSettingsBridge,
    AgentSettingsFieldError,
    AgentSettingsPaired,
    AgentSettingsPatch,
    AgentSettingsState,
} from '@/lib/native/agent-settings'
import {
    applyPhase,
    clampNotices,
    pendingOf,
    reportedRevision,
    type ApplyPhase,
    type PendingApply,
} from './agent-settings-model'

/** How often the page asks the local collector whether it reports the new policy revision. */
const POLL_MS = 1_000

/** What the settings section renders. */
export interface AgentSettingsView {
    readonly status: 'loading' | 'ready' | 'unavailable' | 'error'
    /** The settings of the local collector, the authoritative copy. */
    readonly state?: AgentSettingsState
    /** The paired collector of the signed in account, when there is one. */
    readonly paired: AgentSettingsPaired | null
    readonly busy: boolean
    /** Keys the agent refused in the last change. */
    readonly errors: readonly AgentSettingsFieldError[]
    /** Sentences about the last change: moved numbers, a declined confirmation, a restart. */
    readonly notices: readonly string[]
    /** `undefined` until a change was stored. */
    readonly phase?: ApplyPhase
    /** Why reading or storing failed. */
    readonly failure?: string
    /**
     * Stores a change.
     * @returns Whether the agent accepted it.
     */
    apply(patch: AgentSettingsPatch): Promise<boolean>
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : 'The settings could not be read.'
}

/**
 * Reads and changes the agent settings of this machine through the desktop shell. A stored change stays in the
 * `applying` phase until the local collector reports the new policy revision, or, for a key that does not change the
 * revision, until the agent had time to read the file again.
 */
export function useAgentSettings(): AgentSettingsView {
    const [bridge, setBridge] = useState<AgentSettingsBridge>()
    const [availabilityKnown, setAvailabilityKnown] = useState(false)
    const [state, setState] = useState<AgentSettingsState>()
    const [paired, setPaired] = useState<AgentSettingsPaired | null>(null)
    const [busy, setBusy] = useState(false)
    const [errors, setErrors] = useState<readonly AgentSettingsFieldError[]>([])
    const [notices, setNotices] = useState<readonly string[]>([])
    const [failure, setFailure] = useState<string>()
    const [pending, setPending] = useState<PendingApply>()
    const [phase, setPhase] = useState<ApplyPhase>()

    useEffect(() => {
        setBridge(desktopPlatform()?.agentSettings)
        setAvailabilityKnown(true)
    }, [])

    useEffect(() => {
        if (!bridge) return
        let active = true
        void bridge
            .read()
            .then((read) => {
                if (!active) return
                setState(read.local)
                setPaired(read.paired)
            })
            .catch((error: unknown) => {
                if (active) setFailure(messageOf(error))
            })
        return () => {
            active = false
        }
    }, [bridge])

    useEffect(() => {
        const platform = desktopPlatform()
        if (!pending || !platform) return
        let active = true
        const check = async () => {
            const snapshot = await platform.localSnapshot().catch(() => undefined)
            if (!active) return
            const next = applyPhase(pending, reportedRevision(snapshot?.sections), Date.now())
            setPhase(next)
            if (next !== 'applying') clearInterval(timer)
        }
        const timer = setInterval(() => void check(), POLL_MS)
        void check()
        return () => {
            active = false
            clearInterval(timer)
        }
    }, [pending])

    const apply = useCallback(
        async (patch: AgentSettingsPatch): Promise<boolean> => {
            if (!bridge) return false
            setBusy(true)
            setFailure(undefined)
            try {
                const result = await bridge.apply(patch)
                setState(result.local)
                if (!result.ok) {
                    setErrors(result.errors ?? [])
                    setNotices(result.cancelled ? ['The change was not made: the confirmation was declined.'] : [])
                    return false
                }
                setErrors([])
                setPaired(result.paired)
                setNotices([
                    ...clampNotices(result),
                    ...(result.restart.local || result.restart.paired
                        ? ['This change takes effect after the collector restarts.']
                        : []),
                    ...(result.replacedInvalidOverlay
                        ? ['The previous settings file was invalid and was replaced.']
                        : []),
                ])
                setPending(pendingOf(result, Date.now()))
                setPhase('applying')
                return true
            } catch (error) {
                setFailure(messageOf(error))
                return false
            } finally {
                setBusy(false)
            }
        },
        [bridge],
    )

    const status = !availabilityKnown
        ? 'loading'
        : !bridge
          ? 'unavailable'
          : state
            ? 'ready'
            : failure
              ? 'error'
              : 'loading'
    return { status, state, paired, busy, errors, notices, phase, failure, apply }
}
