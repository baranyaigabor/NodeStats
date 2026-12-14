/**
 * Cell model of the history heatmap: server buckets of every core are mapped onto a fixed grid of time
 * columns. A cell without a measurement stays `null`; it is never turned into 0 percent.
 * @module
 */
import { coreKey } from './core-topology'

/** One bucket of a core as the history API reports it. */
export interface HeatPoint {
    readonly at: string
    readonly value: number
}

/** Absolute time window in epoch milliseconds. */
export interface HeatWindow {
    readonly start: number
    readonly end: number
}

/** One core across the whole window. */
export interface HeatRow {
    readonly id: number
    /** Mean load per column, or `null` where the core reported nothing. */
    readonly cells: readonly (number | null)[]
    /** First and last column with data, `null` for a core that reported nothing in the window. */
    readonly firstColumn: number | null
    readonly lastColumn: number | null
}

/** Rows over time columns. */
export interface Heatmap {
    readonly window: HeatWindow
    readonly columns: number
    readonly rows: readonly HeatRow[]
}

/** Time span and value of one cell. */
export interface HeatCell {
    readonly id: number
    readonly column: number
    readonly from: number
    readonly to: number
    readonly value: number | null
}

/** Pixel layout of a drawn heatmap, used to translate pointer positions into cells. */
export interface HeatLayout {
    readonly left: number
    readonly width: number
    readonly rowHeight: number
    readonly rows: number
    readonly columns: number
}

/** How the data of a core relates to the window. */
export type RowCoverage = 'complete' | 'partial' | 'empty'

/**
 * Finds the column that holds a moment.
 * @param time Epoch milliseconds.
 * @param window Window of the heatmap.
 * @param columns Number of columns.
 */
export function columnOf(time: number, window: HeatWindow, columns: number): number {
    return Math.min(columns - 1, Math.max(0, Math.floor(windowRatio(time, window) * columns)))
}

function windowRatio(time: number, window: HeatWindow): number {
    const length = window.end - window.start
    return length > 0 ? (time - window.start) / length : 0
}

function lastColumnOf(until: number, window: HeatWindow, columns: number): number {
    return Math.min(columns - 1, Math.max(0, Math.ceil(windowRatio(until, window) * columns) - 1))
}

function accumulate(
    points: readonly HeatPoint[],
    window: HeatWindow,
    columns: number,
    bucketMs: number,
): { sums: number[]; counts: number[] } {
    const sums = new Array<number>(columns).fill(0)
    const counts = new Array<number>(columns).fill(0)
    for (const point of points) {
        const at = Date.parse(point.at)
        if (!Number.isFinite(at) || !Number.isFinite(point.value)) continue
        const until = Math.min(at + bucketMs, window.end)
        if (until <= window.start || at >= window.end) continue
        const first = columnOf(Math.max(at, window.start), window, columns)
        const last = Math.max(first, lastColumnOf(until, window, columns))
        for (let column = first; column <= last; column += 1) {
            sums[column] += point.value
            counts[column] += 1
        }
    }
    return { sums, counts }
}

function buildRow(
    id: number,
    points: readonly HeatPoint[],
    window: HeatWindow,
    columns: number,
    bucketMs: number,
): HeatRow {
    const { sums, counts } = accumulate(points, window, columns, bucketMs)
    const cells = sums.map((sum, column) => (counts[column] > 0 ? sum / counts[column] : null))
    const measured = cells.flatMap((cell, column) => (cell === null ? [] : [column]))
    return { id, cells, firstColumn: measured[0] ?? null, lastColumn: measured.at(-1) ?? null }
}

/** Inputs of {@link buildHeatmap}. */
export interface HeatmapInput {
    readonly ids: readonly number[]
    /** History series by metric key. Cores without an entry have no data. */
    readonly series: Readonly<Record<string, readonly HeatPoint[]>>
    readonly window: HeatWindow
    readonly columns: number
    /** Width of one server bucket; a point covers the columns it spans, so coarse buckets leave no false holes. */
    readonly resolutionSeconds: number
}

/**
 * Builds the grid. A bucket fills every column it spans, buckets that share a column are averaged and columns
 * no bucket reaches stay `null`.
 * @param input Series, window and grid size.
 */
export function buildHeatmap({ ids, series, window, columns, resolutionSeconds }: HeatmapInput): Heatmap {
    const safeColumns = Math.max(1, Math.trunc(columns))
    const bucketMs = Math.max(1, resolutionSeconds * 1000)
    const rows = ids.map((id) => buildRow(id, series[coreKey(id)] ?? [], window, safeColumns, bucketMs))
    return { window, columns: safeColumns, rows }
}

/**
 * Classifies how much of the window a core measured, so a core that came online late or went offline reads
 * differently from one that never reported.
 * @param row Row to classify.
 */
export function rowCoverage(row: HeatRow): RowCoverage {
    if (row.firstColumn === null) return 'empty'
    return row.cells.every((cell) => cell !== null) ? 'complete' : 'partial'
}

/**
 * Describes one cell.
 * @param heatmap Grid.
 * @param rowIndex Row position in the grid.
 * @param column Column position.
 * @returns The cell, or `null` when the position is outside the grid.
 */
export function cellAt(heatmap: Heatmap, rowIndex: number, column: number): HeatCell | null {
    const row = heatmap.rows[rowIndex]
    if (!row || column < 0 || column >= heatmap.columns) return null
    const span = (heatmap.window.end - heatmap.window.start) / heatmap.columns
    return {
        id: row.id,
        column,
        from: heatmap.window.start + span * column,
        to: heatmap.window.start + span * (column + 1),
        value: row.cells[column],
    }
}

/**
 * Translates a pointer position inside a drawn heatmap into a row and column.
 * @param x Pointer position from the left edge of the canvas.
 * @param y Pointer position from the top edge of the canvas.
 * @param layout Pixel layout of the plot.
 * @returns Row index and column, or `null` outside the plot.
 */
export function cellFromPoint(x: number, y: number, layout: HeatLayout): { row: number; column: number } | null {
    const plotX = x - layout.left
    if (plotX < 0 || plotX >= layout.width || y < 0) return null
    const row = Math.floor(y / layout.rowHeight)
    if (row >= layout.rows) return null
    return { row, column: Math.min(layout.columns - 1, Math.floor((plotX / layout.width) * layout.columns)) }
}
