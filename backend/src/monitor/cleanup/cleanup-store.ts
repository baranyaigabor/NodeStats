import { Injectable } from '@nestjs/common'
import {
    CLEANUP_HISTORY_MAX_CHOICES_PER_NODE,
    CLEANUP_HISTORY_MAX_OBSERVATIONS_PER_NODE,
    CLEANUP_HISTORY_MAX_REGRETS_PER_NODE,
    CLEANUP_JOBS_PER_NODE,
    CLEANUP_MAX_PROTECTIONS_PER_NODE,
    CleanupInventoryResourceSchema,
    CleanupKindTotalsSchema,
    CleanupProjectFactsSchema,
    CleanupRepositoryFactsSchema,
    WorkloadInventorySectionSchema,
    type CleanupAccess,
    type CleanupChoiceInput,
    type CleanupItemStatus,
    type CleanupJobMode,
    type CleanupJobStatus,
    type CleanupProtection,
    type CleanupProtectionInput,
    type CleanupProtectionKind,
    type CleanupRegretKind,
    type CleanupResourceKind,
    type ControlJobState,
    type WorkloadInventorySection,
} from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import { z } from 'zod'
import { DatabaseService } from '../../database/database.service.js'
import { inTransaction, type Queryable } from '../domain-transaction.js'
import type {
    CleanupObservationRecord,
    DetectedCleanupRegret,
    RecentCleanupRemoval,
    StoredCleanupChoice,
} from './cleanup-history.js'
import type { StoredInventory } from './cleanup-inventory.js'
import type { CleanupCommand, CleanupItemRecord, CleanupJobPatch, CleanupJobRecord } from './cleanup-lifecycle.js'

const JOB_COLUMNS = `j.id, j.user_id, j.node_id, j.mode, j.status, j.retry_of, j.dry_run_id, j.inventory_revision,
    j.failure_code, j.failure_message, j.created_at, j.started_at, j.finished_at`

const ITEM_COLUMNS = `i.item_id, i.job_id, i.position, i.kind, i.name, i.instance, i.status, i.attempts, i.retryable,
    i.estimated_bytes, i.reclaimed_bytes, i.reclaimed_exact, i.compose_project, i.message`

const ACTIVE_SQL = `j.status IN ('queued','running')`

type JobRow = {
    id: string
    user_id: string
    node_id: string
    mode: CleanupJobMode
    status: CleanupJobStatus
    retry_of: string | null
    dry_run_id: string | null
    inventory_revision: string
    failure_code: string | null
    failure_message: string | null
    created_at: Date
    started_at: Date | null
    finished_at: Date | null
}

type ItemRow = {
    item_id: string
    job_id: string
    position: number
    kind: CleanupResourceKind
    name: string
    instance: string
    status: CleanupItemStatus
    attempts: number
    retryable: boolean
    estimated_bytes: number | null
    reclaimed_bytes: number | null
    reclaimed_exact: boolean
    compose_project: string | null
    message: string | null
}

type InventoryRow = {
    revision: string
    collected_at: Date | null
    received_at: Date
    complete: boolean
    engines: StoredInventory['engines']
    system_log: CleanupAccess
    summary: unknown
    resources: unknown
    projects: unknown
    repositories: unknown
}

type ProtectionRow = {
    id: string
    kind: CleanupProtectionKind
    value: string
    label: string | null
    created_at: Date
}

function toProtection(row: ProtectionRow): CleanupProtection {
    return {
        id: row.id,
        kind: row.kind,
        value: row.value,
        label: row.label,
        createdAt: row.created_at.toISOString(),
    }
}

type CommandColumns = {
    command_state: ControlJobState | null
    command_failure_code: string | null
    command_result: { error?: { code?: string; message?: string } } | null
    command_started_at: Date | null
    command_acked_at: Date | null
}

/** A job that was selected for approval or retry together with its items. */
export type StoredJob = { job: CleanupJobRecord; items: CleanupItemRecord[] }

/** An active job together with the state of the command that carries it. */
export type ActiveJob = { job: CleanupJobRecord; command: CleanupCommand | null }

/** The links between jobs that the account sees: which retries and which approval a job has. */
export type JobLinks = { retries: Map<string, string[]>; approvals: Map<string, string> }

const COMMAND_JOIN = `LEFT JOIN monitor_command c
    ON c.node_id = j.node_id AND c.request_key = j.id::text AND c.kind = 'cleanup'`

const COMMAND_COLUMNS = `c.state AS command_state, c.failure_code AS command_failure_code, c.result AS command_result,
    c.started_at AS command_started_at, c.acked_at AS command_acked_at`

function toJob(row: JobRow): CleanupJobRecord {
    return {
        id: row.id,
        userId: row.user_id,
        nodeId: row.node_id,
        mode: row.mode,
        status: row.status,
        retryOf: row.retry_of,
        dryRunId: row.dry_run_id,
        inventoryRevision: row.inventory_revision,
        failure: row.failure_code ? { code: row.failure_code, message: row.failure_message ?? '' } : null,
        createdAt: row.created_at,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
    }
}

function toItem(row: ItemRow): CleanupItemRecord {
    return {
        id: row.item_id,
        kind: row.kind,
        name: row.name,
        instance: row.instance,
        position: row.position,
        status: row.status,
        attempts: row.attempts,
        retryable: row.retryable,
        estimatedBytes: row.estimated_bytes === null ? null : Math.round(row.estimated_bytes),
        reclaimedBytes: row.reclaimed_bytes === null ? null : Math.round(row.reclaimed_bytes),
        reclaimedExact: row.reclaimed_exact,
        composeProject: row.compose_project,
        message: row.message,
    }
}

function toCommand(row: CommandColumns): CleanupCommand | null {
    if (!row.command_state) return null
    return {
        state: row.command_state,
        failureCode: row.command_failure_code,
        errorCode: row.command_result?.error?.code ?? null,
        errorMessage: row.command_result?.error?.message ?? null,
        startedAt: row.command_started_at,
        ackedAt: row.command_acked_at,
    }
}

function toInventory(row: InventoryRow): StoredInventory {
    const resources = z.array(CleanupInventoryResourceSchema).safeParse(row.resources)
    const summary = z.array(CleanupKindTotalsSchema).safeParse(row.summary)
    // Version 1 inventories have no projects and repositories: they read back as absent, never as an empty list.
    const projects = z.array(CleanupProjectFactsSchema).safeParse(row.projects)
    const repositories = z.array(CleanupRepositoryFactsSchema).safeParse(row.repositories)
    return {
        revision: row.revision,
        collectedAt: row.collected_at,
        receivedAt: row.received_at,
        complete: row.complete,
        engines: row.engines,
        systemLog: row.system_log,
        summary: summary.success ? summary.data : [],
        resources: resources.success ? resources.data : [],
        projects: projects.success ? projects.data : undefined,
        repositories: repositories.success ? repositories.data : undefined,
    }
}

function jobAssignments(patch: CleanupJobPatch): { assignments: string[]; values: unknown[] } {
    const assignments: string[] = []
    const values: unknown[] = []
    const bind = (value: unknown): string => {
        values.push(value)
        return `$${values.length + 2}`
    }
    if (patch.status !== undefined) assignments.push(`status = ${bind(patch.status)}`)
    if (patch.startedAt !== undefined) assignments.push(`started_at = ${bind(patch.startedAt)}`)
    if (patch.finishedAt !== undefined) assignments.push(`finished_at = ${bind(patch.finishedAt)}`)
    if (patch.failure !== undefined) {
        assignments.push(
            `failure_code = ${bind(patch.failure?.code ?? null)}`,
            `failure_message = ${bind(patch.failure?.message ?? null)}`,
        )
    }
    return { assignments, values }
}

/** Persistence of the cleanup inventory and of the jobs with their items. Every state change is guarded by a row lock. */
@Injectable()
export class CleanupStore {
    constructor(private readonly database: DatabaseService) {}

    /** Plain reads outside any transaction. */
    get reader(): Queryable {
        return this.database.pool
    }

    /** Runs the work in one transaction on a dedicated connection. */
    transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
        return inTransaction(this.database.pool, work)
    }

    /** Serializes the creation of jobs of one node, so only one job is active and an approval creates one job. */
    async lockNode(client: PoolClient, nodeId: string): Promise<void> {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`cleanup:${nodeId}`])
    }

    /** The stored inventory of a node, if it ever reported one. */
    async inventory(db: Queryable, nodeId: string): Promise<StoredInventory | undefined> {
        const { rows } = await db.query<InventoryRow>(
            `SELECT revision, collected_at, received_at, complete, engines, system_log, summary, resources,
                 projects, repositories
             FROM monitor_cleanup_inventory WHERE node_id = $1`,
            [nodeId],
        )
        return rows[0] && toInventory(rows[0])
    }

    /** Replaces the inventory of a node unless a newer one is stored already. */
    async saveInventory(client: PoolClient, nodeId: string, inventory: StoredInventory): Promise<void> {
        await client.query(
            `INSERT INTO monitor_cleanup_inventory AS i
                 (node_id, revision, collected_at, received_at, complete, engines, system_log, summary, resources,
                  projects, repositories)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb)
             ON CONFLICT (node_id) DO UPDATE SET
                 revision = EXCLUDED.revision, collected_at = EXCLUDED.collected_at,
                 received_at = EXCLUDED.received_at, complete = EXCLUDED.complete, engines = EXCLUDED.engines,
                 system_log = EXCLUDED.system_log, summary = EXCLUDED.summary, resources = EXCLUDED.resources,
                 projects = EXCLUDED.projects, repositories = EXCLUDED.repositories
             WHERE i.collected_at IS NULL OR EXCLUDED.collected_at IS NULL OR EXCLUDED.collected_at >= i.collected_at`,
            [
                nodeId,
                inventory.revision,
                inventory.collectedAt,
                inventory.receivedAt,
                inventory.complete,
                JSON.stringify(inventory.engines),
                inventory.systemLog,
                JSON.stringify(inventory.summary),
                JSON.stringify(inventory.resources),
                inventory.projects === undefined ? null : JSON.stringify(inventory.projects),
                inventory.repositories === undefined ? null : JSON.stringify(inventory.repositories),
            ],
        )
    }

    /** Stores a queued job with its pending items. */
    async insertJob(
        client: PoolClient,
        job: Pick<
            CleanupJobRecord,
            'id' | 'userId' | 'nodeId' | 'mode' | 'retryOf' | 'dryRunId' | 'inventoryRevision' | 'createdAt'
        >,
        items: readonly CleanupItemRecord[],
    ): Promise<void> {
        await client.query(
            `INSERT INTO monitor_cleanup_job
                 (id, user_id, node_id, mode, status, retry_of, dry_run_id, inventory_revision, created_at, updated_at)
             VALUES ($1, $2, $3, $4, 'queued', $5, $6, $7, $8, $8)`,
            [job.id, job.userId, job.nodeId, job.mode, job.retryOf, job.dryRunId, job.inventoryRevision, job.createdAt],
        )
        for (const item of items) {
            await client.query(
                `INSERT INTO monitor_cleanup_item
                     (node_id, job_id, item_id, position, kind, name, instance, status, attempts, retryable,
                      estimated_bytes, compose_project, updated_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, false, $9, $10, $11)`,
                [
                    job.nodeId,
                    job.id,
                    item.id,
                    item.position,
                    item.kind,
                    item.name,
                    item.instance,
                    item.attempts,
                    item.estimatedBytes,
                    item.composeProject ?? null,
                    job.createdAt,
                ],
            )
        }
    }

    /** One job of a node, optionally locked for the surrounding transaction. */
    async findJob(db: Queryable, nodeId: string, id: string, lock = false): Promise<CleanupJobRecord | undefined> {
        const { rows } = await db.query<JobRow>(
            `SELECT ${JOB_COLUMNS} FROM monitor_cleanup_job j WHERE j.node_id = $1 AND j.id = $2 ${lock ? 'FOR UPDATE' : ''}`,
            [nodeId, id],
        )
        return rows[0] && toJob(rows[0])
    }

    /** The job that approved a dry run, if there is one. */
    async approvalOf(db: Queryable, nodeId: string, dryRunId: string): Promise<CleanupJobRecord | undefined> {
        const { rows } = await db.query<JobRow>(
            `SELECT ${JOB_COLUMNS} FROM monitor_cleanup_job j WHERE j.node_id = $1 AND j.dry_run_id = $2`,
            [nodeId, dryRunId],
        )
        return rows[0] && toJob(rows[0])
    }

    /** The items of the given jobs of a node in the order they were selected. */
    async itemsOf(db: Queryable, nodeId: string, jobIds: readonly string[]): Promise<Map<string, CleanupItemRecord[]>> {
        const grouped = new Map<string, CleanupItemRecord[]>(jobIds.map((id) => [id, []]))
        if (jobIds.length === 0) return grouped
        const { rows } = await db.query<ItemRow>(
            `SELECT ${ITEM_COLUMNS} FROM monitor_cleanup_item i
             WHERE i.node_id = $1 AND i.job_id = ANY($2::uuid[]) ORDER BY i.job_id, i.position`,
            [nodeId, jobIds],
        )
        for (const row of rows) grouped.get(row.job_id)?.push(toItem(row))
        return grouped
    }

    /** One job with its items. */
    async load(db: Queryable, nodeId: string, id: string, lock = false): Promise<StoredJob | undefined> {
        const job = await this.findJob(db, nodeId, id, lock)
        if (!job) return undefined
        const items = await this.itemsOf(db, nodeId, [id])
        return { job, items: items.get(id) ?? [] }
    }

    /** The newest jobs of a node of the account. */
    async list(db: Queryable, userId: string, nodeId: string): Promise<CleanupJobRecord[]> {
        const { rows } = await db.query<JobRow>(
            `SELECT ${JOB_COLUMNS} FROM monitor_cleanup_job j
             WHERE j.user_id = $1 AND j.node_id = $2 ORDER BY j.created_at DESC, j.id LIMIT $3`,
            [userId, nodeId, CLEANUP_JOBS_PER_NODE],
        )
        return rows.map(toJob)
    }

    /** Which retries and which approval the given jobs have. */
    async linksOf(db: Queryable, nodeId: string, jobIds: readonly string[]): Promise<JobLinks> {
        const links: JobLinks = { retries: new Map(), approvals: new Map() }
        if (jobIds.length === 0) return links
        const { rows } = await db.query<{ id: string; retry_of: string | null; dry_run_id: string | null }>(
            `SELECT j.id, j.retry_of, j.dry_run_id FROM monitor_cleanup_job j
             WHERE j.node_id = $1 AND (j.retry_of = ANY($2::uuid[]) OR j.dry_run_id = ANY($2::uuid[]))
             ORDER BY j.created_at`,
            [nodeId, jobIds],
        )
        for (const row of rows) {
            if (row.retry_of) links.retries.set(row.retry_of, [...(links.retries.get(row.retry_of) ?? []), row.id])
            if (row.dry_run_id) links.approvals.set(row.dry_run_id, row.id)
        }
        return links
    }

    /** True while the node has a queued or running job. */
    async hasActiveJob(db: Queryable, nodeId: string): Promise<boolean> {
        const { rowCount } = await db.query(
            `SELECT 1 FROM monitor_cleanup_job j WHERE j.node_id = $1 AND ${ACTIVE_SQL} LIMIT 1`,
            [nodeId],
        )
        return Boolean(rowCount)
    }

    /** Changes columns of one job. The caller holds the row lock. */
    async updateJob(db: Queryable, nodeId: string, id: string, patch: CleanupJobPatch): Promise<void> {
        const { assignments, values } = jobAssignments(patch)
        if (assignments.length === 0) return
        await db.query(
            `UPDATE monitor_cleanup_job SET ${assignments.join(', ')}, updated_at = now() WHERE node_id = $1 AND id = $2`,
            [nodeId, id, ...values],
        )
    }

    /** Writes the result columns of the given items of one job. */
    async updateItems(
        db: Queryable,
        nodeId: string,
        jobId: string,
        items: readonly CleanupItemRecord[],
    ): Promise<void> {
        for (const item of items) {
            await db.query(
                `UPDATE monitor_cleanup_item
                 SET status = $4, attempts = $5, retryable = $6, estimated_bytes = $7, reclaimed_bytes = $8,
                     reclaimed_exact = $9, message = $10, updated_at = now()
                 WHERE node_id = $1 AND job_id = $2 AND item_id = $3`,
                [
                    nodeId,
                    jobId,
                    item.id,
                    item.status,
                    item.attempts,
                    item.retryable,
                    item.estimatedBytes,
                    item.reclaimedBytes,
                    item.reclaimedExact,
                    item.message,
                ],
            )
        }
    }

    /** Removes a job that never reached the agent. Its items go with it. */
    async removeQueued(db: Queryable, nodeId: string, id: string): Promise<void> {
        await db.query(`DELETE FROM monitor_cleanup_job WHERE node_id = $1 AND id = $2 AND status = 'queued'`, [
            nodeId,
            id,
        ])
    }

    /** Keeps the newest finished jobs of a node and deletes the older ones. */
    async trim(db: Queryable, nodeId: string): Promise<void> {
        await db.query(
            `DELETE FROM monitor_cleanup_job
             WHERE node_id = $1 AND status NOT IN ('queued','running') AND (node_id, id) NOT IN (
                 SELECT node_id, id FROM monitor_cleanup_job WHERE node_id = $1
                 ORDER BY created_at DESC LIMIT $2)`,
            [nodeId, CLEANUP_JOBS_PER_NODE],
        )
    }

    /** Queued and running jobs with the state of their commands, oldest first. */
    async active(db: Queryable, limit: number): Promise<ActiveJob[]> {
        const { rows } = await db.query<JobRow & CommandColumns>(
            `SELECT ${JOB_COLUMNS}, ${COMMAND_COLUMNS}
             FROM monitor_cleanup_job j ${COMMAND_JOIN}
             WHERE ${ACTIVE_SQL} ORDER BY j.created_at LIMIT $1`,
            [limit],
        )
        return rows.map((row) => ({ job: toJob(row), command: toCommand(row) }))
    }

    /** The state of the command that carries one job. */
    async commandOf(db: Queryable, nodeId: string, jobId: string): Promise<CleanupCommand | null> {
        const { rows } = await db.query<CommandColumns>(
            `SELECT ${COMMAND_COLUMNS}
             FROM monitor_command c WHERE c.node_id = $1 AND c.request_key = $2 AND c.kind = 'cleanup'`,
            [nodeId, jobId],
        )
        return rows[0] ? toCommand(rows[0]) : null
    }

    /** Explicit pins and pattern protections configured for one node of the account, newest first. */
    async protections(db: Queryable, userId: string, nodeId: string): Promise<CleanupProtection[]> {
        const { rows } = await db.query<ProtectionRow>(
            `SELECT id, kind, value, label, created_at
             FROM monitor_cleanup_protection
             WHERE user_id = $1 AND node_id = $2
             ORDER BY created_at DESC, id DESC
             LIMIT $3`,
            [userId, nodeId, CLEANUP_MAX_PROTECTIONS_PER_NODE],
        )
        return rows.map(toProtection)
    }

    /** Count of explicit pins and pattern protections stored for a node. */
    async countProtections(db: Queryable, userId: string, nodeId: string): Promise<number> {
        const { rows } = await db.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM monitor_cleanup_protection WHERE user_id = $1 AND node_id = $2`,
            [userId, nodeId],
        )
        return Number(rows[0]?.count ?? 0)
    }

    /** Adds or updates a protection rule for one node. Returns the stored row. */
    async addProtection(
        db: Queryable,
        userId: string,
        nodeId: string,
        input: CleanupProtectionInput,
    ): Promise<CleanupProtection> {
        const { rows } = await db.query<ProtectionRow>(
            `INSERT INTO monitor_cleanup_protection (user_id, node_id, kind, value, label)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (node_id, kind, value) DO UPDATE SET
                 label = COALESCE(EXCLUDED.label, monitor_cleanup_protection.label)
             WHERE monitor_cleanup_protection.user_id = EXCLUDED.user_id
             RETURNING id, kind, value, label, created_at`,
            [userId, nodeId, input.kind, input.value, input.label ?? null],
        )
        return toProtection(rows[0]!)
    }

    /** Finds whether a protection rule already exists for `(userId, nodeId, kind, value)`. */
    async findProtectionByRule(
        db: Queryable,
        userId: string,
        nodeId: string,
        kind: CleanupProtectionKind,
        value: string,
    ): Promise<CleanupProtection | undefined> {
        const { rows } = await db.query<ProtectionRow>(
            `SELECT id, kind, value, label, created_at
             FROM monitor_cleanup_protection
             WHERE user_id = $1 AND node_id = $2 AND kind = $3 AND value = $4`,
            [userId, nodeId, kind, value],
        )
        return rows[0] && toProtection(rows[0])
    }

    /** Deletes one protection rule belonging to the account and node. Returns `true` when deleted. */
    async deleteProtection(db: Queryable, userId: string, nodeId: string, protectionId: string): Promise<boolean> {
        const { rowCount } = await db.query(
            `DELETE FROM monitor_cleanup_protection WHERE user_id = $1 AND node_id = $2 AND id = $3`,
            [userId, nodeId, protectionId],
        )
        return Boolean(rowCount)
    }

    /** Reads the latest current `workloadInventory` section payload of a node, if present. */
    async workloadInventory(db: Queryable, nodeId: string): Promise<WorkloadInventorySection | undefined> {
        const { rows } = await db.query<{ payload: unknown }>(
            `SELECT payload FROM monitor_node_section
             WHERE node_id = $1 AND name = 'workloadInventory' AND status = 'ok'`,
            [nodeId],
        )
        if (!rows[0]) return undefined
        const parsed = WorkloadInventorySectionSchema.safeParse(rows[0].payload)
        return parsed.success ? parsed.data : undefined
    }

    /** Upserts compact last-seen-running observations for a node and keeps the store bounded. */
    async recordObservations(
        client: PoolClient,
        nodeId: string,
        observations: readonly CleanupObservationRecord[],
    ): Promise<void> {
        if (observations.length === 0) return
        for (const observation of observations) {
            await client.query(
                `INSERT INTO monitor_cleanup_observation
                     (node_id, key, kind, display_name, first_seen_at, last_seen_at)
                 VALUES ($1, $2, $3, $4, $5, $5)
                 ON CONFLICT (node_id, key) DO UPDATE SET
                     display_name = EXCLUDED.display_name,
                     first_seen_at = LEAST(monitor_cleanup_observation.first_seen_at, EXCLUDED.first_seen_at),
                     last_seen_at = GREATEST(monitor_cleanup_observation.last_seen_at, EXCLUDED.last_seen_at)`,
                [nodeId, observation.key, observation.kind, observation.displayName, observation.observedAt],
            )
        }
        await client.query(
            `DELETE FROM monitor_cleanup_observation
             WHERE node_id = $1 AND key NOT IN (
                 SELECT key FROM monitor_cleanup_observation
                 WHERE node_id = $1
                 ORDER BY last_seen_at DESC, key ASC
                 LIMIT $2
             )`,
            [nodeId, CLEANUP_HISTORY_MAX_OBSERVATIONS_PER_NODE],
        )
    }

    /** Reads the last-seen-running map and the earliest observed timestamp kept for a node. */
    async observations(
        db: Queryable,
        nodeId: string,
    ): Promise<{ lastSeenRunning: Map<string, number>; historySince: number | null }> {
        const { rows } = await db.query<{ key: string; first_seen_at: Date; last_seen_at: Date }>(
            `SELECT key, first_seen_at, last_seen_at
             FROM monitor_cleanup_observation
             WHERE node_id = $1
             ORDER BY last_seen_at DESC
             LIMIT $2`,
            [nodeId, CLEANUP_HISTORY_MAX_OBSERVATIONS_PER_NODE],
        )
        const lastSeenRunning = new Map<string, number>()
        let historySince: number | null = null
        for (const row of rows) {
            lastSeenRunning.set(row.key, row.last_seen_at.getTime())
            const first = row.first_seen_at.getTime()
            if (historySince === null || first < historySince) historySince = first
        }
        return { lastSeenRunning, historySince }
    }

    /** Reads items removed by succeeded or partial execute cleanup jobs since `since`. */
    async recentRemovals(db: Queryable, nodeId: string, since: Date): Promise<RecentCleanupRemoval[]> {
        const { rows } = await db.query<{
            job_id: string
            item_id: string
            kind: CleanupResourceKind
            name: string
            compose_project: string | null
            finished_at: Date
        }>(
            `SELECT i.job_id, i.item_id, i.kind, i.name, i.compose_project, j.finished_at
             FROM monitor_cleanup_item i
             JOIN monitor_cleanup_job j ON j.node_id = i.node_id AND j.id = i.job_id
             WHERE j.node_id = $1
               AND j.mode = 'execute'
               AND j.status IN ('succeeded', 'partial')
               AND j.finished_at IS NOT NULL
               AND j.finished_at >= $2
               AND i.status = 'removed'
               AND i.kind IN ('image', 'volume')
             ORDER BY j.finished_at DESC`,
            [nodeId, since],
        )
        return rows.map((row) => ({
            jobId: row.job_id,
            id: row.item_id,
            kind: row.kind,
            name: row.name,
            composeProject: row.compose_project,
            removedAt: row.finished_at,
        }))
    }

    /** Upserts detected regret rows for a node, incrementing `count` only for a new removal job. */
    async recordRegrets(client: PoolClient, nodeId: string, regrets: readonly DetectedCleanupRegret[]): Promise<void> {
        if (regrets.length === 0) return
        for (const regret of regrets) {
            await client.query(
                `INSERT INTO monitor_cleanup_regret
                     (node_id, kind, pattern, display_name, count, removed_job_id, compose_project,
                      last_removed_at, last_reappeared_at)
                 VALUES ($1, $2, $3, $4, 1, $5, $6, $7, $8)
                 ON CONFLICT (node_id, kind, pattern) DO UPDATE SET
                     display_name = COALESCE(EXCLUDED.display_name, monitor_cleanup_regret.display_name),
                     count = CASE
                         WHEN monitor_cleanup_regret.removed_job_id IS DISTINCT FROM EXCLUDED.removed_job_id
                         THEN monitor_cleanup_regret.count + 1
                         ELSE monitor_cleanup_regret.count
                     END,
                     removed_job_id = EXCLUDED.removed_job_id,
                     compose_project = COALESCE(EXCLUDED.compose_project, monitor_cleanup_regret.compose_project),
                     last_removed_at = GREATEST(monitor_cleanup_regret.last_removed_at, EXCLUDED.last_removed_at),
                     last_reappeared_at = GREATEST(
                         monitor_cleanup_regret.last_reappeared_at,
                         EXCLUDED.last_reappeared_at
                     )`,
                [
                    nodeId,
                    regret.kind,
                    regret.pattern,
                    regret.displayName,
                    regret.removedJobId,
                    regret.composeProject,
                    regret.lastRemovedAt,
                    regret.lastReappearedAt,
                ],
            )
        }
        await client.query(
            `DELETE FROM monitor_cleanup_regret
             WHERE node_id = $1 AND id NOT IN (
                 SELECT id FROM monitor_cleanup_regret
                 WHERE node_id = $1
                 ORDER BY last_reappeared_at DESC, id DESC
                 LIMIT $2
             )`,
            [nodeId, CLEANUP_HISTORY_MAX_REGRETS_PER_NODE],
        )
    }

    /** Reads recorded regrets for a node, newest first. */
    async regrets(
        db: Queryable,
        nodeId: string,
    ): Promise<
        {
            kind: CleanupRegretKind
            pattern: string
            displayName: string | null
            count: number
            lastRemovedAt: Date
            lastReappearedAt: Date
        }[]
    > {
        const { rows } = await db.query<{
            kind: CleanupRegretKind
            pattern: string
            display_name: string | null
            count: number
            last_removed_at: Date
            last_reappeared_at: Date
        }>(
            `SELECT kind, pattern, display_name, count, last_removed_at, last_reappeared_at
             FROM monitor_cleanup_regret
             WHERE node_id = $1
             ORDER BY last_reappeared_at DESC, id DESC
             LIMIT $2`,
            [nodeId, CLEANUP_HISTORY_MAX_REGRETS_PER_NODE],
        )
        return rows.map((row) => ({
            kind: row.kind,
            pattern: row.pattern,
            displayName: row.display_name,
            count: row.count,
            lastRemovedAt: row.last_removed_at,
            lastReappearedAt: row.last_reappeared_at,
        }))
    }

    /** Increments the untick count for a user/node object or pattern, keeping at most max choices per node. */
    async recordUntick(
        db: Queryable,
        userId: string,
        nodeId: string,
        input: CleanupChoiceInput,
        at: Date,
    ): Promise<StoredCleanupChoice> {
        const { rows } = await db.query<{
            id: string
            kind: CleanupProtectionKind
            value: string
            label: string | null
            untick_count: number
            dismissed: boolean
            last_unticked_at: Date
        }>(
            `INSERT INTO monitor_cleanup_choice
                 (user_id, node_id, kind, value, label, untick_count, dismissed, last_unticked_at)
             VALUES ($1, $2, $3, $4, $5, 1, false, $6)
             ON CONFLICT (user_id, node_id, kind, value) DO UPDATE SET
                 label = COALESCE(EXCLUDED.label, monitor_cleanup_choice.label),
                 untick_count = monitor_cleanup_choice.untick_count + 1,
                 last_unticked_at = EXCLUDED.last_unticked_at
             RETURNING id, kind, value, label, untick_count, dismissed, last_unticked_at`,
            [userId, nodeId, input.kind, input.value, input.label ?? null, at],
        )
        await db.query(
            `DELETE FROM monitor_cleanup_choice
             WHERE user_id = $1 AND node_id = $2 AND id NOT IN (
                 SELECT id FROM monitor_cleanup_choice
                 WHERE user_id = $1 AND node_id = $2
                 ORDER BY last_unticked_at DESC, id DESC
                 LIMIT $3
             )`,
            [userId, nodeId, CLEANUP_HISTORY_MAX_CHOICES_PER_NODE],
        )
        const row = rows[0]!
        return {
            id: row.id,
            kind: row.kind,
            value: row.value,
            label: row.label,
            untickCount: row.untick_count,
            dismissed: row.dismissed,
            lastUntickedAt: row.last_unticked_at,
        }
    }

    /** Reads choice rows for an account and node, ordered by most recently unticked. */
    async choices(db: Queryable, userId: string, nodeId: string): Promise<StoredCleanupChoice[]> {
        const { rows } = await db.query<{
            id: string
            kind: CleanupProtectionKind
            value: string
            label: string | null
            untick_count: number
            dismissed: boolean
            last_unticked_at: Date
        }>(
            `SELECT id, kind, value, label, untick_count, dismissed, last_unticked_at
             FROM monitor_cleanup_choice
             WHERE user_id = $1 AND node_id = $2
             ORDER BY last_unticked_at DESC, id DESC
             LIMIT $3`,
            [userId, nodeId, CLEANUP_HISTORY_MAX_CHOICES_PER_NODE],
        )
        return rows.map((row) => ({
            id: row.id,
            kind: row.kind,
            value: row.value,
            label: row.label,
            untickCount: row.untick_count,
            dismissed: row.dismissed,
            lastUntickedAt: row.last_unticked_at,
        }))
    }

    /** Dismisses one pin suggestion belonging to the account and node. Returns `true` when updated. */
    async dismissSuggestion(db: Queryable, userId: string, nodeId: string, suggestionId: string): Promise<boolean> {
        const { rowCount } = await db.query(
            `UPDATE monitor_cleanup_choice
             SET dismissed = true
             WHERE user_id = $1 AND node_id = $2 AND id = $3`,
            [userId, nodeId, suggestionId],
        )
        return Boolean(rowCount)
    }
}
