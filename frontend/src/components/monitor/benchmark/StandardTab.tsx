'use client'

import { useId, useState } from 'react'
import { LuPlay } from 'react-icons/lu'
import type { BenchmarkRun, NodeCapabilityStatus } from '@fullstack-starter/shared'
import BenchmarkComparison from './BenchmarkComparison'
import BenchmarkHistory from './BenchmarkHistory'
import BenchmarkSchedule from './BenchmarkSchedule'
import BenchmarkStartDialog, { type BenchmarkChoice } from './BenchmarkStartDialog'
import BenchmarkTrend from './BenchmarkTrend'
import { benchmarkGate } from './benchmark-gate'
import type { BenchmarkController } from './useBenchmark'
import type { BenchmarkComparisonController } from './useBenchmarkComparison'
import type { BenchmarkScheduleController } from './useBenchmarkSchedule'
import type { BenchmarkTrendController } from './useBenchmarkTrend'

const RUNNING_REASON = 'A benchmark is already queued or running on this host.'

/**
 * The tab of the standard benchmark: the start button with its confirmation, the history of the standard runs, the
 * slowdown trend, the comparison of results of one test version and, on the local machine, the opt-in schedule.
 * Stress and stability runs never appear here, because they are never compared with a standard run.
 * @param props.nodeName Display name of the host, used in the confirmation.
 * @param props.capabilities What the host allows, as the server last reported it.
 * @param props.local Whether the host is the local desktop machine.
 * @param props.benchmark The history and the actions of the panel.
 * @param props.runs The standard runs, newest first, once the history is read.
 * @param props.comparison The comparison of the standard runs.
 * @param props.trend The slowdown trend of the standard runs.
 * @param props.schedule The opt-in schedule of the local machine.
 */
export default function StandardTab({
    nodeName,
    capabilities,
    local,
    benchmark,
    runs,
    comparison,
    trend,
    schedule,
}: {
    nodeName: string
    capabilities: NodeCapabilityStatus | undefined
    local: boolean
    benchmark: BenchmarkController
    runs: readonly BenchmarkRun[] | undefined
    comparison: BenchmarkComparisonController
    trend: BenchmarkTrendController
    schedule: BenchmarkScheduleController
}) {
    const [confirming, setConfirming] = useState(false)
    const reasonId = useId()
    const gate = benchmarkGate(local, capabilities)
    const blocked = benchmark.activeRun ? RUNNING_REASON : gate.reason
    const disabled = !gate.enabled || benchmark.activeRun !== undefined || benchmark.busy

    function start(choice: BenchmarkChoice) {
        void benchmark.start({ settings: { cases: choice.cases } })
    }

    return (
        <>
            <div className='flex flex-wrap items-center justify-between gap-3 px-3.5 py-3'>
                <div className='grid gap-0.5'>
                    <p className='text-xs text-foreground'>
                        Measure CPU, memory and disk speed of this host. It runs only when you start it.
                    </p>
                    {blocked && (
                        <p id={reasonId} data-testid='benchmark-blocked' className='text-xs text-muted-foreground'>
                            {blocked}
                        </p>
                    )}
                </div>
                <button
                    type='button'
                    disabled={disabled}
                    aria-describedby={blocked ? reasonId : undefined}
                    onClick={() => setConfirming(true)}
                    className='inline-flex h-8 items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/12 px-3 text-xs font-medium text-primary transition-colors hover:bg-primary/20 disabled:cursor-not-allowed disabled:opacity-50'
                >
                    <LuPlay className='size-3.5' aria-hidden='true' />
                    <span>Run benchmark…</span>
                </button>
            </div>
            {runs && <BenchmarkTrend analysis={trend.analysis} causes={trend.causes} inspecting={trend.inspecting} />}
            {runs && <BenchmarkHistory runs={runs} selected={comparison.selected} onToggle={comparison.toggle} />}
            {runs && <BenchmarkComparison controller={comparison} />}
            {local && <BenchmarkSchedule controller={schedule} />}
            <BenchmarkStartDialog
                open={confirming}
                nodeName={nodeName}
                onOpenChange={setConfirming}
                onConfirm={start}
            />
        </>
    )
}
