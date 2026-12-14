'use client'

import { useMemo } from 'react'
import { LuCircleCheck, LuOctagonAlert, LuTriangleAlert } from 'react-icons/lu'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import PayloadNotice from '../sections/PayloadNotice'
import SectionStatusBadge from '../sections/SectionStatusBadge'
import type { SectionPanelProps } from '../sections/section-types'
import {
    APPLE_SILICON_SCHEMA,
    APPLE_SILICON_SECTION,
    buildAppleSiliconView,
    type AppleDomainView,
    type AppleSiliconView,
    type PressureView,
} from './apple-silicon-model'
import { StatGrid } from './HardwareParts'
import './hardware.css'

const PRESSURE_ICONS = { normal: LuCircleCheck, warning: LuTriangleAlert, critical: LuOctagonAlert } as const

function DomainTile({ domain }: { domain: AppleDomainView }) {
    return (
        <div className='metric-tile' data-domain={domain.key} data-state={domain.status.state}>
            <span className='tile-head'>{domain.label}</span>
            <b>{domain.watts ?? '—'}</b>
            {domain.status.state === 'current' ? (
                <span className='tile-detail'>Average power</span>
            ) : (
                <>
                    <SectionStatusBadge status={domain.status} />
                    <span className='tile-detail'>{domain.status.detail}</span>
                </>
            )}
        </div>
    )
}

function CombinedTile({ combined }: { combined: NonNullable<AppleSiliconView['combined']> }) {
    return (
        <div className='metric-tile' data-domain='combined'>
            <span className='tile-head'>Combined</span>
            <b>{combined.watts ?? '—'}</b>
            <span className='tile-detail'>{combined.note}</span>
        </div>
    )
}

function Pressure({ pressure }: { pressure: PressureView }) {
    const Icon = pressure.levelKey ? PRESSURE_ICONS[pressure.levelKey] : undefined
    return (
        <div className='hw-block' data-testid='memory-pressure'>
            <h4>Memory pressure</h4>
            {pressure.level && Icon && (
                <span className='hw-level' data-level={pressure.levelKey}>
                    <Icon aria-hidden='true' />
                    {pressure.level}
                </span>
            )}
            <StatGrid stats={pressure.stats} label='Memory pressure details' />
        </div>
    )
}

function Sources({ view }: { view: AppleSiliconView }) {
    const shown = view.sources.filter(({ showBadge }) => showBadge)
    if (shown.length === 0) return null
    return (
        <ul className='section-notes' aria-label='Sources'>
            {shown.map(({ key, status }) => (
                <li key={key} className='flex flex-wrap items-center gap-2'>
                    <span>{key}</span>
                    <SectionStatusBadge status={status} />
                    <span>{status.detail}</span>
                </li>
            ))}
        </ul>
    )
}

/**
 * Panel with the power of an Apple Silicon chip per domain (CPU, GPU, Neural Engine and DRAM) and the memory
 * pressure of the Mac. A domain whose counter is withheld says that permission is missing and how to enable
 * it, instead of showing 0 W.
 * @param props.sections The `appleSilicon` section.
 */
export default function AppleSiliconPanel({ sections }: SectionPanelProps) {
    const payload = parseSectionPayload(sections[APPLE_SILICON_SECTION], APPLE_SILICON_SCHEMA)
    const view = useMemo(() => (payload ? buildAppleSiliconView(payload) : undefined), [payload])
    if (!view) {
        return (
            <PayloadNotice title='The Apple Silicon data could not be read'>
                The host sent a payload this version does not understand.
            </PayloadNotice>
        )
    }
    return (
        <div className='hw-panel'>
            <div className='hw-head'>
                <b>{view.chipName}</b>
                {view.chipDetail && <span>{view.chipDetail}</span>}
                {view.windowNote && <span>{view.windowNote}</span>}
            </div>
            {view.domains.length > 0 && (
                <div className='hw-tiles' aria-label='Chip power'>
                    {view.domains.map((domain) => (
                        <DomainTile key={domain.key} domain={domain} />
                    ))}
                    {view.combined && <CombinedTile combined={view.combined} />}
                </div>
            )}
            {view.pressure && <Pressure pressure={view.pressure} />}
            <Sources view={view} />
        </div>
    )
}
