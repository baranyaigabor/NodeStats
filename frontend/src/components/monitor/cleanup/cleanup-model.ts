import {
    CLEANUP_MAX_ITEMS_PER_JOB,
    CLEANUP_RESOURCE_KINDS,
    cleanupChangeLabel,
    cleanupItemLabel,
    cleanupMissingBundleHolders,
    retryableCleanupItems,
    type CleanupAccess,
    type CleanupBundle,
    type CleanupInventoryChange,
    type CleanupInventoryView,
    type CleanupItemRef,
    type CleanupItemStatus,
    type CleanupJob,
    type CleanupJobItem,
    type CleanupResourceKind,
    type CleanupResourceView,
    type CleanupTotals,
} from '@fullstack-starter/shared'
import { formatBytes } from '../operation-format'

/** Time between two reads of the jobs while one is queued or running. */
export const JOB_POLL_MS = 2_000

/** Time between two reads of the inventory and the jobs while nothing runs. */
export const IDLE_POLL_MS = 10_000

/** Time after a job finished during which the inventory is read as often as while it ran, to catch up with its effect. */
export const SETTLE_WINDOW_MS = 30_000

/** An object the user selected: the runtime object the user saw and the name to show for it. */
export type SelectedItem = { instance: string; name: string }

/** The objects the user selected, by item id. */
export type Selection = Readonly<Record<string, SelectedItem>>

/** The inventory objects of one kind. */
export type ResourceGroup = {
    kind: CleanupResourceKind
    label: string
    total: number
    inUse: number
    reclaimableBytes: number
    resources: CleanupResourceView[]
}

/** A message about the state of the inventory. */
export type InventoryNotice = { tone: 'info' | 'warning'; text: string }

/** How an item result is coloured. */
export type ItemTone = 'good' | 'neutral' | 'bad'

const KIND_LABELS: Record<CleanupResourceKind, string> = {
    image: 'Images',
    danglingLayer: 'Dangling layers',
    volume: 'Volumes',
    buildCache: 'Build cache',
    stoppedContainer: 'Stopped containers',
    unusedClaim: 'Unused volume claims',
    finishedPod: 'Finished pods',
    systemLog: 'System logs',
}

const ENGINE_NAMES = { docker: 'Docker', kubernetes: 'Kubernetes' } as const

/** The heading of an inventory kind. */
export function kindLabel(kind: CleanupResourceKind): string {
    return KIND_LABELS[kind]
}

/**
 * Groups the inventory by kind in a fixed order. Totals come from the summary of the host, which covers every
 * candidate even when the list of objects was cut short.
 */
export function groupResources(view: CleanupInventoryView): ResourceGroup[] {
    return CLEANUP_RESOURCE_KINDS.flatMap((kind) => {
        const resources = view.resources.filter((resource) => resource.kind === kind)
        const summary = view.summary.find((entry) => entry.kind === kind)
        if (resources.length === 0 && !summary?.count) return []
        return [
            {
                kind,
                label: KIND_LABELS[kind],
                total: Math.max(summary?.count ?? 0, resources.length),
                inUse: summary?.inUseCount ?? resources.filter((resource) => resource.inUse).length,
                reclaimableBytes:
                    summary?.reclaimableBytes ??
                    resources.reduce((sum, resource) => sum + (resource.estimatedBytes ?? 0), 0),
                resources,
            },
        ]
    })
}

/** True when the inventory is recent enough to select from. */
export function canSelectFrom(view: CleanupInventoryView): boolean {
    return view.state === 'available'
}

/** Adds or removes one object from the selection. Blocked objects and objects beyond one job's limit are never added. */
export function toggleSelection(selection: Selection, resource: CleanupResourceView): Selection {
    if (resource.id in selection) {
        return Object.fromEntries(Object.entries(selection).filter(([id]) => id !== resource.id))
    }
    if (!resource.selectable || Object.keys(selection).length >= CLEANUP_MAX_ITEMS_PER_JOB) return selection
    return { ...selection, [resource.id]: { instance: resource.instance, name: resource.name } }
}

/**
 * Adds or removes one object while keeping bundle holder dependencies valid.
 * - Unticking a stopped container automatically unticks any selected image or volume that depends on it.
 * - Ticking a bundle-held image or volume automatically ticks its non-protected stopped container holder(s)
 *   when the agent supports bundles and the combined selection fits within `CLEANUP_MAX_ITEMS_PER_JOB`.
 */
export function toggleSelectionWithBundles(
    selection: Selection,
    resource: CleanupResourceView,
    view: CleanupInventoryView | undefined,
): Selection {
    if (resource.id in selection) {
        const next: Record<string, SelectedItem> = {}
        const byId = new Map((view?.resources ?? []).map((entry) => [entry.id, entry]))
        for (const [id, item] of Object.entries(selection)) {
            if (id === resource.id) continue
            const current = byId.get(id)
            if (current?.inUse && current.facts?.usedBy?.includes(resource.id)) continue
            next[id] = item
        }
        return next
    }
    if (!resource.selectable) return selection
    if (!resource.inUse) return toggleSelection(selection, resource)
    if (!view || view.state !== 'available' || !view.bundlesSupported) return selection
    const byId = new Map(view.resources.map((entry) => [entry.id, entry]))
    const selectedIds = new Set(Object.keys(selection))
    const missing = cleanupMissingBundleHolders(resource, selectedIds, byId)
    if (missing === null) return selection
    const additions: CleanupResourceView[] = []
    for (const holderId of missing) {
        const holder = byId.get(holderId)
        if (!holder || !holder.selectable) return selection
        additions.push(holder)
    }
    additions.push(resource)
    if (Object.keys(selection).length + additions.length > CLEANUP_MAX_ITEMS_PER_JOB) return selection
    const next: Record<string, SelectedItem> = { ...selection }
    for (const entry of additions) {
        next[entry.id] = { instance: entry.instance, name: entry.name }
    }
    return next
}

/** Non-protected, selectable member resources of a bundle. */
export function selectableBundleMembers(bundle: CleanupBundle, view: CleanupInventoryView): CleanupResourceView[] {
    const byId = new Map(view.resources.map((entry) => [entry.id, entry]))
    const container = byId.get(bundle.containerId)
    if (!container || !container.selectable) return []
    return bundle.memberIds
        .map((id) => byId.get(id))
        .filter((member): member is CleanupResourceView => member !== undefined && member.selectable)
}

/**
 * Toggles a bundle as a group: ticks all non-protected selectable members when any is unticked,
 * or unticks every selected member of the bundle when all selectable members are already ticked.
 */
export function toggleBundleSelection(
    selection: Selection,
    bundle: CleanupBundle,
    view: CleanupInventoryView,
): Selection {
    if (!view.bundlesSupported || view.state !== 'available') return selection
    const members = selectableBundleMembers(bundle, view)
    if (members.length === 0) return selection
    const allSelected = members.every((member) => member.id in selection)
    if (allSelected) {
        const dropIds = new Set(bundle.memberIds)
        const byId = new Map(view.resources.map((entry) => [entry.id, entry]))
        const next: Record<string, SelectedItem> = {}
        for (const [id, item] of Object.entries(selection)) {
            if (dropIds.has(id)) continue
            const current = byId.get(id)
            if (current?.inUse && current.facts?.usedBy?.some((holderId) => dropIds.has(holderId))) continue
            next[id] = item
        }
        return next
    }
    const missing = members.filter((member) => !(member.id in selection))
    if (Object.keys(selection).length + missing.length > CLEANUP_MAX_ITEMS_PER_JOB) return selection
    const next: Record<string, SelectedItem> = { ...selection }
    for (const member of missing) {
        next[member.id] = { instance: member.instance, name: member.name }
    }
    return next
}

/** The selection as the request body names it: every object by id and the runtime object the user saw. */
export function selectionItems(selection: Selection): CleanupItemRef[] {
    return Object.entries(selection).map(([id, { instance }]) => ({ id, instance }))
}

/** Drops objects from the selection that vanished, were recreated or can no longer be selected. */
export function pruneSelection(selection: Selection, view: CleanupInventoryView): Selection {
    return Object.fromEntries(
        Object.entries(selection).filter(([id, { instance }]) => {
            const current = view.resources.find((resource) => resource.id === id)
            return current !== undefined && current.selectable && current.instance === instance
        }),
    )
}

/** How many objects are selected and how much space they are estimated to free. Objects without a size are counted apart. */
export function selectionSummary(
    view: CleanupInventoryView,
    selection: Selection,
): { count: number; estimatedBytes: number; withoutSize: number } {
    let estimatedBytes = 0
    let withoutSize = 0
    for (const id of Object.keys(selection)) {
        const size = view.resources.find((resource) => resource.id === id)?.estimatedBytes
        if (size === undefined) withoutSize += 1
        else estimatedBytes += size
    }
    return { count: Object.keys(selection).length, estimatedBytes, withoutSize }
}

/** The sentence under the selection: how many objects, how much space and what is not known. */
export function selectionText(summary: { count: number; estimatedBytes: number; withoutSize: number }): string {
    if (summary.count === 0) return 'Nothing selected.'
    const noun = summary.count === 1 ? 'object' : 'objects'
    const size = summary.estimatedBytes > 0 ? `, about ${formatBytes(summary.estimatedBytes)}` : ''
    const unknown = summary.withoutSize > 0 ? `, ${summary.withoutSize} without a size` : ''
    return `${summary.count} ${noun} selected${size}${unknown}.`
}

/** What the user should know before selecting from the inventory, or `null` when it can simply be used. */
export function inventoryNotice(view: CleanupInventoryView): InventoryNotice | null {
    switch (view.state) {
        case 'unknown':
            return { tone: 'info', text: 'This host has not reported its cleanup inventory yet.' }
        case 'stale':
            return {
                tone: 'warning',
                text: 'The inventory is out of date. Wait for the host to report again before you select anything.',
            }
        case 'available':
            return view.complete
                ? null
                : {
                      tone: 'warning',
                      text: 'The inventory is incomplete, so some objects may be missing from the list.',
                  }
        default: {
            const unreachable: never = view.state
            return unreachable
        }
    }
}

function accessText(access: CleanupAccess): string | null {
    switch (access) {
        case 'available':
            return null
        case 'unavailable':
            return 'is not reachable on the host'
        case 'denied':
            return 'denies the agent access'
        case 'unsupported':
            return null
        case 'unknown':
            return 'has an unknown state'
        default: {
            const unreachable: never = access
            return unreachable
        }
    }
}

/** One line for every engine the agent cannot use, so an empty list is not mistaken for a clean host. */
export function engineNotes(view: CleanupInventoryView): string[] {
    if (!view.engines) return []
    return (['docker', 'kubernetes'] as const).flatMap((engine) => {
        const text = accessText(view.engines?.[engine] ?? 'unknown')
        return text ? [`${ENGINE_NAMES[engine]} ${text}.`] : []
    })
}

/** True while a job is queued or running. */
export function isJobActive(job: Pick<CleanupJob, 'status'>): boolean {
    return job.status === 'queued' || job.status === 'running'
}

/** The job of the list that is queued or running, if any. */
export function activeJobOf(jobs: readonly CleanupJob[]): CleanupJob | undefined {
    return jobs.find(isJobActive)
}

function finishedRecently(jobs: readonly CleanupJob[], nowMs: number): boolean {
    return jobs.some((job) => job.finishedAt !== null && nowMs - Date.parse(job.finishedAt) < SETTLE_WINDOW_MS)
}

/**
 * How long to wait before the inventory and the jobs are read again. They are read often while a job runs and
 * for a short while after one finished, because the inventory only shows the effect once the host reports again.
 * @param jobs The jobs as last read.
 * @param hidden Whether the page is in a background tab.
 * @param nowMs The current time.
 * @returns The delay, or `null` when nothing should be read now.
 */
export function pollDelayMs(jobs: readonly CleanupJob[], hidden: boolean, nowMs: number): number | null {
    if (hidden) return null
    return activeJobOf(jobs) || finishedRecently(jobs, nowMs) ? JOB_POLL_MS : IDLE_POLL_MS
}

function plural(count: number, one: string, many: string): string {
    return `${count} ${count === 1 ? one : many}`
}

function bytesNote(bytes: number): string {
    return bytes > 0 ? `, about ${formatBytes(bytes)}` : ''
}

function freedNote(totals: Pick<CleanupTotals, 'reclaimedBytes' | 'reclaimedUnmeasured'>): string {
    const { reclaimedBytes, reclaimedUnmeasured } = totals
    if (reclaimedUnmeasured === 0) return reclaimedBytes > 0 ? `, ${formatBytes(reclaimedBytes)} freed` : ''
    const unmeasured = `${reclaimedUnmeasured} not measured`
    return reclaimedBytes > 0
        ? `, at least ${formatBytes(reclaimedBytes)} freed (${unmeasured})`
        : `, freed size not measured (${unmeasured})`
}

function dryRunHeadline(job: CleanupJob): string {
    switch (job.status) {
        case 'queued':
            return 'Dry run queued: waiting for the agent. Nothing is removed.'
        case 'running':
            return 'Dry run in progress. Nothing is removed.'
        case 'succeeded':
        case 'partial': {
            const estimate = job.items.reduce((sum, item) => sum + (item.estimatedBytes ?? 0), 0)
            return `Dry run finished: ${plural(job.totals.wouldRemove, 'item would', 'items would')} be removed${bytesNote(estimate)}.`
        }
        case 'failed':
            return job.failure?.message ?? 'The dry run failed.'
        case 'expired':
            return 'The dry run expired before the agent answered.'
        case 'cancelled':
            return 'The dry run was cancelled.'
        default: {
            const unreachable: never = job.status
            return unreachable
        }
    }
}

function executeHeadline(job: CleanupJob): string {
    switch (job.status) {
        case 'queued':
            return 'Cleanup queued: waiting for the agent.'
        case 'running':
            return 'Cleanup in progress.'
        case 'succeeded':
            return `Cleanup finished: ${plural(job.totals.removed, 'item', 'items')} removed${freedNote(job.totals)}.`
        case 'partial':
            return `Cleanup partly done: ${job.totals.removed} removed, ${job.totals.failed} failed.`
        case 'failed':
            return job.failure?.message ?? 'The cleanup failed.'
        case 'expired':
            return 'The cleanup expired before the agent finished it. Check the items below for what was done.'
        case 'cancelled':
            return 'The cleanup was cancelled.'
        default: {
            const unreachable: never = job.status
            return unreachable
        }
    }
}

/** One sentence on where a job stands, for its header. */
export function jobHeadline(job: CleanupJob): string {
    switch (job.mode) {
        case 'dryRun':
            return dryRunHeadline(job)
        case 'execute':
            return executeHeadline(job)
        default: {
            const unreachable: never = job.mode
            return unreachable
        }
    }
}

/** The counts of a job in one line, without the zero ones. */
export function totalsLine(totals: CleanupTotals): string {
    const parts: [number, string][] = [
        [totals.removed, 'done'],
        [totals.wouldRemove, 'would remove'],
        [totals.skippedInUse, 'skipped: in use'],
        [totals.skippedMissing, 'skipped: no longer present'],
        [totals.unsupported, 'skipped: not supported'],
        [totals.failed, 'failed'],
        [totals.cancelled, 'cancelled'],
        [totals.pending, 'pending'],
    ]
    const lines = parts.filter(([count]) => count > 0).map(([count, text]) => `${count} ${text}`)
    if (totals.reclaimedBytes > 0) {
        const bound = totals.reclaimedUnmeasured > 0 ? 'at least ' : ''
        lines.push(`${bound}${formatBytes(totals.reclaimedBytes)} freed`)
    }
    return lines.length > 0 ? lines.join(' · ') : 'No results yet'
}

/** How an item result is coloured. */
export function itemTone(status: CleanupItemStatus): ItemTone {
    switch (status) {
        case 'removed':
        case 'wouldRemove':
            return 'good'
        case 'failed':
            return 'bad'
        case 'pending':
        case 'skippedInUse':
        case 'skippedMissing':
        case 'unsupported':
        case 'cancelled':
            return 'neutral'
        default: {
            const unreachable: never = status
            return unreachable
        }
    }
}

/** The result of one item in words: `done`, `skipped: in use`, `failed: <reason>`. */
export function itemText(item: Pick<CleanupJobItem, 'status' | 'message' | 'attempts'>): string {
    const text = cleanupItemLabel(item.status, item.message)
    return item.status === 'failed' && item.attempts > 1 ? `${text} (attempt ${item.attempts})` : text
}

/**
 * The bytes of an item. A removed item shows what the agent measured without a mark, and a share of the job total
 * or the estimate of the dry run with `~`. A removed item the agent could not measure falls back to the estimate.
 */
export function itemBytesText(
    item: Pick<CleanupJobItem, 'status' | 'estimatedBytes' | 'reclaimedBytes' | 'reclaimedExact'>,
): string {
    if (item.status === 'removed' && item.reclaimedBytes !== null) {
        const text = formatBytes(item.reclaimedBytes)
        return item.reclaimedExact ? text : `~${text}`
    }
    if (item.estimatedBytes !== null) return `~${formatBytes(item.estimatedBytes)}`
    return '—'
}

/** The items a dry run would remove, which are the items an approval would remove. */
export function approvableItems(job: CleanupJob): CleanupJobItem[] {
    return job.items.filter((item) => item.status === 'wouldRemove')
}

/** How many items a retry would run again. */
export function retryableCount(job: CleanupJob): number {
    return retryableCleanupItems(job.items).length
}

const NAMES_IN_APPROVAL = 5

/**
 * The statement the approval dialog makes before anything is removed: what goes, how much space it frees and
 * that the agent checks again.
 * @param job The finished dry run.
 * @param nodeName Display name of the host.
 */
export function approvalStatement(job: CleanupJob, nodeName: string): string[] {
    const items = approvableItems(job)
    const names = items.slice(0, NAMES_IN_APPROVAL).map((item) => item.name)
    const more = items.length - names.length
    const estimate = items.reduce((sum, item) => sum + (item.estimatedBytes ?? 0), 0)
    return [
        `This removes ${plural(items.length, 'item', 'items')} from ${nodeName}: ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}.`,
        'Removed objects cannot be restored.',
        estimate > 0 ? `It is expected to free about ${formatBytes(estimate)}.` : 'The size it frees is not known.',
        'The agent checks every object again right before it acts and skips anything that is in use.',
    ]
}

/**
 * What changed in the inventory for objects that were selected or dry run, judged the way the server judges a
 * request.
 * @param entries The objects, by id and the runtime object that was seen.
 * @param view The inventory as last read.
 * @returns One change per object that is no longer what was seen. Empty when the inventory is unknown.
 */
export function inventoryDrift(
    entries: readonly CleanupItemRef[],
    view: CleanupInventoryView | undefined,
): CleanupInventoryChange[] {
    if (!view || view.state === 'unknown') return []
    const byId = new Map(view.resources.map((resource) => [resource.id, resource]))
    const selectedIds = new Set(entries.map((entry) => entry.id))
    return entries.flatMap(({ id, instance }): CleanupInventoryChange[] => {
        const current = byId.get(id)
        if (!current) return [{ id, change: 'missing' }]
        if (current.instance !== instance) return [{ id, change: 'recreated' }]
        if (!current.executable || current.kind === 'systemLog') return [{ id, change: 'notSelectable' }]
        if (current.assessment?.level === 'protected') return [{ id, change: 'notSelectable' }]
        if (current.inUse) {
            if (!view.bundlesSupported) return [{ id, change: 'inUse' }]
            const missingHolders = cleanupMissingBundleHolders(current, selectedIds, byId)
            if (missingHolders === null || missingHolders.length > 0) return [{ id, change: 'inUse' }]
            const holderProtected = (current.facts?.usedBy ?? []).some(
                (holderId) => byId.get(holderId)?.assessment?.level === 'protected',
            )
            if (holderProtected) return [{ id, change: 'notSelectable' }]
        }
        return []
    })
}

/** Changes between the selection and the inventory as it is now. */
export function selectionDrift(selection: Selection, view: CleanupInventoryView | undefined): CleanupInventoryChange[] {
    return inventoryDrift(selectionItems(selection), view)
}

/** Changes between the items a dry run would remove and the inventory as it is now. */
export function jobDrift(job: CleanupJob, view: CleanupInventoryView | undefined): CleanupInventoryChange[] {
    return inventoryDrift(approvableItems(job), view)
}

/** The names of the selected objects, by item id. */
export function selectionNames(selection: Selection): ReadonlyMap<string, string> {
    return new Map(Object.entries(selection).map(([id, { name }]) => [id, name]))
}

/** The names of the items of a job, by item id. */
export function jobNames(job: CleanupJob | undefined): ReadonlyMap<string, string> {
    return new Map((job?.items ?? []).map((item) => [item.id, item.name]))
}

/** Drops the objects that changed from a selection, so the rest can go on. */
export function dropChanged(selection: Selection, changes: readonly CleanupInventoryChange[]): Selection {
    const changed = new Set(changes.map(({ id }) => id))
    return Object.fromEntries(Object.entries(selection).filter(([id]) => !changed.has(id)))
}

/** One line per changed object, named from the given names, falling back to its id. */
export function changeNotes(changes: readonly CleanupInventoryChange[], names: ReadonlyMap<string, string>): string[] {
    return changes.map((entry) => `${names.get(entry.id) ?? entry.id} ${cleanupChangeLabel(entry.change)}`)
}
