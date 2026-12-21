import type { ReactNode } from 'react'
import type { IconType } from 'react-icons'
import { LuBan, LuCircleAlert, LuCircleHelp, LuInfo, LuLock, LuPower, LuTriangleAlert } from 'react-icons/lu'
import type { SectionStatus } from '@fullstack-starter/shared'
import { AgentSettingsLink } from '@/components/desktop/AgentSettingsLink'
import type { GapExplanation } from './opt-in'
import { describeSourceStatus } from './source-status'
import './insights.css'

/** Visual weight of a pill or a notice. The wording always carries the meaning, the color only supports it. */
export type InsightTone = 'ok' | 'warn' | 'danger' | 'muted'

const NOTICE_ICONS: Record<'info' | 'warn' | 'danger', IconType> = {
    info: LuInfo,
    warn: LuTriangleAlert,
    danger: LuCircleAlert,
}

const GAP_ICONS: Record<GapExplanation['state'], IconType> = {
    off: LuPower,
    waiting: LuCircleHelp,
    unreported: LuCircleHelp,
    denied: LuLock,
    unsupported: LuBan,
}

/**
 * Small labeled state, for example `Direct` or `Stale`.
 * @param props.tone Visual weight.
 * @param props.title Tooltip with the longer explanation.
 * @param props.children The label.
 */
export function InsightPill({ tone, title, children }: { tone: InsightTone; title?: string; children: ReactNode }) {
    return (
        <span className='insight-pill' data-tone={tone} title={title}>
            {children}
        </span>
    )
}

/**
 * A full width note about the data below it: a bound that was hit, a source that is missing or an incomplete read.
 * @param props.tone `info`, `warn` or `danger`.
 * @param props.title Short headline.
 * @param props.children The sentence that explains it.
 */
export function InsightNotice({
    tone,
    title,
    children,
}: {
    tone: 'info' | 'warn' | 'danger'
    title: string
    children?: ReactNode
}) {
    const Icon = NOTICE_ICONS[tone]
    return (
        <div className='insight-notice' data-tone={tone} role={tone === 'danger' ? 'alert' : 'note'}>
            <Icon aria-hidden='true' />
            <div>
                <b>{title}</b>
                {children && <span>{children}</span>}
            </div>
        </div>
    )
}

/**
 * Explains why a section has no data, for example that an opt-in inventory is switched off. It is shown in
 * place of the table or the chart, so a missing source never looks like an empty result.
 * @param props.explanation From `explainMissingSection`.
 */
export function SectionGapNotice({ explanation }: { explanation: GapExplanation }) {
    const Icon = GAP_ICONS[explanation.state]
    return (
        <div className='insight-gap' role='status' data-state={explanation.state}>
            <Icon aria-hidden='true' />
            <div>
                <b>{explanation.title}</b>
                <p>{explanation.detail}</p>
                {explanation.settings && (
                    <p>
                        <AgentSettingsLink group={explanation.settings} />
                    </p>
                )}
            </div>
        </div>
    )
}

/**
 * Note about a data source that does not deliver, worded by state. It renders nothing for a source that is `ok`.
 * @param props.status State the agent reported for the source.
 * @param props.subject Noun phrase of the source, for example `Login events`.
 */
export function SourceStatusNotice({ status, subject }: { status: SectionStatus; subject: string }) {
    const note = describeSourceStatus(status, subject)
    if (note === undefined) return null
    return (
        <InsightNotice tone={note.tone} title={note.title}>
            {note.detail}
        </InsightNotice>
    )
}

/**
 * Inline list of facts, each one a label and a value.
 * @param props.facts Label and value pairs in display order.
 */
export function InsightFacts({ facts }: { facts: readonly { label: string; value: ReactNode }[] }) {
    return (
        <dl className='insight-facts'>
            {facts.map(({ label, value }) => (
                <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                </div>
            ))}
        </dl>
    )
}
