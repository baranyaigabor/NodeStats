'use client'

import { useEffect, useMemo, useState } from 'react'
import type { SectionPanelProps } from '../sections/section-types'
import BenchmarkProgress from './BenchmarkProgress'
import BenchmarkTabs, { BENCHMARK_TAB_PANEL_ID, tabButtonId } from './BenchmarkTabs'
import LoadRunLive from './LoadRunLive'
import LoadTab from './LoadTab'
import StandardTab from './StandardTab'
import { partitionRuns, runModeOf, type BenchmarkTab } from './benchmark-modes'
import { BENCHMARK_SECTION } from './benchmark-section'
import { subscribeBenchmarkTab, takeBenchmarkTab } from './benchmark-tab-intent'
import { isRestingRefusal } from './load-history'
import { useBenchmark } from './useBenchmark'
import { useBenchmarkComparison } from './useBenchmarkComparison'
import { useBenchmarkSchedule } from './useBenchmarkSchedule'
import { useBenchmarkTrend } from './useBenchmarkTrend'

const FALLBACK_HOST_NAME = 'this host'

/**
 * The benchmark panel of a host. Three tabs hold the three kinds of test: the standard benchmark with its history,
 * trend and comparison, the stress test and the stability check. Every kind starts only after an explicit
 * confirmation, keeps its own history and is never compared with another kind. An active run is shown above the tabs
 * whichever tab is open: a standard run with its progress, a stress or stability run with its live view and Stop
 * button. The start buttons stay visible when the host does not allow a test and then say why instead of hiding. The
 * local desktop machine runs through the desktop shell, which asks again in a native dialog. The frame around it is
 * drawn by the panel registry.
 * @param props.nodeId The host.
 * @param props.nodeName Display name of the host, used in the confirmation.
 * @param props.capabilities What the host allows, as the server last reported it.
 * @param props.sections The latest sections of the host, of which the `benchmark` section carries the live record of a stress test.
 * @param props.active Whether the workspace is visible and should keep the history fresh.
 * @param props.local Whether the host is the local desktop machine, which is benchmarked through the desktop shell.
 */
export default function BenchmarkPanel({
    nodeId,
    nodeName,
    capabilities,
    sections,
    active,
    local = false,
}: SectionPanelProps) {
    const [tab, setTab] = useState<BenchmarkTab>(() => takeBenchmarkTab(nodeId) ?? 'standard')
    const benchmark = useBenchmark(nodeId, active, local)
    const allRuns = benchmark.history.status === 'ready' ? benchmark.history.runs : undefined
    const groups = useMemo(() => (allRuns ? partitionRuns(allRuns) : undefined), [allRuns])
    const comparison = useBenchmarkComparison(nodeId, groups?.standard, active, local)
    const trend = useBenchmarkTrend(nodeId, local, groups?.standard)
    const schedule = useBenchmarkSchedule(local)
    const host = nodeName ?? FALLBACK_HOST_NAME
    const loadRefusal = isRestingRefusal(benchmark.actionCode, benchmark.actionError)
    const showActionError = benchmark.actionError !== '' && !(loadRefusal && tab !== 'standard')

    useEffect(() => subscribeBenchmarkTab(nodeId, setTab), [nodeId])

    return (
        <div className='-m-[14px] overflow-hidden rounded-[8px]'>
            <BenchmarkTabs tab={tab} onChange={setTab} />
            {showActionError && (
                <p role='alert' className='border-b border-[#262830] px-3.5 py-2 text-xs text-rose-300'>
                    {benchmark.actionError}
                </p>
            )}
            {benchmark.activeRun &&
                (runModeOf(benchmark.activeRun) === 'standard' ? (
                    <BenchmarkProgress
                        run={benchmark.activeRun}
                        busy={benchmark.busy}
                        onCancel={(runId) => void benchmark.cancel(runId)}
                    />
                ) : (
                    <LoadRunLive
                        nodeId={nodeId}
                        local={local}
                        run={benchmark.activeRun}
                        section={sections[BENCHMARK_SECTION]}
                        busy={benchmark.busy}
                        onStop={(runId) => void benchmark.cancel(runId)}
                    />
                ))}
            {benchmark.history.status === 'loading' && (
                <p role='status' className='border-t border-[#262830] px-3.5 py-3 text-xs text-muted-foreground'>
                    Loading the benchmark history…
                </p>
            )}
            {benchmark.history.status === 'error' && (
                <p role='alert' className='border-t border-[#262830] px-3.5 py-3 text-xs text-rose-300'>
                    {benchmark.history.message}
                </p>
            )}
            <div id={BENCHMARK_TAB_PANEL_ID} role='tabpanel' aria-labelledby={tabButtonId(tab)}>
                {tab === 'standard' && (
                    <StandardTab
                        nodeName={host}
                        capabilities={capabilities}
                        local={local}
                        benchmark={benchmark}
                        runs={groups?.standard}
                        comparison={comparison}
                        trend={trend}
                        schedule={schedule}
                    />
                )}
                {tab === 'stress' && (
                    <LoadTab
                        mode='stress'
                        nodeId={nodeId}
                        nodeName={host}
                        capabilities={capabilities}
                        local={local}
                        benchmark={benchmark}
                        runs={groups?.stress ?? []}
                        allRuns={allRuns ?? []}
                    />
                )}
                {tab === 'stability' && (
                    <LoadTab
                        mode='stability'
                        nodeId={nodeId}
                        nodeName={host}
                        capabilities={capabilities}
                        local={local}
                        benchmark={benchmark}
                        runs={groups?.stability ?? []}
                        allRuns={allRuns ?? []}
                    />
                )}
            </div>
        </div>
    )
}
