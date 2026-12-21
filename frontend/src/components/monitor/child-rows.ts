/**
 * Chart rows of the children telemetry: one row per point in time with the value of every child. A value that is not
 * known is left out of the row, so the chart draws a gap and never a zero.
 * @module
 */
import { plottedValue } from './workload-series'

/** One row of a children chart: the time and a value for every child that has one. */
export type ChartRow = {
    at: string
    t: number
    [seriesId: string]: string | number | null
}

/** A child as the rows need it. */
export interface RowChild {
    readonly id: string
    /** A stopped child has no reading, so a zero of it is a gap. */
    readonly stopped: boolean
}

/** One point of a stored series. */
export interface HistoryPoint {
    readonly at: string
    readonly value: number | null
}

/** One point of the live buffer. */
export interface LivePoint {
    readonly at: string
    readonly t: number
    readonly values: Readonly<Record<string, number | null | undefined>>
}

/** Values read for one child at one time, in the order of its keys. A value that was not read is `undefined`. */
export type ChildValues = readonly (number | null | undefined)[]

/** What {@link collectChildRows} reads. */
export interface ChildRowsInput {
    readonly children: readonly RowChild[]
    /** The metric keys that make up the value of a child. */
    readonly keysOf: (childId: string) => readonly string[]
    /** Turns the values read for a child into the one value to plot, or `null` for a gap. */
    readonly combine: (values: ChildValues) => number | null
    readonly history: Readonly<Record<string, readonly HistoryPoint[]>>
    /** Parsed time of every `at` of the history. */
    readonly timestamps: ReadonlyMap<string, number>
    readonly live: readonly LivePoint[]
    readonly bounds: { readonly start: number; readonly end: number }
    readonly moving: boolean
}

/**
 * Reads the value of a single metric.
 * @param values Values of one child in the order of its keys.
 */
export function firstValue(values: ChildValues): number | null {
    return values[0] ?? null
}

/**
 * Collects the rows of the children inside the time bounds from the stored series and, on a moving range, the live
 * buffer. A live value that is unknown never replaces a stored one.
 * @param input The children, their keys and the series.
 * @returns The rows by time, in no particular order.
 */
export function collectChildRows(input: ChildRowsInput): Map<number, ChartRow> {
    const { children, keysOf, combine, history, timestamps, live, bounds, moving } = input
    const rows = new Map<number, ChartRow>()
    const rowAt = (t: number, at: string): ChartRow => {
        let row = rows.get(t)
        if (!row) {
            row = { at, t }
            rows.set(t, row)
        }
        return row
    }
    const plot = (row: ChartRow, child: RowChild, values: ChildValues) => {
        const value = plottedValue(combine(values), child.stopped)
        if (value !== null) row[child.id] = value
    }

    for (const child of children) {
        const keys = keysOf(child.id)
        const read = new Map<number, { at: string; values: (number | null | undefined)[] }>()
        keys.forEach((key, index) => {
            for (const point of history[key] ?? []) {
                const t = timestamps.get(point.at)
                if (t === undefined || !Number.isFinite(t) || t < bounds.start || t > bounds.end) continue
                const cell = read.get(t) ?? { at: point.at, values: keys.map(() => undefined) }
                cell.values[index] = point.value
                read.set(t, cell)
            }
        })
        for (const [t, { at, values }] of read) plot(rowAt(t, at), child, values)
    }

    if (moving) {
        for (const point of live) {
            if (point.t < bounds.start || point.t > bounds.end) continue
            const row = rowAt(point.t, point.at)
            for (const child of children) {
                plot(
                    row,
                    child,
                    keysOf(child.id).map((key) => point.values[key]),
                )
            }
        }
    }
    return rows
}
