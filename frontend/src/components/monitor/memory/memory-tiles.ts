/**
 * Turns the memory view into the tiles of the treemap and the rows of its legend. The wording of a tile lives
 * here, so the chart and the legend always say the same thing.
 * @module
 */
import { fmt } from '../data'
import { describeTile, formatPercent, shareOfPhysical, type DrillGroupView, type MemoryPartView } from './memory-model'
import type { ChartTile } from './TreemapChart'
import { swatchAt, type Swatch } from './treemap-swatches'

/** Swatch slot of every part, so a part keeps its color and pattern in every breakdown. */
const PART_SWATCH_SLOTS: Record<MemoryPartView['key'], number> = {
    used: 0,
    cache: 1,
    compressed: 2,
    kernel: 3,
    free: 4,
    available: 5,
    other: 6,
    unaccounted: 7,
}

/** One row of the legend under a chart. */
export interface LegendRow {
    readonly key: string
    readonly label: string
    readonly value: string
    readonly share?: string
    readonly note?: string
    readonly swatch: Swatch
}

/**
 * Tiles of the top level.
 * @param parts Parts of the breakdown.
 */
export function topLevelTiles(parts: readonly MemoryPartView[]): ChartTile[] {
    return parts.map((part) => {
        const size = fmt(part.bytes, 'B')
        const share = formatPercent(part.percent)
        return {
            key: part.key,
            label: part.label,
            detail: `${size} · ${share}`,
            bytes: part.bytes,
            description:
                describeTile(part.label, size, part.percent) + (part.drillable ? '. Select to drill down.' : ''),
            swatch: swatchAt(PART_SWATCH_SLOTS[part.key]),
            activatable: part.drillable,
        }
    })
}

/**
 * Legend rows of the top level.
 * @param parts Parts of the breakdown.
 */
export function topLevelLegend(parts: readonly MemoryPartView[]): LegendRow[] {
    return parts.map((part) => ({
        key: part.key,
        label: part.label,
        value: fmt(part.bytes, 'B'),
        share: formatPercent(part.percent),
        note: part.note,
        swatch: swatchAt(PART_SWATCH_SLOTS[part.key]),
    }))
}

function itemShare(group: DrillGroupView, bytes: number, usedBytes: number): number | undefined {
    return group.additive ? shareOfPhysical(bytes, usedBytes) : undefined
}

/**
 * Tiles of one drill-down list. Only an additive list shows shares of the used memory, because a share of
 * resident memory would suggest the items add up.
 * @param group Containers or processes.
 * @param usedBytes Size of the used part the lists drill into.
 */
export function drillTiles(group: DrillGroupView, usedBytes: number): ChartTile[] {
    return group.items.map((item, index) => {
        const size = fmt(item.bytes, 'B')
        const share = itemShare(group, item.bytes, usedBytes)
        const shareText = share === undefined ? '' : `, ${formatPercent(share)} of used`
        return {
            key: item.key,
            label: item.label,
            detail: share === undefined ? size : `${size} · ${formatPercent(share)}`,
            bytes: item.bytes,
            description: `${item.label}, ${item.detail}, ${size}${shareText}`,
            swatch: swatchAt(index),
            activatable: false,
        }
    })
}

/**
 * Legend rows of one drill-down list.
 * @param group Containers or processes.
 * @param usedBytes Size of the used part the lists drill into.
 */
export function drillLegend(group: DrillGroupView, usedBytes: number): LegendRow[] {
    return group.items.map((item, index) => {
        const share = itemShare(group, item.bytes, usedBytes)
        return {
            key: item.key,
            label: item.label,
            value: fmt(item.bytes, 'B'),
            share: share === undefined ? undefined : formatPercent(share),
            note: item.detail,
            swatch: swatchAt(index),
        }
    })
}
