'use client'

import { useId, useMemo, useState } from 'react'
import { LuFlame, LuShieldCheck } from 'react-icons/lu'
import type { BenchmarkRun, NodeCapabilityStatus } from '@fullstack-starter/shared'
import { AgentSettingsLink } from '@/components/desktop/AgentSettingsLink'
import { Callout } from './LoadReportParts'
import LoadHistory from './LoadHistory'
import LoadStartDialog from './LoadStartDialog'
import StabilityReportView from './StabilityReportView'
import StressOverlay from './StressOverlay'
import StressReportView from './StressReportView'
import { stressGate } from './benchmark-gate'
import { isRestingRefusal, latestOverlayPair, restingNotice, toggleOverlayRun } from './load-history'
import { loadRequestSettings, safetySummary, type LoadChoice, type LoadMode } from './load-choice'
import type { BenchmarkController } from './useBenchmark'
import { useNow } from './useNow'

const RUNNING_REASON = 'A benchmark is already queued or running on this host.'

const START_LABELS: Record<LoadMode, string> = {
    stress: 'Run stress test…',
    stability: 'Run stability check…',
}

const HEADINGS: Record<LoadMode, string> = {
    stress: 'Stress test',
    stability: 'Stability check',
}

const REST_REFRESH_MS = 15_000

function newestWithReport(runs: readonly BenchmarkRun[]): BenchmarkRun | undefined {
    return runs.find((run) => run.report !== null)
}

/**
 * The tab of the stress test or of the stability check. It explains what the test does and its safety rules, starts
 * a run after the confirmation, tells when the machine is still resting, lists the runs of its own kind apart from
 * the standard benchmark, opens the report of a run and, for the stress test, lays finished runs over each other.
 * The start button stays visible when the host does not allow the load and then says why and links to the agent
 * settings.
 * @param props.mode The kind of test of the tab.
 * @param props.nodeId The host.
 * @param props.nodeName Display name of the host.
 * @param props.capabilities What the host allows, as the server last reported it.
 * @param props.local Whether the host is the local desktop machine.
 * @param props.benchmark The history and the actions of the panel.
 * @param props.runs The runs of this mode, newest first.
 * @param props.allRuns Every run of the host, which the rest between two load runs is counted from.
 */
export default function LoadTab({
    mode,
    nodeId,
    nodeName,
    capabilities,
    local,
    benchmark,
    runs,
    allRuns,
}: {
    mode: LoadMode
    nodeId: string
    nodeName: string
    capabilities: NodeCapabilityStatus | undefined
    local: boolean
    benchmark: BenchmarkController
    runs: readonly BenchmarkRun[]
    allRuns: readonly BenchmarkRun[]
}) {
    const [confirming, setConfirming] = useState(false)
    const [viewedChoice, setViewedChoice] = useState<string | undefined>()
    const [overlayChoice, setOverlayChoice] = useState<string[] | undefined>()
    const reasonId = useId()
    const now = useNow(REST_REFRESH_MS, true)
    const gate = stressGate(local, capabilities)
    const resting = restingNotice(allRuns, now)
    const refusal = benchmark.actionError ? { code: benchmark.actionCode, message: benchmark.actionError } : undefined
    const refusedResting =
        refusal && isRestingRefusal(refusal.code, refusal.message) ? restingNotice(allRuns, now, refusal) : null
    const blocked = benchmark.activeRun ? RUNNING_REASON : (gate.reason ?? resting)
    const disabled = !gate.enabled || benchmark.activeRun !== undefined || benchmark.busy || resting !== null
    const [lead, ...rules] = useMemo(() => safetySummary(mode), [mode])
    const viewed = runs.find((run) => run.id === viewedChoice && run.report) ?? newestWithReport(runs)
    const overlaySelected = overlayChoice ?? latestOverlayPair(runs)

    function start(choice: LoadChoice) {
        setOverlayChoice(undefined)
        void benchmark.start({ settings: loadRequestSettings(choice) })
    }

    return (
        <div data-testid={`load-tab-${mode}`}>
            <div className='grid gap-2.5 px-3.5 py-3'>
                <div className='flex flex-wrap items-start justify-between gap-3'>
                    <div className='grid max-w-3xl gap-1.5'>
                        <p className='inline-flex items-center gap-1.5 text-xs text-foreground'>
                            <LuFlame className='size-3.5 shrink-0 text-amber-300' aria-hidden='true' />
                            {lead}
                        </p>
                        <ul aria-label='Safety rules' className='grid gap-1 text-xs text-muted-foreground'>
                            {rules.map((rule) => (
                                <li key={rule} className='flex gap-1.5'>
                                    <LuShieldCheck className='mt-0.5 size-3 shrink-0' aria-hidden='true' />
                                    <span>{rule}</span>
                                </li>
                            ))}
                        </ul>
                    </div>
                    <button
                        type='button'
                        disabled={disabled}
                        aria-describedby={blocked ? reasonId : undefined}
                        onClick={() => setConfirming(true)}
                        className='inline-flex h-8 items-center gap-1.5 rounded-lg border border-primary/40 bg-primary/12 px-3 text-xs font-medium text-primary transition-colors hover:bg-primary/20 disabled:cursor-not-allowed disabled:opacity-50'
                    >
                        <LuFlame className='size-3.5' aria-hidden='true' />
                        <span>{START_LABELS[mode]}</span>
                    </button>
                </div>
                {blocked && (
                    <p id={reasonId} data-testid='load-blocked' className='text-xs text-muted-foreground'>
                        {blocked}{' '}
                        {gate.switchedOff && <AgentSettingsLink group='control' label='Open agent settings' />}
                    </p>
                )}
                {refusedResting && resting === null && (
                    <Callout tone='warning' testId='resting-refusal'>
                        {refusedResting}
                    </Callout>
                )}
            </div>
            {viewed && (
                <section
                    aria-label={`${HEADINGS[mode]} report`}
                    className='grid gap-2 border-t border-[#262830] px-3.5 py-3'
                    data-testid='load-report'
                >
                    <h3 className='text-xs font-semibold tracking-tight text-foreground'>{HEADINGS[mode]} report</h3>
                    {mode === 'stress' ? <StressReportView run={viewed} /> : <StabilityReportView run={viewed} />}
                </section>
            )}
            <LoadHistory
                mode={mode}
                runs={runs}
                viewedId={viewed?.id}
                onView={setViewedChoice}
                overlaySelected={mode === 'stress' ? overlaySelected : undefined}
                onToggleOverlay={
                    mode === 'stress'
                        ? (runId) => setOverlayChoice(toggleOverlayRun(overlaySelected, runId))
                        : undefined
                }
            />
            {mode === 'stress' && runs.length > 0 && (
                <StressOverlay
                    runs={runs}
                    selected={overlaySelected}
                    onRemove={(runId) => setOverlayChoice(overlaySelected.filter((id) => id !== runId))}
                    onClear={() => setOverlayChoice([])}
                />
            )}
            <LoadStartDialog
                open={confirming}
                nodeId={nodeId}
                mode={mode}
                nodeName={nodeName}
                local={local}
                onOpenChange={setConfirming}
                onConfirm={start}
            />
        </div>
    )
}
