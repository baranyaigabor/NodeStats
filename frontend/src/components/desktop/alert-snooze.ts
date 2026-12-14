import { useCallback, useEffect, useMemo, useState } from 'react'
import {
    clearLocalAlertMute,
    quickSnoozeLocalAlerts,
    snoozeLocalAlerts,
    type AlertPreferences,
    type LocalAlertMuteScope,
} from '@fullstack-starter/shared/workspace-panel'
import { saveDesktopPreferences, useDesktopPreferences } from '@/lib/native/desktop'
import { clearAccountMute, quickAccountMute, setAccountMute, useAlertDelivery } from './alert-delivery'
import { mergeSnoozes, toServerScope, type SnoozeEntry } from './alert-routing'

/** Durations offered when a snooze is set with a custom length. */
export const SNOOZE_DURATIONS = [
    { label: '15 minutes', minutes: 15 },
    { label: '1 hour', minutes: 60 },
    { label: '4 hours', minutes: 4 * 60 },
    { label: '1 day', minutes: 24 * 60 },
    { label: '7 days', minutes: 7 * 24 * 60 },
] as const

const MILLISECONDS_PER_MINUTE = 60_000
const MAX_TIMER_MS = 2 ** 31 - 1
const TIMER_SLACK_MS = 50

/**
 * Lists and changes alert snoozes. Every snooze is saved on this device, which the local evaluator, the inbox and the
 * desktop notifications honor. When the account evaluates on the server, the snooze is also saved on the account so
 * that the server stops delivering as well.
 * @param user Signed in account, if any.
 */
export function useAlertSnoozes(user: string | undefined) {
    const preferences = useDesktopPreferences(user)
    const { serverEvaluation, mutes: accountMutes } = useAlertDelivery(user)
    const [now, setNow] = useState(() => Date.now())
    const entries = useMemo(
        () => mergeSnoozes(preferences.alerts.mutes, serverEvaluation ? accountMutes : [], now),
        [preferences.alerts.mutes, serverEvaluation, accountMutes, now],
    )
    const nextExpiry = entries[0]?.mutedUntil

    useEffect(() => {
        if (nextExpiry === undefined) return
        const delay = Math.min(Math.max(nextExpiry - Date.now(), 0) + TIMER_SLACK_MS, MAX_TIMER_MS)
        const timer = setTimeout(() => setNow(Date.now()), delay)
        return () => clearTimeout(timer)
    }, [nextExpiry])

    const saveRules = useCallback(
        (change: (rules: AlertPreferences) => AlertPreferences) => {
            saveDesktopPreferences(user, { ...preferences, alerts: change(preferences.alerts) })
            setNow(Date.now())
        },
        [user, preferences],
    )

    const snooze = useCallback(
        async (scopes: readonly LocalAlertMuteScope[], minutes: number) => {
            const until = Date.now() + minutes * MILLISECONDS_PER_MINUTE
            saveRules((rules) =>
                scopes.reduce((next, scope) => snoozeLocalAlerts(next, scope, until, Date.now()), rules),
            )
            if (!user || !serverEvaluation) return
            for (const target of scopes.map(toServerScope)) if (target) await setAccountMute(user, target, until)
        },
        [saveRules, user, serverEvaluation],
    )

    const quickSnooze = useCallback(
        async (scopes: readonly LocalAlertMuteScope[]) => {
            saveRules((rules) => scopes.reduce((next, scope) => quickSnoozeLocalAlerts(next, scope, Date.now()), rules))
            if (!user || !serverEvaluation) return
            for (const target of scopes.map(toServerScope)) if (target) await quickAccountMute(user, target)
        },
        [saveRules, user, serverEvaluation],
    )

    const resume = useCallback(
        async (resumed: readonly SnoozeEntry[]) => {
            saveRules((rules) => resumed.reduce((next, entry) => clearLocalAlertMute(next, entry.scope), rules))
            if (!user) return
            for (const { serverId } of resumed) if (serverId) await clearAccountMute(user, serverId)
        },
        [saveRules, user],
    )

    return { entries, serverEvaluation, snooze, quickSnooze, resume }
}
