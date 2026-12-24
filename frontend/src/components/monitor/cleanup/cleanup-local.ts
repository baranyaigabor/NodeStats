import {
    CLEANUP_INVENTORY_STALE_MS,
    CleanupInventoryPayloadSchema,
    CleanupJobSchema,
    assessCleanupInventory,
    cleanupBundleSelectionBlock,
    cleanupItemLabel,
    computeCleanupBundles,
    retryableCleanupItems,
    summarizeCleanupItems,
    type CleanupApprovalInput,
    type CleanupChoiceInput,
    type CleanupChoiceRecordResult,
    type CleanupDryRunInput,
    type CleanupInventoryResource,
    type CleanupInventoryView,
    type CleanupJob,
    type CleanupPinSuggestion,
    type CleanupProtection,
    type CleanupProtectionInput,
} from '@fullstack-starter/shared'
import { parseSectionPayload } from '@/lib/monitor/sections/section-payload'
import type { NodeSection } from '@/lib/monitor/sections/section-model'
import type {
    LocalCleanupAnswer,
    LocalCleanupHistory,
    LocalCleanupJobRecord,
    LocalCleanupRef,
    LocalCleanupRisk,
} from '@/lib/native/desktop'
import { approvableItems } from './cleanup-model'
import { InventoryChangedError, ProtectedError, type CleanupTransport } from './cleanup-transport'

/** Id the app gives the local machine in the jobs it shows, which are not jobs of a server node. */
export const LOCAL_CLEANUP_NODE_ID = '00000000-0000-4000-8000-000000000001'

/** Words shown when the desktop shell predates the local cleanup. */
export const LOCAL_CLEANUP_UNSUPPORTED = 'This version of the desktop app cannot clean up this machine. Update the app.'

/** What the local transport needs of the desktop shell. */
export interface LocalCleanupPlatform {
    localCleanupJobs?(): Promise<LocalCleanupJobRecord[]>
    localCleanupDryRun?(items: LocalCleanupRef[]): Promise<LocalCleanupAnswer>
    localCleanupExecute?(
        dryRunId: string,
        items: LocalCleanupRef[],
        risks?: LocalCleanupRisk[],
    ): Promise<LocalCleanupAnswer>
    localCleanupProtections?(): Promise<CleanupProtection[]>
    localCleanupAddProtection?(input: CleanupProtectionInput): Promise<CleanupProtection>
    localCleanupRemoveProtection?(id: string): Promise<boolean>
    localCleanupHistory?(): Promise<LocalCleanupHistory>
    localCleanupSuggestions?(): Promise<CleanupPinSuggestion[]>
    localCleanupRecordUntick?(input: CleanupChoiceInput): Promise<CleanupChoiceRecordResult>
    localCleanupDismissSuggestion?(id: string): Promise<boolean>
}

/** What the local transport reads of the world around it, replaceable in tests. */
export interface LocalCleanupSources {
    /** The desktop shell, `undefined` in a browser. */
    platform: LocalCleanupPlatform | undefined
    /**
     * Reads the `cleanupInventory` section of the local collector.
     * @param signal Cancels the read.
     */
    readInventory(signal?: AbortSignal): Promise<NodeSection>
    /** Current time in epoch milliseconds. */
    now(): number
}

function fingerprint(resources: readonly CleanupInventoryResource[]): string {
    const lines = resources
        .map(({ id, instance, inUse, executable }) => `${id}\u0000${instance}\u0000${inUse}\u0000${executable}`)
        .sort()
        .join('\n')
    let hash = 5381
    for (let index = 0; index < lines.length; index += 1) hash = ((hash * 33) ^ lines.charCodeAt(index)) >>> 0
    return hash.toString(16)
}

/**
 * Turns the `cleanupInventory` section of the local collector into the inventory the wizard shows, the way the
 * server turns the stored section into one. A collector that never reported it gives an unknown inventory and an
 * old one is listed as stale and cannot be selected from.
 * @param section The section, or `undefined` while none was read.
 * @param nowMs Current time in epoch milliseconds.
 */
export function localInventoryView(
    section: NodeSection | undefined,
    nowMs: number,
    protections: readonly Pick<CleanupProtection, 'id' | 'kind' | 'value'>[] = [],
    history?: LocalCleanupHistory,
): CleanupInventoryView {
    const payload = parseSectionPayload(section, CleanupInventoryPayloadSchema)
    if (section === undefined || payload === undefined) {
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
            bundlesSupported: true,
            bundles: [],
        }
    }
    const collected = section.collectedAt === undefined ? NaN : Date.parse(section.collectedAt)
    const stale =
        section.freshness === 'stale' || (Number.isFinite(collected) && nowMs - collected > CLEANUP_INVENTORY_STALE_MS)
    // The same assessment the server attaches, computed here so the desktop works without a server.
    const assessments = assessCleanupInventory(
        { resources: payload.resources, projects: payload.projects, repositories: payload.repositories },
        {
            now: nowMs,
            protections,
            lastSeenRunning: history?.lastSeenRunning,
            historySince: history?.historySince,
            regrets: history?.regrets,
        },
    )
    const bundles = computeCleanupBundles(payload.resources, assessments)
    const byId = new Map(payload.resources.map((resource) => [resource.id, resource]))
    return {
        state: stale ? 'stale' : 'available',
        revision: fingerprint(payload.resources),
        collectedAt: section.collectedAt ?? null,
        receivedAt: section.receivedAt ?? section.collectedAt ?? new Date(nowMs).toISOString(),
        complete: payload.complete,
        engines: payload.engines,
        systemLog: payload.systemLog,
        summary: payload.summary,
        resources: payload.resources.map((resource) => {
            const blockedReason = stale
                ? 'The inventory is stale'
                : cleanupBundleSelectionBlock(resource, byId, protections, true)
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
        bundlesSupported: true,
        bundles,
    }
}

/**
 * Completes a job record of the desktop shell into the job the wizard shows: the labels and totals of the
 * items, and whether it can be retried.
 * @param record The job as the desktop shell recorded it.
 * @param busy Whether another cleanup is running on this machine.
 */
export function localJobOf(record: LocalCleanupJobRecord, busy: boolean): CleanupJob {
    const items = record.items.map((item) => ({ ...item, label: cleanupItemLabel(item.status, item.message) }))
    const worthRetrying =
        record.mode === 'execute' &&
        (record.status === 'partial' || record.status === 'failed') &&
        retryableCleanupItems(items).length > 0
    return CleanupJobSchema.parse({
        ...record,
        nodeId: LOCAL_CLEANUP_NODE_ID,
        retryOf: null,
        retryJobIds: [],
        totals: summarizeCleanupItems(items),
        items,
        canRetry: worthRetrying && !busy,
    })
}

function jobOf(answer: LocalCleanupAnswer): CleanupJob {
    if (answer.status === 'protected') throw new ProtectedError(answer.message, answer.protectedIds, answer.items)
    if (answer.status === 'changed') throw new InventoryChangedError(answer.message, answer.changes)
    return localJobOf(answer.job, false)
}

function refsOf(items: readonly LocalCleanupRef[]): LocalCleanupRef[] {
    return items.map(({ id, instance }) => ({ id, instance }))
}

/**
 * The cleanup of the machine the desktop app runs on. The inventory comes from the local collector, the dry run
 * and the removal go through the desktop shell, which asks the user in a native dialog before it removes anything
 * and keeps the jobs in the local history. A retry runs a new dry run of the failed items, so nothing is removed
 * without its own approval.
 * @param sources The desktop shell and the section of the local collector.
 */
export function createLocalCleanupTransport({ platform, readInventory, now }: LocalCleanupSources): CleanupTransport {
    async function readJobs(): Promise<CleanupJob[]> {
        if (!platform?.localCleanupJobs) throw new Error(LOCAL_CLEANUP_UNSUPPORTED)
        const records = await platform.localCleanupJobs()
        const busy = records.some((record) => record.status === 'running')
        return records.map((record) => localJobOf(record, busy))
    }

    async function startDryRun({ items }: CleanupDryRunInput): Promise<CleanupJob> {
        if (!platform?.localCleanupDryRun) throw new Error(LOCAL_CLEANUP_UNSUPPORTED)
        return jobOf(await platform.localCleanupDryRun(refsOf(items)))
    }

    async function jobById(jobId: string): Promise<CleanupJob> {
        const job = (await readJobs()).find(({ id }) => id === jobId)
        if (job === undefined) throw new Error('This job is no longer kept on this machine.')
        return job
    }

    async function readProtections(): Promise<CleanupProtection[]> {
        if (!platform?.localCleanupProtections) return []
        return platform.localCleanupProtections()
    }

    async function readHistory(): Promise<LocalCleanupHistory | undefined> {
        if (!platform?.localCleanupHistory) return undefined
        return platform.localCleanupHistory()
    }

    async function readSuggestions(): Promise<CleanupPinSuggestion[]> {
        if (!platform?.localCleanupSuggestions) return []
        return platform.localCleanupSuggestions()
    }

    return {
        async readInventory(signal) {
            if (!platform?.localCleanupJobs) throw new Error(LOCAL_CLEANUP_UNSUPPORTED)
            const [section, protections, history] = await Promise.all([
                readInventory(signal),
                readProtections(),
                readHistory(),
            ])
            return localInventoryView(section, now(), protections, history)
        },
        readJobs,
        readProtections: () => readProtections(),
        async addProtection(input) {
            if (!platform?.localCleanupAddProtection) throw new Error(LOCAL_CLEANUP_UNSUPPORTED)
            return platform.localCleanupAddProtection(input)
        },
        async removeProtection(id) {
            if (!platform?.localCleanupRemoveProtection) throw new Error(LOCAL_CLEANUP_UNSUPPORTED)
            await platform.localCleanupRemoveProtection(id)
        },
        readSuggestions: () => readSuggestions(),
        async recordUntick(input) {
            if (!platform?.localCleanupRecordUntick) throw new Error(LOCAL_CLEANUP_UNSUPPORTED)
            return platform.localCleanupRecordUntick(input)
        },
        async dismissSuggestion(id) {
            if (!platform?.localCleanupDismissSuggestion) throw new Error(LOCAL_CLEANUP_UNSUPPORTED)
            await platform.localCleanupDismissSuggestion(id)
        },
        startDryRun,
        async approve({ dryRunId }: CleanupApprovalInput, risks?: readonly LocalCleanupRisk[]) {
            if (!platform?.localCleanupExecute) throw new Error(LOCAL_CLEANUP_UNSUPPORTED)
            const dryRun = await jobById(dryRunId)
            return jobOf(
                await platform.localCleanupExecute(
                    dryRunId,
                    refsOf(approvableItems(dryRun)),
                    risks ? [...risks] : undefined,
                ),
            )
        },
        async retry(jobId: string) {
            const job = await jobById(jobId)
            const items = retryableCleanupItems(job.items)
            if (items.length === 0) throw new Error('Nothing in this job can be retried.')
            return startDryRun({ items: refsOf(items) })
        },
    }
}
