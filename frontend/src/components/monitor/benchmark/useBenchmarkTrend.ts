import { useEffect, useMemo, useState } from 'react'
import type { BenchmarkRun } from '@fullstack-starter/shared'
import { readRunContexts } from './benchmark-run-context'
import { seriesReaderFor, temperatureKeysFor } from './benchmark-series'
import {
    analyzeTrend,
    likelyCauses,
    runsToInspect,
    type RunContext,
    type SlowdownCause,
    type TrendAnalysis,
} from './benchmark-trend'

/** The trend of a node together with the likely causes of a slowdown. */
export type BenchmarkTrendController = {
    analysis: TrendAnalysis
    causes: readonly SlowdownCause[]
    inspecting: boolean
}

type Loaded = { key: string; contexts: ReadonlyMap<string, RunContext> }

/**
 * Builds the slowdown trend of a node from its history. Only when the newest run is a slowdown, it reads what the
 * machine did around the newest run and the runs it is judged against, to name the likely causes. The read is
 * bounded, repeated only when the runs change, and a failed read leaves the causes that need no extra data.
 * @param nodeId The node.
 * @param local Whether the node is the local desktop machine.
 * @param runs The history of the node, if it was read.
 */
export function useBenchmarkTrend(
    nodeId: string,
    local: boolean,
    runs: readonly BenchmarkRun[] | undefined,
): BenchmarkTrendController {
    const analysis = useMemo(() => analyzeTrend(runs ?? []), [runs])
    const inspected = useMemo(() => runsToInspect(analysis, runs ?? []), [analysis, runs])
    const key = `${nodeId}:${local}:${inspected.map(({ id }) => id).join(',')}`
    const [loaded, setLoaded] = useState<Loaded>({ key: '', contexts: new Map() })

    useEffect(() => {
        if (inspected.length === 0) return
        const controller = new AbortController()
        temperatureKeysFor(local)
            .catch(() => [])
            .then((temperatureKeys) =>
                readRunContexts(seriesReaderFor(nodeId, local), inspected, temperatureKeys, controller.signal),
            )
            .then((contexts) => {
                if (!controller.signal.aborted) setLoaded({ key, contexts })
            })
            .catch(() => undefined)
        return () => controller.abort()
    }, [nodeId, local, inspected, key])

    const ready = loaded.key === key
    const contexts = useMemo(() => (ready ? loaded.contexts : new Map<string, RunContext>()), [ready, loaded])
    const causes = useMemo(() => likelyCauses(runs ?? [], analysis, contexts), [runs, analysis, contexts])
    return { analysis, causes, inspecting: inspected.length > 0 && !ready }
}
