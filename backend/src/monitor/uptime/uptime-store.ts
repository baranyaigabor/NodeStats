import { Injectable } from '@nestjs/common'
import {
    UPTIME_EVENT_DAYS,
    UPTIME_EVENT_MAX_ROWS,
    UPTIME_HISTORY_DAYS,
    UPTIME_HISTORY_MAX_ROWS,
    UPTIME_MAX_CHECKS_PER_NODE,
} from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import {
    deriveTransitions,
    type NormalizedResult,
    type StoredCheckState,
    type UptimeEventDraft,
} from './uptime-result.js'

/** Days a check that no delivery mentions is kept. */
export const UPTIME_CHECK_RETENTION_DAYS = 30

const MS_PER_DAY = 86_400_000

type CheckRecord = {
    id: string
    state: 'up' | 'down'
    state_since: Date | null
    source_at: Date
    tls_error: string | null
    cert_not_after: Date | null
}

function toStoredState(record: CheckRecord): StoredCheckState {
    return {
        up: record.state === 'up',
        sourceAt: record.source_at,
        tlsError: record.tls_error,
        certNotAfter: record.cert_not_after,
    }
}

function keptCertificate(result: NormalizedResult, previous: CheckRecord | null): Date | null {
    return result.up ? result.certNotAfter : (result.certNotAfter ?? previous?.cert_not_after ?? null)
}

/**
 * Stores the latest state of every check, a bounded history of results and the state transitions as events. A result is
 * applied only when it is newer than the stored one, so a repeated or reordered delivery changes nothing.
 */
@Injectable()
export class UptimeStore {
    /**
     * Records the results of one delivery inside the ingest transaction of the node.
     * @param client Client of the ingest transaction.
     * @param nodeId Reporting node.
     * @param results Cleaned results.
     * @param receivedAt Server receive time.
     * @returns The number of results that were applied.
     */
    async record(
        client: PoolClient,
        nodeId: string,
        results: readonly NormalizedResult[],
        receivedAt: Date,
    ): Promise<number> {
        let applied = 0
        for (const result of results) applied += (await this.recordOne(client, nodeId, result, receivedAt)) ? 1 : 0
        if (applied > 0) await this.prune(client, nodeId, receivedAt)
        return applied
    }

    private async recordOne(
        client: PoolClient,
        nodeId: string,
        result: NormalizedResult,
        receivedAt: Date,
    ): Promise<boolean> {
        const previous = await this.load(client, nodeId, result.name)
        if (previous && previous.source_at.getTime() >= result.sourceAt.getTime()) return false
        if (!previous && (await this.checkCount(client, nodeId)) >= UPTIME_MAX_CHECKS_PER_NODE) return false
        const checkId = await this.upsertCheck(client, nodeId, result, previous, receivedAt)
        await this.insertResult(client, checkId, result)
        await this.insertEvents(
            client,
            checkId,
            nodeId,
            deriveTransitions(previous ? toStoredState(previous) : null, result),
        )
        return true
    }

    private async load(client: PoolClient, nodeId: string, name: string): Promise<CheckRecord | null> {
        const { rows } = await client.query<CheckRecord>(
            `SELECT id, state, state_since, source_at, tls_error, cert_not_after
             FROM monitor_uptime_check WHERE node_id = $1 AND name = $2 FOR UPDATE`,
            [nodeId, name],
        )
        return rows[0] ?? null
    }

    private async checkCount(client: PoolClient, nodeId: string): Promise<number> {
        const { rows } = await client.query<{ count: string }>(
            'SELECT count(*) FROM monitor_uptime_check WHERE node_id = $1',
            [nodeId],
        )
        return Number(rows[0]?.count ?? 0)
    }

    private async upsertCheck(
        client: PoolClient,
        nodeId: string,
        result: NormalizedResult,
        previous: CheckRecord | null,
        receivedAt: Date,
    ): Promise<string> {
        const state = result.up ? 'up' : 'down'
        const stateSince = previous && previous.state === state ? previous.state_since : result.checkedAt
        const { rows } = await client.query<{ id: string }>(
            `INSERT INTO monitor_uptime_check
                 (node_id, name, kind, target, state, state_since, checked_at, source_at, received_at, latency_ms,
                  http_status, tls_error, cert_not_after, consecutive_failures, stale_after_seconds)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
             ON CONFLICT (node_id, name) DO UPDATE SET
                 kind = COALESCE(EXCLUDED.kind, monitor_uptime_check.kind),
                 target = COALESCE(EXCLUDED.target, monitor_uptime_check.target),
                 state = EXCLUDED.state, state_since = EXCLUDED.state_since, checked_at = EXCLUDED.checked_at,
                 source_at = EXCLUDED.source_at, received_at = EXCLUDED.received_at, latency_ms = EXCLUDED.latency_ms,
                 http_status = EXCLUDED.http_status, tls_error = EXCLUDED.tls_error,
                 cert_not_after = EXCLUDED.cert_not_after, consecutive_failures = EXCLUDED.consecutive_failures,
                 stale_after_seconds = EXCLUDED.stale_after_seconds
             RETURNING id`,
            [
                nodeId,
                result.name,
                result.kind,
                result.target,
                state,
                stateSince,
                result.checkedAt,
                result.sourceAt,
                receivedAt,
                result.latencyMs,
                result.httpStatus,
                result.tlsError,
                keptCertificate(result, previous),
                result.consecutiveFailures,
                result.staleAfterSeconds,
            ],
        )
        return rows[0]?.id ?? ''
    }

    private async insertResult(client: PoolClient, checkId: string, result: NormalizedResult): Promise<void> {
        await client.query(
            `INSERT INTO monitor_uptime_result (check_id, source_at, checked_at, state, latency_ms, http_status, tls_error)
             VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (check_id, source_at) DO NOTHING`,
            [
                checkId,
                result.sourceAt,
                result.checkedAt,
                result.up ? 'up' : 'down',
                result.latencyMs,
                result.httpStatus,
                result.tlsError,
            ],
        )
    }

    private async insertEvents(
        client: PoolClient,
        checkId: string,
        nodeId: string,
        drafts: readonly UptimeEventDraft[],
    ): Promise<void> {
        if (!drafts.length) return
        await client.query(
            `INSERT INTO monitor_uptime_event (check_id, node_id, kind, at, detail)
             SELECT $1::uuid, $2::uuid, t.kind, t.at, t.detail
             FROM unnest($3::text[], $4::timestamptz[], $5::text[]) WITH ORDINALITY AS t(kind, at, detail, position)
             ORDER BY t.position`,
            [
                checkId,
                nodeId,
                drafts.map((draft) => draft.kind),
                drafts.map((draft) => draft.at),
                drafts.map((draft) => draft.detail),
            ],
        )
    }

    private async prune(client: PoolClient, nodeId: string, at: Date): Promise<void> {
        const cutoff = (days: number) => new Date(at.getTime() - days * MS_PER_DAY)
        await client.query(
            `DELETE FROM monitor_uptime_result r USING monitor_uptime_check c
             WHERE c.node_id = $1 AND r.check_id = c.id AND r.checked_at < $2`,
            [nodeId, cutoff(UPTIME_HISTORY_DAYS)],
        )
        await client.query(
            `DELETE FROM monitor_uptime_result r USING (
                 SELECT x.check_id, x.source_at FROM (
                     SELECT r2.check_id, r2.source_at,
                            row_number() OVER (PARTITION BY r2.check_id ORDER BY r2.checked_at DESC, r2.source_at DESC) AS position
                     FROM monitor_uptime_result r2 JOIN monitor_uptime_check c2 ON c2.id = r2.check_id
                     WHERE c2.node_id = $1
                 ) x WHERE x.position > $2
             ) surplus
             WHERE r.check_id = surplus.check_id AND r.source_at = surplus.source_at`,
            [nodeId, UPTIME_HISTORY_MAX_ROWS],
        )
        await client.query('DELETE FROM monitor_uptime_event WHERE node_id = $1 AND at < $2', [
            nodeId,
            cutoff(UPTIME_EVENT_DAYS),
        ])
        await client.query(
            `DELETE FROM monitor_uptime_event e USING (
                 SELECT x.id FROM (
                     SELECT e2.id, row_number() OVER (PARTITION BY e2.check_id ORDER BY e2.at DESC, e2.id DESC) AS position
                     FROM monitor_uptime_event e2 WHERE e2.node_id = $1
                 ) x WHERE x.position > $2
             ) surplus
             WHERE e.id = surplus.id`,
            [nodeId, UPTIME_EVENT_MAX_ROWS],
        )
        await client.query('DELETE FROM monitor_uptime_check WHERE node_id = $1 AND checked_at < $2', [
            nodeId,
            cutoff(UPTIME_CHECK_RETENTION_DAYS),
        ])
    }
}
