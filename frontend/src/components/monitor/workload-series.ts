/**
 * Rules for the series of the workload children charts. A child that does not run reports zeros, and a zero is a
 * reading, so drawing it would claim that the child used nothing. Such a child leaves a gap, is marked as stopped in
 * the legend and is listed after the running ones. Everything here is pure.
 * @module
 */

/** A series as the children charts describe it. */
export interface RankedSeries {
    readonly label: string
    /** Latest reading, `null` while the series has none. */
    readonly last: number | null
    readonly stopped?: boolean
}

/** Wording that marks a stopped child in the legend. */
export const STOPPED_LABEL = 'stopped'

/**
 * Whether a workload is known not to run. A workload that did not say is not called stopped.
 * @param item The workload.
 */
export function isStopped(item: { readonly running?: boolean }): boolean {
    return item.running === false
}

/**
 * Reads a plotted value of a child. A stopped child has no reading when it reports a zero.
 * @param value Value of the history or live sample.
 * @param stopped Whether the child is stopped.
 * @returns The value to plot, or `null` for a gap.
 */
export function plottedValue(value: number | null | undefined, stopped: boolean): number | null {
    if (value === null || value === undefined || !Number.isFinite(value)) return null
    return stopped && value <= 0 ? null : value
}

/**
 * Orders series for the legend and the ranking: running children by their latest reading, highest first, and the
 * stopped ones after them by name.
 * @param series Series to order.
 */
export function rankSeries<T extends RankedSeries>(series: readonly T[]): T[] {
    return [...series].sort((a, b) => {
        const stoppedOrder = Number(a.stopped === true) - Number(b.stopped === true)
        if (stoppedOrder !== 0) return stoppedOrder
        if (a.stopped === true) return a.label.localeCompare(b.label)
        return (b.last ?? -Infinity) - (a.last ?? -Infinity)
    })
}
