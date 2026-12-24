'use client'

import { useState } from 'react'
import { LuPin, LuPinOff } from 'react-icons/lu'
import {
    type CleanupBundle,
    type CleanupInventoryView,
    type CleanupPinSuggestion,
    type CleanupProtection,
    type CleanupProtectionInput,
    type CleanupResourceView,
} from '@fullstack-starter/shared'
import { formatBytes } from '../operation-format'
import CleanupBundles from './CleanupBundles'
import CleanupPinSuggestions from './CleanupPinSuggestions'
import CleanupProtections from './CleanupProtections'
import CleanupRiskBadge from './CleanupRiskBadge'
import CleanupRiskDetails, { ReasonText } from './CleanupRiskDetails'
import CleanupRiskSummary from './CleanupRiskSummary'
import CleanupSmartSelect from './CleanupSmartSelect'
import { engineNotes, groupResources, inventoryNotice, type Selection } from './cleanup-model'
import { exactPinFor, matchingPatternFor, protectionChoicesFor } from './cleanup-protections'
import { assessmentOf, groupByRisk, hasAssessments, mainReason, type InventoryGrouping } from './cleanup-risk'

function RowKeepAction({
    resource,
    protections,
    busy,
    choosing,
    onOpenChoices,
    onCloseChoices,
    onAddProtection,
    onRemoveProtection,
}: {
    resource: CleanupResourceView
    protections: readonly CleanupProtection[]
    busy: boolean
    choosing: boolean
    onOpenChoices: () => void
    onCloseChoices: () => void
    onAddProtection: (input: CleanupProtectionInput) => void
    onRemoveProtection: (id: string) => void
}) {
    const pin = exactPinFor(resource, protections)
    const pattern = matchingPatternFor(resource, protections)
    const choices = protectionChoicesFor(resource)

    if (pin) {
        return (
            <button
                type='button'
                disabled={busy}
                aria-label={`Unpin ${resource.name}`}
                onClick={() => onRemoveProtection(pin.id)}
                className='inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-[#33353e] bg-[#1d1f25] px-2 text-[11px] text-foreground transition-colors hover:bg-[#23252c] disabled:opacity-50'
            >
                <LuPinOff className='size-3' aria-hidden='true' />
                <span>Unpin</span>
            </button>
        )
    }

    if (pattern) {
        return (
            <button
                type='button'
                disabled={busy}
                aria-label={`Unpin pattern protecting ${resource.name}`}
                onClick={() => onRemoveProtection(pattern.id)}
                className='inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-[#33353e] bg-[#1d1f25] px-2 text-[11px] text-muted-foreground transition-colors hover:bg-[#23252c] hover:text-foreground disabled:opacity-50'
            >
                <LuPinOff className='size-3' aria-hidden='true' />
                <span>Remove pattern</span>
            </button>
        )
    }

    if (resource.facts?.keep === true) {
        return (
            <span className='shrink-0 rounded-md border border-[#33353e] bg-[#1d1f25] px-2 py-0.5 text-[11px] text-muted-foreground'>
                Label keep
            </span>
        )
    }

    if (choosing && choices.length > 1) {
        return (
            <div className='flex shrink-0 flex-wrap items-center justify-end gap-1' data-testid='cleanup-keep-choices'>
                {choices.map((choice) => (
                    <button
                        key={`${choice.input.kind}:${choice.input.value}`}
                        type='button'
                        disabled={busy}
                        onClick={() => {
                            onCloseChoices()
                            onAddProtection(choice.input)
                        }}
                        className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] transition-colors disabled:opacity-50 ${
                            choice.recommended
                                ? 'border-primary/40 bg-primary/12 text-primary hover:bg-primary/20'
                                : 'border-[#33353e] bg-[#1d1f25] text-foreground hover:bg-[#23252c]'
                        }`}
                    >
                        <span>{choice.recommended ? `${choice.label} (recommended)` : choice.label}</span>
                    </button>
                ))}
                <button
                    type='button'
                    onClick={onCloseChoices}
                    className='h-6 px-1.5 text-[11px] text-muted-foreground hover:text-foreground'
                >
                    Cancel
                </button>
            </div>
        )
    }

    return (
        <button
            type='button'
            disabled={busy}
            aria-label={`Keep ${resource.name}`}
            onClick={() => {
                if (choices.length > 1) onOpenChoices()
                else onAddProtection(choices[0].input)
            }}
            className='inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-[#33353e] bg-[#1d1f25] px-2 text-[11px] text-muted-foreground transition-colors hover:bg-[#23252c] hover:text-foreground disabled:opacity-50'
        >
            <LuPin className='size-3' aria-hidden='true' />
            <span>Keep</span>
        </button>
    )
}

function ResourceRow({
    resource,
    checked,
    disabled,
    bundlesSupported,
    protections,
    pinBusy,
    choosing,
    onToggle,
    onOpenChoices,
    onCloseChoices,
    onAddProtection,
    onRemoveProtection,
}: {
    resource: CleanupResourceView
    checked: boolean
    disabled: boolean
    bundlesSupported: boolean
    protections: readonly CleanupProtection[]
    pinBusy: boolean
    choosing: boolean
    onToggle: (resource: CleanupResourceView) => void
    onOpenChoices: () => void
    onCloseChoices: () => void
    onAddProtection: (input: CleanupProtectionInput) => void
    onRemoveProtection: (id: string) => void
}) {
    const locked = disabled || !resource.selectable
    const assessment = assessmentOf(resource)
    const needsAgentUpdate = !bundlesSupported && resource.inUse && Boolean(assessment?.bundleId)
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
                {needsAgentUpdate && (
                    <p className='mt-0.5 text-[11px] text-amber-200'>
                        Updating the agent enables bundled removal with its stopped container.
                    </p>
                )}
                {assessment && <CleanupRiskDetails assessment={assessment} kind={resource.kind} />}
            </div>
            <div className='flex shrink-0 flex-col items-end gap-1.5 sm:flex-row sm:items-center'>
                <RowKeepAction
                    resource={resource}
                    protections={protections}
                    busy={pinBusy}
                    choosing={choosing}
                    onOpenChoices={onOpenChoices}
                    onCloseChoices={onCloseChoices}
                    onAddProtection={onAddProtection}
                    onRemoveProtection={onRemoveProtection}
                />
                <span className='shrink-0 tabular-nums text-muted-foreground'>
                    {resource.estimatedBytes === undefined ? 'size unknown' : formatBytes(resource.estimatedBytes)}
                </span>
            </div>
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
 * that selects a whole kind, and objects that are in use, protected, or only listed read-only cannot be ticked.
 * Every row offers Keep / Unpin; images and compose volumes also offer pinning their repository or project.
 * @param view The inventory.
 * @param selection The objects ticked so far.
 * @param protections Explicit pins and pattern protections active on this host.
 * @param pinBusy Whether a protection change is in flight.
 * @param disabled Whether selecting is switched off, for example because the host does not allow cleanup.
 * @param onToggle Called when an object is ticked or unticked.
 * @param onSelect Called with the new selection when a smart selection button ticked objects.
 * @param onAddProtection Called to add a pin or pattern protection.
 * @param onRemoveProtection Called to remove a pin or pattern protection.
 */
export default function CleanupInventory({
    view,
    selection,
    protections,
    suggestions = [],
    pinBusy,
    disabled,
    onToggle,
    onToggleBundle,
    onSelect,
    onRecommendedSelected,
    onAddProtection,
    onRemoveProtection,
    onDismissSuggestion,
}: {
    view: CleanupInventoryView
    selection: Selection
    protections: readonly CleanupProtection[]
    suggestions?: readonly CleanupPinSuggestion[]
    pinBusy: boolean
    disabled: boolean
    onToggle: (resource: CleanupResourceView) => void
    onToggleBundle?: (bundle: CleanupBundle) => void
    onSelect: (selection: Selection) => void
    onRecommendedSelected?: (ids: string[]) => void
    onAddProtection: (input: CleanupProtectionInput) => void
    onRemoveProtection: (id: string) => void
    onDismissSuggestion?: (id: string) => void
}) {
    const [chosen, setChosen] = useState<InventoryGrouping>('risk')
    const [choosingId, setChoosingId] = useState<string | null>(null)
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
            <CleanupProtections protections={protections} busy={pinBusy} onRemove={onRemoveProtection} />
            {onDismissSuggestion && (
                <CleanupPinSuggestions
                    suggestions={suggestions}
                    busy={pinBusy}
                    onKeep={onAddProtection}
                    onDismiss={onDismissSuggestion}
                />
            )}
            {rated && <CleanupRiskSummary view={view} grouping={grouping} onGroupingChange={setChosen} />}
            {rated && (
                <CleanupSmartSelect
                    view={view}
                    selection={selection}
                    disabled={disabled}
                    onSelect={onSelect}
                    onRecommendedSelected={onRecommendedSelected}
                />
            )}
            {onToggleBundle && (
                <CleanupBundles
                    view={view}
                    selection={selection}
                    disabled={disabled}
                    onToggleBundle={onToggleBundle}
                    onToggleMember={onToggle}
                />
            )}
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
                                bundlesSupported={view.bundlesSupported}
                                protections={protections}
                                pinBusy={pinBusy}
                                choosing={choosingId === resource.id}
                                onToggle={onToggle}
                                onOpenChoices={() => setChoosingId(resource.id)}
                                onCloseChoices={() => setChoosingId(null)}
                                onAddProtection={onAddProtection}
                                onRemoveProtection={onRemoveProtection}
                            />
                        ))}
                    </ul>
                </details>
            ))}
        </div>
    )
}
