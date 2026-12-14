import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common'
import {
    ALERT_MAX_SNOOZE_MINUTES,
    ALERT_MUTE_LIMIT,
    ALERT_QUICK_SNOOZE_MINUTES,
    alertMuteScopeKey,
    alertMuteScopeSchema,
    type AlertMute,
    type AlertMuteInput,
    type AlertMuteList,
    type AlertMuteScope,
    type AlertQuickMuteInput,
} from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import { DatabaseService } from '../../database/database.service.js'

type MuteRow = { id: string; scope: unknown; muted_until: Date; created_at: Date }

const MILLISECONDS_PER_MINUTE = 60_000
const MUTE_COLUMNS = 'id, scope, muted_until, created_at'

function toMute(row: MuteRow): AlertMute {
    return {
        id: row.id,
        scope: alertMuteScopeSchema.parse(row.scope),
        mutedUntil: row.muted_until.toISOString(),
        createdAt: row.created_at.toISOString(),
    }
}

/**
 * Account snoozes. A snooze silences external delivery for an account, a node or a rule until a UTC instant, while
 * incident state and history keep being recorded. All writes of one account are serialized by an advisory lock.
 */
@Injectable()
export class AlertMutesService {
    constructor(private readonly database: DatabaseService) {}

    private async transaction<T>(userId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended('alert-mute:' || $1, 0))", [userId])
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

    /**
     * Lists the active snoozes of an account together with the server time used to judge them.
     * @param userId Owner account.
     */
    async list(userId: string): Promise<AlertMuteList> {
        const { rows } = await this.database.pool.query<MuteRow & { now: Date }>(
            `SELECT ${MUTE_COLUMNS}, now() AS now FROM monitor_alert_mute
             WHERE user_id=$1 AND muted_until > now() ORDER BY muted_until, id`,
            [userId],
        )
        const now = rows[0]?.now ?? (await this.databaseNow())
        return { mutes: rows.map(toMute), now: now.toISOString() }
    }

    private async databaseNow(): Promise<Date> {
        const { rows } = await this.database.pool.query<{ now: Date }>('SELECT now() AS now')
        return rows[0].now
    }

    /**
     * Sets the exact end of a snooze, which may also shorten an existing one.
     * @param userId Owner account.
     * @param input Scope and the UTC end instant.
     */
    async set(userId: string, input: AlertMuteInput): Promise<AlertMute> {
        const until = Date.parse(input.mutedUntil)
        const now = Date.now()
        if (until <= now) throw new BadRequestException('Choose a snooze end in the future.')
        if (until > now + ALERT_MAX_SNOOZE_MINUTES * MILLISECONDS_PER_MINUTE)
            throw new BadRequestException('A snooze can last up to 30 days.')
        return this.transaction(userId, async (client) => {
            await this.assertOwnedScope(client, userId, input.scope)
            const saved = await this.upsert(client, userId, input.scope, new Date(until), false)
            await this.releaseSnoozedIncidents(client, userId, input.scope, new Date(until))
            return saved
        })
    }

    /**
     * Snoozes for a fixed duration and never shortens a snooze that already lasts longer.
     * @param userId Owner account.
     * @param input Optional scope, defaults to the whole account, and optional minutes, defaults to one hour.
     */
    quick(userId: string, input: AlertQuickMuteInput): Promise<AlertMute> {
        const scope: AlertMuteScope = input.scope ?? { kind: 'account' }
        const until = new Date(Date.now() + (input.minutes ?? ALERT_QUICK_SNOOZE_MINUTES) * MILLISECONDS_PER_MINUTE)
        return this.transaction(userId, async (client) => {
            await this.assertOwnedScope(client, userId, scope)
            return this.upsert(client, userId, scope, until, true)
        })
    }

    /**
     * Ends a snooze now. Incidents that fired during it and are still firing are announced by the next pass.
     * @param userId Owner account.
     * @param id Snooze id.
     */
    clear(userId: string, id: string): Promise<{ ok: true }> {
        return this.transaction(userId, async (client) => {
            const { rows } = await client.query<{ scope: unknown }>(
                'DELETE FROM monitor_alert_mute WHERE user_id=$1 AND id=$2 RETURNING scope',
                [userId, id],
            )
            if (!rows[0]) throw new NotFoundException('Snooze not found.')
            await this.releaseSnoozedIncidents(client, userId, alertMuteScopeSchema.parse(rows[0].scope), new Date())
            return { ok: true as const }
        })
    }

    private async assertOwnedScope(client: PoolClient, userId: string, scope: AlertMuteScope): Promise<void> {
        if (scope.kind !== 'node') return
        const { rowCount } = await client.query('SELECT 1 FROM monitor_node WHERE id=$1 AND user_id=$2', [
            scope.nodeId,
            userId,
        ])
        if (!rowCount) throw new NotFoundException('Node not found.')
    }

    private async upsert(
        client: PoolClient,
        userId: string,
        scope: AlertMuteScope,
        until: Date,
        extendOnly: boolean,
    ): Promise<AlertMute> {
        const key = alertMuteScopeKey(scope)
        await client.query('DELETE FROM monitor_alert_mute WHERE user_id=$1 AND muted_until <= now()', [userId])
        const { rows: existing } = await client.query<{ count: string; same: string }>(
            'SELECT count(*) AS count, count(*) FILTER (WHERE scope_key=$2) AS same FROM monitor_alert_mute WHERE user_id=$1',
            [userId, key],
        )
        if (Number(existing[0].same) === 0 && Number(existing[0].count) >= ALERT_MUTE_LIMIT)
            throw new ConflictException(`An account can have up to ${ALERT_MUTE_LIMIT} active snoozes.`)
        const resulting = extendOnly
            ? 'GREATEST(monitor_alert_mute.muted_until, EXCLUDED.muted_until)'
            : 'EXCLUDED.muted_until'
        const { rows } = await client.query<MuteRow>(
            `INSERT INTO monitor_alert_mute (user_id, scope_key, scope, muted_until) VALUES ($1,$2,$3,$4)
             ON CONFLICT (user_id, scope_key) DO UPDATE SET muted_until = ${resulting}
             RETURNING ${MUTE_COLUMNS}`,
            [userId, key, scope, until],
        )
        return toMute(rows[0])
    }

    private async releaseSnoozedIncidents(
        client: PoolClient,
        userId: string,
        scope: AlertMuteScope,
        until: Date,
    ): Promise<void> {
        await client.query(
            `UPDATE monitor_alert_state SET snoozed_until = $2
             WHERE user_id=$1 AND state='firing' AND snoozed_until > $2
               AND ($3::text = 'account' OR ($3::text = 'node' AND node_id = $4::uuid) OR ($3::text = 'rule' AND rule_key = $5))`,
            [
                userId,
                until,
                scope.kind,
                scope.kind === 'node' ? scope.nodeId : null,
                scope.kind === 'rule' ? scope.rule : null,
            ],
        )
    }
}
