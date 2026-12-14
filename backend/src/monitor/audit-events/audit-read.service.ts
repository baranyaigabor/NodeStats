import { Injectable } from '@nestjs/common'
import {
    AUDIT_DEFAULT_RANGE_DAYS,
    AUDIT_LIST_MAX,
    AUDIT_MAX_RANGE_DAYS,
    AUDIT_STALE_AFTER_SECONDS,
    type AuditBucket,
    type AuditCoverage,
    type AuditGranularity,
    type AuditQuery,
    type AuditState,
    type AuditTotal,
    type NodeAuditEvents,
    type NodeAuditSummary,
    type SectionStatus,
} from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { toIso, toIsoOrNull } from '../event-support/iso.js'
import { requireOwnedNode } from '../event-support/owned-node.js'
import { resolveWindow, type TimeWindow } from '../event-support/time-window.js'

type StateRecord = {
    coverage: AuditCoverage | null
    events_status: SectionStatus
    journal_status: SectionStatus | null
    authlog_status: SectionStatus | null
    eventlog_status: SectionStatus | null
    unifiedlog_status: SectionStatus | null
    last_ok_at: Date | null
    bucket_seconds: number | null
    events_dropped: number
    sessions_status: SectionStatus | null
    sessions_source: string | null
    sessions_total: number | null
    sessions_remote: number | null
    updated_at: Date
}

type BucketRecord = { bucket_start: Date; kind: string; service: string; count: string }
type TotalRecord = { kind: string; service: string; count: string }
type RangeRecord = { first: Date | null; last: Date | null }

const WINDOW_RULE = { defaultDays: AUDIT_DEFAULT_RANGE_DAYS, maxDays: AUDIT_MAX_RANGE_DAYS }
const MS_PER_SECOND = 1000

/** Row filter shared by the audit queries: node, half-open time window, and the optional kind and service. */
/** Row filter shared by the audit queries: node, half-open time window, and the optional kind and service. */
const COUNTER_FILTER = `node_id = $1 AND bucket_start >= $2 AND bucket_start < $3
               AND ($4::text IS NULL OR kind = $4::text) AND ($5::text IS NULL OR service = $5::text)`

const BUCKET_EXPRESSION: Record<AuditGranularity, string> = {
    bucket: 'bucket_start',
    hour: "date_trunc('hour', bucket_start, 'UTC')",
    day: "date_trunc('day', bucket_start, 'UTC')",
}

function toState(record: StateRecord, now: Date): AuditState {
    return {
        coverage: record.coverage,
        eventsStatus: record.events_status,
        journalStatus: record.journal_status,
        authlogStatus: record.authlog_status,
        eventlogStatus: record.eventlog_status,
        unifiedlogStatus: record.unifiedlog_status,
        lastOkAt: toIsoOrNull(record.last_ok_at),
        bucketSeconds: record.bucket_seconds,
        eventsDropped: record.events_dropped,
        sessions: {
            status: record.sessions_status,
            source: record.sessions_source,
            total: record.sessions_total,
            remote: record.sessions_remote,
        },
        updatedAt: toIso(record.updated_at),
        stale: now.getTime() - record.updated_at.getTime() > AUDIT_STALE_AFTER_SECONDS * MS_PER_SECOND,
    }
}

function toService(service: string): string | null {
    return service === '' ? null : service
}

/**
 * Builds the parameters of {@link COUNTER_FILTER}.
 * @param nodeId Node id.
 * @param window Resolved time window.
 * @param query Validated query.
 */
/**
 * Builds the parameters of {@link COUNTER_FILTER}.
 * @param nodeId Node id.
 * @param window Resolved time window.
 * @param query Validated query.
 */
function counterFilter(
    nodeId: string,
    window: TimeWindow,
    query: AuditQuery,
): [string, Date, Date, string | null, string | null] {
    return [nodeId, window.from, window.to, query.kind ?? null, query.service ?? null]
}

/** Reads the audit events of the account. Every query is bound to the owner of the node. */
@Injectable()
export class AuditReadService {
    constructor(private readonly database: DatabaseService) {}

    /**
     * Lists the counters of one node, newest first.
     * @param userId Owner account.
     * @param nodeId Node id.
     * @param query Validated query.
     * @param now Current time, injectable for tests.
     * @throws NotFoundException When the node is not the account's.
     */
    async nodeEvents(userId: string, nodeId: string, query: AuditQuery, now = new Date()): Promise<NodeAuditEvents> {
        await requireOwnedNode(this.database.pool, userId, nodeId)
        const window = resolveWindow(query, WINDOW_RULE, now)
        const [state, rows] = await Promise.all([this.state(nodeId, now), this.buckets(nodeId, window, query)])
        return {
            from: toIso(window.from),
            to: toIso(window.to),
            granularity: query.granularity,
            state,
            buckets: rows.slice(0, AUDIT_LIST_MAX),
            truncated: rows.length > AUDIT_LIST_MAX,
        }
    }

    /**
     * Totals of one node per kind and service inside a window.
     * @param userId Owner account.
     * @param nodeId Node id.
     * @param query Validated query.
     * @param now Current time, injectable for tests.
     * @throws NotFoundException When the node is not the account's.
     */
    async nodeSummary(userId: string, nodeId: string, query: AuditQuery, now = new Date()): Promise<NodeAuditSummary> {
        await requireOwnedNode(this.database.pool, userId, nodeId)
        const window = resolveWindow(query, WINDOW_RULE, now)
        const [state, totals, range] = await Promise.all([
            this.state(nodeId, now),
            this.totals(nodeId, window, query),
            this.range(nodeId, window, query),
        ])
        return {
            from: toIso(window.from),
            to: toIso(window.to),
            state,
            totals,
            total: totals.reduce((sum, entry) => sum + entry.count, 0),
            firstBucketAt: toIsoOrNull(range.first),
            lastBucketAt: toIsoOrNull(range.last),
        }
    }

    private async state(nodeId: string, now: Date): Promise<AuditState | null> {
        const { rows } = await this.database.pool.query<StateRecord>(
            `SELECT coverage, events_status, journal_status, authlog_status, eventlog_status, unifiedlog_status,
                    last_ok_at, bucket_seconds, events_dropped, sessions_status, sessions_source, sessions_total,
                    sessions_remote, updated_at
             FROM monitor_audit_state WHERE node_id = $1`,
            [nodeId],
        )
        return rows[0] ? toState(rows[0], now) : null
    }

    private async buckets(nodeId: string, window: TimeWindow, query: AuditQuery): Promise<AuditBucket[]> {
        const bucket = BUCKET_EXPRESSION[query.granularity]
        const { rows } = await this.database.pool.query<BucketRecord>(
            `SELECT ${bucket} AS bucket_start, kind, service, sum(count)::bigint AS count
             FROM monitor_audit_bucket
             WHERE ${COUNTER_FILTER}
             GROUP BY 1, kind, service
             ORDER BY 1 DESC, kind, service
             LIMIT $6`,
            [...counterFilter(nodeId, window, query), AUDIT_LIST_MAX + 1],
        )
        return rows.map((row) => ({
            bucketStart: toIso(row.bucket_start),
            kind: row.kind,
            service: toService(row.service),
            count: Number(row.count),
        }))
    }

    private async totals(nodeId: string, window: TimeWindow, query: AuditQuery): Promise<AuditTotal[]> {
        const { rows } = await this.database.pool.query<TotalRecord>(
            `SELECT kind, service, sum(count)::bigint AS count
             FROM monitor_audit_bucket
             WHERE ${COUNTER_FILTER}
             GROUP BY kind, service ORDER BY kind, service`,
            counterFilter(nodeId, window, query),
        )
        return rows.map((row) => ({ kind: row.kind, service: toService(row.service), count: Number(row.count) }))
    }

    private async range(nodeId: string, window: TimeWindow, query: AuditQuery): Promise<RangeRecord> {
        const { rows } = await this.database.pool.query<RangeRecord>(
            `SELECT min(bucket_start) AS first, max(bucket_start) AS last
             FROM monitor_audit_bucket
             WHERE ${COUNTER_FILTER}`,
            counterFilter(nodeId, window, query),
        )
        return rows[0] ?? { first: null, last: null }
    }
}
