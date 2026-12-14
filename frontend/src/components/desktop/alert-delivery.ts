import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'
import type {
    AlertMute,
    AlertMuteList,
    AlertMuteScope,
    AlertSettings,
    AlertSettingsInput,
} from '@fullstack-starter/shared'
import type { AlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import { monitor, MonitorRequestError } from '@/components/monitor/data'
import {
    changedPreferences,
    createPreferenceUploader,
    type PreferenceGateway,
    type PreferenceValues,
} from './alert-preference-sync'
import { serverPreferences } from './alert-routing'

/** Account side alert state the client needs to decide which source delivers and which snoozes apply. */
export type AlertDelivery = { loaded: boolean; settings?: AlertSettings; mutes: AlertMute[] }

const RETRY_MS = 15_000
const PREFERENCE_SYNC_DEBOUNCE_MS = 1000
const PREFERENCE_RETRY_MS = 15_000
const empty: AlertDelivery = { loaded: false, mutes: [] }
const entries = new Map<string, AlertDelivery>()
const listeners = new Set<() => void>()
const loading = new Map<string, Promise<boolean>>()

function publish(user: string, next: AlertDelivery) {
    entries.set(user, next)
    for (const listener of listeners) listener()
}

function current(user: string): AlertDelivery {
    return entries.get(user) ?? empty
}

function subscribe(listener: () => void) {
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

async function fetchDelivery(user: string): Promise<boolean> {
    const [settings, mutes] = await Promise.allSettled([
        monitor<AlertSettings>('/alerts/settings'),
        monitor<AlertMuteList>('/alerts/mutes'),
    ])
    const previous = current(user)
    publish(user, {
        loaded: settings.status === 'fulfilled' || previous.loaded,
        settings: settings.status === 'fulfilled' ? settings.value : previous.settings,
        mutes: mutes.status === 'fulfilled' ? mutes.value.mutes : previous.mutes,
    })
    return settings.status === 'fulfilled'
}

/**
 * Loads the account alert settings and snoozes once at a time per account.
 * @param user Signed in account.
 * @returns Whether the settings were read.
 */
export function loadAlertDelivery(user: string): Promise<boolean> {
    const pending = loading.get(user)
    if (pending) return pending
    const task = fetchDelivery(user).finally(() => loading.delete(user))
    loading.set(user, task)
    return task
}

/**
 * Reads the account alert state and keeps it loaded. An account that has not loaded yet counts as local evaluation,
 * and a failed read is retried.
 * @param user Signed in account, if any.
 */
export function useAlertDelivery(user: string | undefined): AlertDelivery & { serverEvaluation: boolean } {
    const [attempt, setAttempt] = useState(0)
    const state = useSyncExternalStore(
        subscribe,
        () => (user ? current(user) : empty),
        () => empty,
    )
    useEffect(() => {
        if (!user || state.loaded) return
        let timer: ReturnType<typeof setTimeout> | undefined
        let active = true
        void loadAlertDelivery(user).then((read) => {
            if (!read && active) timer = setTimeout(() => setAttempt((previous) => previous + 1), RETRY_MS)
        })
        return () => {
            active = false
            clearTimeout(timer)
        }
    }, [user, state.loaded, attempt])
    return { ...state, serverEvaluation: state.settings?.serverEvaluation === true }
}

/**
 * Saves account alert settings and publishes the answer to every subscriber.
 * @param user Signed in account.
 * @param input Fields to change.
 */
export async function saveAlertSettings(user: string, input: AlertSettingsInput): Promise<AlertSettings> {
    const settings = await monitor<AlertSettings>('/alerts/settings', 'PUT', input)
    publish(user, { ...current(user), loaded: true, settings })
    return settings
}

async function refreshMutes(user: string) {
    const { mutes } = await monitor<AlertMuteList>('/alerts/mutes')
    publish(user, { ...current(user), mutes })
}

/**
 * Sets the exact end of an account snooze.
 * @param user Signed in account.
 * @param scope Target of the snooze.
 * @param mutedUntil Epoch milliseconds the snooze ends.
 */
export async function setAccountMute(user: string, scope: AlertMuteScope, mutedUntil: number) {
    await monitor<AlertMute>('/alerts/mutes', 'PUT', { scope, mutedUntil: new Date(mutedUntil).toISOString() })
    await refreshMutes(user)
}

/**
 * Snoozes an account scope for one hour without shortening a longer snooze.
 * @param user Signed in account.
 * @param scope Target of the snooze.
 */
export async function quickAccountMute(user: string, scope: AlertMuteScope) {
    await monitor<AlertMute>('/alerts/mutes/quick', 'POST', { scope })
    await refreshMutes(user)
}

/**
 * Ends an account snooze now.
 * @param user Signed in account.
 * @param id Snooze identifier.
 */
export async function clearAccountMute(user: string, id: string) {
    await monitor<{ ok: true }>('/alerts/mutes/' + encodeURIComponent(id), 'DELETE')
    await refreshMutes(user)
}

/**
 * Keeps a value readable from long lived callbacks without restarting the effects that created them.
 * @param value Latest value.
 */
export function useLatest<T>(value: T): RefObject<T> {
    const ref = useRef(value)
    useEffect(() => {
        ref.current = value
    }, [value])
    return ref
}

function preferenceGateway(user: string): PreferenceGateway {
    return {
        current: () => current(user).settings,
        save: (input) => saveAlertSettings(user, input),
        read: () => loadAlertDelivery(user),
        isConflict: (error) => error instanceof MonitorRequestError && error.status === 409,
    }
}

/**
 * Sends the alert preferences the user changes on this device to the account while it evaluates alerts on the
 * server, so the server applies the same thresholds the user sees. Nothing is sent until a preference changes after
 * the account settings were read: a browser that opens with its own defaults never overwrites what another device
 * saved. Only the changed preferences are sent, together with the revision they were built on, and a save the server
 * refuses because another device saved first is read again and repeated. Saves go out one at a time. Device only
 * values are never sent.
 * @param user Signed in account, if any.
 * @param rules Local alert preferences.
 */
export function useServerPreferenceSync(user: string | undefined, rules: AlertPreferences) {
    const { loaded, settings } = useAlertDelivery(user)
    const syncing = loaded && settings?.serverEvaluation === true
    const wanted = JSON.stringify(serverPreferences(rules))
    const uploader = useMemo(() => (user ? createPreferenceUploader(preferenceGateway(user)) : undefined), [user])
    const seen = useRef<{ uploader: typeof uploader; wanted: string }>(undefined)
    useEffect(() => {
        if (!uploader || !loaded) return
        const before = seen.current
        seen.current = { uploader, wanted }
        if (!syncing) {
            uploader.clear()
            return
        }
        if (before?.uploader === uploader) {
            uploader.add(changedPreferences(JSON.parse(before.wanted) as PreferenceValues, JSON.parse(wanted)))
        }
        if (!uploader.hasPending()) return
        let retry: ReturnType<typeof setTimeout> | undefined
        const upload = () =>
            void uploader.flush().then((saved) => {
                if (!saved) retry = setTimeout(upload, PREFERENCE_RETRY_MS)
            })
        const timer = setTimeout(upload, PREFERENCE_SYNC_DEBOUNCE_MS)
        return () => {
            clearTimeout(timer)
            clearTimeout(retry)
        }
    }, [uploader, loaded, syncing, wanted])
}
