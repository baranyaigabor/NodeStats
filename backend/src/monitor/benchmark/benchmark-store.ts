import { Injectable } from '@nestjs/common'
import {
    BENCHMARK_HISTORY_PER_NODE,
    BenchmarkRunReportSchema,
    BenchmarkRequestSettingsSchema,
    type BenchmarkRunReport,
    type BenchmarkRunState,
    type ControlJobState,
} from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import { DatabaseService } from '../../database/database.service.js'
import { inTransaction, type Queryable } from '../domain-transaction.js'
import type { BenchmarkRunRecord, RunCommand, RunPatch } from './benchmark-lifecycle.js'

const COLUMNS = `r.id, r.user_id, r.node_id, r.status, r.test_version, r.requested_settings, r.max_duration_ms,
    r.report, r.failure_code, r.failure_message, r.cancel_requested_at, r.created_at, r.started_at, r.finished_at,
    r.lease_until`

const ACTIVE_SQL = `r.status IN ('queued','running')`

type RunRow = {
    id: string
    user_id: string
    node_id: string
    status: BenchmarkRunState
    test_version: string | null
    requested_settings: unknown
    max_duration_ms: number
    report: unknown
    failure_code: string | null
    failure_message: string | null
    cancel_requested_at: Date | null
    created_at: Date
    started_at: Date | null
    finished_at: Date | null
    lease_until: Date | null
}

type CommandColumns = {
    command_state: ControlJobState | null
    command_failure_code: string | null
    command_result: { error?: { message?: string } } | null
    command_started_at: Date | null
    command_acked_at: Date | null
    command_finished_at: Date | null
    node_seen_at: Date | null
}

const PATCH_COLUMNS: Record<Exclude<keyof RunPatch, 'failure' | 'report'>, string> = {
    status: 'status',
    testVersion: 'test_version',
    cancelRequestedAt: 'cancel_requested_at',
    startedAt: 'started_at',
    finishedAt: 'finished_at',
    leaseUntil: 'lease_until',
}

/** A run with the name of its node, as the comparison needs it. */
export type NamedRun = { run: BenchmarkRunRecord; nodeName: string }

/** An active run together with the state of the command that carries it. */
export type ActiveRun = { run: BenchmarkRunRecord; command: RunCommand | null }

function parseReport(value: unknown): BenchmarkRunReport | null {
    const parsed = BenchmarkRunReportSchema.safeParse(value)
    return parsed.success ? parsed.data : null
}

function toRecord(row: RunRow): BenchmarkRunRecord {
    const settings = BenchmarkRequestSettingsSchema.safeParse(row.requested_settings)
    return {
        id: row.id,
        userId: row.user_id,
        nodeId: row.node_id,
        status: row.status,
        testVersion: row.test_version,
        requestedSettings: settings.success ? settings.data : {},
        maxDurationMs: row.max_duration_ms,
        report: parseReport(row.report),
        failure: row.failure_code ? { code: row.failure_code, message: row.failure_message ?? '' } : null,
        cancelRequestedAt: row.cancel_requested_at,
        createdAt: row.created_at,
        startedAt: row.started_at,
        finishedAt: row.finished_at,
        leaseUntil: row.lease_until,
    }
}

function toCommand(row: CommandColumns): RunCommand | null {
    if (!row.command_state) return null
    return {
        state: row.command_state,
        failureCode: row.command_failure_code,
        errorMessage: row.command_result?.error?.message ?? null,
        startedAt: row.command_started_at,
        ackedAt: row.command_acked_at,
        finishedAt: row.command_finished_at,
        reportRejected: false,
        nodeSeenAt: row.node_seen_at,
    }
}

function patchValues(patch: RunPatch): { assignments: string[]; values: unknown[] } {
    const assignments: string[] = []
    const values: unknown[] = []
    const bind = (value: unknown, cast = ''): string => {
        values.push(value)
        return `$${values.length + 2}${cast}`
    }
    for (const key of Object.keys(patch) as (keyof RunPatch)[]) {
        if (key === 'failure') {
            assignments.push(
                `failure_code = ${bind(patch.failure?.code ?? null)}`,
                `failure_message = ${bind(patch.failure?.message ?? null)}`,
            )
        } else if (key === 'report') {
            assignments.push(`report = ${bind(patch.report ? JSON.stringify(patch.report) : null, '::jsonb')}`)
        } else {
            assignments.push(`${PATCH_COLUMNS[key]} = ${bind(patch[key] ?? null)}`)
        }
    }
    return { assignments, values }
}

/** Persistence of benchmark runs. Every state change happens under a row lock and is guarded by the lifecycle. */
@Injectable()
export class BenchmarkStore {
    constructor(private readonly database: DatabaseService) {}

    /** Plain reads outside any transaction. */
    get reader(): Queryable {
        return this.database.pool
    }

    /** Runs the work in one transaction on a dedicated connection. */
    transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
        return inTransaction(this.database.pool, work)
    }

    /** Serializes the start of runs of one account, so the account cap holds under concurrent requests. */
    async lockAccount(client: PoolClient, userId: string): Promise<void> {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`benchmark:${userId}`])
    }

    /** Stores a queued run. A repeated run id of the node returns the stored run instead. */
    async insert(
        client: PoolClient,
        input: Pick<
            BenchmarkRunRecord,
            'id' | 'userId' | 'nodeId' | 'requestedSettings' | 'maxDurationMs' | 'createdAt'
        >,
    ): Promise<{ record: BenchmarkRunRecord; created: boolean }> {
        const { rows } = await client.query<RunRow>(
            `INSERT INTO monitor_benchmark_run AS r
                 (id, user_id, node_id, status, requested_settings, max_duration_ms, created_at, updated_at)
             VALUES ($1, $2, $3, 'queued', $4::jsonb, $5, $6, $6)
             ON CONFLICT (node_id, id) DO NOTHING
             RETURNING ${COLUMNS}`,
            [
                input.id,
                input.userId,
                input.nodeId,
                JSON.stringify(input.requestedSettings),
                input.maxDurationMs,
                input.createdAt,
            ],
        )
        if (rows[0]) return { record: toRecord(rows[0]), created: true }
        const existing = await this.find(client, input.nodeId, input.id)
        return { record: existing!, created: false }
    }

    /** One run of a node, optionally locked for the surrounding transaction. */
    async find(db: Queryable, nodeId: string, id: string, lock = false): Promise<BenchmarkRunRecord | undefined> {
        const { rows } = await db.query<RunRow>(
            `SELECT ${COLUMNS} FROM monitor_benchmark_run r WHERE r.node_id = $1 AND r.id = $2 ${lock ? 'FOR UPDATE' : ''}`,
            [nodeId, id],
        )
        return rows[0] && toRecord(rows[0])
    }

    /** One run, only when it belongs to the account. */
    async findForUser(
        db: Queryable,
        userId: string,
        nodeId: string,
        id: string,
    ): Promise<BenchmarkRunRecord | undefined> {
        const run = await this.find(db, nodeId, id)
        return run?.userId === userId ? run : undefined
    }

    /** The newest runs of a node of the account. */
    async list(db: Queryable, userId: string, nodeId: string): Promise<BenchmarkRunRecord[]> {
        const { rows } = await db.query<RunRow>(
            `SELECT ${COLUMNS} FROM monitor_benchmark_run r
             WHERE r.user_id = $1 AND r.node_id = $2 ORDER BY r.created_at DESC, r.id LIMIT $3`,
            [userId, nodeId, BENCHMARK_HISTORY_PER_NODE],
        )
        return rows.map(toRecord)
    }

    /** The runs of the account with the given ids, together with the names of their nodes. */
    async named(db: Queryable, userId: string, ids: readonly string[]): Promise<NamedRun[]> {
        const { rows } = await db.query<RunRow & { node_name: string }>(
            `SELECT ${COLUMNS}, n.name AS node_name
             FROM monitor_benchmark_run r JOIN monitor_node n ON n.id = r.node_id
             WHERE r.user_id = $1 AND r.id = ANY($2::uuid[])`,
            [userId, ids],
        )
        return rows.map((row) => ({ run: toRecord(row), nodeName: row.node_name }))
    }

    /** Number of queued or running runs of the account. */
    async activeCountForUser(db: Queryable, userId: string): Promise<number> {
        const { rows } = await db.query<{ count: string }>(
            `SELECT count(*) AS count FROM monitor_benchmark_run r WHERE r.user_id = $1 AND ${ACTIVE_SQL}`,
            [userId],
        )
        return Number(rows[0]?.count ?? 0)
    }

    /** True while the node has a queued or running run. */
    async hasActiveOnNode(db: Queryable, nodeId: string): Promise<boolean> {
        const { rowCount } = await db.query(
            `SELECT 1 FROM monitor_benchmark_run r WHERE r.node_id = $1 AND ${ACTIVE_SQL} LIMIT 1`,
            [nodeId],
        )
        return Boolean(rowCount)
    }

    /** The time the newest load run of the node that measured something finished, or `null` when there is none. */
    async lastLoadFinishedAt(db: Queryable, nodeId: string): Promise<Date | null> {
        const { rows } = await db.query<{ finished_at: Date | null }>(
            `SELECT max(r.finished_at) AS finished_at FROM monitor_benchmark_run r
             WHERE r.node_id = $1 AND r.report IS NOT NULL AND r.requested_settings->>'mode' IN ('stress','stability')`,
            [nodeId],
        )
        return rows[0]?.finished_at ?? null
    }

    /** Changes columns of one run. The caller holds the row lock. */
    async update(db: Queryable, nodeId: string, id: string, patch: RunPatch): Promise<void> {
        const { assignments, values } = patchValues(patch)
        if (assignments.length === 0) return
        await db.query(
            `UPDATE monitor_benchmark_run SET ${assignments.join(', ')}, updated_at = now() WHERE node_id = $1 AND id = $2`,
            [nodeId, id, ...values],
        )
    }

    /** Removes a run that never reached the agent. */
    async remove(db: Queryable, nodeId: string, id: string): Promise<void> {
        await db.query(`DELETE FROM monitor_benchmark_run WHERE node_id = $1 AND id = $2 AND status = 'queued'`, [
            nodeId,
            id,
        ])
    }

    /** Keeps the newest finished runs of a node and deletes the older ones. */
    async trim(db: Queryable, nodeId: string): Promise<void> {
        await db.query(
            `DELETE FROM monitor_benchmark_run
             WHERE node_id = $1 AND status NOT IN ('queued','running') AND (node_id, id) NOT IN (
                 SELECT node_id, id FROM monitor_benchmark_run WHERE node_id = $1
                 ORDER BY created_at DESC LIMIT $2)`,
            [nodeId, BENCHMARK_HISTORY_PER_NODE],
        )
    }

    /** Queued and running runs with the state of their commands, oldest first. */
    async active(db: Queryable, limit: number): Promise<ActiveRun[]> {
        const { rows } = await db.query<RunRow & CommandColumns>(
            `SELECT ${COLUMNS}, c.state AS command_state, c.failure_code AS command_failure_code,
                    c.result AS command_result, c.started_at AS command_started_at, c.acked_at AS command_acked_at,
                    c.finished_at AS command_finished_at, n.control_seen_at AS node_seen_at
             FROM monitor_benchmark_run r
             JOIN monitor_node n ON n.id = r.node_id
             LEFT JOIN monitor_command c
                 ON c.node_id = r.node_id AND c.request_key = r.id::text AND c.kind = 'runBenchmark'
             WHERE ${ACTIVE_SQL} ORDER BY r.created_at LIMIT $1`,
            [limit],
        )
        return rows.map((row) => ({ run: toRecord(row), command: toCommand(row) }))
    }

    /** The state of the command that carries one run. */
    async commandOf(db: Queryable, nodeId: string, runId: string): Promise<RunCommand | null> {
        const { rows } = await db.query<CommandColumns>(
            `SELECT c.state AS command_state, c.failure_code AS command_failure_code, c.result AS command_result,
                    c.started_at AS command_started_at, c.acked_at AS command_acked_at,
                    c.finished_at AS command_finished_at, n.control_seen_at AS node_seen_at
             FROM monitor_command c JOIN monitor_node n ON n.id = c.node_id
             WHERE c.node_id = $1 AND c.request_key = $2 AND c.kind = 'runBenchmark'`,
            [nodeId, runId],
        )
        return rows[0] ? toCommand(rows[0]) : null
    }
}
