'use client'

import { useMemo } from 'react'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import { UsageBar } from '../hardware/HardwareParts'
import PayloadNotice from '../sections/PayloadNotice'
import type { SectionPanelProps } from '../sections/section-types'
import {
    OS_LIMITS_SCHEMA,
    OS_LIMITS_SECTION,
    buildOsLimitsView,
    type DescriptorRowView,
    type DescriptorsView,
    type InodesView,
} from './os-limits-model'
import '../hardware/hardware.css'

function InodeTable({ inodes }: { inodes: InodesView }) {
    return (
        <section className='hw-block' aria-label='Inode usage'>
            <h4>Inode usage</h4>
            {inodes.note && <p className='hw-empty'>{inodes.note}</p>}
            {inodes.rows.length > 0 && (
                <ul className='hw-rows'>
                    {inodes.rows.map((row) => (
                        <li key={row.key} data-available={row.available} data-mount={row.mount}>
                            <span className='hw-row-name'>
                                {row.mount}
                                {row.fsType && <small>{row.fsType}</small>}
                            </span>
                            {row.available ? (
                                <UsageBar label={`${row.mount} inodes`} percent={row.percent} level={row.level}>
                                    {row.used} of {row.total}
                                </UsageBar>
                            ) : (
                                <span className='hw-row-note'>Not available. {row.note}</span>
                            )}
                        </li>
                    ))}
                </ul>
            )}
            {inodes.truncated && <p className='hw-empty'>The list of filesystems is cut.</p>}
        </section>
    )
}

function DescriptorRow({ row }: { row: DescriptorRowView }) {
    return (
        <li data-row={row.key}>
            <span className='hw-row-name'>
                {row.label}
                {row.limitNote && <small>{row.limitNote}</small>}
            </span>
            <UsageBar label={`${row.label} file descriptors`} percent={row.percent} level={row.level}>
                {row.used} of {row.limit}
            </UsageBar>
        </li>
    )
}

function DescriptorTable({ descriptors }: { descriptors: DescriptorsView }) {
    return (
        <section className='hw-block' aria-label='File descriptors'>
            <h4>File descriptors</h4>
            {descriptors.note && <p className='hw-empty'>{descriptors.note}</p>}
            <ul className='hw-rows'>
                {descriptors.system && <DescriptorRow row={descriptors.system} />}
                {descriptors.processes.map((row) => (
                    <DescriptorRow key={row.key} row={row} />
                ))}
            </ul>
            <p className='hw-empty'>
                {descriptors.coverage}
                {descriptors.truncated && ' · the ranking is cut'}
            </p>
        </section>
    )
}

/**
 * Panel with the inode usage of every filesystem and the file descriptor usage of the system and its heaviest
 * processes against their limits. A filesystem the platform cannot count is shown as not available, and a
 * descriptor figure without a stated limit reads as unknown instead of as a small share.
 * @param props.sections The `osLimits` section.
 */
export default function OsLimitsPanel({ sections }: SectionPanelProps) {
    const payload = parseSectionPayload(sections[OS_LIMITS_SECTION], OS_LIMITS_SCHEMA)
    const view = useMemo(() => (payload ? buildOsLimitsView(payload) : undefined), [payload])
    if (!view) {
        return (
            <PayloadNotice title='The OS limits could not be read'>
                The host sent a payload this version does not understand.
            </PayloadNotice>
        )
    }
    return (
        <div className='hw-panel'>
            <InodeTable inodes={view.inodes} />
            <DescriptorTable descriptors={view.descriptors} />
        </div>
    )
}
