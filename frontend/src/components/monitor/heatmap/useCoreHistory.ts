'use client'

import { useEffect, useMemo, useState } from 'react'
import type { MonitorHistoryRange } from '@fullstack-starter/shared'
import { isMovingRange } from '../timeRange'
import { loadCoreHistory, type CoreHistory } from './core-history'
import { coreHistoryIo } from './core-history-io'
import { decodeRange, encodeRange } from './range-key'
import { parseCoreIds } from './core-topology'
import { planHeatmap, type HeatmapPlan } from './heatmap-plan'

/** Interval at which a moving window is read again. */
export const HEATMAP_REFRESH_MS = 15_000

/** What the heatmap has to show right now. */
export type CoreHistoryState =
    | { readonly status: 'idle' }
    | { readonly status: 'loading' }
    | { readonly status: 'ready'; readonly history: CoreHistory }
    | { readonly status: 'error'; readonly message: string }

const IDLE: CoreHistoryState = { status: 'idle' }
const LOADING: CoreHistoryState = { status: 'loading' }
const FALLBACK_ERROR = 'The core history could not be loaded.'

/** Parameters of {@link useCoreHistory}. */
export interface CoreHistoryRequest {
    /** The hook stays idle while this is `false`, so a hidden panel costs no requests. */
    readonly enabled: boolean
    readonly nodeId: string
    readonly local: boolean
    /** Comma separated logical CPU indices that may have history. */
    readonly idsKey: string
    readonly page: number
    readonly range: MonitorHistoryRange
}

function errorMessage(failure: unknown): string {
    return failure instanceof Error && failure.message ? failure.message : FALLBACK_ERROR
}

/**
 * Loads the per-core history of one page and keeps a moving window fresh. A superseded load is aborted, so a
 * slow answer can never overwrite a newer one.
 * @param request Node, cores, page and range.
 * @returns The plan of the page and the load state.
 */
export function useCoreHistory({ enabled, nodeId, local, idsKey, page, range }: CoreHistoryRequest): {
    plan: HeatmapPlan
    state: CoreHistoryState
} {
    const plan = useMemo(() => planHeatmap(parseCoreIds(idsKey), page), [idsKey, page])
    const pageKey = plan.ids.join(',')
    const rangeKey = encodeRange(range)
    const scope = `${nodeId}|${Number(local)}|${pageKey}|${rangeKey}`
    const [loaded, setLoaded] = useState<{ scope: string; value: CoreHistoryState }>({ scope: '', value: IDLE })

    useEffect(() => {
        if (!enabled || plan.ids.length === 0) return
        const controller = new AbortController()
        const range = decodeRange(rangeKey)
        let timer: ReturnType<typeof setTimeout> | undefined
        const moving = isMovingRange(range)
        const read = async () => {
            try {
                const history = await loadCoreHistory(plan, coreHistoryIo({ nodeId, local, range }), controller.signal)
                if (!controller.signal.aborted) setLoaded({ scope, value: { status: 'ready', history } })
            } catch (failure) {
                if (!controller.signal.aborted)
                    setLoaded({ scope, value: { status: 'error', message: errorMessage(failure) } })
            }
            if (moving && !controller.signal.aborted) timer = setTimeout(read, HEATMAP_REFRESH_MS)
        }
        void read()
        return () => {
            controller.abort()
            clearTimeout(timer)
        }
    }, [enabled, plan, nodeId, local, rangeKey, scope])

    if (!enabled || plan.ids.length === 0) return { plan, state: IDLE }
    return { plan, state: loaded.scope === scope ? loaded.value : LOADING }
}
