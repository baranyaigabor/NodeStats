const MILLISECONDS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60

/** Milliseconds left until an enrollment expires, never below zero. Unparseable dates count as expired. */
export function remainingMilliseconds(expiresAt: string, now: number): number {
    const expiry = Date.parse(expiresAt)
    return Number.isNaN(expiry) ? 0 : Math.max(0, expiry - now)
}

/** Formats a remaining time as `m:ss`, rounding up so the display reaches zero exactly at expiry. */
export function formatCountdown(milliseconds: number): string {
    const totalSeconds = Math.ceil(Math.max(0, milliseconds) / MILLISECONDS_PER_SECOND)
    const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE)
    const seconds = totalSeconds % SECONDS_PER_MINUTE
    return `${minutes}:${String(seconds).padStart(2, '0')}`
}
