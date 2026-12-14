import { BadRequestException } from '@nestjs/common'

const MS_PER_DAY = 86_400_000

/** A resolved query window. */
export type TimeWindow = { from: Date; to: Date }

/** How a list picks its window. */
export type WindowRule = { defaultDays: number; maxDays: number }

/**
 * Turns the optional `from` and `to` of a query into a window. A missing `to` is now and a missing `from` is the default
 * number of days before `to`.
 * @param query The validated query fields.
 * @param rule Default and largest length of the window.
 * @param now Current time, injectable for tests.
 * @throws BadRequestException When the window is empty, reversed or longer than allowed.
 */
export function resolveWindow(query: { from?: string; to?: string }, rule: WindowRule, now: Date): TimeWindow {
    const to = query.to ? new Date(query.to) : now
    const from = query.from ? new Date(query.from) : new Date(to.getTime() - rule.defaultDays * MS_PER_DAY)
    if (from.getTime() >= to.getTime()) throw new BadRequestException('The window must start before it ends.')
    if (to.getTime() - from.getTime() > rule.maxDays * MS_PER_DAY)
        throw new BadRequestException(`The window can be at most ${rule.maxDays} days long.`)
    return { from, to }
}
