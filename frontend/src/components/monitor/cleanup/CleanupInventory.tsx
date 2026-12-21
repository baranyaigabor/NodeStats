'use client'

import { useState } from 'react'
import { type CleanupInventoryView, type CleanupResourceView } from '@fullstack-starter/shared'
import { formatBytes } from '../operation-format'
import CleanupRiskBadge from './CleanupRiskBadge'
import CleanupRiskDetails, { ReasonText } from './CleanupRiskDetails'
import CleanupRiskSummary from './CleanupRiskSummary'
import CleanupSmartSelect from './CleanupSmartSelect'
import { engineNotes, groupResources, inventoryNotice, type Selection } from './cleanup-model'
import { assessmentOf, groupByRisk, hasAssessments, mainReason, type InventoryGrouping } from './cleanup-risk'

function ResourceRow({
    resource,
    checked,
    disabled,
    onToggle,
}: {
    resource: CleanupResourceView
    checked: boolean
    disabled: boolean
    onToggle: (resource: CleanupResourceView) => void
}) {
    const locked = disabled || !resource.selectable
    const assessment = assessmentOf(resource)
    return (
        <li
            className='flex items-start gap-2.5 px-3.5 py-2 text-xs'
            data-resource-id={resource.id}
            data-risk-level={assessment?.level}
        >
            <input
                type='checkbox'
                aria-label={`Select ${resource.name}`}
                checked={checked}
                disabled={locked && !checked}
                onChange={() => onToggle(resource)}
                className='mt-0.5 size-3.5 accent-primary'
            />
            <div className='min-w-0 flex-1'>
                <p className='flex flex-wrap items-center gap-x-2 gap-y-1'>
                    <span className='break-all text-foreground'>{resource.name}</span>
                    {assessment && <CleanupRiskBadge level={assessment.level} />}
                    {assessment?.recommended && <span className='text-[11px] text-emerald-300'>Recommended</span>}
                </p>
                {assessment && (
                    <p data-testid='cleanup-main-reason' className='mt-0.5 text-muted-foreground'>
                        <ReasonText reason={mainReason(assessment)} kind={resource.kind} />
                    </p>
                )}
                {resource.blockedReason && <p className='mt-0.5 text-muted-foreground'>{resource.blockedReason}</p>}
                {assessment && <CleanupRiskDetails assessment={assessment} kind={resource.kind} />}
            </div>
            <span className='shrink-0 tabular-nums text-muted-foreground'>
                {resource.estimatedBytes === undefined ? 'size unknown' : formatBytes(resource.estimatedBytes)}
            </span>
        </li>
    )
}

type Section = {
    key: string
    label: string
    total: number
    inUse: number
    reclaimableBytes: number
    resources: CleanupResourceView[]
}

function kindSections(view: CleanupInventoryView): Section[] {
    return groupResources(view).map((group) => ({ ...group, key: group.kind }))
}

function riskSections(view: CleanupInventoryView): Section[] {
    return groupByRisk(view.resources).map((section) => ({
        ...section,
        total: section.resources.length,
        inUse: section.resources.filter((resource) => resource.inUse).length,
    }))
}

function sectionSummary(section: Section): string {
    return [
        `${section.total} found`,
        section.inUse > 0 ? `${section.inUse} in use` : null,
        section.reclaimableBytes > 0 ? `${formatBytes(section.reclaimableBytes)} reclaimable` : null,
        section.resources.length < section.total ? `showing ${section.resources.length} of ${section.total}` : null,
    ]
        .filter((part) => part !== null)
        .join(' · ')
}

/**
 * The cleanup inventory of a host, arranged by risk (the default once the host rates its objects) or by kind.
 * Objects are selected one by one or with the smart selection buttons, which only tick boxes. There is no control
 * that selects a whole kind, and objects that are in use or only listed read-only cannot be ticked. An inventory
 * without ratings, from a server that predates them, is shown by kind exactly as before.
 * @param view The inventory.
 * @param selection The objects ticked so far.
 * @param disabled Whether selecting is switched off, for example because the host does not allow cleanup.
 * @param onToggle Called when an object is ticked or unticked.
 * @param onSelect Called with the new selection when a smart selection button ticked objects.
 */
export default function CleanupInventory({
    view,
    selection,
    disabled,
    onToggle,
    onSelect,
}: {
    view: CleanupInventoryView
    selection: Selection
    disabled: boolean
    onToggle: (resource: CleanupResourceView) => void
    onSelect: (selection: Selection) => void
}) {
    const [chosen, setChosen] = useState<InventoryGrouping>('risk')
    const rated = hasAssessments(view)
    const grouping: InventoryGrouping = rated ? chosen : 'kind'
    const notice = inventoryNotice(view)
    const sections = grouping === 'risk' ? riskSections(view) : kindSections(view)
    return (
        <div className='grid gap-2'>
            {notice && (
                <p
                    role='status'
                    data-testid='cleanup-inventory-notice'
                    className={`px-3.5 pt-2 text-xs ${notice.tone === 'warning' ? 'text-amber-200' : 'text-muted-foreground'}`}
                >
                    {notice.text}
                </p>
            )}
            {engineNotes(view).map((note) => (
                <p key={note} className='px-3.5 text-xs text-amber-200'>
                    {note}
                </p>
            ))}
            {rated && <CleanupRiskSummary view={view} grouping={grouping} onGroupingChange={setChosen} />}
            {rated && <CleanupSmartSelect view={view} selection={selection} disabled={disabled} onSelect={onSelect} />}
            {view.state === 'available' && sections.length === 0 && (
                <p className='px-3.5 py-2 text-xs text-muted-foreground'>
                    The host reports nothing that can be cleaned up.
                </p>
            )}
            {sections.map((section) => (
                <details key={section.key} open className='border-t border-[#262830]' data-section={section.key}>
                    <summary className='flex cursor-pointer flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs'>
                        <span className='font-medium text-foreground'>{section.label}</span>
                        <span className='text-muted-foreground'>{sectionSummary(section)}</span>
                    </summary>
                    <ul aria-label={section.label} className='divide-y divide-[#22242a] border-t border-[#22242a]'>
                        {section.resources.map((resource) => (
                            <ResourceRow
                                key={resource.id}
                                resource={resource}
                                checked={resource.id in selection}
                                disabled={disabled || view.state !== 'available'}
                                onToggle={onToggle}
                            />
                        ))}
                    </ul>
                </details>
            ))}
        </div>
    )
}
