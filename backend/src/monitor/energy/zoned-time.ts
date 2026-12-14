/** Milliseconds in one second. */
export const MS_PER_SECOND = 1000

/** Milliseconds in one hour. */
export const MS_PER_HOUR = 3_600_000

/** Milliseconds in one UTC day. */
export const MS_PER_DAY = 86_400_000

/** A calendar date as people read it in some time zone. `month` is 1 to 12. */
export interface LocalDate {
    year: number
    month: number
    day: number
}

/** One billing period as a half open interval of instants. */
export interface PeriodBounds {
    startMs: number
    endMs: number
}

/** Granularity of billing periods. */
export type PeriodGranularity = 'day' | 'month'

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timeZone: string): Intl.DateTimeFormat {
    let formatter = formatters.get(timeZone)
    if (!formatter) {
        formatter = new Intl.DateTimeFormat('en-US', {
            timeZone,
            hourCycle: 'h23',
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
            hour: 'numeric',
            minute: 'numeric',
            second: 'numeric',
        })
        formatters.set(timeZone, formatter)
    }
    return formatter
}

function localFields(timeZone: string, instantMs: number): Record<string, number> {
    const fields: Record<string, number> = {}
    for (const part of formatterFor(timeZone).formatToParts(new Date(instantMs))) {
        if (part.type !== 'literal') fields[part.type] = Number(part.value)
    }
    return fields
}

/**
 * Offset of a time zone from UTC at an instant, in milliseconds. Positive east of Greenwich.
 * @param timeZone IANA zone name.
 * @param instantMs Instant in epoch milliseconds.
 */
export function utcOffsetMs(timeZone: string, instantMs: number): number {
    const wholeSecond = Math.floor(instantMs / MS_PER_SECOND) * MS_PER_SECOND
    const f = localFields(timeZone, wholeSecond)
    return Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second) - wholeSecond
}

/**
 * Calendar date that an instant falls on in a time zone.
 * @param timeZone IANA zone name.
 * @param instantMs Instant in epoch milliseconds.
 */
export function localDateOf(timeZone: string, instantMs: number): LocalDate {
    const { year, month, day } = localFields(timeZone, instantMs)
    return { year, month, day }
}

/**
 * Moves a calendar date by whole days.
 * @param date Starting date.
 * @param days Days to add, may be negative.
 */
export function addDays(date: LocalDate, days: number): LocalDate {
    const moved = new Date(Date.UTC(date.year, date.month - 1, date.day + days))
    return { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: moved.getUTCDate() }
}

/**
 * Moves a calendar date to the first day of a month that lies a number of months away.
 * @param date Starting date.
 * @param months Months to add, may be negative.
 */
export function firstOfMonthShifted(date: LocalDate, months: number): LocalDate {
    const moved = new Date(Date.UTC(date.year, date.month - 1 + months, 1))
    return { year: moved.getUTCFullYear(), month: moved.getUTCMonth() + 1, day: 1 }
}

function firstInstantWithOffset(timeZone: string, offsetMs: number, earlierMs: number, laterMs: number): number {
    let low = earlierMs
    let high = laterMs
    while (low < high) {
        const middle = Math.floor((low + high) / 2)
        if (utcOffsetMs(timeZone, middle) === offsetMs) high = middle
        else low = middle + 1
    }
    return low
}

/**
 * First instant of a calendar day in a time zone. A day that begins inside a daylight saving gap starts at the
 * transition, and a day that begins at a repeated wall clock time starts at its first occurrence.
 * @param timeZone IANA zone name.
 * @param date Calendar date in that zone.
 */
export function startOfLocalDay(timeZone: string, date: LocalDate): number {
    const wallMidnight = Date.UTC(date.year, date.month - 1, date.day)
    const offsetBefore = utcOffsetMs(timeZone, wallMidnight - MS_PER_DAY)
    const offsetAfter = utcOffsetMs(timeZone, wallMidnight + MS_PER_DAY)
    const valid = [...new Set([offsetBefore, offsetAfter])]
        .map((offset) => ({ offset, instant: wallMidnight - offset }))
        .filter(({ offset, instant }) => utcOffsetMs(timeZone, instant) === offset)
    if (valid.length > 0) return Math.min(...valid.map(({ instant }) => instant))
    return firstInstantWithOffset(timeZone, offsetAfter, wallMidnight - offsetAfter, wallMidnight - offsetBefore)
}

/**
 * First instant of the billing period that contains an instant.
 * @param timeZone IANA zone name.
 * @param granularity Day or month.
 * @param instantMs Instant inside the period.
 */
export function periodStartContaining(timeZone: string, granularity: PeriodGranularity, instantMs: number): number {
    const date = localDateOf(timeZone, instantMs)
    const firstDay = granularity === 'day' ? date : { ...date, day: 1 }
    return startOfLocalDay(timeZone, firstDay)
}

/**
 * First instant of the billing period that follows the one starting at `startMs`.
 * @param timeZone IANA zone name.
 * @param granularity Day or month.
 * @param startMs Start of the current period.
 */
export function nextPeriodStart(timeZone: string, granularity: PeriodGranularity, startMs: number): number {
    const date = localDateOf(timeZone, startMs)
    const next = granularity === 'day' ? addDays(date, 1) : firstOfMonthShifted(date, 1)
    return startOfLocalDay(timeZone, next)
}

/**
 * Lists the billing periods that intersect a window, in ascending order.
 * @param timeZone IANA zone name.
 * @param granularity Day or month.
 * @param fromMs Start of the window.
 * @param toMs End of the window, exclusive.
 * @param limit Most periods to return. Exceeding it is a caller error.
 * @throws RangeError when the window needs more periods than `limit`.
 */
export function billingPeriods(
    timeZone: string,
    granularity: PeriodGranularity,
    fromMs: number,
    toMs: number,
    limit: number,
): PeriodBounds[] {
    const periods: PeriodBounds[] = []
    let startMs = periodStartContaining(timeZone, granularity, fromMs)
    while (startMs < toMs) {
        if (periods.length >= limit) throw new RangeError(`The window needs more than ${limit} periods.`)
        const endMs = nextPeriodStart(timeZone, granularity, startMs)
        periods.push({ startMs, endMs })
        startMs = endMs
    }
    return periods
}

/**
 * Start of the UTC hour that contains an instant.
 * @param instantMs Instant in epoch milliseconds.
 */
export function floorToHour(instantMs: number): number {
    return Math.floor(instantMs / MS_PER_HOUR) * MS_PER_HOUR
}

/** One UTC hour and the number of seconds of an interval that fall into it. */
export interface HourShare {
    bucketStartMs: number
    seconds: number
}

/**
 * Splits an interval of time over the UTC hours it touches.
 * @param fromMs Start of the interval.
 * @param toMs End of the interval. An empty or reversed interval yields no shares.
 */
export function splitIntoHours(fromMs: number, toMs: number): HourShare[] {
    const shares: HourShare[] = []
    let cursor = fromMs
    while (cursor < toMs) {
        const bucketStartMs = floorToHour(cursor)
        const end = Math.min(toMs, bucketStartMs + MS_PER_HOUR)
        shares.push({ bucketStartMs, seconds: (end - cursor) / MS_PER_SECOND })
        cursor = end
    }
    return shares
}
