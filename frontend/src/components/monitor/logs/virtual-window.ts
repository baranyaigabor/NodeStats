/**
 * Arithmetic of the virtual list: which rows to render for a scroll position, and whether the list is at the end.
 * @module
 */

/** Input of {@link visibleWindow}. */
export interface WindowInput {
    readonly count: number
    readonly rowHeight: number
    readonly scrollTop: number
    readonly viewportHeight: number
    readonly overscan: number
}

/** The rows to render and where the first one sits. */
export interface VisibleWindow {
    readonly start: number
    readonly end: number
    readonly offset: number
    readonly totalHeight: number
}

/**
 * Picks the rows of a fixed height list that intersect the viewport, plus an overscan on both sides.
 * @param input Row count and height, scroll position, viewport height and overscan.
 * @returns The half open range `start` to `end`, the pixel offset of the first row and the full list height.
 */
export function visibleWindow({ count, rowHeight, scrollTop, viewportHeight, overscan }: WindowInput): VisibleWindow {
    const totalHeight = count * rowHeight
    const first = Math.floor(Math.max(0, scrollTop) / rowHeight)
    const last = Math.ceil((Math.max(0, scrollTop) + Math.max(0, viewportHeight)) / rowHeight)
    const start = Math.max(0, Math.min(count, first - overscan))
    const end = Math.max(start, Math.min(count, last + overscan))
    return { start, end, offset: start * rowHeight, totalHeight }
}

/**
 * Whether the list is scrolled to its end, give or take a threshold.
 * @param position Scroll position, viewport height and content height in pixels.
 * @param threshold Distance from the end that still counts.
 */
export function isAtEnd(
    position: { readonly scrollTop: number; readonly viewportHeight: number; readonly scrollHeight: number },
    threshold: number,
): boolean {
    return position.scrollHeight - position.scrollTop - position.viewportHeight <= threshold
}
