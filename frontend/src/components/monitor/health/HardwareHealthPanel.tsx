'use client'

import { useMemo } from 'react'
import { LuCircleAlert, LuCircleCheck, LuCircleHelp, LuCircleMinus, LuTriangleAlert } from 'react-icons/lu'
import type { IconType } from 'react-icons'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import { clock } from '../data'
import PayloadNotice from '../sections/PayloadNotice'
import type { SectionPanelProps } from '../sections/section-types'
import { followHealthLink } from './health-links'
import {
    HEALTH_SCHEMA,
    HEALTH_SECTION,
    buildHealthView,
    type HealthItemView,
    type HealthRowView,
    type HealthView,
} from './health-model'
import type { HealthVerdict } from '@fullstack-starter/shared'
import './health.css'

function iconOf(verdict: HealthVerdict): IconType {
    switch (verdict) {
        case 'ok':
            return LuCircleCheck
        case 'warning':
            return LuTriangleAlert
        case 'critical':
            return LuCircleAlert
        case 'unavailable':
            return LuCircleHelp
        case 'unsupported':
            return LuCircleMinus
        default: {
            const unreachable: never = verdict
            return unreachable
        }
    }
}

function VerdictMark({ verdict, label }: { verdict: HealthVerdict; label: string }) {
    const Icon = iconOf(verdict)
    return (
        <span className='health-verdict' data-verdict={verdict}>
            <Icon aria-hidden='true' />
            {label}
        </span>
    )
}

function ItemList({ items }: { items: readonly HealthItemView[] }) {
    if (items.length === 0) return null
    return (
        <ul className='health-items' aria-label='Parts of the check'>
            {items.map((item) => (
                <li key={item.key} data-verdict={item.verdict}>
                    <span>{item.name}</span>
                    <VerdictMark verdict={item.verdict} label={item.verdictLabel} />
                    {item.reason && <small>{item.reason}</small>}
                </li>
            ))}
        </ul>
    )
}

function Row({ row, nodeId }: { row: HealthRowView; nodeId: string }) {
    const { link } = row
    return (
        <li data-check={row.id} data-verdict={row.verdict}>
            <div className='health-row-head'>
                <b>{row.title}</b>
                <VerdictMark verdict={row.verdict} label={row.verdictLabel} />
            </div>
            <p className='health-reason'>{row.reason}</p>
            <ItemList items={row.items} />
            {link && (
                <button type='button' className='health-link' onClick={() => followHealthLink(link.target, nodeId)}>
                    {link.label}
                </button>
            )}
        </li>
    )
}

function Summary({ view }: { view: HealthView }) {
    return (
        <p className='health-summary' data-verdict={view.overall}>
            <VerdictMark verdict={view.overall} label={view.overallLabel} />
            <b data-testid='health-headline'>{view.headline}</b>
            {view.observedAt && <small>Checked {clock(view.observedAt, true)}</small>}
        </p>
    )
}

/**
 * Card with the health report of the machine. Every check is a row with a green, yellow or red mark, the
 * wording of the verdict and the reason the agent gave. A check that could not run says so and never reads as
 * healthy. The rows link to the SMART details, the battery panel and the thermal readings of the same host.
 * @param props.nodeId Node the card belongs to, for the links.
 * @param props.sections The `hardwareHealth` section.
 */
export default function HardwareHealthPanel({ nodeId, sections }: SectionPanelProps) {
    const payload = parseSectionPayload(sections[HEALTH_SECTION], HEALTH_SCHEMA)
    const view = useMemo(() => (payload ? buildHealthView(payload) : undefined), [payload])
    if (!view) {
        return (
            <PayloadNotice title='The health report could not be read'>
                The host sent a payload this version does not understand.
            </PayloadNotice>
        )
    }
    return (
        <div className='hw-panel health-card'>
            <Summary view={view} />
            <ul className='health-rows' aria-label='Health checks'>
                {view.rows.map((row) => (
                    <Row key={row.id} row={row} nodeId={nodeId} />
                ))}
            </ul>
        </div>
    )
}
