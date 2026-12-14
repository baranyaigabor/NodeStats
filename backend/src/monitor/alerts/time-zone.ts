const clockFormats = new Map<string, Intl.DateTimeFormat>()
const MINUTES_PER_HOUR = 60
const MILLISECONDS_PER_MINUTE = 60_000
const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/
const EXPLICIT_OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/i

/** Default zone used when an account never reported one. */
export const DEFAULT_TIME_ZONE = 'UTC'

/**
 * Checks that a string names an IANA time zone this runtime knows.
 * @param timeZone Candidate zone name.
 */
export function isTimeZone(timeZone: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone })
        return true
    } catch {
        return false
    }
}

function formatterFor(timeZone: string): Intl.DateTimeFormat {
    const cached = clockFormats.get(timeZone)
    if (cached) return cached
    const created = new Intl.DateTimeFormat('en-GB', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
    })
    clockFormats.set(timeZone, created)
    return created
}

function offsetMs(at: number, timeZone: string): number {
    const parts = Object.fromEntries(
        formatterFor(timeZone)
            .formatToParts(at)
            .map(({ type, value }) => [type, Number(value)]),
    )
    const zoned = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second)
    return zoned - Math.floor(at / 1000) * 1000
}

/**
 * Returns the wall clock time of an instant in a zone as `HH:MM`.
 * @param at Epoch milliseconds.
 * @param timeZone IANA zone name.
 */
export function clockIn(at: number, timeZone: string): string {
    const minutes = Math.floor((at + offsetMs(at, timeZone)) / MILLISECONDS_PER_MINUTE)
    const ofDay = ((minutes % (24 * MINUTES_PER_HOUR)) + 24 * MINUTES_PER_HOUR) % (24 * MINUTES_PER_HOUR)
    const hours = Math.floor(ofDay / MINUTES_PER_HOUR)
    return String(hours).padStart(2, '0') + ':' + String(ofDay % MINUTES_PER_HOUR).padStart(2, '0')
}

/**
 * Parses a date time that may omit its offset. A value without an offset is read in the given zone.
 * Returns NaN when the value is not a date.
 * @param value ISO like date time string.
 * @param timeZone IANA zone applied to values without an explicit offset.
 */
export function parseInZone(value: string, timeZone: string): number {
    if (EXPLICIT_OFFSET.test(value)) return Date.parse(value)
    const match = LOCAL_DATE_TIME.exec(value)
    if (!match) return Date.parse(value)
    const [year, month, day, hour, minute, second] = match.slice(1).map((part) => Number(part ?? 0))
    const wall = Date.UTC(year, month - 1, day, hour, minute, second)
    const first = wall - offsetMs(wall, timeZone)
    return wall - offsetMs(first, timeZone)
}
