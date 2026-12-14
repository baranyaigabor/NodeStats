import { Injectable } from '@nestjs/common'
import type { Pool, PoolClient } from 'pg'
import type { ControlCommandRequest, SupportedCommandKind } from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { applyEvent } from './command-lifecycle.js'
import type {
    CommandChannel,
    CommandEvent,
    CommandPatch,
    CommandRecord,
    NewCommand,
    Transition,
} from './command-types.js'

/** Either the pool or a client that already holds a transaction. */
export type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>

const ACTIVE_STATES = ['queued', 'sent', 'acked', 'running']
const IN_FLIGHT_STATES = ['sent', 'acked', 'running']
const COLUMNS = `id, user_id, node_id, kind, args, state, label, request_key, requested_by, channel, attempts,
    created_at, expires_at, sent_at, acked_at, started_at, timeout_at, finished_at, result, failure_code`

const PATCH_COLUMNS: Record<keyof CommandPatch, string> = {
    state: 'state',
    channel: 'channel',
    attempts: 'attempts',
    sentAt: 'sent_at',
    ackedAt: 'acked_at',
    startedAt: 'started_at',
    timeoutAt: 'timeout_at',
    finishedAt: 'finished_at',
    result: 'result',
    failureCode: 'failure_code',
}

type CommandRow = {
    id: string
    user_id: string
    node_id: string
    kind: SupportedCommandKind
    args: ControlCommandRequest['args']
    state: CommandRecord['state']
    label: string
    request_key: string | null
    requested_by: string
    channel: CommandRecord['channel']
    attempts: number
    created_at: Date
    expires_at: Date
    sent_at: Date | null
    acked_at: Date | null
    started_at: Date | null
    timeout_at: Date | null
    finished_at: Date | null
    result: CommandRecord['result']
    failure_code: string | null
}

/** Outcome of offering an event to a stored command. */
export type ApplyOutcome =
    | { outcome: 'applied'; record: CommandRecord }
    | { outcome: 'ignored'; reason: Extract<Transition, { applied: false }>['reason']; record: CommandRecord }
    | { outcome: 'unknown' }

function toRecord(row: CommandRow): CommandRecord {
    return {
        id: row.id,
        userId: row.user_id,
        nodeId: row.node_id,
        kind: row.kind,
        args: row.args,
        state: row.state,
        label: row.label,
        requestKey: row.request_key,
        requestedBy: row.requested_by,
        channel: row.channel,
        attempts: row.attempts,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        sentAt: row.sent_at,
        ackedAt: row.acked_at,
        startedAt: row.started_at,
        timeoutAt: row.timeout_at,
        finishedAt: row.finished_at,
        result: row.result,
        failureCode: row.failure_code,
    } as CommandRecord
}

function patchColumns(patch: CommandPatch): { assignments: string; values: unknown[] } {
    const entries = (Object.keys(patch) as (keyof CommandPatch)[]).map((key) => {
        const value = patch[key]
        return [PATCH_COLUMNS[key], key === 'result' && value ? JSON.stringify(value) : value] as const
    })
    return {
        assignments: entries.map(([column], index) => `${column} = $${index + 3}`).join(', '),
        values: entries.map(([, value]) => value ?? null),
    }
}

/** Persistence of control commands. Every state change runs through the lifecycle module under a row lock. */
@Injectable()
export class CommandStore {
    constructor(private readonly database: DatabaseService) {}

    /** Plain reads outside any transaction. */
    get reader(): Queryable {
        return this.database.pool
    }

    /** Runs the work in one transaction on a dedicated connection. */
    async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            const result = await work(client)
            await client.query('COMMIT')
            return result
        } catch (error) {
            await client.query('ROLLBACK')
            throw error
        } finally {
            client.release()
        }
    }

    /** Queues a command. A repeated request key on the same node returns the stored command instead. */
    async insert(db: Queryable, input: NewCommand): Promise<{ record: CommandRecord; created: boolean }> {
        const { rows } = await db.query<CommandRow>(
            `INSERT INTO monitor_command(id, user_id, node_id, kind, args, state, label, request_key, requested_by,
                                         created_at, expires_at)
             VALUES ($1, $2, $3, $4, $5::jsonb, 'queued', $6, $7, $8, $9, $10)
             ON CONFLICT (node_id, request_key) WHERE request_key IS NOT NULL DO NOTHING
             RETURNING ${COLUMNS}`,
            [
                input.id,
                input.userId,
                input.nodeId,
                input.request.kind,
                JSON.stringify(input.request.args),
                input.label,
                input.requestKey,
                input.requestedBy,
                input.createdAt,
                input.expiresAt,
            ],
        )
        if (rows[0]) return { record: toRecord(rows[0]), created: true }
        const existing = await this.findByRequestKey(db, input.nodeId, input.requestKey!)
        return { record: existing!, created: false }
    }

    async findByRequestKey(db: Queryable, nodeId: string, requestKey: string): Promise<CommandRecord | undefined> {
        const { rows } = await db.query<CommandRow>(
            `SELECT ${COLUMNS} FROM monitor_command WHERE node_id = $1 AND request_key = $2`,
            [nodeId, requestKey],
        )
        return rows[0] && toRecord(rows[0])
    }

    /** Looks up a command only inside the account and node it belongs to. */
    async findForUser(db: Queryable, userId: string, nodeId: string, id: string): Promise<CommandRecord | undefined> {
        const { rows } = await db.query<CommandRow>(
            `SELECT ${COLUMNS} FROM monitor_command WHERE id = $1 AND node_id = $2 AND user_id = $3`,
            [id, nodeId, userId],
        )
        return rows[0] && toRecord(rows[0])
    }

    /**
     * Offers an event to a command of this node under a row lock. Must run inside a transaction.
     * A command that belongs to another node or has another kind than expected counts as unknown.
     */
    async apply(
        db: Queryable,
        nodeId: string,
        id: string,
        event: CommandEvent,
        kinds?: readonly SupportedCommandKind[],
    ): Promise<ApplyOutcome> {
        const { rows } = await db.query<CommandRow>(
            `SELECT ${COLUMNS} FROM monitor_command WHERE id = $1 AND node_id = $2 FOR UPDATE`,
            [id, nodeId],
        )
        const row = rows[0]
        if (!row || (kinds && !kinds.includes(row.kind))) return { outcome: 'unknown' }
        return this.persist(db, toRecord(row), event)
    }

    private async persist(db: Queryable, record: CommandRecord, event: CommandEvent): Promise<ApplyOutcome> {
        const transition = applyEvent(record, event)
        if (!transition.applied) return { outcome: 'ignored', reason: transition.reason, record }
        const { assignments, values } = patchColumns(transition.patch)
        await db.query(`UPDATE monitor_command SET ${assignments} WHERE id = $1 AND node_id = $2`, [
            record.id,
            record.nodeId,
            ...values,
        ])
        return { outcome: 'applied', record: { ...record, ...transition.patch } as CommandRecord }
    }

    /** Number of commands of the node that are queued or held by the agent. */
    async activeCount(db: Queryable, nodeId: string): Promise<number> {
        const { rows } = await db.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM monitor_command WHERE node_id = $1 AND state = ANY($2)',
            [nodeId, ACTIVE_STATES],
        )
        return rows[0].count
    }

    /** True when a command of one of the kinds is queued or held by the agent. Sweep the node first. */
    async hasActive(db: Queryable, nodeId: string, kinds: readonly SupportedCommandKind[]): Promise<boolean> {
        const { rowCount } = await db.query(
            'SELECT 1 FROM monitor_command WHERE node_id = $1 AND kind = ANY($2) AND state = ANY($3) LIMIT 1',
            [nodeId, kinds, ACTIVE_STATES],
        )
        return Boolean(rowCount)
    }

    /** The most recently queued command of one of the kinds. */
    async latestOfKinds(
        db: Queryable,
        nodeId: string,
        kinds: readonly SupportedCommandKind[],
    ): Promise<CommandRecord | undefined> {
        const { rows } = await db.query<CommandRow>(
            `SELECT ${COLUMNS} FROM monitor_command WHERE node_id = $1 AND kind = ANY($2)
             ORDER BY created_at DESC LIMIT 1`,
            [nodeId, kinds],
        )
        return rows[0] && toRecord(rows[0])
    }

    /** Queued, still deliverable commands of a node, oldest first. */
    async queuedForNode(
        db: Queryable,
        nodeId: string,
        now: Date,
        kinds?: readonly SupportedCommandKind[],
        limit = 50,
    ): Promise<CommandRecord[]> {
        const { rows } = await db.query<CommandRow>(
            `SELECT ${COLUMNS} FROM monitor_command
             WHERE node_id = $1 AND state = 'queued' AND expires_at > $2 AND ($3::text[] IS NULL OR kind = ANY($3))
             ORDER BY created_at LIMIT $4`,
            [nodeId, now, kinds ?? null, limit],
        )
        return rows.map(toRecord)
    }

    /** Nodes among the given ones that have at least one deliverable queued command. */
    async queuedNodeIds(db: Queryable, nodeIds: readonly string[], now: Date): Promise<string[]> {
        if (nodeIds.length === 0) return []
        const { rows } = await db.query<{ node_id: string }>(
            `SELECT DISTINCT node_id FROM monitor_command
             WHERE node_id = ANY($1) AND state = 'queued' AND expires_at > $2`,
            [nodeIds, now],
        )
        return rows.map((row) => row.node_id)
    }

    /** Commands of the node that were delivered and have no final result yet. */
    async inFlightForNode(db: Queryable, nodeId: string): Promise<CommandRecord[]> {
        const { rows } = await db.query<CommandRow>(
            `SELECT ${COLUMNS} FROM monitor_command WHERE node_id = $1 AND state = ANY($2) FOR UPDATE`,
            [nodeId, IN_FLIGHT_STATES],
        )
        return rows.map(toRecord)
    }

    /**
     * Expires queued commands past their deadline and times out delivered commands past their budget.
     * Must run inside a transaction. Returns the commands that changed.
     */
    async sweepDue(db: Queryable, now: Date, limit: number, nodeId?: string): Promise<CommandRecord[]> {
        const { rows } = await db.query<CommandRow>(
            `SELECT ${COLUMNS} FROM monitor_command
             WHERE ($4::uuid IS NULL OR node_id = $4)
               AND ((state = 'queued' AND expires_at <= $1) OR (state = ANY($2) AND timeout_at <= $1))
             ORDER BY created_at LIMIT $3 FOR UPDATE SKIP LOCKED`,
            [now, IN_FLIGHT_STATES, limit, nodeId ?? null],
        )
        const changed: CommandRecord[] = []
        for (const row of rows) {
            const event: CommandEvent =
                row.state === 'queued' ? { type: 'expire', at: now } : { type: 'timeout', at: now }
            const outcome = await this.persist(db, toRecord(row), event)
            if (outcome.outcome === 'applied') changed.push(outcome.record)
        }
        return changed
    }

    /** Commands of the node among the given ids, to confirm which results were already stored. */
    async findManyForNode(db: Queryable, nodeId: string, ids: readonly string[]): Promise<CommandRecord[]> {
        if (ids.length === 0) return []
        const { rows } = await db.query<CommandRow>(
            `SELECT ${COLUMNS} FROM monitor_command WHERE node_id = $1 AND id = ANY($2)`,
            [nodeId, ids],
        )
        return rows.map(toRecord)
    }

    /** Number of commands the node holds in states the agent has to answer for, on the given channel. */
    async inFlightCount(db: Queryable, nodeId: string, channel: CommandChannel): Promise<number> {
        const { rows } = await db.query<{ count: number }>(
            'SELECT count(*)::int AS count FROM monitor_command WHERE node_id = $1 AND channel = $2 AND state = ANY($3)',
            [nodeId, channel, IN_FLIGHT_STATES],
        )
        return rows[0].count
    }

    /** Deletes finished commands older than the cutoff and returns how many were removed. */
    async purge(db: Queryable, before: Date, limit: number): Promise<number> {
        const { rowCount } = await db.query(
            `DELETE FROM monitor_command WHERE id IN (
                 SELECT id FROM monitor_command
                 WHERE finished_at < $1 AND state IN ('succeeded', 'failed', 'expired', 'cancelled')
                 LIMIT $2)`,
            [before, limit],
        )
        return rowCount ?? 0
    }
}
