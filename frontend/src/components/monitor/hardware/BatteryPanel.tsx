'use client'

import { useMemo } from 'react'
import { LuBatteryCharging, LuPlug } from 'react-icons/lu'
import { AgentSettingsLink } from '@/components/desktop/AgentSettingsLink'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import PayloadNotice from '../sections/PayloadNotice'
import SectionStatusBadge from '../sections/SectionStatusBadge'
import type { SectionPanelProps } from '../sections/section-types'
import { StatGrid, UsageBar } from './HardwareParts'
import {
    POWER_SCHEMA,
    POWER_SECTION,
    buildPowerView,
    type PowerDeviceView,
    type PowerView,
    type UpsView,
} from './power-device-model'
import './hardware.css'

function UpsBlock({ ups }: { ups: UpsView }) {
    return (
        <div className='hw-block' data-testid='ups-block' data-supply={ups.supply}>
            <h4>UPS</h4>
            <p className='hw-line'>
                <b>{ups.supplyLabel}</b>
            </p>
            {ups.flags.length > 0 && (
                <ul className='hw-flags' aria-label='UPS status'>
                    {ups.flags.map((flag) => (
                        <li key={flag}>{flag}</li>
                    ))}
                </ul>
            )}
            <StatGrid stats={ups.stats} label='UPS readings' />
            {ups.interruption && <p className='section-notes'>{ups.interruption}</p>}
        </div>
    )
}

function ChargeLine({ device }: { device: PowerDeviceView }) {
    return (
        <p className='hw-line'>
            {device.stateLabel && <span data-testid='charge-state'>{device.stateLabel}</span>}
            {device.chargeRate && (
                <span data-testid='charge-rate' data-direction={device.chargeRate.direction}>
                    {device.chargeRate.text}
                </span>
            )}
        </p>
    )
}

function DeviceCard({ device }: { device: PowerDeviceView }) {
    return (
        <article className='hw-card' aria-label={`${device.kindLabel} ${device.name}`} data-device={device.id}>
            <div className='hw-card-head'>
                <div>
                    <h3>
                        {device.kindLabel} · {device.name}
                    </h3>
                    {device.identity && <small>{device.identity}</small>}
                </div>
                {device.status.state !== 'current' && <SectionStatusBadge status={device.status} />}
            </div>
            {device.staleNote && <p className='section-notes'>{device.staleNote}</p>}
            {device.hasValues && (
                <>
                    <strong className='hw-big'>{device.percentText}</strong>
                    <UsageBar label={`${device.name} charge`} percent={device.percent} level='normal' />
                    <ChargeLine device={device} />
                </>
            )}
            <StatGrid stats={device.stats} label={`${device.name} readings`} />
            {device.estimatedNote && <p className='hw-empty'>{device.estimatedNote}</p>}
            {device.ups && <UpsBlock ups={device.ups} />}
        </article>
    )
}

function SourceNotes({ view }: { view: PowerView }) {
    const shown = view.sources.filter(({ status }) => status.state !== 'current')
    if (shown.length === 0) return null
    return (
        <ul className='section-notes' aria-label='Power device sources'>
            {shown.map(({ key, label, status }) => (
                <li key={key} className='flex flex-wrap items-center gap-2'>
                    <span>{label}</span>
                    <SectionStatusBadge status={status} />
                    <span>{status.detail}</span>
                </li>
            ))}
        </ul>
    )
}

/**
 * Panel with one card per battery and UPS: charge, the charge rate worded as charging or discharging, cycle
 * count, design and full capacity in watt hours, health when it can be stated, runtime, and for a UPS the
 * supply (mains or battery), load and voltages. A stale or interrupted device keeps its last values with the
 * state spelled out.
 * @param props.sections The `power` section.
 * @param props.nowMs Time of the render, to word the age of a stale device.
 * @param props.local Whether the panel shows the local desktop machine, which can read a UPS through a NUT server set up in Settings.
 */
export default function BatteryPanel({ sections, nowMs, local }: SectionPanelProps) {
    const payload = parseSectionPayload(sections[POWER_SECTION], POWER_SCHEMA)
    const view = useMemo(() => (payload ? buildPowerView(payload, nowMs) : undefined), [payload, nowMs])
    if (!view) {
        return (
            <PayloadNotice title='The battery data could not be read'>
                The host sent a payload this version does not understand.
            </PayloadNotice>
        )
    }
    const SupplyIcon = view.supplyKind === 'battery' ? LuBatteryCharging : LuPlug
    return (
        <div className='hw-panel'>
            {view.supply && (
                <p className='hw-level' data-testid='supply'>
                    <SupplyIcon aria-hidden='true' />
                    {view.supply}
                </p>
            )}
            {view.devices.length === 0 ? (
                <p className='hw-empty'>
                    The host reports no battery or UPS.
                    {local && (
                        <>
                            {' '}
                            A UPS is read through a NUT server. <AgentSettingsLink group='ups' label='Set up a UPS' />
                        </>
                    )}
                </p>
            ) : (
                <div className='hw-cards'>
                    {view.devices.map((device) => (
                        <DeviceCard key={device.id} device={device} />
                    ))}
                </div>
            )}
            <SourceNotes view={view} />
        </div>
    )
}
