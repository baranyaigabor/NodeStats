/**
 * View model of the CPU core panel: turns history answers and live readings into labeled groups of rows that
 * the canvas heatmap and the compact live grid draw.
 * @module
 */
import type { CoreHistory } from './core-history'
import { coreIndex, groupCores, type CoreGroup, type CoreInfo } from './core-topology'
import { buildHeatmap, rowCoverage, type HeatRow, type Heatmap } from './heatmap-model'
import { columnCount } from './heatmap-plan'

/** One labeled block of the history heatmap. */
export interface HeatmapGroupView {
    readonly group: CoreGroup
    readonly heatmap: Heatmap
}

/** One tile of the live grid. A core without a reading has a `null` value. */
export interface LiveTile {
    readonly id: number
    readonly value: number | null
}

/** One labeled block of the live grid. */
export interface LiveGroupView {
    readonly group: CoreGroup
    readonly tiles: readonly LiveTile[]
}

/** Inputs of {@link buildHeatmapGroups}. */
export interface HeatmapGroupsInput {
    readonly history: CoreHistory
    /** Cores that report a load right now. */
    readonly liveIds: readonly number[]
    readonly topology?: readonly CoreInfo[]
    /** Width available for the cells, which decides how many time columns are drawn. */
    readonly plotWidth: number
}

/** How a core relates to the window, for tooltips and screen readers. */
export type CoreNote = 'offline' | 'joined' | 'no-data' | 'unavailable' | null

/**
 * Decides whether a row is drawn. A core that is online now is always drawn, even without data. A core that
 * is gone is drawn only when it still has data inside the window, because a hotplugged core leaves history
 * behind while a never-seen index is noise.
 * @param row Row of the grid.
 * @param live Cores that report a load right now.
 */
function isVisible(row: HeatRow, live: ReadonlySet<number>, failed: ReadonlySet<number>): boolean {
    return live.has(row.id) || failed.has(row.id) || rowCoverage(row) !== 'empty'
}

/**
 * Builds the history heatmap blocks.
 * @param input History answer, live cores, topology and drawing width.
 */
export function buildHeatmapGroups({ history, liveIds, topology, plotWidth }: HeatmapGroupsInput): HeatmapGroupView[] {
    const ids = Object.keys(history.series).flatMap((key) => coreIndex(key) ?? [])
    const candidates = [...new Set([...ids, ...liveIds, ...history.failedIds])]
    const columns = columnCount(history.window.end - history.window.start, history.resolutionSeconds, plotWidth)
    const full = buildHeatmap({
        ids: candidates.sort((left, right) => left - right),
        series: history.series,
        window: history.window,
        columns,
        resolutionSeconds: history.resolutionSeconds,
    })
    const live = new Set(liveIds)
    const failed = new Set(history.failedIds)
    const visible = full.rows.filter((row) => isVisible(row, live, failed))
    const byId = new Map(visible.map((row) => [row.id, row]))
    return groupCores(
        visible.map((row) => row.id),
        topology,
    ).map((group) => ({
        group,
        heatmap: { ...full, rows: group.cores.flatMap((id) => byId.get(id) ?? []) },
    }))
}

/**
 * Explains the state of a core in words.
 * @param row Row of the grid.
 * @param live Whether the core reports a load right now.
 * @param failed Whether its history request failed.
 */
export function describeCore(row: HeatRow, live: boolean, failed: boolean): CoreNote {
    if (failed) return 'unavailable'
    if (row.firstColumn === null) return 'no-data'
    if (!live) return 'offline'
    return row.firstColumn > 0 ? 'joined' : null
}

/**
 * Builds the live grid blocks.
 * @param readings Live core readings by metric key.
 * @param topology Optional core classes.
 */
export function buildLiveGroups(
    readings: readonly { readonly key: string; readonly value: number | null }[],
    topology?: readonly CoreInfo[],
): LiveGroupView[] {
    const tiles = readings.flatMap(({ key, value }) => {
        const id = coreIndex(key)
        return id === null ? [] : [{ id, value } satisfies LiveTile]
    })
    const byId = new Map(tiles.map((tile) => [tile.id, tile]))
    return groupCores(
        tiles.map((tile) => tile.id),
        topology,
    ).map((group) => ({ group, tiles: group.cores.flatMap((id) => byId.get(id) ?? []) }))
}

/**
 * Words for a core note, or `null` when the core needs none.
 * @param note Note of a core.
 */
export function noteText(note: CoreNote): string | null {
    switch (note) {
        case null:
            return null
        case 'offline':
            return 'Core went offline in this window'
        case 'joined':
            return 'Core came online in this window'
        case 'no-data':
            return 'No samples in this window'
        case 'unavailable':
            return 'History could not be loaded'
        default: {
            const unreachable: never = note
            return unreachable
        }
    }
}
