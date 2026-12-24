import type { MouseEvent } from 'react'
import type { AlertEvidence } from '@fullstack-starter/shared'
import { beforeAlertText, offlineAgeText, plainText, processMetricText } from './alert-evidence-model'

export type AlertEvidenceBlockProps = {
    evidence: AlertEvidence
    /** Epoch milliseconds of the alert. Changes are shown relative to it. */
    alertAt: number
    /** Task Manager History tab at the alert time. */
    historyHref: string
    /** Opens the History tab in a Task Manager window. The link is used when it is missing. */
    onOpenHistory?: () => void
    /** Host timeline around the alert time, as a link. */
    timelineHref?: string
    /** Shows the host timeline around the alert time in place, when there is no link. */
    onShowTimeline?: () => void
}

const linkClass =
    'rounded-sm text-primary underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-primary'
const headingClass = 'font-semibold text-muted-foreground'

/**
 * Likely cause of a firing alert: the top processes for the watched resource, the changes shortly before the alert,
 * and the age of the last known data for an offline node. Wording is "Top" and "Shortly before", which state what was
 * close in time, not a proven cause. Names and summaries are untrusted and are rendered as plain text.
 */
export default function AlertEvidenceBlock({
    evidence,
    alertAt,
    historyHref,
    onOpenHistory,
    timelineHref,
    onShowTimeline,
}: AlertEvidenceBlockProps) {
    const when = new Date(alertAt).toLocaleString()
    return (
        <section
            aria-label='Alert evidence'
            className='grid gap-2 rounded-md border border-border bg-background p-2.5 text-xs'
        >
            {evidence.staleAgeSeconds !== undefined && (
                <p className='font-medium'>{offlineAgeText(evidence.staleAgeSeconds)}</p>
            )}
            {evidence.topProcesses.length > 0 && (
                <div className='grid gap-1'>
                    <h4 className={headingClass}>Top</h4>
                    <ul className='grid gap-0.5'>
                        {evidence.topProcesses.map((process, index) => (
                            <li key={`${index}-${process.name}`} className='flex min-w-0 flex-wrap gap-x-2'>
                                <span className='min-w-0 font-medium break-all'>{plainText(process.name, 120)}</span>
                                <span className='text-muted-foreground'>
                                    {processMetricText(process, evidence.resource)}
                                </span>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            {evidence.recentChanges.length > 0 && (
                <div className='grid gap-1'>
                    <h4 className={headingClass}>Shortly before</h4>
                    <ul className='grid gap-0.5'>
                        {evidence.recentChanges.map((change, index) => (
                            <li key={`${index}-${change.at}`} className='min-w-0 break-words'>
                                {`${beforeAlertText(Date.parse(change.at), alertAt)} · ${plainText(change.summary, 240)}`}
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            <div className='flex flex-wrap gap-x-3 gap-y-1'>
                <a
                    href={historyHref}
                    className={linkClass}
                    onClick={
                        onOpenHistory
                            ? (event: MouseEvent<HTMLAnchorElement>) => {
                                  event.preventDefault()
                                  onOpenHistory()
                              }
                            : undefined
                    }
                >
                    {`Open History at ${when}`}
                </a>
                {timelineHref ? (
                    <a href={timelineHref} className={linkClass}>
                        Show timeline
                    </a>
                ) : (
                    onShowTimeline && (
                        <button type='button' className={linkClass} onClick={onShowTimeline}>
                            Show timeline
                        </button>
                    )
                )}
            </div>
        </section>
    )
}
