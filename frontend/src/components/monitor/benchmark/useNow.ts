import { useEffect, useState } from 'react'

/**
 * The current time, refreshed at an interval while enabled.
 * @param intervalMs Time between two refreshes.
 * @param enabled Whether the clock should tick.
 */
export function useNow(intervalMs: number, enabled: boolean): number {
    const [now, setNow] = useState(() => Date.now())
    useEffect(() => {
        if (!enabled) return
        const timer = setInterval(() => setNow(Date.now()), intervalMs)
        return () => clearInterval(timer)
    }, [intervalMs, enabled])
    return now
}
