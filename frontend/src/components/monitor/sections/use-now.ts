'use client'

import { useEffect, useState } from 'react'

/** Interval in which the age of a section is refreshed on screen. */
export const AGE_TICK_MS = 5_000

/**
 * Current time that ticks while `enabled`, so the ages on screen stay correct without a new read. It stops
 * while the workspace is hidden and jumps to the current time when it comes back.
 * @param enabled Whether the clock ticks.
 * @param tickMs Interval of the ticks.
 */
export function useNow(enabled: boolean, tickMs: number = AGE_TICK_MS): number {
    const [now, setNow] = useState(() => Date.now())
    useEffect(() => {
        if (!enabled) return
        setNow(Date.now())
        const timer = setInterval(() => setNow(Date.now()), tickMs)
        return () => clearInterval(timer)
    }, [enabled, tickMs])
    return now
}
