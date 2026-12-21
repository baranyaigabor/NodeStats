'use client'

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { LuArrowLeft, LuTriangleAlert } from 'react-icons/lu'
import { MemoryBreakdownPayloadSchema } from '@fullstack-starter/shared'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import { clock, fmt } from '../data'
import PayloadNotice from '../sections/PayloadNotice'
import type { SectionPanelProps } from '../sections/section-types'
import { MEMORY_BREAKDOWN_SECTION, buildMemoryView, type DrillGroupView, type MemoryView } from './memory-model'
import { drillLegend, drillTiles, topLevelLegend, topLevelTiles, type LegendRow } from './memory-tiles'
import TreemapChart from './TreemapChart'
import { SwatchDefinitions, SwatchIcon } from './treemap-swatches'
import './memory.css'

const USED_KEY = 'used'

function Legend({ rows, prefix, label }: { rows: readonly LegendRow[]; prefix: string; label: string }) {
    return (
        <ul className='memory-legend' aria-label={label}>
            {rows.map((row) => (
                <li key={row.key}>
                    <SwatchIcon prefix={prefix} swatch={row.swatch} />
                    <span className='memory-legend-name'>
                        {row.label}
                        {row.note && <small>{row.note}</small>}
                    </span>
                    <b>{row.value}</b>
                    {row.share && <span className='memory-legend-share'>{row.share}</span>}
                </li>
            ))}
        </ul>
    )
}

function IncompleteBadge({ reasons }: { reasons: readonly string[] }) {
    return (
        <span
            className='live-state section-badge'
            data-tone='warn'
            data-testid='breakdown-incomplete'
            title={reasons.join(' ')}
        >
            <LuTriangleAlert aria-hidden='true' />
            Breakdown incomplete
            <span className='sr-only'>. {reasons.join(' ')}</span>
        </span>
    )
}

function Summary({ view, collectedAt }: { view: MemoryView; collectedAt?: string }) {
    return (
        <div className='memory-summary'>
            <span>
                <b>{fmt(view.physicalBytes, 'B')}</b> physical memory
            </span>
            {view.availableBytes !== undefined && <span>{fmt(view.availableBytes, 'B')} available</span>}
            <span>{view.basisLabel}</span>
            {collectedAt && <span>As of {clock(collectedAt)}</span>}
            {view.incompleteReasons.length > 0 && <IncompleteBadge reasons={view.incompleteReasons} />}
        </div>
    )
}

function Notes({ view }: { view: MemoryView }) {
    const notes = [...view.incompleteReasons, ...(view.partialNote ? [view.partialNote] : []), ...view.drillUnavailable]
    if (notes.length === 0) return null
    return (
        <div className='section-notes' data-testid='memory-notes'>
            {notes.map((note) => (
                <p key={note}>{note}</p>
            ))}
        </div>
    )
}

function TopLevel({ view, prefix, onDrill }: { view: MemoryView; prefix: string; onDrill: () => void }) {
    const tiles = useMemo(() => topLevelTiles(view.parts), [view.parts])
    const rows = useMemo(() => topLevelLegend(view.parts), [view.parts])
    return (
        <>
            <TreemapChart
                title='Physical memory by part'
                tiles={tiles}
                prefix={prefix}
                onActivate={(key) => key === USED_KEY && onDrill()}
            />
            <Legend rows={rows} prefix={prefix} label='Memory parts' />
        </>
    )
}

function DrillGroup({ group, usedBytes, prefix }: { group: DrillGroupView; usedBytes: number; prefix: string }) {
    const tiles = useMemo(() => drillTiles(group, usedBytes), [group, usedBytes])
    const rows = useMemo(() => drillLegend(group, usedBytes), [group, usedBytes])
    return (
        <section className='memory-group' aria-label={group.title} data-group={group.id}>
            <h3>
                {group.title}
                {group.listedBytes !== undefined && <span>{fmt(group.listedBytes, 'B')} listed</span>}
            </h3>
            <p className='memory-group-note'>
                {group.accounting} {group.bounded}
                {group.excludedCount !== undefined &&
                    ` ${group.excludedCount} processes inside containers are not listed here.`}
            </p>
            {tiles.length === 0 ? (
                <p className='memory-group-empty'>The host lists no {group.title.toLowerCase()} at this time.</p>
            ) : (
                <>
                    <TreemapChart title={`${group.title} by memory`} tiles={tiles} prefix={prefix} />
                    <Legend rows={rows} prefix={prefix} label={group.title} />
                </>
            )}
        </section>
    )
}

function DrillDown({ view, prefix, onBack }: { view: MemoryView; prefix: string; onBack: () => void }) {
    const used = view.parts.find((part) => part.key === USED_KEY)
    const back = useRef<HTMLButtonElement>(null)
    function onKeyDown(event: KeyboardEvent) {
        if (event.key === 'Escape') onBack()
    }
    useEffect(() => {
        back.current?.focus()
    }, [])
    return (
        <div className='memory-drill' onKeyDown={onKeyDown}>
            <div className='memory-drill-bar'>
                <button ref={back} type='button' className='memory-back' onClick={onBack}>
                    <LuArrowLeft aria-hidden='true' />
                    Back to all memory
                </button>
                <span>
                    {used?.label ?? 'Used'}: {fmt(used?.bytes, 'B')}
                </span>
            </div>
            {view.drillGroups.map((group) => (
                <DrillGroup key={group.id} group={group} usedBytes={used?.bytes ?? 0} prefix={prefix} />
            ))}
        </div>
    )
}

/**
 * Panel that shows where the physical memory goes. The top level is a treemap of the parts, which add up to
 * the physical memory. Selecting the used part drills into the containers and processes of the same point in
 * time. A breakdown that the platform cannot complete says so with a badge instead of hiding the gap.
 * @param props.sections The `memoryBreakdown` section.
 */
export default function MemoryBreakdownPanel({ sections }: SectionPanelProps) {
    const section = sections[MEMORY_BREAKDOWN_SECTION]
    const payload = parseSectionPayload(section, MemoryBreakdownPayloadSchema)
    const partial = section?.partial === true
    const view = useMemo(() => (payload ? buildMemoryView(payload, partial) : undefined), [payload, partial])
    const prefix = useId().replace(/:/g, '')
    const [drilled, setDrilled] = useState(false)
    if (!view) {
        return (
            <PayloadNotice title='The memory breakdown could not be read'>
                The host sent a payload this version does not understand.
            </PayloadNotice>
        )
    }
    const canDrill = view.drillGroups.length > 0
    return (
        <div className='memory-panel'>
            <SwatchDefinitions prefix={prefix} />
            <Summary view={view} collectedAt={section?.collectedAt} />
            {drilled && canDrill ? (
                <DrillDown view={view} prefix={prefix} onBack={() => setDrilled(false)} />
            ) : (
                <TopLevel view={view} prefix={prefix} onDrill={() => canDrill && setDrilled(true)} />
            )}
            <Notes view={view} />
        </div>
    )
}
