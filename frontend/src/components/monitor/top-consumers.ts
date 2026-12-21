/**
 * Rows of the top resource consumers chart: which series get a bar and how tall the chart has to be so that every bar
 * keeps its label. Everything here is pure.
 * @module
 */

/** Most bars the chart draws. */
export const TOP_CONSUMER_LIMIT = 12
/** Pixels of a bar row, enough for one label line. */
export const TOP_CONSUMER_ROW_PX = 24
/** Pixels around the bars: the value axis and the margins. */
export const TOP_CONSUMER_CHROME_PX = 40
/** Fewest rows the height is computed for, so a lone bar does not shrink the chart to a strip. */
export const TOP_CONSUMER_MIN_ROWS = 4

/** Resource the bars compare. */
export type ConsumerMetric = 'cpu' | 'memory'

/** A series as the chart panels describe it. */
export interface ConsumerSeries {
    readonly label: string
    readonly color: string
    /** Latest reading, `null` while the series has none. CPU is in cores. */
    readonly last: number | null
}

/** One bar. */
export interface ConsumerRow {
    readonly name: string
    /** Percent of one core for CPU, bytes for memory. */
    readonly value: number
    readonly color: string
}

/**
 * Picks the bars. A series without a reading and a series that uses nothing get no bar: a bar of zero length with a
 * label only crowds the chart.
 * @param series Series in the order the chart ranks them.
 * @param metric Resource the bars compare.
 * @param limit Most bars to keep.
 */
export function topConsumerRows(
    series: readonly ConsumerSeries[],
    metric: ConsumerMetric,
    limit: number = TOP_CONSUMER_LIMIT,
): ConsumerRow[] {
    return series
        .flatMap(({ label, color, last }) => {
            if (last === null || !Number.isFinite(last)) return []
            const value = metric === 'cpu' ? last * 100 : last
            return value > 0 ? [{ name: label, value, color }] : []
        })
        .slice(0, limit)
}

/**
 * Height of the plot for a number of bars.
 * @param rows Number of bars.
 * @returns Pixels that leave room for a label on every bar.
 */
export function topConsumerHeight(rows: number): number {
    return Math.max(rows, TOP_CONSUMER_MIN_ROWS) * TOP_CONSUMER_ROW_PX + TOP_CONSUMER_CHROME_PX
}
