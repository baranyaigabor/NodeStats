'use client'

import { type CleanupBundle, type CleanupInventoryView, type CleanupResourceView } from '@fullstack-starter/shared'
import { formatBytes } from '../operation-format'
import CleanupRiskBadge from './CleanupRiskBadge'
import { kindLabel, selectableBundleMembers, type Selection } from './cleanup-model'
import { assessmentOf } from './cleanup-risk'

export const BUNDLES_UNSUPPORTED_NOTE =
    'Updating the agent enables bundled removal of stopped containers together with their exclusive images and volumes.'

/** Summary headline for one bundle group, e.g. `Bundle: stopped container api-1 · frees 1.2 GiB`. */
export function bundleHeadline(bundle: CleanupBundle): string {
    const freed = bundle.reclaimableBytes > 0 ? ` · frees ${formatBytes(bundle.reclaimableBytes)}` : ''
    return `Bundle: stopped container ${bundle.containerName}${freed}`
}

/**
 * Displays stopped containers grouped with images and volumes held exclusively by them.
 * Ticking a bundle ticks all non-protected members; unticking the holding stopped container
 * automatically unticks dependent members via `onToggleMember`.
 */
export default function CleanupBundles({
    view,
    selection,
    disabled,
    onToggleBundle,
    onToggleMember,
}: {
    view: CleanupInventoryView
    selection: Selection
    disabled: boolean
    onToggleBundle: (bundle: CleanupBundle) => void
    onToggleMember: (resource: CleanupResourceView) => void
}) {
    if (!view.bundles || view.bundles.length === 0) return null
    const byId = new Map(view.resources.map((resource) => [resource.id, resource]))
    const lockedBase = disabled || view.state !== 'available'

    return (
        <section className='border-t border-[#262830] px-3.5 py-2.5' data-testid='cleanup-bundles'>
            <div className='mb-2 flex flex-wrap items-center justify-between gap-2'>
                <h3 className='text-xs font-medium text-foreground'>Bundles</h3>
                <span className='text-[11px] text-muted-foreground'>
                    {view.bundles.length === 1
                        ? '1 stopped container bundle'
                        : `${view.bundles.length} stopped container bundles`}
                </span>
            </div>
            {!view.bundlesSupported && (
                <p
                    role='status'
                    data-testid='cleanup-bundles-unsupported'
                    className='mb-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200'
                >
                    {BUNDLES_UNSUPPORTED_NOTE}
                </p>
            )}
            <div className='grid gap-2'>
                {view.bundles.map((bundle) => {
                    const members = bundle.memberIds
                        .map((id) => byId.get(id))
                        .filter((member): member is CleanupResourceView => member !== undefined)
                    const selectable = view.bundlesSupported ? selectableBundleMembers(bundle, view) : []
                    const allSelected = selectable.length > 0 && selectable.every((member) => member.id in selection)
                    const bundleDisabled = lockedBase || !view.bundlesSupported || selectable.length === 0
                    return (
                        <div
                            key={bundle.bundleId}
                            data-bundle-id={bundle.bundleId}
                            data-bundle-level={bundle.level}
                            className='rounded-lg border border-[#2a2d36] bg-[#17191f]'
                        >
                            <div className='flex items-center gap-2.5 px-3 py-2 text-xs'>
                                <input
                                    type='checkbox'
                                    aria-label={`Select bundle ${bundle.containerName}`}
                                    checked={allSelected}
                                    disabled={bundleDisabled && !allSelected}
                                    onChange={() => onToggleBundle(bundle)}
                                    className='size-3.5 accent-primary'
                                />
                                <span className='min-w-0 flex-1 break-all font-medium text-foreground'>
                                    {bundleHeadline(bundle)}
                                </span>
                                <CleanupRiskBadge level={bundle.level} />
                            </div>
                            <ul className='divide-y divide-[#22242a] border-t border-[#22242a]'>
                                {members.map((member) => {
                                    const assessment = assessmentOf(member)
                                    const checked = member.id in selection
                                    const memberDisabled = lockedBase || !view.bundlesSupported || !member.selectable
                                    return (
                                        <li
                                            key={member.id}
                                            data-bundle-member-id={member.id}
                                            className='flex items-start gap-2.5 px-3 py-1.5 pl-8 text-xs'
                                        >
                                            <input
                                                type='checkbox'
                                                aria-label={`Select bundle member ${member.name}`}
                                                checked={checked}
                                                disabled={memberDisabled && !checked}
                                                onChange={() => onToggleMember(member)}
                                                className='mt-0.5 size-3.5 accent-primary'
                                            />
                                            <div className='min-w-0 flex-1'>
                                                <p className='flex flex-wrap items-center gap-x-2 gap-y-0.5'>
                                                    <span className='break-all text-foreground'>{member.name}</span>
                                                    <span className='text-[11px] text-muted-foreground'>
                                                        {kindLabel(member.kind)}
                                                    </span>
                                                    {assessment && <CleanupRiskBadge level={assessment.level} />}
                                                </p>
                                                {!view.bundlesSupported && member.inUse && (
                                                    <p className='mt-0.5 text-[11px] text-amber-200'>
                                                        Update the agent to remove this object with its stopped
                                                        container.
                                                    </p>
                                                )}
                                                {view.bundlesSupported && member.blockedReason && (
                                                    <p className='mt-0.5 text-[11px] text-muted-foreground'>
                                                        {member.blockedReason}
                                                    </p>
                                                )}
                                            </div>
                                            <span className='shrink-0 tabular-nums text-muted-foreground'>
                                                {member.estimatedBytes === undefined
                                                    ? 'size unknown'
                                                    : formatBytes(member.estimatedBytes)}
                                            </span>
                                        </li>
                                    )
                                })}
                            </ul>
                        </div>
                    )
                })}
            </div>
        </section>
    )
}
