'use client'

import { type BenchmarkRun } from '@fullstack-starter/shared'
import { formatDuration } from '../operation-format'
import { Callout, StopNotice, VerificationDetails } from './LoadReportParts'
import { StressReportChart } from './StressCharts'
import { verificationView } from './stability-report-model'
import { figureRows } from './stress-report-model'

const INTERFERENCE_WARNING =
    'Other processes were busy during the run, so a drop in throughput may come from them and not from throttling. Run the test again with the machine otherwise idle for a clean result.'

/**
 * The report of a finished stress run: why it ended if it stopped early, the warning about other processes, the
 * figures table with the verdict, the chart of throughput, temperature and fans, and the verification when the run
 * checked its results.
 * @param props.run A finished stress run with a report.
 */
export default function StressReportView({ run }: { run: BenchmarkRun }) {
    const stress = run.report?.stress
    if (!run.report || !stress) {
        return <p className='text-xs text-muted-foreground'>This run has no stress report.</p>
    }
    const rows = figureRows(stress)
    const verification = stress.verification
        ? verificationView(stress.verification, stress.stopReason !== undefined)
        : undefined
    return (
        <div className='grid gap-3' data-testid='stress-report'>
            <p className='text-xs text-muted-foreground'>
                {new Date(run.report.startedAt).toLocaleString()} · {formatDuration(stress.loadSeconds * 1000)} of load,{' '}
                {formatDuration(stress.coolDownSeconds * 1000)} of cool-down · {run.report.host.os}{' '}
                {run.report.host.arch}, {run.report.host.logicalCores} logical cores
            </p>
            <StopNotice reason={stress.stopReason} />
            {stress.figures.interference?.warning && (
                <Callout tone='warning' testId='interference-warning'>
                    {INTERFERENCE_WARNING}
                </Callout>
            )}
            <table aria-label='Stress figures' className='w-full border-collapse text-left text-xs'>
                <thead className='border-b border-[#282a31] text-[11px] font-medium uppercase tracking-wider text-muted-foreground'>
                    <tr>
                        <th scope='col' className='px-2 py-1.5 font-medium'>
                            Figure
                        </th>
                        <th scope='col' className='px-2 py-1.5 font-medium'>
                            Value
                        </th>
                    </tr>
                </thead>
                <tbody className='divide-y divide-[#22242a]'>
                    {rows.map((row) => (
                        <tr key={row.key} data-figure={row.key} className='align-top'>
                            <th scope='row' className='whitespace-nowrap px-2 py-1.5 font-medium text-foreground'>
                                {row.title}
                            </th>
                            <td className={`px-2 py-1.5 ${row.key === 'verdict' ? 'font-medium text-foreground' : ''}`}>
                                <ul className='grid gap-0.5'>
                                    {row.values.map((value) => (
                                        <li key={`${value.label ?? ''}:${value.text}`}>
                                            {value.label && (
                                                <span className='text-muted-foreground'>{value.label}: </span>
                                            )}
                                            {value.text}
                                        </li>
                                    ))}
                                </ul>
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
            {stress.series.points > 0 && <StressReportChart report={stress} />}
            {verification && (
                <div className='grid gap-1.5'>
                    <h4 className='text-xs font-semibold text-foreground'>Verified results</h4>
                    <VerificationDetails view={verification} />
                </div>
            )}
        </div>
    )
}
