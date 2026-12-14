import { createHash } from 'node:crypto'
import {
    CLEANUP_INVENTORY_STALE_MS,
    cleanupBlockedReason,
    type CleanupAccess,
    type CleanupInventoryChange,
    type CleanupInventoryResource,
    type CleanupInventoryView,
    type CleanupItemRef,
    type CleanupKindSummary,
} from '@fullstack-starter/shared'

/** The inventory of a node as it is stored: what the last `cleanupInventory` section reported. */
export type StoredInventory = {
    revision: string
    collectedAt: Date | null
    receivedAt: Date
    complete: boolean
    engines: { docker: CleanupAccess; kubernetes: CleanupAccess }
    systemLog: CleanupAccess
    summary: CleanupKindSummary[]
    resources: CleanupInventoryResource[]
}

/**
 * Fingerprint of the set of objects and of how they are used. It deliberately ignores sizes, which change
 * all the time without changing what the user selected from.
 *
 * @param resources The resources of the inventory.
 * @returns A short stable digest.
 */
export function inventoryRevision(resources: readonly CleanupInventoryResource[]): string {
    const lines = resources
        .map(({ id, instance, inUse, executable }) => `${id}\u0000${instance}\u0000${inUse}\u0000${executable}`)
        .sort()
    return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 32)
}

/** Whether the stored inventory is too old to start a job from. */
export function inventoryIsStale(inventory: Pick<StoredInventory, 'receivedAt'>, now: Date): boolean {
    return now.getTime() - inventory.receivedAt.getTime() > CLEANUP_INVENTORY_STALE_MS
}

/**
 * The inventory as the account sees it. A node that never reported one is `unknown`, an old one is `stale`
 * and still listed so the user can see what was there.
 *
 * @param inventory The stored inventory, if the node ever reported one.
 * @param now The time to measure the age against.
 */
export function inventoryView(inventory: StoredInventory | undefined, now: Date): CleanupInventoryView {
    if (!inventory) {
        return {
            state: 'unknown',
            revision: null,
            collectedAt: null,
            receivedAt: null,
            complete: false,
            engines: null,
            systemLog: null,
            summary: [],
            resources: [],
        }
    }
    const stale = inventoryIsStale(inventory, now)
    return {
        state: stale ? 'stale' : 'available',
        revision: inventory.revision,
        collectedAt: inventory.collectedAt?.toISOString() ?? null,
        receivedAt: inventory.receivedAt.toISOString(),
        complete: inventory.complete,
        engines: inventory.engines,
        systemLog: inventory.systemLog,
        summary: inventory.summary,
        resources: inventory.resources.map((resource) => {
            const blockedReason = stale ? 'The inventory is stale' : cleanupBlockedReason(resource)
            return { ...resource, selectable: blockedReason === null, blockedReason }
        }),
    }
}

/**
 * Compares a selection with the current inventory. An empty result means every selected object is still
 * there, is the same runtime object and may still be removed.
 *
 * @param items The selected objects with the instance the user saw.
 * @param inventory The current inventory.
 * @returns One change per object that moved, in the order of the selection.
 */
export function selectionChanges(
    items: readonly CleanupItemRef[],
    inventory: Pick<StoredInventory, 'resources'>,
): CleanupInventoryChange[] {
    const byId = new Map(inventory.resources.map((resource) => [resource.id, resource]))
    const changes: CleanupInventoryChange[] = []
    for (const { id, instance } of items) {
        const current = byId.get(id)
        if (!current) changes.push({ id, change: 'missing' })
        else if (current.instance !== instance) changes.push({ id, change: 'recreated' })
        else if (!current.executable || current.kind === 'systemLog') changes.push({ id, change: 'notSelectable' })
        else if (current.inUse) changes.push({ id, change: 'inUse' })
    }
    return changes
}
