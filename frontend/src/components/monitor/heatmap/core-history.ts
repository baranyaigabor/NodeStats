/**
 * Loads the per-core history of one heatmap page at one common resolution. Requests run in a bounded pool,
 * and cores whose request failed are reported apart from cores that simply have no data.
 * @module
 */
import type { MonitorSeries } from '@fullstack-starter/shared'
import { coreKey } from './core-topology'
import type { HeatPoint, HeatWindow } from './heatmap-model'
import { HEATMAP_PARALLEL_REQUESTS, type HeatmapPlan } from './heatmap-plan'

/** Source of `history/batch` answers for a list of metric keys. */
export interface CoreHistoryIo {
    batch(keys: readonly string[], signal: AbortSignal): Promise<MonitorSeries>
}

/** Per-core history of one page. */
export interface CoreHistory {
    readonly window: HeatWindow
    /** Coarsest bucket width any request used. Requests of one page share one window, so they match in practice. */
    readonly resolutionSeconds: number
    readonly tier?: MonitorSeries['tier']
    readonly series: Readonly<Record<string, readonly HeatPoint[]>>
    /** Cores whose request failed. Their cells must not be read as "no data". */
    readonly failedIds: readonly number[]
}

interface BatchOutcome {
    readonly ids: readonly number[]
    readonly result: MonitorSeries | null
    readonly error: unknown
}

async function readBatch(ids: readonly number[], io: CoreHistoryIo, signal: AbortSignal): Promise<BatchOutcome> {
    try {
        return { ids, result: await io.batch(ids.map(coreKey), signal), error: null }
    } catch (error) {
        if (signal.aborted) throw error
        return { ids, result: null, error }
    }
}

async function runPool<T, R>(items: readonly T[], width: number, task: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length)
    let next = 0
    const worker = async () => {
        while (next < items.length) {
            const index = next
            next += 1
            results[index] = await task(items[index])
        }
    }
    await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker))
    return results
}

function toPoints(result: MonitorSeries, keys: readonly string[]): [string, readonly HeatPoint[]][] {
    return keys.flatMap((key) => {
        const points = result.series[key]
        return points ? [[key, points.map(({ at, value }) => ({ at, value }))] as [string, readonly HeatPoint[]]] : []
    })
}

/**
 * Loads the history of one planned page.
 * @param plan Page of cores and their request batches.
 * @param io Source of history answers.
 * @param signal Cancels the pool.
 * @param width Requests that run at the same time.
 * @throws The first error when every request failed.
 */
export async function loadCoreHistory(
    plan: HeatmapPlan,
    io: CoreHistoryIo,
    signal: AbortSignal,
    width = HEATMAP_PARALLEL_REQUESTS,
): Promise<CoreHistory> {
    const outcomes = await runPool(plan.batches, width, (ids) => readBatch(ids, io, signal))
    const answered = outcomes.filter((outcome): outcome is BatchOutcome & { result: MonitorSeries } => !!outcome.result)
    if (plan.batches.length > 0 && answered.length === 0) throw outcomes[0].error
    const starts = answered.map(({ result }) => Date.parse(result.from))
    const ends = answered.map(({ result }) => Date.parse(result.to))
    return {
        window: { start: Math.min(...starts), end: Math.max(...ends) },
        resolutionSeconds: Math.max(...answered.map(({ result }) => result.resolutionSeconds)),
        tier: answered[0]?.result.tier,
        series: Object.fromEntries(answered.flatMap(({ ids, result }) => toPoints(result, ids.map(coreKey)))),
        failedIds: outcomes.flatMap((outcome) => (outcome.result ? [] : outcome.ids)),
    }
}
