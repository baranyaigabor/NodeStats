import { createHash } from 'node:crypto'
import {
    CLEANUP_INVENTORY_STALE_MS,
    assessCleanupInventory,
    cleanupBundleSelectionBlock,
    cleanupIsProtected,
    cleanupMissingBundleHolders,
    computeCleanupBundles,
    matchCleanupProtection,
    type CleanupAccess,
    type CleanupInventoryChange,
    type CleanupInventoryResource,
    type CleanupInventoryView,
    type CleanupItemRef,
    type CleanupKindTotals,
    type CleanupProjectFacts,
    type CleanupProtectedItem,
    type CleanupProtectionRule,
    type CleanupRegretEntry,
    type CleanupRepositoryFacts,
} from '@fullstack-starter/shared'

/** History context attached to the inventory view for last-seen-running and regret rules. */
export type CleanupInventoryHistory = {
    lastSeenRunning?: ReadonlyMap<string, number> | Readonly<Record<string, number>>
    historySince?: number | null
    regrets?: readonly CleanupRegretEntry[]
}

/** Optional capability flags when projecting or validating a cleanup inventory. */
export type CleanupInventoryOptions = {
    /** Whether the node agent advertises `cleanupBundles.v1` and executes jobs in dependency order. */
    bundlesSupported?: boolean
}

/** The inventory of a node as it is stored: what the last `cleanupInventory` section reported. */
export type StoredInventory = {
    revision: string
    collectedAt: Date | null
    receivedAt: Date
    complete: boolean
    engines: { docker: CleanupAccess; kubernetes: CleanupAccess }
    systemLog: CleanupAccess
    summary: CleanupKindTotals[]
    resources: CleanupInventoryResource[]
    /** Compose projects of the host. Absent for an agent that reports version 1. */
    projects?: CleanupProjectFacts[]
    /** Image repositories of the host. Absent for an agent that reports version 1. */
    repositories?: CleanupRepositoryFacts[]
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
export function inventoryView(
    inventory: StoredInventory | undefined,
    now: Date,
    protections: readonly CleanupProtectionRule[] = [],
    history: CleanupInventoryHistory = {},
    options: CleanupInventoryOptions = {},
): CleanupInventoryView {
    const bundlesSupported = options.bundlesSupported === true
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
            bundlesSupported,
            bundles: [],
        }
    }
    const stale = inventoryIsStale(inventory, now)
    const assessments = assessCleanupInventory(
        { resources: inventory.resources, projects: inventory.projects, repositories: inventory.repositories },
        {
            now: now.getTime(),
            protections,
            lastSeenRunning: history.lastSeenRunning,
            historySince: history.historySince,
            regrets: history.regrets,
        },
    )
    const bundles = computeCleanupBundles(inventory.resources, assessments)
    const byId = new Map(inventory.resources.map((resource) => [resource.id, resource]))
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
            const blockedReason = stale
                ? 'The inventory is stale'
                : cleanupBundleSelectionBlock(resource, byId, protections, bundlesSupported)
            const selectable = blockedReason === null
            const assessment = assessments.get(resource.id) ?? null
            return {
                ...resource,
                selectable,
                blockedReason,
                // A stale object cannot be selected, so it is never recommended either.
                assessment: assessment ? { ...assessment, recommended: assessment.recommended && selectable } : null,
            }
        }),
        bundlesSupported,
        bundles,
    }
}

/**
 * Returns every selected object that is protected by an exact pin, a pattern pin, or the `nodestats.cleanup=keep`
 * label. Exact pins are checked even if the object is temporarily absent from the current inventory so a pinned
 * id can never slip through a dry run, approval, or retry.
 *
 * @param items The selected objects.
 * @param inventory The current inventory, or `undefined` when checking pins alone (for example on retry).
 * @param protections The protections configured for the node.
 */
export function protectedSelectionItems(
    items: readonly Pick<CleanupItemRef, 'id'>[],
    inventory: Pick<StoredInventory, 'resources'> | undefined,
    protections: readonly CleanupProtectionRule[] = [],
): CleanupProtectedItem[] {
    const byId = new Map((inventory?.resources ?? []).map((resource) => [resource.id, resource]))
    const found: CleanupProtectedItem[] = []
    for (const { id } of items) {
        const current = byId.get(id)
        if (current) {
            const match = matchCleanupProtection(current, protections)
            if (match) {
                found.push({ id, source: match.source, reason: match.reason, protectionId: match.protectionId })
            }
            continue
        }
        const pin = protections.find((entry) => entry.kind === 'item' && entry.value === id)
        if (pin) {
            found.push({ id, source: 'pin', reason: 'Pinned by user', protectionId: pin.id })
        }
    }
    return found
}

/**
 * Compares a selection with the current inventory. An empty result means every selected object is still
 * there, is the same runtime object and may still be removed. A protected object (exact pin, pattern pin, or
 * label `nodestats.cleanup=keep`) is not selectable, so a selection of it is reported like any other object
 * that cannot be removed.
 *
 * @param items The selected objects with the instance the user saw.
 * @param inventory The current inventory.
 * @param protections Optional explicit pins and pattern rules configured for the node.
 * @returns One change per object that moved, in the order of the selection.
 */
export function selectionChanges(
    items: readonly CleanupItemRef[],
    inventory: Pick<StoredInventory, 'resources'>,
    protections: readonly CleanupProtectionRule[] = [],
    options: CleanupInventoryOptions = {},
): CleanupInventoryChange[] {
    const bundlesSupported = options.bundlesSupported === true
    const byId = new Map(inventory.resources.map((resource) => [resource.id, resource]))
    const selectedIds = new Set(items.map((item) => item.id))
    const changes: CleanupInventoryChange[] = []
    for (const { id, instance } of items) {
        const current = byId.get(id)
        if (!current) changes.push({ id, change: 'missing' })
        else if (current.instance !== instance) changes.push({ id, change: 'recreated' })
        else if (!current.executable || current.kind === 'systemLog' || cleanupIsProtected(current, protections)) {
            changes.push({ id, change: 'notSelectable' })
        } else if (current.inUse) {
            if (!bundlesSupported) {
                changes.push({ id, change: 'inUse' })
                continue
            }
            const missingHolders = cleanupMissingBundleHolders(current, selectedIds, byId)
            if (missingHolders === null || missingHolders.length > 0) {
                changes.push({ id, change: 'inUse' })
                continue
            }
            const holderProtected = (current.facts?.usedBy ?? []).some((holderId) => {
                const holder = byId.get(holderId)
                return holder !== undefined && cleanupIsProtected(holder, protections)
            })
            if (holderProtected) changes.push({ id, change: 'notSelectable' })
        }
    }
    return changes
}
