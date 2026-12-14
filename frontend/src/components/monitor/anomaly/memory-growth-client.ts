import { useEffect, useState, useSyncExternalStore } from 'react'
import {
    memoryGrowthConfigSchema,
    memoryGrowthSuspectsSchema,
    type MemoryGrowthConfig,
    type MemoryGrowthConfigInput,
    type MemoryGrowthSuspect,
} from '@fullstack-starter/shared'
import { monitor } from '@/components/monitor/data'

/** How often a mounted view reads the suspects again. */
export const SUSPECTS_REFRESH_MS = 60_000

/** Shortest time between two reads of the same data, however many views ask for it. */
export const MIN_RELOAD_MS = 30_000

const CONFIG_PATH = '/anomaly/config'
const SUSPECTS_PATH = '/anomaly/suspects'

type Loaded<T> = { value: T; loadedAt: number }

const suspectEntries = new Map<string, Loaded<MemoryGrowthSuspect[]>>()
const configEntries = new Map<string, Loaded<MemoryGrowthConfig>>()
const listeners = new Set<() => void>()
const loading = new Map<string, Promise<void>>()

function subscribe(listener: () => void) {
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

function publish<T>(entries: Map<string, Loaded<T>>, user: string, value: T) {
    entries.set(user, { value, loadedAt: Date.now() })
    for (const listener of listeners) listener()
}

async function loadSuspects(user: string): Promise<void> {
    const parsed = memoryGrowthSuspectsSchema.safeParse(await monitor<unknown>(SUSPECTS_PATH))
    if (!parsed.success) return
    publish(suspectEntries, user, parsed.data.suspects)
    publish(configEntries, user, parsed.data.config)
}

async function loadConfig(user: string): Promise<void> {
    const parsed = memoryGrowthConfigSchema.safeParse(await monitor<unknown>(CONFIG_PATH))
    if (parsed.success) publish(configEntries, user, parsed.data)
}

function refresh(
    name: string,
    user: string,
    entries: Map<string, Loaded<unknown>>,
    load: (user: string) => Promise<void>,
): Promise<void> {
    const key = name + ':' + user
    const pending = loading.get(key)
    if (pending) return pending
    if (Date.now() - (entries.get(user)?.loadedAt ?? Number.NEGATIVE_INFINITY) < MIN_RELOAD_MS) return Promise.resolve()
    const task = load(user)
        .catch(() => undefined)
        .finally(() => loading.delete(key))
    loading.set(key, task)
    return task
}

/**
 * Reads the workloads and processes of the account that show sustained memory growth and keeps them fresh while the
 * calling view is mounted. A failed read keeps the previous answer, and the answer of one account is never shown to
 * another.
 * @param user Signed in account, if any.
 * @returns The suspects, or `undefined` until the first answer arrives.
 */
export function useMemorySuspects(user: string | undefined): readonly MemoryGrowthSuspect[] | undefined {
    const suspects = useSyncExternalStore(
        subscribe,
        () => (user ? suspectEntries.get(user)?.value : undefined),
        () => undefined,
    )
    useEffect(() => {
        if (!user) return
        void refresh('suspects', user, suspectEntries, loadSuspects)
        const timer = setInterval(() => {
            if (!document.hidden) void refresh('suspects', user, suspectEntries, loadSuspects)
        }, SUSPECTS_REFRESH_MS)
        return () => clearInterval(timer)
    }, [user])
    return suspects
}

/**
 * Saves the memory growth rule of the account and publishes the answer to every subscriber.
 * @param user Signed in account.
 * @param input Fields to change.
 */
export async function saveMemoryGrowthConfig(
    user: string,
    input: MemoryGrowthConfigInput,
): Promise<MemoryGrowthConfig> {
    const config = memoryGrowthConfigSchema.parse(await monitor<unknown>(CONFIG_PATH, 'PUT', input))
    publish(configEntries, user, config)
    return config
}

/** Memory growth rule of the account together with the way to change it. */
export type MemoryGrowthRule = {
    config: MemoryGrowthConfig | undefined
    busy: boolean
    error: string
    save: (input: MemoryGrowthConfigInput) => Promise<void>
}

/**
 * Loads the memory growth rule of the account once and offers a save that reports its own progress and error.
 * @param user Signed in account, if any.
 */
export function useMemoryGrowthRule(user: string | undefined): MemoryGrowthRule {
    const config = useSyncExternalStore(
        subscribe,
        () => (user ? configEntries.get(user)?.value : undefined),
        () => undefined,
    )
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    useEffect(() => {
        if (user) void refresh('config', user, configEntries, loadConfig)
    }, [user])
    async function save(input: MemoryGrowthConfigInput) {
        if (!user) return
        setBusy(true)
        setError('')
        try {
            await saveMemoryGrowthConfig(user, input)
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Could not save the memory growth rule.')
        } finally {
            setBusy(false)
        }
    }
    return { config, busy, error, save }
}
