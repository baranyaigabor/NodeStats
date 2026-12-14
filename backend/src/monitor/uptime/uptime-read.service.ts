import { Injectable, NotFoundException } from '@nestjs/common'
import {
    UPTIME_DEFAULT_RANGE_DAYS,
    UPTIME_MAX_RANGE_DAYS,
    UPTIME_TLS_DEFAULT_DAYS,
    type AccountUptime,
    type NodeUptime,
    type UptimeCheckStatus,
    type UptimeCheckKind,
    type UptimeEvent,
    type UptimeEventKind,
    type UptimeEventList,
    type UptimeHistory,
    type UptimeListQuery,
    type UptimeResult,
    type UptimeSummary,
} from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { toIso, toIsoOrNull } from '../event-support/iso.js'
import { requireOwnedNode } from '../event-support/owned-node.js'
import { resolveWindow } from '../event-support/time-window.js'
import { certificateDaysLeft, resultIsStale } from './uptime-result.js'

type CheckRecord = {
    id: string
    node_id: string
    node_name: string
    name: string
    kind: UptimeCheckKind | null
    target: string | null
    state: 'up' | 'down'
    state_since: Date | null
    checked_at: Date
    latency_ms: number | null
    http_status: number | null
    tls_error: string | null
    cert_not_after: Date | null
    consecutive_failures: number
    stale_after_seconds: number
}

type ResultRecord = {
    checked_at: Date
    state: 'up' | 'down'
    latency_ms: number | null
    http_status: number | null
    tls_error: string | null
}

type EventRecord = {
    id: string
    check_id: string
    check_name: string
    kind: UptimeEventKind
    at: Date
    detail: string | null
}

const WINDOW_RULE = { defaultDays: UPTIME_DEFAULT_RANGE_DAYS, maxDays: UPTIME_MAX_RANGE_DAYS }
const MAX_ACCOUNT_CHECKS = 1000
const CHECK_COLUMNS = `c.id, c.node_id, n.name AS node_name, c.name, c.kind, c.target, c.state, c.state_since,
    c.checked_at, c.latency_ms, c.http_status, c.tls_error, c.cert_not_after, c.consecutive_failures,
    c.stale_after_seconds`

function toCheck(record: CheckRecord, now: Date): UptimeCheckStatus {
    return {
        id: record.id,
        nodeId: record.node_id,
        nodeName: record.node_name,
        name: record.name,
        kind: record.kind,
        target: record.target,
        state: record.state,
        stateSince: toIsoOrNull(record.state_since),
        checkedAt: toIso(record.checked_at),
        latencyMs: record.latency_ms,
        httpStatus: record.http_status,
        tlsError: record.tls_error,
        certNotAfter: toIsoOrNull(record.cert_not_after),
        certDaysLeft: certificateDaysLeft(record.cert_not_after, now),
        consecutiveFailures: record.consecutive_failures,
        stale: resultIsStale(record.checked_at, record.stale_after_seconds, now),
    }
}

function summarize(checks: readonly UptimeCheckStatus[]): UptimeSummary {
    return {
        up: checks.filter((check) => !check.stale && check.state === 'up').length,
        down: checks.filter((check) => !check.stale && check.state === 'down').length,
        stale: checks.filter((check) => check.stale).length,
        certificateProblems: checks.filter(
            (check) =>
                check.tlsError !== null ||
                (check.certDaysLeft !== null && check.certDaysLeft <= UPTIME_TLS_DEFAULT_DAYS),
        ).length,
    }
}

/** Reads the uptime checks of the account. Every query is bound to the owner of the node. */
@Injectable()
export class UptimeReadService {
    constructor(private readonly database: DatabaseService) {}

    /**
     * Latest state of the checks of one node.
     * @param userId Owner account.
     * @param nodeId Node id.
     * @param now Current time, injectable for tests.
     * @throws NotFoundException When the node is not the account's.
     */
    async nodeUptime(userId: string, nodeId: string, now = new Date()): Promise<NodeUptime> {
        await requireOwnedNode(this.database.pool, userId, nodeId)
        const { rows } = await this.database.pool.query<CheckRecord>(
            `SELECT ${CHECK_COLUMNS} FROM monitor_uptime_check c JOIN monitor_node n ON n.id = c.node_id
             WHERE c.node_id = $1 ORDER BY c.name`,
            [nodeId],
        )
        return { checks: rows.map((row) => toCheck(row, now)) }
    }

    /**
     * Latest state of every check of the account with a summary.
     * @param userId Owner account.
     * @param now Current time, injectable for tests.
     */
    async accountUptime(userId: string, now = new Date()): Promise<AccountUptime> {
        const { rows } = await this.database.pool.query<CheckRecord>(
            `SELECT ${CHECK_COLUMNS} FROM monitor_uptime_check c JOIN monitor_node n ON n.id = c.node_id
             WHERE n.user_id = $1 ORDER BY n.name, c.name LIMIT $2`,
            [userId, MAX_ACCOUNT_CHECKS],
        )
        const checks = rows.map((row) => toCheck(row, now))
        return { summary: summarize(checks), checks }
    }

    /**
     * Stored results of one check, newest first.
     * @param userId Owner account.
     * @param nodeId Node id.
     * @param checkId Check id.
     * @param query Validated query.
     * @param now Current time, injectable for tests.
     * @throws NotFoundException When the node or the check is not the account's.
     */
    async history(
        userId: string,
        nodeId: string,
        checkId: string,
        query: UptimeListQuery,
        now = new Date(),
    ): Promise<UptimeHistory> {
        await requireOwnedNode(this.database.pool, userId, nodeId)
        const window = resolveWindow(query, WINDOW_RULE, now)
        const check = await this.check(nodeId, checkId)
        const { rows } = await this.database.pool.query<ResultRecord>(
            `SELECT checked_at, state, latency_ms, http_status, tls_error FROM monitor_uptime_result
             WHERE check_id = $1 AND checked_at >= $2 AND checked_at <= $3
             ORDER BY checked_at DESC LIMIT $4`,
            [checkId, window.from, window.to, query.limit + 1],
        )
        return {
            check: toCheck(check, now),
            from: toIso(window.from),
            to: toIso(window.to),
            results: rows.slice(0, query.limit).map(toResult),
            truncated: rows.length > query.limit,
        }
    }

    /**
     * Recorded state transitions of the checks of one node, newest first.
     * @param userId Owner account.
     * @param nodeId Node id.
     * @param query Validated query.
     * @param now Current time, injectable for tests.
     * @throws NotFoundException When the node is not the account's.
     */
    async events(userId: string, nodeId: string, query: UptimeListQuery, now = new Date()): Promise<UptimeEventList> {
        await requireOwnedNode(this.database.pool, userId, nodeId)
        const window = resolveWindow(query, WINDOW_RULE, now)
        const { rows } = await this.database.pool.query<EventRecord>(
            `SELECT e.id, e.check_id, c.name AS check_name, e.kind, e.at, e.detail
             FROM monitor_uptime_event e JOIN monitor_uptime_check c ON c.id = e.check_id
             WHERE e.node_id = $1 AND e.at >= $2 AND e.at <= $3
             ORDER BY e.at DESC, e.id DESC LIMIT $4`,
            [nodeId, window.from, window.to, query.limit + 1],
        )
        return {
            from: toIso(window.from),
            to: toIso(window.to),
            events: rows.slice(0, query.limit).map(toEvent),
            truncated: rows.length > query.limit,
        }
    }

    private async check(nodeId: string, checkId: string): Promise<CheckRecord> {
        const { rows } = await this.database.pool.query<CheckRecord>(
            `SELECT ${CHECK_COLUMNS} FROM monitor_uptime_check c JOIN monitor_node n ON n.id = c.node_id
             WHERE c.id = $1 AND c.node_id = $2`,
            [checkId, nodeId],
        )
        const record = rows[0]
        if (!record) throw new NotFoundException('Check not found')
        return record
    }
}

function toResult(record: ResultRecord): UptimeResult {
    return {
        at: toIso(record.checked_at),
        state: record.state,
        latencyMs: record.latency_ms,
        httpStatus: record.http_status,
        tlsError: record.tls_error,
    }
}

function toEvent(record: EventRecord): UptimeEvent {
    return {
        id: String(record.id),
        checkId: record.check_id,
        checkName: record.check_name,
        kind: record.kind,
        at: toIso(record.at),
        detail: record.detail,
    }
}
