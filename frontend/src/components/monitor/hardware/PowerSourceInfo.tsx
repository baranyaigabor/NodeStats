'use client'

import Link from 'next/link'
import { LuPlug, LuTriangleAlert } from 'react-icons/lu'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import { useNodeSection } from '@/lib/monitor/sections/use-node-sections'
import { clock } from '../data'
import { describeSection } from '../sections/section-status-model'
import SectionFreshness from '../sections/SectionFreshness'
import { useNow } from '../sections/use-now'
import {
    POWER_SOURCES_SCHEMA,
    POWER_SOURCES_SECTION,
    buildPowerSourceView,
    type PowerSourceView,
} from './power-source-model'
import './hardware.css'

function Readings({ view }: { view: PowerSourceView }) {
    if (view.readings.length === 0) return null
    return (
        <ul className='power-readings' aria-label='Power readings'>
            {view.readings.map((reading) => (
                <li key={reading.key} data-designated={reading.designated ? 'true' : undefined}>
                    <span>
                        {reading.label}
                        <small>
                            {reading.kindLabel}
                            {reading.designated && ' · used for energy'}
                            {reading.overlap && ' · overlaps other readings'}
                        </small>
                    </span>
                    <b>{reading.watts}</b>
                </li>
            ))}
        </ul>
    )
}

function Details({ view, tariffHref }: { view: PowerSourceView; tariffHref: string }) {
    return (
        <div className='power-source-body'>
            {view.designated ? (
                <p className='power-designated'>
                    <b>{view.designated.label}</b> · {view.designated.kindLabel} · {view.designated.watts}
                    <span data-coverage={view.designated.coverage}>{view.designated.coverageNote}</span>
                </p>
            ) : (
                <p className='power-designated'>{view.designatedNote}</p>
            )}
            {view.overlapWarning && (
                <p className='power-warning' role='note'>
                    <LuTriangleAlert aria-hidden='true' />
                    {view.overlapWarning}
                </p>
            )}
            <Readings view={view} />
            {view.unavailable.length > 0 && (
                <ul className='section-notes' aria-label='Unavailable power sources'>
                    {view.unavailable.map((source) => (
                        <li key={source.key}>
                            {source.label} is not available{source.reason ? `: ${source.reason}` : '.'}
                        </li>
                    ))}
                </ul>
            )}
            <p className='power-footer'>
                Observed {clock(view.observedAt)}
                {view.truncated && ' · the list of readings was cut'}
                {' · '}
                <Link className='underline underline-offset-2' href={tariffHref}>
                    Energy settings
                </Link>
            </p>
        </div>
    )
}

/**
 * Row of the energy card that says which power source the energy figures come from: the designated source with
 * what it covers, every reading the host saw, and the sources that are not available. It reads the
 * `powerSources` section and stays out of the way of the card while the section is loading or fails to read.
 * @param props.nodeId Node whose power sources are shown.
 * @param props.active Whether the workspace is visible.
 * @param props.tariffHref Address of the energy settings, where the source and the tariff are set.
 */
export default function PowerSourceInfo({
    nodeId,
    active,
    tariffHref,
}: {
    nodeId: string
    active: boolean
    tariffHref: string
}) {
    const { status, section, observation } = useNodeSection(nodeId, POWER_SOURCES_SECTION, { enabled: active })
    const nowMs = useNow(active)
    if (status !== 'ready' || section === undefined) return null
    const { status: state, ageMs } = describeSection(section, nowMs, observation)
    const payload = parseSectionPayload(section, POWER_SOURCES_SCHEMA)
    return (
        <div className='power-source' role='group' aria-label='Power source'>
            <div className='power-source-head'>
                <span>
                    <LuPlug aria-hidden='true' />
                    Power source
                </span>
                <SectionFreshness status={state} ageMs={ageMs} />
            </div>
            {payload ? (
                <Details view={buildPowerSourceView(payload)} tariffHref={tariffHref} />
            ) : (
                <p className='power-designated'>{state.detail}</p>
            )}
        </div>
    )
}
