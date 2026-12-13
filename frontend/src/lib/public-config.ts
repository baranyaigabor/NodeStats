'use client'

import { parseApiResponse } from '@/lib/api/api-helper'
import { getPublicConfig } from '@/lib/api/generated/client'
import { useEffect, useState } from 'react'
import { PublicConfigSchema, type PublicConfig } from '@fullstack-starter/shared'

let cachedConfig: PublicConfig | null = null
let inFlightConfig: Promise<PublicConfig> | null = null
const listeners = new Set<(config: PublicConfig) => void>()

export function resetPublicConfigCache() {
    cachedConfig = null
    inFlightConfig = null
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise
    if (signal.aborted) {
        return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
        signal.addEventListener('abort', onAbort, { once: true })
        promise.then(
            (value) => {
                signal.removeEventListener('abort', onAbort)
                resolve(value)
            },
            (error) => {
                signal.removeEventListener('abort', onAbort)
                reject(error)
            },
        )
    })
}

export async function fetchPublicConfig(options?: { force?: boolean; signal?: AbortSignal }): Promise<PublicConfig> {
    if (cachedConfig && !options?.force) return cachedConfig
    if (!inFlightConfig || options?.force) {
        const request = Promise.resolve(getPublicConfig({ cache: 'no-store' }))
            .then((value) => {
                const parsed = parseApiResponse(value, PublicConfigSchema)
                if (inFlightConfig === request) {
                    cachedConfig = parsed
                    for (const listener of listeners) listener(parsed)
                }
                return parsed
            })
            .finally(() => {
                if (inFlightConfig === request) inFlightConfig = null
            })
        inFlightConfig = request
    }
    return awaitWithSignal(inFlightConfig, options?.signal)
}

export function usePublicConfigStatus() {
    const [config, setConfig] = useState<PublicConfig | null>(() => cachedConfig)
    const [failed, setFailed] = useState(false)
    const [retryCount, setRetryCount] = useState(0)
    useEffect(() => {
        const onUpdate = (next: PublicConfig) => setConfig(next)
        listeners.add(onUpdate)
        if (cachedConfig) {
            setConfig(cachedConfig)
            return () => {
                listeners.delete(onUpdate)
            }
        }
        let cancelled = false
        let attempt = 0
        let retryTimer: number | undefined

        const clearRetry = () => {
            if (retryTimer !== undefined) {
                window.clearTimeout(retryTimer)
                retryTimer = undefined
            }
        }

        const attemptFetch = () => {
            clearRetry()
            void fetchPublicConfig().catch(() => {
                if (cancelled || cachedConfig) return
                setFailed(true)
                const delay = Math.min(1000 * 2 ** attempt, 15_000)
                attempt += 1
                retryTimer = window.setTimeout(attemptFetch, delay)
            })
        }

        const retryNow = () => {
            if (cancelled || cachedConfig) return
            attempt = 0
            attemptFetch()
        }

        const onVisibilityChange = () => {
            if (document.visibilityState === 'visible') retryNow()
        }

        attemptFetch()
        window.addEventListener('online', retryNow)
        window.addEventListener('focus', retryNow)
        document.addEventListener('visibilitychange', onVisibilityChange)

        return () => {
            cancelled = true
            clearRetry()
            listeners.delete(onUpdate)
            window.removeEventListener('online', retryNow)
            window.removeEventListener('focus', retryNow)
            document.removeEventListener('visibilitychange', onVisibilityChange)
        }
    }, [retryCount])
    return {
        config,
        failed: !config && failed,
        retry: () => {
            setFailed(false)
            setRetryCount((count) => count + 1)
        },
    }
}

export function usePublicConfig() {
    return usePublicConfigStatus().config
}
