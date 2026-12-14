/**
 * Pixel geometry of the canvas heatmap. Rows shrink as cores are added, labels thin out when rows get too
 * small to read, and column edges are integers so a pointer position and a drawn cell always agree.
 * @module
 */
import type { HeatLayout } from './heatmap-model'

/** Space for the core numbers on the left and a small margin on the right. */
export const LABEL_WIDTH = 34
export const RIGHT_PADDING = 6

/** Tallest and flattest row, and the height one group block may take before rows shrink. */
export const MAX_ROW_HEIGHT = 14
export const MIN_ROW_HEIGHT = 3
export const MAX_BLOCK_HEIGHT = 520

/** Rows smaller than this get a label only every few rows. */
export const MIN_LABELED_ROW_HEIGHT = 9

/** Gap between two rows, dropped when rows are too small to afford it. */
export const ROW_GAP = 1
export const MIN_ROW_HEIGHT_FOR_GAP = 6

/**
 * Width left for the cells.
 * @param width Width of the canvas in pixels.
 */
export function plotWidthFor(width: number): number {
    return Math.max(1, width - LABEL_WIDTH - RIGHT_PADDING)
}

/**
 * Chooses a row height so that one block of rows stays below {@link MAX_BLOCK_HEIGHT}.
 * @param rows Number of rows in the block.
 */
export function rowHeightFor(rows: number): number {
    const fitted = Math.floor(MAX_BLOCK_HEIGHT / Math.max(1, rows))
    return Math.min(MAX_ROW_HEIGHT, Math.max(MIN_ROW_HEIGHT, fitted))
}

/**
 * Tells how many rows lie between two labels.
 * @param rowHeight Height of one row in pixels.
 */
export function labelStride(rowHeight: number): number {
    return Math.max(1, Math.ceil(MIN_LABELED_ROW_HEIGHT / rowHeight))
}

/**
 * Gap drawn below a row.
 * @param rowHeight Height of one row in pixels.
 */
export function rowGapFor(rowHeight: number): number {
    return rowHeight >= MIN_ROW_HEIGHT_FOR_GAP ? ROW_GAP : 0
}

/**
 * Builds the layout of one block.
 * @param rows Number of rows.
 * @param columns Number of time columns.
 * @param width Width of the canvas in pixels.
 */
export function layoutFor(rows: number, columns: number, width: number): HeatLayout {
    return { left: LABEL_WIDTH, width: plotWidthFor(width), rowHeight: rowHeightFor(rows), rows, columns }
}

/**
 * Computes the integer pixel span of one column, relative to the canvas. Edges are rounded up, so that every
 * integer pixel belongs to exactly the column that `cellFromPoint` reports for it.
 * @param column Column position.
 * @param layout Layout of the block.
 * @returns Left edge and width in pixels.
 */
export function columnSpan(column: number, layout: HeatLayout): { x: number; width: number } {
    const step = layout.width / layout.columns
    const start = Math.ceil(column * step)
    const end = Math.ceil((column + 1) * step)
    return { x: layout.left + start, width: end - start }
}

/**
 * Height of the canvas for a block.
 * @param layout Layout of the block.
 */
export function canvasHeight(layout: HeatLayout): number {
    return layout.rows * layout.rowHeight
}
