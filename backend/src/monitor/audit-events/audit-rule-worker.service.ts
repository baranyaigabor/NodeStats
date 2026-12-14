import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import {
    AUDIT_ALERT_RULE_PREFIX,
    AUDIT_BUCKET_SECONDS_MAX,
    type AlertNoDataBehavior,
    type AuditBurstKind,
    type AuditCoverage,
    type AuditEventService,
    type SectionStatus,
} from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { AlertEngine } from '../alerts/alert-engine.js'
import { PeriodicTask } from '../alerts/periodic-task.js'
import { nextAccountPage } from '../event-support/account-paging.js'
import { closeIncidents, forgetIncidents, ruleIncidentKeys } from '../event-support/rule-incidents.js'
import {
    auditRuleCovers,
    auditRuleIdOfKey,
    auditRuleKey,
    auditTargets,
    auditWindowStart,
    type AuditNodeFacts,
    type AuditRuleSpec,
} from './audit-rule-targets.js'

type RuleRecord = {
    id: string
    kinds: AuditBurstKind[]
    services: AuditEventService[]
    threshold: number
    window_minutes: number
    node_id: string | null
    no_data: AlertNoDataBehavior
}

type NodeRecord = {
    node_id: string
    node_name: string
    coverage: AuditCoverage | null
    events_status: SectionStatus
    updated_at: Date
}

type CountRecord = { node_id: string; total: string }

/** Pause between two evaluation passes. */
export const AUDIT_RULE_INTERVAL_MS = 60_000

/** Most accounts one pass evaluates. The next pass continues after the last one. */
export const MAX_AUDIT_ACCOUNTS_PER_PASS = 100

/** Most nodes and engine targets of one account in one pass. */
export const MAX_AUDIT_NODES_PER_ACCOUNT = 1000
export const MAX_AUDIT_TARGETS_PER_ACCOUNT = 2000

const MS_PER_SECOND = 1000

function toRuleSpec(record: RuleRecord): AuditRuleSpec {
    return {
        id: record.id,
        threshold: record.threshold,
        windowMinutes: record.window_minutes,
        kinds: record.kinds,
        services: record.services,
        nodeId: record.node_id,
        noData: record.no_data,
    }
}

function toNodeFacts(record: NodeRecord): AuditNodeFacts {
    return {
        nodeId: record.node_id,
        nodeName: record.node_name,
        coverage: record.coverage,
        eventsStatus: record.events_status,
        updatedAt: record.updated_at,
    }
}

/**
 * Evaluates the failed authentication burst rules through the shared alert engine. Every enabled rule on every node that
 * reports authentication events is one incident, so a recovery, the no-data policy, snoozes and the delivery channels are
 * the engine's. All state lives in the database and the engine ignores an observation that is not newer than the last
 * applied one, so any number of workers and restarts agree.
 */
@Injectable()
export class AuditRuleWorker implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(AuditRuleWorker.name)
    private readonly task = new PeriodicTask(
        'Authentication rule evaluation',
        AUDIT_RULE_INTERVAL_MS,
        () => this.tick(),
        this.logger,
    )
    private cursor = ''

    constructor(
        private readonly database: DatabaseService,
        private readonly engine: AlertEngine,
    ) {}

    onModuleInit() {
        this.task.start()
    }

    onModuleDestroy() {
        this.task.stop()
    }

    private async tick(): Promise<void> {
        await this.evaluateDue(Date.now())
    }

    /**
     * Evaluates the next batch of accounts that have enabled rules or open authentication incidents.
     * @param now Epoch milliseconds of this pass, injectable for tests.
     * @returns The number of evaluated accounts.
     */
    async evaluateDue(now: number): Promise<number> {
        const accounts = await this.nextAccounts()
        for (const userId of accounts) {
            try {
                await this.evaluateAccount(userId, now)
            } catch (error) {
                this.logger.warn(
                    'An authentication rule evaluation failed. ' + (error instanceof Error ? error.message : ''),
                )
            }
        }
        return accounts.length
    }

    /**
     * Evaluates every rule of one account and closes the incidents that no rule and node pair backs any more.
     * @param userId Owner account.
     * @param now Epoch milliseconds.
     */
    async evaluateAccount(userId: string, now: number): Promise<void> {
        const [rules, nodes] = await Promise.all([this.rules(userId), this.nodes(userId)])
        const counts = await this.counts(userId, rules, nodes, now)
        const targets = auditTargets(rules, nodes, counts)
            .sort((left, right) => (left.rule < right.rule ? -1 : left.rule > right.rule ? 1 : 0))
            .slice(0, MAX_AUDIT_TARGETS_PER_ACCOUNT)
        await this.engine.apply(userId, targets, now)
        await this.closeOrphans(userId, new Set(targets.map((target) => target.rule)), now)
    }

    private async closeOrphans(userId: string, expected: ReadonlySet<string>, now: number): Promise<void> {
        const keys = await ruleIncidentKeys(this.database.pool, userId, AUDIT_ALERT_RULE_PREFIX, false)
        const orphans = keys.filter((key) => !expected.has(key))
        if (!orphans.length) return
        await closeIncidents(this.engine, userId, orphans, now)
        const existing = await this.ruleIds(userId)
        await forgetIncidents(
            this.engine,
            userId,
            orphans.filter((key) => !existing.has(auditRuleIdOfKey(key) ?? '')),
        )
    }

    private async ruleIds(userId: string): Promise<Set<string>> {
        const { rows } = await this.database.pool.query<{ id: string }>(
            'SELECT id FROM monitor_audit_rule WHERE user_id = $1',
            [userId],
        )
        return new Set(rows.map((row) => row.id))
    }

    private async nextAccounts(): Promise<string[]> {
        const page = await nextAccountPage(
            (after) => this.accountsAfter(after),
            this.cursor,
            MAX_AUDIT_ACCOUNTS_PER_PASS,
        )
        this.cursor = page.cursor
        return page.accounts
    }

    private async accountsAfter(after: string): Promise<string[]> {
        const { rows } = await this.database.pool.query<{ user_id: string }>(
            `SELECT user_id FROM (
                 SELECT user_id FROM monitor_audit_rule WHERE enabled
                 UNION
                 SELECT user_id FROM monitor_alert_state
                 WHERE rule_key LIKE $3 AND state IN ('pending', 'firing')
             ) due WHERE user_id > $1 ORDER BY user_id LIMIT $2`,
            [after, MAX_AUDIT_ACCOUNTS_PER_PASS, `${AUDIT_ALERT_RULE_PREFIX}%`],
        )
        return rows.map((row) => row.user_id)
    }

    private async rules(userId: string): Promise<AuditRuleSpec[]> {
        const { rows } = await this.database.pool.query<RuleRecord>(
            `SELECT id, kinds, services, threshold, window_minutes, node_id, no_data FROM monitor_audit_rule
             WHERE user_id = $1 AND enabled ORDER BY id`,
            [userId],
        )
        return rows.map(toRuleSpec)
    }

    private async nodes(userId: string): Promise<AuditNodeFacts[]> {
        const { rows } = await this.database.pool.query<NodeRecord>(
            `SELECT n.id AS node_id, n.name AS node_name, s.coverage, s.events_status, s.updated_at
             FROM monitor_audit_state s JOIN monitor_node n ON n.id = s.node_id
             WHERE n.user_id = $1 ORDER BY n.id LIMIT $2`,
            [userId, MAX_AUDIT_NODES_PER_ACCOUNT],
        )
        return rows.map(toNodeFacts)
    }

    private async counts(
        userId: string,
        rules: readonly AuditRuleSpec[],
        nodes: readonly AuditNodeFacts[],
        now: number,
    ): Promise<Map<string, number>> {
        const counts = new Map<string, number>()
        for (const rule of rules) {
            const covered = nodes.filter((node) => auditRuleCovers(rule, node)).map((node) => node.nodeId)
            for (const row of covered.length ? await this.windowCounts(userId, rule, covered, now) : [])
                counts.set(auditRuleKey(rule.id, row.node_id), Number(row.total))
        }
        return counts
    }

    private async windowCounts(
        userId: string,
        rule: AuditRuleSpec,
        nodeIds: readonly string[],
        now: number,
    ): Promise<CountRecord[]> {
        const windowStart = auditWindowStart(rule, now)
        const { rows } = await this.database.pool.query<CountRecord>(
            `SELECT b.node_id, sum(b.count) AS total
             FROM monitor_audit_bucket b JOIN monitor_node n ON n.id = b.node_id
             WHERE n.user_id = $1 AND b.node_id = ANY($2::uuid[]) AND b.kind = ANY($3::text[])
               AND (cardinality($4::text[]) = 0 OR b.service = ANY($4::text[]))
               AND b.bucket_start > $5 AND b.bucket_start + make_interval(secs => b.bucket_seconds) > $6
             GROUP BY b.node_id`,
            [
                userId,
                nodeIds,
                rule.kinds,
                rule.services,
                new Date(windowStart - AUDIT_BUCKET_SECONDS_MAX * MS_PER_SECOND),
                new Date(windowStart),
            ],
        )
        return rows
    }
}
