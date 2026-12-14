import type { ReactNode } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import SectionFreshness from './SectionFreshness'
import { STATE_ICONS } from './section-icons'
import type { PanelSummary, SectionStatusView } from './section-status-model'
import './sections.css'

/**
 * Placeholder of a panel that is loading its data or its code.
 * @param props.title Title of the panel, for the screen reader.
 */
export function PanelSkeleton({ title }: { title: string }) {
    return (
        <div role='status' className='section-skeleton'>
            <span className='sr-only'>Loading {title}…</span>
            <Skeleton className='h-4 w-1/3' />
            <Skeleton className='h-14 w-full' />
        </div>
    )
}

function PanelEmpty({ status }: { status: SectionStatusView }) {
    const Icon = STATE_ICONS[status.state]
    return (
        <div role='status' className='section-empty' data-state={status.state}>
            <Icon aria-hidden='true' />
            <b>{status.label}</b>
            <p>{status.detail}</p>
        </div>
    )
}

function PanelNotes({ summary }: { summary: PanelSummary }) {
    if (summary.issues.length === 0 && !summary.refreshFailure) return null
    return (
        <div className='section-notes'>
            {summary.issues.map(({ name, status }) => (
                <p key={name} data-state={status.state} title={status.detail}>
                    {name}: {status.label}
                </p>
            ))}
            {summary.refreshFailure && <p data-state='stale'>Could not refresh: {summary.refreshFailure}</p>}
        </div>
    )
}

function PanelBody({ title, summary, children }: { title: string; summary: PanelSummary; children: ReactNode }) {
    switch (summary.body) {
        case 'loading':
            return <PanelSkeleton title={title} />
        case 'error':
            return (
                <p role='alert' className='inline-error'>
                    {summary.error} Retrying…
                </p>
            )
        case 'empty':
            return summary.status ? <PanelEmpty status={summary.status} /> : null
        case 'content':
            return (
                <>
                    {children}
                    <PanelNotes summary={summary} />
                </>
            )
        default: {
            const unreachable: never = summary.body
            return unreachable
        }
    }
}

/**
 * Frame around every registered panel: the title, the state of its sections, a loading skeleton, the reason
 * for an empty panel and the notes about sections that are missing. The panel itself only draws data, and its
 * component is rendered only while the frame is in the `content` state, so a panel without data never loads
 * its code.
 * @param props.title Title of the panel.
 * @param props.summary What to show, from `summarizePanel`.
 * @param props.elementId Id of the frame, so a link or the palette can scroll to the panel.
 * @param props.children The panel component, shown when the sections have data.
 */
export default function SectionPanelFrame({
    title,
    summary,
    elementId,
    children,
}: {
    title: string
    summary: PanelSummary
    elementId?: string
    children?: ReactNode
}) {
    return (
        <section
            id={elementId}
            tabIndex={elementId === undefined ? undefined : -1}
            className='section-panel'
            aria-label={title}
            data-body={summary.body}
        >
            <div className='overview-title'>
                <h2>{title}</h2>
                {summary.status && <SectionFreshness status={summary.status} ageMs={summary.ageMs} />}
            </div>
            <div className='section-panel-card'>
                <PanelBody title={title} summary={summary}>
                    {children}
                </PanelBody>
            </div>
        </section>
    )
}
