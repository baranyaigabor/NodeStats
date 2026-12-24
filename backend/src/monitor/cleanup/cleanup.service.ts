import { randomUUID } from 'node:crypto'
import { ConflictException, Injectable, NotFoundException, Optional } from '@nestjs/common'
import {
    CLEANUP_APPROVAL_WINDOW_MS,
    CLEANUP_BUNDLES_FEATURE,
    CLEANUP_MAX_PROTECTIONS_PER_NODE,
    CLEANUP_UNTICK_SUGGESTION_THRESHOLD,
    retryableCleanupItems,
    sortCleanupItemsByDependency,
    type CleanupApprovalInput,
    type CleanupArgs,
    type CleanupChoiceInput,
    type CleanupChoiceRecordResult,
    type CleanupDryRunInput,
    type CleanupInventoryChange,
    type CleanupInventoryView,
    type CleanupJob,
    type CleanupJobList,
    type CleanupPinSuggestionList,
    type CleanupProtectedItem,
    type CleanupProtection,
    type CleanupProtectionInput,
    type CleanupProtectionList,
    type CleanupRetryInput,
} from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import { capabilityRefusal, missingRefusal } from '../control/capability-errors.js'
import { CommandService } from '../control/command-service.js'
import { ConnectionRegistry } from '../control/connection-registry.js'
import { buildNodeControlState, nodeCapabilityStatus, type NodeControlRow } from '../control/node-control-state.js'
import { NodeControlStore } from '../control/node-control-store.js'
import type { Queryable } from '../domain-transaction.js'
import { filterActiveSuggestions, toRegretEntries } from './cleanup-history.js'
import {
    inventoryIsStale,
    inventoryView,
    protectedSelectionItems,
    selectionChanges,
    type StoredInventory,
} from './cleanup-inventory.js'
import type { CleanupItemRecord, CleanupJobRecord } from './cleanup-lifecycle.js'
import { CleanupStore, type StoredJob } from './cleanup-store.js'
import { toCleanupJob } from './cleanup-view.js'

const NO_INVENTORY = 'The agent has not reported a cleanup inventory yet'
const STALE_INVENTORY = 'The cleanup inventory is stale, wait for the next report of the agent'
const DOCKER_ID_PREFIX = 'docker/'
const ENGINE_CONTROL_CONTEXT = 'Removing Docker objects also needs container engine control'

type Created = { stored: StoredJob; created: boolean }

function jobNotFound(): NotFoundException {
    return new NotFoundException('Cleanup job not found')
}

function conflict(code: string, message: string): ConflictException {
    return new ConflictException({ message, code })
}

function nodeBusy(): ConflictException {
    return conflict('CLEANUP_IN_PROGRESS', 'A cleanup job is already queued or running on this node')
}

function inventoryChanged(changes: CleanupInventoryChange[]): ConflictException {
    return new ConflictException({
        message: 'The inventory changed since the objects were selected',
        code: 'INVENTORY_CHANGED',
        changes,
    })
}

function itemsProtected(items: CleanupProtectedItem[]): ConflictException {
    return new ConflictException({
        message: 'One or more selected objects are protected and cannot be removed',
        code: 'PROTECTED',
        protectedIds: items.map((item) => item.id),
        items,
    })
}

function commandArgs(job: CleanupJobRecord, items: readonly CleanupItemRecord[]): CleanupArgs {
    return {
        dryRun: job.mode === 'dryRun',
        items: items.map(({ id, kind, name, instance }) => ({ id, kind, name, instance })),
    }
}

/**
 * The cleanup wizard of an account. The inventory comes from the agent, the user selects objects one by one,
 * a dry run shows what would be removed, and only an explicit approval of a fresh dry run creates the one
 * job that removes it. The server never builds a path or a command line from the selection: it hands the agent
 * opaque item ids and the instance the user saw, and the agent validates every item again right before it acts.
 */
@Injectable()
export class CleanupService {
    constructor(
        private readonly store: CleanupStore,
        private readonly nodes: NodeControlStore,
        private readonly commands: CommandService,
        @Optional() private readonly registry?: ConnectionRegistry,
    ) {}

    private bundlesSupported(nodeId: string): boolean {
        const connection = this.registry?.get(nodeId)
        return Boolean(connection?.ready && connection.features.has(CLEANUP_BUNDLES_FEATURE))
    }

    /** The inventory of a node as the wizard shows it. */
    async inventory(userId: string, nodeId: string): Promise<CleanupInventoryView> {
        await this.requireNode(this.store.reader, userId, nodeId)
        const [inventory, protections, observations, regrets] = await Promise.all([
            this.store.inventory(this.store.reader, nodeId),
            this.store.protections(this.store.reader, userId, nodeId),
            this.store.observations(this.store.reader, nodeId),
            this.store.regrets(this.store.reader, nodeId),
        ])
        return inventoryView(
            inventory,
            new Date(),
            protections,
            {
                lastSeenRunning: observations.lastSeenRunning,
                historySince: observations.historySince,
                regrets: toRegretEntries(regrets),
            },
            { bundlesSupported: this.bundlesSupported(nodeId) },
        )
    }

    /** Active pin suggestions surfaced after objects/patterns were unticked 3 times after "Select recommended". */
    async suggestions(userId: string, nodeId: string): Promise<CleanupPinSuggestionList> {
        await this.requireNode(this.store.reader, userId, nodeId)
        const [choices, protections, inventory] = await Promise.all([
            this.store.choices(this.store.reader, userId, nodeId),
            this.store.protections(this.store.reader, userId, nodeId),
            this.store.inventory(this.store.reader, nodeId),
        ])
        return { suggestions: filterActiveSuggestions(choices, protections, inventory?.resources ?? []) }
    }

    /** Records that the user unticked an object/pattern after using "Select recommended". */
    async recordUntick(userId: string, nodeId: string, input: CleanupChoiceInput): Promise<CleanupChoiceRecordResult> {
        await this.requireNode(this.store.reader, userId, nodeId)
        const stored = await this.store.recordUntick(this.store.reader, userId, nodeId, input, new Date())
        return {
            id: stored.id,
            kind: stored.kind,
            value: stored.value,
            untickCount: stored.untickCount,
            dismissed: stored.dismissed,
            suggested: !stored.dismissed && stored.untickCount >= CLEANUP_UNTICK_SUGGESTION_THRESHOLD,
        }
    }

    /** Dismisses one pin suggestion belonging to the account and node. */
    async dismissSuggestion(userId: string, nodeId: string, suggestionId: string): Promise<void> {
        await this.requireNode(this.store.reader, userId, nodeId)
        const dismissed = await this.store.dismissSuggestion(this.store.reader, userId, nodeId, suggestionId)
        if (!dismissed) throw new NotFoundException('Cleanup suggestion not found')
    }

    /** Explicit pins and pattern protections configured for a node. */
    async protections(userId: string, nodeId: string): Promise<CleanupProtectionList> {
        await this.requireNode(this.store.reader, userId, nodeId)
        return { protections: await this.store.protections(this.store.reader, userId, nodeId) }
    }

    /** Adds a pin or pattern protection for a node. Repeating the same rule returns the existing protection. */
    async addProtection(userId: string, nodeId: string, input: CleanupProtectionInput): Promise<CleanupProtection> {
        return this.store.transaction(async (client) => {
            await this.guardedStart(client, userId, nodeId)
            const existing = await this.store.findProtectionByRule(client, userId, nodeId, input.kind, input.value)
            if (existing) return this.store.addProtection(client, userId, nodeId, input)
            const count = await this.store.countProtections(client, userId, nodeId)
            if (count >= CLEANUP_MAX_PROTECTIONS_PER_NODE) {
                throw conflict(
                    'PROTECTION_LIMIT_REACHED',
                    `A node can have at most ${CLEANUP_MAX_PROTECTIONS_PER_NODE} cleanup protections`,
                )
            }
            return this.store.addProtection(client, userId, nodeId, input)
        })
    }

    /** Deletes one protection rule belonging to the account and node. */
    async deleteProtection(userId: string, nodeId: string, protectionId: string): Promise<void> {
        await this.requireNode(this.store.reader, userId, nodeId)
        const deleted = await this.store.deleteProtection(this.store.reader, userId, nodeId, protectionId)
        if (!deleted) throw new NotFoundException('Cleanup protection not found')
    }

    /** The newest jobs of a node with the result of every item. */
    async jobs(userId: string, nodeId: string): Promise<CleanupJobList> {
        await this.requireNode(this.store.reader, userId, nodeId)
        const records = await this.store.list(this.store.reader, userId, nodeId)
        return { jobs: await this.views(nodeId, records) }
    }

    /** One job of the account. */
    async job(userId: string, nodeId: string, jobId: string): Promise<CleanupJob> {
        const stored = await this.store.load(this.store.reader, nodeId, jobId)
        if (!stored || stored.job.userId !== userId) throw jobNotFound()
        return this.view(stored)
    }

    /**
     * Starts the dry run of the selected objects. Nothing is removed. Every object must still be in the
     * inventory as the same runtime object and must be selectable. Repeating a job id returns the stored job.
     */
    async dryRun(userId: string, nodeId: string, input: CleanupDryRunInput): Promise<CleanupJob> {
        const jobId = input.jobId ?? randomUUID()
        const { stored, created } = await this.store.transaction<Created>(async (client) => {
            const node = await this.guardedStart(client, userId, nodeId)
            const prior = await this.store.load(client, nodeId, jobId)
            if (prior) return { stored: prior, created: false }
            const inventory = await this.usableInventory(client, nodeId)
            const protections = await this.store.protections(client, userId, nodeId)
            const bundlesSupported = this.bundlesSupported(nodeId)
            this.requireUnprotected(input.items, inventory, protections)
            this.requireUnchanged(input.items, inventory, protections, bundlesSupported)
            this.requireEngineControl(node, input.items)
            await this.requireIdle(client, nodeId)
            const byId = new Map(inventory.resources.map((resource) => [resource.id, resource]))
            const ordered = sortCleanupItemsByDependency(input.items.map(({ id }) => byId.get(id)!))
            const items = ordered.map((resource, index) =>
                this.fresh(resource, index, resource.estimatedBytes ?? null, 0, resource.facts?.composeProject),
            )
            return {
                stored: await this.insert(client, jobId, userId, nodeId, 'dryRun', inventory.revision, items),
                created: true,
            }
        })
        return this.dispatched(userId, stored, created)
    }

    /**
     * Approves a successful, fresh dry run and creates the one job that removes what it would remove. The
     * inventory is read again and a selection that moved since is refused with the list of changes, so the
     * user approves exactly what they saw. Repeating the approval returns the job it created.
     */
    async approve(userId: string, nodeId: string, input: CleanupApprovalInput): Promise<CleanupJob> {
        const jobId = input.jobId ?? randomUUID()
        const { stored, created } = await this.store.transaction<Created>(async (client) => {
            const node = await this.guardedStart(client, userId, nodeId)
            const prior = await this.store.load(client, nodeId, jobId)
            if (prior) return { stored: prior, created: false }
            const approved = await this.store.approvalOf(client, nodeId, input.dryRunId)
            if (approved) return { stored: (await this.store.load(client, nodeId, approved.id))!, created: false }
            const dryRun = await this.approvableDryRun(client, nodeId, input.dryRunId)
            const selected = dryRun.items.filter((item) => item.status === 'wouldRemove')
            if (selected.length === 0) throw conflict('NOTHING_TO_REMOVE', 'The dry run found nothing to remove')
            const inventory = await this.usableInventory(client, nodeId)
            const protections = await this.store.protections(client, userId, nodeId)
            const bundlesSupported = this.bundlesSupported(nodeId)
            this.requireUnprotected(selected, inventory, protections)
            this.requireUnchanged(selected, inventory, protections, bundlesSupported)
            this.requireEngineControl(node, selected)
            await this.requireIdle(client, nodeId)
            const byId = new Map(inventory.resources.map((resource) => [resource.id, resource]))
            const ordered = sortCleanupItemsByDependency(selected)
            const items = ordered.map((item, index) =>
                this.fresh(
                    item,
                    index,
                    item.estimatedBytes,
                    0,
                    item.composeProject ?? byId.get(item.id)?.facts?.composeProject,
                ),
            )
            const job = await this.insert(client, jobId, userId, nodeId, 'execute', inventory.revision, items, {
                dryRunId: input.dryRunId,
            })
            return { stored: job, created: true }
        })
        return this.dispatched(userId, stored, created)
    }

    /**
     * Retries the failed items of a partial or failed job that are worth another attempt. Only those items
     * go into the retry job, the results are carried back to the original job when the retry settles.
     */
    async retry(userId: string, nodeId: string, sourceId: string, input: CleanupRetryInput): Promise<CleanupJob> {
        const jobId = input.jobId ?? randomUUID()
        const { stored, created } = await this.store.transaction<Created>(async (client) => {
            const node = await this.guardedStart(client, userId, nodeId)
            const prior = await this.store.load(client, nodeId, jobId)
            if (prior) return { stored: prior, created: false }
            const source = await this.store.load(client, nodeId, sourceId, true)
            if (!source || source.job.userId !== userId) throw jobNotFound()
            const failed = source.job.status === 'partial' || source.job.status === 'failed'
            if (source.job.mode !== 'execute' || !failed) {
                throw conflict('NOT_RETRYABLE', 'Only a partial or failed cleanup can be retried')
            }
            const retryable = retryableCleanupItems(source.items)
            if (retryable.length === 0) throw conflict('NOTHING_TO_RETRY', 'No item is left that is worth a retry')
            const [inventory, protections] = await Promise.all([
                this.store.inventory(client, nodeId),
                this.store.protections(client, userId, nodeId),
            ])
            this.requireUnprotected(retryable, inventory, protections)
            this.requireEngineControl(node, retryable)
            await this.requireIdle(client, nodeId)
            const items = retryable.map((item, index) =>
                this.fresh(item, index, item.estimatedBytes, item.attempts, item.composeProject),
            )
            const job = await this.insert(
                client,
                jobId,
                userId,
                nodeId,
                'execute',
                source.job.inventoryRevision,
                items,
                {
                    retryOf: sourceId,
                },
            )
            return { stored: job, created: true }
        })
        return this.dispatched(userId, stored, created)
    }

    private async guardedStart(client: PoolClient, userId: string, nodeId: string): Promise<NodeControlRow> {
        await this.store.lockNode(client, nodeId)
        return this.requireNode(client, userId, nodeId)
    }

    private async requireNode(db: Queryable, userId: string, nodeId: string): Promise<NodeControlRow> {
        const row = await this.nodes.loadForUser(db, userId, nodeId)
        if (!row) throw missingRefusal('Node not found')
        return row
    }

    /**
     * The agent also authorizes the control of the container engine before it touches a Docker object, so a job
     * with Docker objects is refused here, with the reason of the capability, while that control is off.
     */
    private requireEngineControl(row: NodeControlRow, items: readonly Pick<CleanupItemRecord, 'id'>[]): void {
        if (!items.some(({ id }) => id.startsWith(DOCKER_ID_PREFIX))) return
        const now = Date.now()
        const status = nodeCapabilityStatus(buildNodeControlState(row, now), now)
        if (!status.effective.dockerControl) {
            throw capabilityRefusal(status.reasons.dockerControl ?? 'unknown', 'dockerControl', ENGINE_CONTROL_CONTEXT)
        }
    }

    private async usableInventory(db: Queryable, nodeId: string): Promise<StoredInventory> {
        const inventory = await this.store.inventory(db, nodeId)
        if (!inventory) throw conflict('INVENTORY_UNKNOWN', NO_INVENTORY)
        if (inventoryIsStale(inventory, new Date())) throw conflict('INVENTORY_STALE', STALE_INVENTORY)
        return inventory
    }

    private requireUnprotected(
        items: readonly { id: string }[],
        inventory: StoredInventory | undefined,
        protections: readonly CleanupProtection[],
    ): void {
        const protectedItems = protectedSelectionItems(items, inventory, protections)
        if (protectedItems.length > 0) throw itemsProtected(protectedItems)
    }

    private requireUnchanged(
        items: readonly { id: string; instance: string }[],
        inventory: StoredInventory,
        protections: readonly CleanupProtection[],
        bundlesSupported = false,
    ): void {
        const changes = selectionChanges(items, inventory, protections, { bundlesSupported })
        if (changes.length > 0) throw inventoryChanged(changes)
    }

    private async requireIdle(db: Queryable, nodeId: string): Promise<void> {
        if (await this.store.hasActiveJob(db, nodeId)) throw nodeBusy()
    }

    private async approvableDryRun(db: Queryable, nodeId: string, dryRunId: string): Promise<StoredJob> {
        const dryRun = await this.store.load(db, nodeId, dryRunId, true)
        if (!dryRun || dryRun.job.mode !== 'dryRun') throw jobNotFound()
        if (dryRun.job.status !== 'succeeded' || !dryRun.job.finishedAt) {
            throw conflict('DRY_RUN_NOT_READY', 'The dry run has not finished successfully')
        }
        if (Date.now() - dryRun.job.finishedAt.getTime() > CLEANUP_APPROVAL_WINDOW_MS) {
            throw conflict('DRY_RUN_EXPIRED', 'The dry run is too old to approve, run it again')
        }
        return dryRun
    }

    private fresh(
        source: Pick<CleanupItemRecord, 'id' | 'kind' | 'name' | 'instance'>,
        position: number,
        estimatedBytes: number | null,
        attempts = 0,
        composeProject?: string | null,
    ): CleanupItemRecord {
        return {
            id: source.id,
            kind: source.kind,
            name: source.name,
            instance: source.instance,
            position,
            status: 'pending',
            attempts,
            retryable: false,
            estimatedBytes,
            reclaimedBytes: null,
            reclaimedExact: false,
            composeProject: composeProject ?? null,
            message: null,
        }
    }

    private async insert(
        client: PoolClient,
        jobId: string,
        userId: string,
        nodeId: string,
        mode: CleanupJobRecord['mode'],
        inventoryRevision: string,
        items: CleanupItemRecord[],
        links: Partial<Pick<CleanupJobRecord, 'retryOf' | 'dryRunId'>> = {},
    ): Promise<StoredJob> {
        const job: CleanupJobRecord = {
            id: jobId,
            userId,
            nodeId,
            mode,
            status: 'queued',
            retryOf: links.retryOf ?? null,
            dryRunId: links.dryRunId ?? null,
            inventoryRevision,
            failure: null,
            createdAt: new Date(),
            startedAt: null,
            finishedAt: null,
        }
        await this.store.insertJob(client, job, items)
        return { job, items }
    }

    private async dispatched(userId: string, stored: StoredJob, created: boolean): Promise<CleanupJob> {
        const { job, items } = stored
        if (created) {
            try {
                await this.commands.dispatch(
                    userId,
                    job.nodeId,
                    { kind: 'cleanup', args: commandArgs(job, items) },
                    job.id,
                )
            } catch (error) {
                await this.store.removeQueued(this.store.reader, job.nodeId, job.id)
                throw error
            }
        }
        return this.view(stored)
    }

    private async view(stored: StoredJob): Promise<CleanupJob> {
        const [view] = await this.views(stored.job.nodeId, [stored.job], new Map([[stored.job.id, stored.items]]))
        return view!
    }

    private async views(
        nodeId: string,
        records: readonly CleanupJobRecord[],
        known?: Map<string, CleanupItemRecord[]>,
    ): Promise<CleanupJob[]> {
        const ids = records.map(({ id }) => id)
        const [items, links, busy] = await Promise.all([
            known ?? this.store.itemsOf(this.store.reader, nodeId, ids),
            this.store.linksOf(this.store.reader, nodeId, ids),
            this.store.hasActiveJob(this.store.reader, nodeId),
        ])
        const now = new Date()
        return records.map((job) =>
            toCleanupJob(job, items.get(job.id) ?? [], {
                retryJobIds: links.retries.get(job.id) ?? [],
                approvedJobId: links.approvals.get(job.id) ?? null,
                nodeBusy: busy,
                now,
            }),
        )
    }
}
