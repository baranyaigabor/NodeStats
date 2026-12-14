'use client'

import { type CleanupInventoryView, type CleanupResourceView } from '@fullstack-starter/shared'
import { formatBytes } from '../operation-format'
import { engineNotes, groupResources, inventoryNotice, type Selection } from './cleanup-model'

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
    return (
        <li className='flex items-start gap-2.5 px-3.5 py-2 text-xs' data-resource-id={resource.id}>
            <input
                type='checkbox'
                aria-label={`Select ${resource.name}`}
                checked={checked}
                disabled={locked && !checked}
                onChange={() => onToggle(resource)}
                className='mt-0.5 size-3.5 accent-primary'
            />
            <div className='min-w-0 flex-1'>
                <p className='break-all text-foreground'>{resource.name}</p>
                {resource.blockedReason && <p className='mt-0.5 text-muted-foreground'>{resource.blockedReason}</p>}
            </div>
            <span className='shrink-0 tabular-nums text-muted-foreground'>
                {resource.estimatedBytes === undefined ? 'size unknown' : formatBytes(resource.estimatedBytes)}
            </span>
        </li>
    )
}

/**
 * The cleanup inventory of a host grouped by kind. Objects are selected one by one: there is no control that
 * selects a whole kind, and objects that are in use or only listed read-only cannot be ticked.
 * @param view The inventory.
 * @param selection The objects ticked so far.
 * @param disabled Whether selecting is switched off, for example because the host does not allow cleanup.
 * @param onToggle Called when an object is ticked or unticked.
 */
export default function CleanupInventory({
    view,
    selection,
    disabled,
    onToggle,
}: {
    view: CleanupInventoryView
    selection: Selection
    disabled: boolean
    onToggle: (resource: CleanupResourceView) => void
}) {
    const notice = inventoryNotice(view)
    const groups = groupResources(view)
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
            {view.state === 'available' && groups.length === 0 && (
                <p className='px-3.5 py-2 text-xs text-muted-foreground'>
                    The host reports nothing that can be cleaned up.
                </p>
            )}
            {groups.map((group) => (
                <details key={group.kind} open className='border-t border-[#262830]'>
                    <summary className='flex cursor-pointer flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs'>
                        <span className='font-medium text-foreground'>{group.label}</span>
                        <span className='text-muted-foreground'>
                            {group.total} found
                            {group.inUse > 0 ? ` · ${group.inUse} in use` : ''}
                            {group.reclaimableBytes > 0 ? ` · ${formatBytes(group.reclaimableBytes)} reclaimable` : ''}
                            {group.resources.length < group.total
                                ? ` · showing ${group.resources.length} of ${group.total}`
                                : ''}
                        </span>
                    </summary>
                    <ul aria-label={group.label} className='divide-y divide-[#22242a] border-t border-[#22242a]'>
                        {group.resources.map((resource) => (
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
