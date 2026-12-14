'use client'

import { useMemo, useState } from 'react'
import type { MonitorHistoryRange } from '@fullstack-starter/shared'
import type { Reading } from '../data'
import CoreHeatmapChart from './CoreHeatmapChart'
import CoreLiveGrid from './CoreLiveGrid'
import { coreIndex, coreKey, historyCoreIds, joinCoreIds, parseCoreIds, type CoreInfo } from './core-topology'
import { buildLiveGroups } from './heatmap-view-model'
import { useCpuTopology } from './useCpuTopology'
import { useCoreHistory } from './useCoreHistory'
import './heatmap.css'

type HeatmapMode = 'history' | 'live'

const MODES: readonly { id: HeatmapMode; label: string }[] = [
    { id: 'history', label: 'History' },
    { id: 'live', label: 'Live' },
]

/**
 * Per-core CPU load panel: a heatmap of the selected window and a compact live grid. It is meant to sit under
 * the CPU details of a node and works without any topology information.
 * @param props.active Whether the host view is visible; the panel stops polling when it is not.
 * @param props.nodeId Node whose cores are shown.
 * @param props.local Whether the node is the local desktop node.
 * @param props.cores Live readings of the logical CPUs.
 * @param props.range Time range of the host view.
 * @param props.topology Optional core classes for P/E grouping. Without it the panel reads the `cpuTopology`
 *   section of the node.
 * @param props.onPickCore Reports the metric key of a core the viewer clicked.
 */
export default function CpuCoreHeatmap({
    active,
    nodeId,
    local,
    cores,
    range,
    topology: topologyOverride,
    onPickCore,
}: {
    active: boolean
    nodeId: string
    local: boolean
    cores: readonly Pick<Reading, 'key' | 'value'>[]
    range: MonitorHistoryRange
    topology?: readonly CoreInfo[]
    onPickCore: (key: string) => void
}) {
    const sectionTopology = useCpuTopology(nodeId, active && !local)
    const topology = topologyOverride ?? sectionTopology
    const [mode, setMode] = useState<HeatmapMode>('history')
    const [page, setPage] = useState(0)
    const liveKey = joinCoreIds(cores.flatMap(({ key }) => coreIndex(key) ?? []))
    const liveIds = useMemo(() => parseCoreIds(liveKey), [liveKey])
    const idsKey = joinCoreIds(historyCoreIds(liveIds))
    const { plan, state } = useCoreHistory({
        enabled: active && mode === 'history',
        nodeId,
        local,
        idsKey,
        page,
        range,
    })
    const liveGroups = useMemo(() => buildLiveGroups(cores, topology), [cores, topology])

    return (
        <section className='core-panel' aria-label='Core load map'>
            <div className='core-panel-head'>
                <h3>Core load map</h3>
                <div className='chart-switch' role='group' aria-label='Core load view'>
                    {MODES.map(({ id, label }) => (
                        <button key={id} type='button' aria-pressed={mode === id} onClick={() => setMode(id)}>
                            {label}
                        </button>
                    ))}
                </div>
            </div>
            {mode === 'history' ? (
                <CoreHeatmapChart
                    state={state}
                    plan={plan}
                    liveIds={liveIds}
                    topology={topology}
                    onPage={setPage}
                    onPick={(id) => onPickCore(coreKey(id))}
                />
            ) : (
                <CoreLiveGrid groups={liveGroups} onPick={onPickCore} />
            )}
        </section>
    )
}
