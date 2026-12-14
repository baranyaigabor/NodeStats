/**
 * Cost model of the history heatmap. The server owns downsampling: it answers every `history/batch` request
 * with about {@link SERVER_TARGET_POINTS} points per series, taken from the raw, minute or hour tier that
 * matches the window. The browser therefore only bounds how many series it asks for at once.
 * @module
 */

/** Points the history API aims for per series. It mirrors the backend `HISTORY_TARGET_POINTS`. */
export const SERVER_TARGET_POINTS = 1500

/** Most keys one `history/batch` request accepts. */
export const KEYS_PER_REQUEST = 24

/** Largest number of cells (cores times points) the heatmap requests for one page of cores. */
export const HEATMAP_MAX_CELLS = 100_000

/** Requests that run at the same time. */
export const HEATMAP_PARALLEL_REQUESTS = 3

/** Narrowest and widest drawn time column in pixels. */
export const MIN_COLUMN_PX = 2
export const MAX_COLUMNS = 480

/** The cores of one page and the requests that fetch them. */
export interface HeatmapPlan {
    readonly total: number
    readonly pageSize: number
    readonly pages: number
    readonly page: number
    /** Logical CPU indices of the current page in ascending order. */
    readonly ids: readonly number[]
    /** Metric keys of the current page grouped into request sized batches. */
    readonly batches: readonly (readonly number[])[]
    /** Upper bound of the cells the current page requests. */
    readonly expectedCells: number
}

/**
 * Computes how many cores fit one page. A page is a whole number of requests, so no request is wasted on a few
 * keys, and it never exceeds the cell budget unless a single request already does.
 * @param pointsPerSeries Points the server returns per series.
 * @param maxCells Cell budget of one page.
 */
export function pageSizeFor(pointsPerSeries = SERVER_TARGET_POINTS, maxCells = HEATMAP_MAX_CELLS): number {
    const affordable = Math.floor(maxCells / Math.max(1, pointsPerSeries))
    return Math.max(1, Math.floor(affordable / KEYS_PER_REQUEST)) * KEYS_PER_REQUEST
}

/**
 * Splits indices into request sized batches.
 * @param ids Logical CPU indices.
 */
export function requestBatches(ids: readonly number[]): number[][] {
    const batches: number[][] = []
    for (let start = 0; start < ids.length; start += KEYS_PER_REQUEST) {
        batches.push(ids.slice(start, start + KEYS_PER_REQUEST))
    }
    return batches
}

/**
 * Plans the requests of one heatmap page.
 * @param coreIds Every logical CPU index that may have history.
 * @param page Zero based page; values out of range are clamped.
 * @param pointsPerSeries Points the server returns per series.
 * @param maxCells Cell budget of one page.
 */
export function planHeatmap(
    coreIds: readonly number[],
    page = 0,
    pointsPerSeries = SERVER_TARGET_POINTS,
    maxCells = HEATMAP_MAX_CELLS,
): HeatmapPlan {
    const sorted = [...new Set(coreIds)].sort((left, right) => left - right)
    const pageSize = pageSizeFor(pointsPerSeries, maxCells)
    const pages = Math.max(1, Math.ceil(sorted.length / pageSize))
    const current = Math.min(pages - 1, Math.max(0, Math.trunc(page)))
    const ids = sorted.slice(current * pageSize, (current + 1) * pageSize)
    return {
        total: sorted.length,
        pageSize,
        pages,
        page: current,
        ids,
        batches: requestBatches(ids),
        expectedCells: ids.length * pointsPerSeries,
    }
}

/**
 * Chooses how many time columns to draw. One column per server bucket is the finest useful grid; fewer
 * columns are used when the width cannot hold them. Buckets that share a column are averaged, which only
 * affects drawing and never the amount of data that was requested.
 * @param windowMs Length of the window.
 * @param resolutionSeconds Bucket width the server used.
 * @param widthPx Width available for the cells.
 */
export function columnCount(windowMs: number, resolutionSeconds: number, widthPx: number): number {
    const buckets = Math.max(1, Math.ceil(windowMs / (Math.max(0.001, resolutionSeconds) * 1000)))
    const fits = Math.max(1, Math.floor(widthPx / MIN_COLUMN_PX))
    return Math.min(buckets, fits, MAX_COLUMNS)
}
