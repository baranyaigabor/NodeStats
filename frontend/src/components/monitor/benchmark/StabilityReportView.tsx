'use client'

import { type BenchmarkRun } from '@fullstack-starter/shared'
import { formatDuration } from '../operation-format'
import { Callout, StopNotice, VerificationDetails } from './LoadReportParts'
import { stabilityView } from './stability-report-model'

/**
 * The report of a finished stability run: pass or fail with the count and the location of every wrong result per
 * processor worker, memory pattern and the disk, what was tested, and the limits of the check: only the memory
 * given to the app was tested, and macOS cannot pin workers to cores.
 * @param props.run A finished stability run with a report.
 */
export default function StabilityReportView({ run }: { run: BenchmarkRun }) {
    const stability = run.report?.stability
    if (!run.report || !stability) {
        return <p className='text-xs text-muted-foreground'>This run has no stability report.</p>
    }
    const view = stabilityView(stability)
    return (
        <div className='grid gap-3' data-testid='stability-report'>
            <p className='text-xs text-muted-foreground'>
                {new Date(run.report.startedAt).toLocaleString()} · {formatDuration(stability.durationSeconds * 1000)}{' '}
                of load · {run.report.host.os} {run.report.host.arch}, {run.report.host.logicalCores} logical cores
            </p>
            <StopNotice reason={stability.stopReason} />
            <p className='text-sm font-medium text-foreground' data-testid='stability-verdict'>
                {view.verdict}
            </p>
            <VerificationDetails view={view} />
            <ul aria-label='What was tested' className='flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground'>
                {view.facts.map((fact) => (
                    <li key={fact}>{fact}</li>
                ))}
            </ul>
            <div className='grid gap-1.5' data-testid='stability-notes'>
                {view.notes.map((note) => (
                    <Callout key={note} tone='info'>
                        {note}
                    </Callout>
                ))}
            </div>
        </div>
    )
}
