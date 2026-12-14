'use client'

import { useMemo } from 'react'
import { LuCircleCheck, LuOctagonAlert, LuRotateCw } from 'react-icons/lu'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import { clock } from '../data'
import PayloadNotice from '../sections/PayloadNotice'
import type { SectionPanelProps } from '../sections/section-types'
import {
    FAILED_SERVICES_SCHEMA,
    FAILED_SERVICES_SECTION,
    buildFailedServicesView,
    type FailedServiceView,
    type FailedServicesView,
} from './os-limits-model'
import '../hardware/hardware.css'

function ServiceRow({ unit }: { unit: FailedServiceView }) {
    const Icon = unit.restarting ? LuRotateCw : LuOctagonAlert
    return (
        <li data-unit={unit.name} data-state={unit.restarting ? 'restarting' : 'failed'}>
            <span className='hw-row-name'>
                {unit.displayName ?? unit.name}
                <small>{unit.displayName ? `${unit.name} · ${unit.detail}` : unit.detail}</small>
            </span>
            <span className='hw-level'>
                <Icon aria-hidden='true' />
                {unit.stateLabel}
                <small>{unit.since ? `since ${clock(unit.since, true)}` : 'time not reported'}</small>
            </span>
        </li>
    )
}

function Summary({ view }: { view: FailedServicesView }) {
    return (
        <p className='hw-line'>
            <b data-testid='failed-total'>
                {view.total} failed {view.total === 1 ? 'service' : 'services'}
            </b>
            <span>{view.managerLabel}</span>
            {view.total === 0 && (
                <span className='hw-level'>
                    <LuCircleCheck aria-hidden='true' />
                    Nothing failed
                </span>
            )}
        </p>
    )
}

/**
 * Panel with the services of the service manager that failed or keep restarting. A service that was stopped
 * on purpose is not a failure and is never listed; the panel only counts what was left out, so the viewer
 * knows the list is deliberate. A total of zero is stated as zero.
 * @param props.sections The `failedServices` section.
 */
export default function FailedServicesPanel({ sections }: SectionPanelProps) {
    const payload = parseSectionPayload(sections[FAILED_SERVICES_SECTION], FAILED_SERVICES_SCHEMA)
    const view = useMemo(() => (payload ? buildFailedServicesView(payload) : undefined), [payload])
    if (!view) {
        return (
            <PayloadNotice title='The failed services could not be read'>
                The host sent a payload this version does not understand.
            </PayloadNotice>
        )
    }
    return (
        <div className='hw-panel'>
            <Summary view={view} />
            {view.units.length > 0 && (
                <ul className='hw-rows' aria-label='Failed services'>
                    {view.units.map((unit) => (
                        <ServiceRow key={unit.key} unit={unit} />
                    ))}
                </ul>
            )}
            {view.hiddenCount > 0 && (
                <p className='hw-empty'>
                    Showing {view.units.length} of {view.total} failures.
                </p>
            )}
            {view.excluded.length > 0 && (
                <ul className='section-notes' aria-label='Not counted as failures'>
                    {view.excluded.map((note) => (
                        <li key={note}>Not counted: {note}.</li>
                    ))}
                </ul>
            )}
        </div>
    )
}
