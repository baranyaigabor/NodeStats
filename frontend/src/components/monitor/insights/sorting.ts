/**
 * Sorting state shared by the sortable tables of the insight panels.
 * @module
 */

/** Direction of a sort. */
export type SortDirection = 'asc' | 'desc'

/** A sort of a table: the column and the direction. */
export interface TableSort<Key extends string> {
    readonly key: Key
    readonly direction: SortDirection
}

/**
 * Next sort after the viewer activated a header: the same column flips the direction, another column starts
 * ascending.
 * @param current Current sort.
 * @param key Column that was activated.
 */
export function nextSort<Key extends string>(current: TableSort<Key>, key: Key): TableSort<Key> {
    if (current.key !== key) return { key, direction: 'asc' }
    return { key, direction: current.direction === 'asc' ? 'desc' : 'asc' }
}

/**
 * Sign that turns an ascending comparison into the requested direction.
 * @param direction Requested direction.
 */
export function directionSign(direction: SortDirection): 1 | -1 {
    return direction === 'asc' ? 1 : -1
}

/**
 * Compares two texts the way a viewer expects: digits as numbers, case ignored.
 * @param left First text.
 * @param right Second text.
 */
export function compareText(left: string, right: string): number {
    return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' })
}
