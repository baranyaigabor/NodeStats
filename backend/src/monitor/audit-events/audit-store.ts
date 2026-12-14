import { Injectable } from '@nestjs/common'
import { AUDIT_RETENTION_DAYS, type AuthEventsSection } from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import { mergeState, readBuckets, readState, type AuditBucketRow, type AuditStateRow } from './audit-buckets.js'

const MS_PER_DAY = 86_400_000

type StateRecord = {
    coverage: AuditStateRow['coverage']
    events_status: AuditStateRow['eventsStatus']
    events_reason: string | null
    journal_status: AuditStateRow['journalStatus']
    authlog_status: AuditStateRow['authlogStatus']
    eventlog_status: AuditStateRow['eventlogStatus']
    unifiedlog_status: AuditStateRow['unifiedlogStatus']
    last_ok_at: Date | null
    bucket_seconds: number | null
    events_dropped: number
    sessions_status: AuditStateRow['sessionsStatus']
    sessions_source: string | null
    sessions_total: number | null
    sessions_remote: number | null
}

function toStateRow(record: StateRecord): AuditStateRow {
    return {
        coverage: record.coverage,
        eventsStatus: record.events_status,
        eventsReason: record.events_reason,
        journalStatus: record.journal_status,
        authlogStatus: record.authlog_status,
        eventlogStatus: record.eventlog_status,
        unifiedlogStatus: record.unifiedlog_status,
        lastOkAt: record.last_ok_at,
        bucketSeconds: record.bucket_seconds,
        eventsDropped: record.events_dropped,
        sessionsStatus: record.sessions_status,
        sessionsSource: record.sessions_source,
        sessionsTotal: record.sessions_total,
        sessionsRemote: record.sessions_remote,
    }
}

/**
 * Stores the aggregated authentication counters and the source state of a node. A bucket is unique per node, start,
 * kind and service, and its count only ever grows, so repeating or replaying a delivery never double counts and a
 * restart of the agent that rebuilds a bucket with a lower count never lowers the stored total.
 */
@Injectable()
export class AuditStore {
    /**
     * Records one delivery inside the ingest transaction of the node.
     * @param client Client of the ingest transaction.
     * @param nodeId Reporting node.
     * @param section Validated section.
     * @param current Whether the section carries a fresh value. Counters are only stored then, the state always.
     * @param receivedAt Server receive time.
     */
    async record(
        client: PoolClient,
        nodeId: string,
        section: AuthEventsSection,
        current: boolean,
        receivedAt: Date,
    ): Promise<void> {
        const previous = await this.loadState(client, nodeId)
        await this.saveState(client, nodeId, mergeState(previous, readState(section), current), receivedAt)
        if (!current) return
        const buckets = readBuckets(section, receivedAt)
        await this.upsertBuckets(client, nodeId, buckets.rows, buckets.bucketSeconds)
        await this.prune(client, nodeId, receivedAt)
    }

    /**
     * Deletes the audit state and every counter of a node. The policy of the node switched the audit events off, so
     * nothing that was read under it is kept, listed or evaluated by a rule.
     * @param client Client of the transaction that stores the capability report.
     * @param nodeId Node whose audit data is withdrawn.
     */
    async withdraw(client: PoolClient, nodeId: string): Promise<void> {
        await client.query('DELETE FROM monitor_audit_bucket WHERE node_id = $1', [nodeId])
        await client.query('DELETE FROM monitor_audit_state WHERE node_id = $1', [nodeId])
    }

    private async loadState(client: PoolClient, nodeId: string): Promise<AuditStateRow | null> {
        const { rows } = await client.query<StateRecord>(
            `SELECT coverage, events_status, events_reason, journal_status, authlog_status, eventlog_status,
                    unifiedlog_status, last_ok_at, bucket_seconds, events_dropped, sessions_status, sessions_source,
                    sessions_total, sessions_remote
             FROM monitor_audit_state WHERE node_id = $1 FOR UPDATE`,
            [nodeId],
        )
        return rows[0] ? toStateRow(rows[0]) : null
    }

    private async saveState(client: PoolClient, nodeId: string, state: AuditStateRow, at: Date): Promise<void> {
        await client.query(
            `INSERT INTO monitor_audit_state
                 (node_id, coverage, events_status, events_reason, journal_status, authlog_status, eventlog_status,
                  unifiedlog_status, last_ok_at, bucket_seconds, events_dropped, sessions_status, sessions_source,
                  sessions_total, sessions_remote, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
             ON CONFLICT (node_id) DO UPDATE SET
                 coverage = EXCLUDED.coverage, events_status = EXCLUDED.events_status,
                 events_reason = EXCLUDED.events_reason,
                 journal_status = EXCLUDED.journal_status, authlog_status = EXCLUDED.authlog_status,
                 eventlog_status = EXCLUDED.eventlog_status, unifiedlog_status = EXCLUDED.unifiedlog_status,
                 last_ok_at = EXCLUDED.last_ok_at, bucket_seconds = EXCLUDED.bucket_seconds,
                 events_dropped = EXCLUDED.events_dropped, sessions_status = EXCLUDED.sessions_status,
                 sessions_source = EXCLUDED.sessions_source, sessions_total = EXCLUDED.sessions_total,
                 sessions_remote = EXCLUDED.sessions_remote, updated_at = EXCLUDED.updated_at`,
            [
                nodeId,
                state.coverage,
                state.eventsStatus,
                state.eventsReason,
                state.journalStatus,
                state.authlogStatus,
                state.eventlogStatus,
                state.unifiedlogStatus,
                state.lastOkAt,
                state.bucketSeconds,
                state.eventsDropped,
                state.sessionsStatus,
                state.sessionsSource,
                state.sessionsTotal,
                state.sessionsRemote,
                at,
            ],
        )
    }

    private async upsertBuckets(
        client: PoolClient,
        nodeId: string,
        rows: readonly AuditBucketRow[],
        bucketSeconds: number,
    ): Promise<void> {
        if (!rows.length) return
        await client.query(
            `INSERT INTO monitor_audit_bucket (node_id, bucket_start, kind, service, bucket_seconds, count)
             SELECT $1::uuid, t.bucket_start, t.kind, t.service, $2::int, t.count
             FROM unnest($3::timestamptz[], $4::text[], $5::text[], $6::int[]) AS t(bucket_start, kind, service, count)
             ON CONFLICT (node_id, bucket_start, kind, service) DO UPDATE SET
                 count = GREATEST(monitor_audit_bucket.count, EXCLUDED.count),
                 bucket_seconds = EXCLUDED.bucket_seconds`,
            [
                nodeId,
                bucketSeconds,
                rows.map((row) => row.bucketStart),
                rows.map((row) => row.kind),
                rows.map((row) => row.service),
                rows.map((row) => row.count),
            ],
        )
    }

    private async prune(client: PoolClient, nodeId: string, at: Date): Promise<void> {
        await client.query('DELETE FROM monitor_audit_bucket WHERE node_id = $1 AND bucket_start < $2', [
            nodeId,
            new Date(at.getTime() - AUDIT_RETENTION_DAYS * MS_PER_DAY),
        ])
    }
}
