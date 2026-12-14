'use client'

import { useId, useState } from 'react'
import { LuPlay } from 'react-icons/lu'
import { operationGate } from '../operation-gate'
import type { SectionPanelProps } from '../sections/section-types'
import BenchmarkComparison from './BenchmarkComparison'
import BenchmarkHistory from './BenchmarkHistory'
import BenchmarkProgress from './BenchmarkProgress'
import BenchmarkStartDialog, { type BenchmarkChoice } from './BenchmarkStartDialog'
import { useBenchmark } from './useBenchmark'
import { useBenchmarkComparison } from './useBenchmarkComparison'

const RUNNING_REASON = 'A benchmark is already queued or running on this host.'

const FALLBACK_HOST_NAME = 'this host'

/**
 * The benchmark panel of a host: starts a run after an explicit confirmation, follows and cancels it, lists the
 * history and compares results of one test version. The start button stays visible when the host does not
 * allow benchmarks and then says why instead of hiding. The frame around it is drawn by the panel registry.
 * @param props.nodeId The host.
 * @param props.nodeName Display name of the host, used in the confirmation.
 * @param props.capabilities What the host allows, as the server last reported it.
 * @param props.active Whether the workspace is visible and should keep the history fresh.
 */
export default function BenchmarkPanel({ nodeId, nodeName, capabilities, active }: SectionPanelProps) {
    const [confirming, setConfirming] = useState(false)
    const reasonId = useId()
    const benchmark = useBenchmark(nodeId, active)
    const runs = benchmark.history.status === 'ready' ? benchmark.history.runs : undefined
    const comparison = useBenchmarkComparison(nodeId, runs, active)
    const gate = operationGate(capabilities, 'benchmark')
    const blocked = benchmark.activeRun ? RUNNING_REASON : gate.reason
    const disabled = !gate.enabled || benchmark.activeRun !== undefined || benchmark.busy

    function start(choice: BenchmarkChoice) {
        void benchmark.start({ maxDurationMs: choice.maxDurationMs, settings: { cases: choice.cases } })
    }

    return (
        <>
            <div className='-m-[14px] overflow-hidden rounded-[8px]'>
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
                {benchmark.actionError && (
                    <p role='alert' className='border-t border-[#262830] px-3.5 py-2 text-xs text-rose-300'>
                        {benchmark.actionError}
                    </p>
                )}
                {benchmark.activeRun && (
                    <BenchmarkProgress
                        run={benchmark.activeRun}
                        busy={benchmark.busy}
                        onCancel={(runId) => void benchmark.cancel(runId)}
                    />
                )}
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
                {runs && <BenchmarkHistory runs={runs} selected={comparison.selected} onToggle={comparison.toggle} />}
                {runs && <BenchmarkComparison controller={comparison} />}
            </div>
            <BenchmarkStartDialog
                open={confirming}
                nodeName={nodeName ?? FALLBACK_HOST_NAME}
                onOpenChange={setConfirming}
                onConfirm={start}
            />
        </>
    )
}
