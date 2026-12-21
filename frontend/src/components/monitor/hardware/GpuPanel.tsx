'use client'

import { useMemo } from 'react'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import PayloadNotice from '../sections/PayloadNotice'
import SectionStatusBadge from '../sections/SectionStatusBadge'
import type { SectionPanelProps } from '../sections/section-types'
import {
    GPU_DETAILS_SCHEMA,
    GPU_DETAILS_SECTION,
    buildGpuView,
    type GpuAdapterView,
    type GpuProcessView,
    type MemoryPoolView,
    type GpuView,
} from './gpu-model'
import { StatGrid, UsageBar } from './HardwareParts'
import { usageLevel } from './usage-level'
import './hardware.css'

function ProcessTable({ processes, label }: { processes: readonly GpuProcessView[]; label: string }) {
    if (processes.length === 0) return null
    return (
        <div className='hw-table-wrap'>
            <table className='hw-table' aria-label={label}>
                <thead>
                    <tr>
                        <th scope='col'>Process</th>
                        <th scope='col'>Kind</th>
                        <th scope='col'>Dedicated</th>
                        <th scope='col'>Shared</th>
                    </tr>
                </thead>
                <tbody>
                    {processes.map((process) => (
                        <tr key={process.key} data-pid={process.pid}>
                            <td>
                                {process.name}
                                <small>PID {process.pid}</small>
                            </td>
                            <td>{process.kind}</td>
                            <td>{process.dedicated}</td>
                            <td>
                                {process.shared}
                                {process.memoryNote && <small>{process.memoryNote}</small>}
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    )
}

function MemoryPool({ pool }: { pool: MemoryPoolView }) {
    if (pool.percent === undefined) {
        return (
            <div className='hw-usage' data-level='unknown'>
                <span className='hw-usage-text'>
                    {pool.label}: {pool.summary}
                </span>
            </div>
        )
    }
    return (
        <UsageBar label={pool.label} percent={pool.percent} level={usageLevel(pool.percent)}>
            {pool.label}: {pool.summary}
        </UsageBar>
    )
}

function AdapterCard({ adapter }: { adapter: GpuAdapterView }) {
    return (
        <article className='hw-card' aria-label={adapter.name} data-adapter={adapter.id}>
            <div className='hw-card-head'>
                <div>
                    <h3>{adapter.name}</h3>
                    <small>
                        {adapter.vendor}
                        {adapter.sources && ` · ${adapter.sources}`}
                    </small>
                </div>
                {adapter.status.state !== 'current' && <SectionStatusBadge status={adapter.status} />}
            </div>
            {adapter.hasValues && adapter.note && <p className='hw-empty'>{adapter.note}</p>}
            {adapter.memory.map((pool) => (
                <MemoryPool key={pool.label} pool={pool} />
            ))}
            <StatGrid stats={adapter.stats} label={`${adapter.name} readings`} />
            {adapter.pcie && (
                <p className='hw-pcie'>
                    PCIe link: {adapter.pcie.current}, maximum {adapter.pcie.maximum}
                    {adapter.pcie.reduced && <em> · below the maximum link</em>}
                </p>
            )}
            <ProcessTable processes={adapter.processes} label={`Processes on ${adapter.name}`} />
        </article>
    )
}

function SourceNotes({ view }: { view: GpuView }) {
    const shown = view.sources.filter(({ status }) => status.state !== 'current')
    if (shown.length === 0) return null
    return (
        <ul className='section-notes' aria-label='GPU sources'>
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
 * Panel with one card per graphics adapter: video memory split into dedicated and shared, utilization,
 * encoder and decoder load, temperature, power and the PCIe link against its maximum, plus the processes that
 * use the adapter. A source the host cannot use, such as a missing vendor library, is listed as not available,
 * and a process whose memory the driver does not state says so.
 * @param props.sections The `gpuDetails` section.
 */
export default function GpuPanel({ sections }: SectionPanelProps) {
    const payload = parseSectionPayload(sections[GPU_DETAILS_SECTION], GPU_DETAILS_SCHEMA)
    const view = useMemo(() => (payload ? buildGpuView(payload) : undefined), [payload])
    if (!view) {
        return (
            <PayloadNotice title='The GPU data could not be read'>
                The host sent a payload this version does not understand.
            </PayloadNotice>
        )
    }
    return (
        <div className='hw-panel'>
            {view.adapters.length === 0 ? (
                <p className='hw-empty'>The host reports no graphics adapter.</p>
            ) : (
                <div className='hw-cards'>
                    {view.adapters.map((adapter) => (
                        <AdapterCard key={adapter.id} adapter={adapter} />
                    ))}
                </div>
            )}
            {view.otherProcesses.length > 0 && (
                <ProcessTable processes={view.otherProcesses} label='Processes on other adapters' />
            )}
            {view.processesListed && (
                <p className='hw-empty'>
                    The process list is a bounded sample: a process that is not listed has not necessarily exited.
                </p>
            )}
            <SourceNotes view={view} />
        </div>
    )
}
