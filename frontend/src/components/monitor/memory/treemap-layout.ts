/**
 * Squarified treemap layout (Bruls, Huizing and van Wijk). It turns weighted items into rectangles whose
 * areas are proportional to the weights and that together fill the bounds exactly, keeping the rectangles as
 * close to squares as the weights allow. The module is pure, so the layout is unit tested without a browser.
 * @module
 */

/** An item to lay out. */
export interface TreemapItem {
    /** Identity of the item, returned unchanged on its tile. */
    readonly key: string
    /** Weight of the item. Items that are not positive and finite get no tile. */
    readonly value: number
}

/** A rectangle in the coordinate space of the bounds. */
export interface TreemapRect {
    readonly x: number
    readonly y: number
    readonly width: number
    readonly height: number
}

/** The rectangle of one item. */
export interface TreemapTile extends TreemapRect {
    readonly key: string
    readonly value: number
    /** Share of the item in the sum of all laid out weights, between 0 and 1. */
    readonly share: number
}

interface WeightedItem extends TreemapItem {
    readonly area: number
}

function isLayable({ value }: TreemapItem): boolean {
    return Number.isFinite(value) && value > 0
}

function toAreas(items: readonly TreemapItem[], bounds: TreemapRect): WeightedItem[] {
    const layable = items.filter(isLayable)
    const total = layable.reduce((sum, { value }) => sum + value, 0)
    const scale = (bounds.width * bounds.height) / total
    return layable.map((item) => ({ ...item, area: item.value * scale })).sort((a, b) => b.value - a.value)
}

function worstAspectRatio(row: readonly WeightedItem[], side: number): number {
    const sum = row.reduce((total, { area }) => total + area, 0)
    const largest = Math.max(...row.map(({ area }) => area))
    const smallest = Math.min(...row.map(({ area }) => area))
    return Math.max((side * side * largest) / (sum * sum), (sum * sum) / (side * side * smallest))
}

function takeRow(items: readonly WeightedItem[], start: number, side: number): number {
    let end = start + 1
    while (
        end < items.length &&
        worstAspectRatio(items.slice(start, end + 1), side) <= worstAspectRatio(items.slice(start, end), side)
    ) {
        end += 1
    }
    return end
}

function placeRow(
    row: readonly WeightedItem[],
    bounds: TreemapRect,
): { tiles: Omit<TreemapTile, 'share'>[]; rest: TreemapRect } {
    const rowArea = row.reduce((total, { area }) => total + area, 0)
    const alongHeight = bounds.width >= bounds.height
    const thickness = rowArea / (alongHeight ? bounds.height : bounds.width)
    let offset = 0
    const tiles = row.map((item) => {
        const length = item.area / thickness
        const tile = alongHeight
            ? { x: bounds.x, y: bounds.y + offset, width: thickness, height: length }
            : { x: bounds.x + offset, y: bounds.y, width: length, height: thickness }
        offset += length
        return { ...tile, key: item.key, value: item.value }
    })
    const rest = alongHeight
        ? { ...bounds, x: bounds.x + thickness, width: bounds.width - thickness }
        : { ...bounds, y: bounds.y + thickness, height: bounds.height - thickness }
    return { tiles, rest }
}

/**
 * Lays the items out inside the bounds.
 * @param items Items to lay out, in any order. The largest item gets the first tile.
 * @param bounds Rectangle to fill. A rectangle without area yields no tiles.
 * @returns One tile per positive item, largest first. The tile areas add up to the area of the bounds.
 */
export function squarify(items: readonly TreemapItem[], bounds: TreemapRect): TreemapTile[] {
    if (bounds.width <= 0 || bounds.height <= 0) return []
    const weighted = toAreas(items, bounds)
    const total = weighted.reduce((sum, { value }) => sum + value, 0)
    const tiles: Omit<TreemapTile, 'share'>[] = []
    let rest = bounds
    let start = 0
    while (start < weighted.length) {
        const end = takeRow(weighted, start, Math.min(rest.width, rest.height))
        const placed = placeRow(weighted.slice(start, end), rest)
        tiles.push(...placed.tiles)
        rest = placed.rest
        start = end
    }
    return tiles.map((tile) => ({ ...tile, share: tile.value / total }))
}

/** How much text fits into a tile. */
export type TileLabelMode = 'full' | 'label' | 'none'

const LABEL_CHAR_PX = 6.6
const LABEL_PADDING_PX = 14
const FULL_LABEL_HEIGHT_PX = 38
const SHORT_LABEL_HEIGHT_PX = 20

/**
 * Decides how much text a tile can carry without spilling over its edge.
 * @param tile Rectangle of the tile.
 * @param label Longest line of text the tile would show.
 * @returns `full` for the name and the details, `label` for the name only, `none` when nothing fits. The
 * legend always carries the text of a tile that shows none.
 */
export function tileLabelMode(tile: TreemapRect, label: string): TileLabelMode {
    const needed = label.length * LABEL_CHAR_PX + LABEL_PADDING_PX
    if (tile.width < needed) return 'none'
    if (tile.height >= FULL_LABEL_HEIGHT_PX) return 'full'
    return tile.height >= SHORT_LABEL_HEIGHT_PX ? 'label' : 'none'
}
