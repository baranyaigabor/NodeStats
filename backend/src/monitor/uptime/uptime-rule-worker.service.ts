import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import { UPTIME_ALERT_RULE_PREFIX, type AlertNoDataBehavior, type UptimeRuleKind } from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { AlertEngine } from '../alerts/alert-engine.js'
import { PeriodicTask } from '../alerts/periodic-task.js'
import { nextAccountPage } from '../event-support/account-paging.js'
import { closeIncidents, forgetIncidents, ruleIncidentKeys } from '../event-support/rule-incidents.js'
import { ruleIdOfKey, uptimeTargets, type UptimeCheckFacts, type UptimeRuleSpec } from './uptime-rule-targets.js'

type RuleRecord = {
    id: string
    kind: UptimeRuleKind
    threshold: number
    node_id: string | null
    check_name: string | null
    no_data: AlertNoDataBehavior
}

type CheckRecord = {
    id: string
    node_id: string
    node_name: string
    name: string
    state: 'up' | 'down'
    checked_at: Date
    stale_after_seconds: number
    http_status: number | null
    tls_error: string | null
    cert_not_after: Date | null
}

/** Pause between two evaluation passes. */
export const UPTIME_RULE_INTERVAL_MS = 30_000

/** Most accounts one pass evaluates. The next pass continues after the last one. */
export const MAX_UPTIME_ACCOUNTS_PER_PASS = 100

/** Most checks and engine targets of one account in one pass. */
export const MAX_UPTIME_CHECKS_PER_ACCOUNT = 1000
export const MAX_UPTIME_TARGETS_PER_ACCOUNT = 2000

function toRuleSpec(record: RuleRecord): UptimeRuleSpec {
    return {
        id: record.id,
        kind: record.kind,
        threshold: record.threshold,
        nodeId: record.node_id,
        checkName: record.check_name,
        noData: record.no_data,
    }
}

function toCheckFacts(record: CheckRecord): UptimeCheckFacts {
    return {
        id: record.id,
        nodeId: record.node_id,
        nodeName: record.node_name,
        name: record.name,
        up: record.state === 'up',
        checkedAt: record.checked_at,
        staleAfterSeconds: record.stale_after_seconds,
        httpStatus: record.http_status,
        tlsError: record.tls_error,
        certNotAfter: record.cert_not_after,
    }
}

/**
 * Evaluates the uptime alert rules through the shared alert engine. Every enabled rule on every check it covers is one
 * incident, so a recovery, the no-data policy, snoozes and the delivery channels are the engine's. All state lives in the
 * database and the engine ignores an observation that is not newer than the last applied one, so any number of workers
 * and restarts agree.
 */
@Injectable()
export class UptimeRuleWorker implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(UptimeRuleWorker.name)
    private readonly task = new PeriodicTask(
        'Uptime rule evaluation',
        UPTIME_RULE_INTERVAL_MS,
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
     * Evaluates the next batch of accounts that have enabled rules or open uptime incidents.
     * @param now Epoch milliseconds of this pass, injectable for tests.
     * @returns The number of evaluated accounts.
     */
    async evaluateDue(now: number): Promise<number> {
        const accounts = await this.nextAccounts()
        for (const userId of accounts) {
            try {
                await this.evaluateAccount(userId, now)
            } catch (error) {
                this.logger.warn('An uptime rule evaluation failed. ' + (error instanceof Error ? error.message : ''))
            }
        }
        return accounts.length
    }

    /**
     * Evaluates every rule of one account and closes the incidents that no rule and check pair backs any more.
     * @param userId Owner account.
     * @param now Epoch milliseconds.
     */
    async evaluateAccount(userId: string, now: number): Promise<void> {
        const [rules, checks] = await Promise.all([this.rules(userId), this.checks(userId)])
        const targets = uptimeTargets(rules, checks)
            .sort((left, right) => (left.rule < right.rule ? -1 : left.rule > right.rule ? 1 : 0))
            .slice(0, MAX_UPTIME_TARGETS_PER_ACCOUNT)
        await this.engine.apply(userId, targets, now)
        await this.closeOrphans(userId, new Set(targets.map((target) => target.rule)), now)
    }

    private async closeOrphans(userId: string, expected: ReadonlySet<string>, now: number): Promise<void> {
        const keys = await ruleIncidentKeys(this.database.pool, userId, UPTIME_ALERT_RULE_PREFIX, false)
        const orphans = keys.filter((key) => !expected.has(key))
        if (!orphans.length) return
        await closeIncidents(this.engine, userId, orphans, now)
        const existing = await this.ruleIds(userId)
        await forgetIncidents(
            this.engine,
            userId,
            orphans.filter((key) => !existing.has(ruleIdOfKey(key) ?? '')),
        )
    }

    private async ruleIds(userId: string): Promise<Set<string>> {
        const { rows } = await this.database.pool.query<{ id: string }>(
            'SELECT id FROM monitor_uptime_rule WHERE user_id = $1',
            [userId],
        )
        return new Set(rows.map((row) => row.id))
    }

    private async nextAccounts(): Promise<string[]> {
        const page = await nextAccountPage(
            (after) => this.accountsAfter(after),
            this.cursor,
            MAX_UPTIME_ACCOUNTS_PER_PASS,
        )
        this.cursor = page.cursor
        return page.accounts
    }

    private async accountsAfter(after: string): Promise<string[]> {
        const { rows } = await this.database.pool.query<{ user_id: string }>(
            `SELECT user_id FROM (
                 SELECT user_id FROM monitor_uptime_rule WHERE enabled
                 UNION
                 SELECT user_id FROM monitor_alert_state
                 WHERE rule_key LIKE $3 AND state IN ('pending', 'firing')
             ) due WHERE user_id > $1 ORDER BY user_id LIMIT $2`,
            [after, MAX_UPTIME_ACCOUNTS_PER_PASS, `${UPTIME_ALERT_RULE_PREFIX}%`],
        )
        return rows.map((row) => row.user_id)
    }

    private async rules(userId: string): Promise<UptimeRuleSpec[]> {
        const { rows } = await this.database.pool.query<RuleRecord>(
            `SELECT id, kind, threshold, node_id, check_name, no_data FROM monitor_uptime_rule
             WHERE user_id = $1 AND enabled ORDER BY id`,
            [userId],
        )
        return rows.map(toRuleSpec)
    }

    private async checks(userId: string): Promise<UptimeCheckFacts[]> {
        const { rows } = await this.database.pool.query<CheckRecord>(
            `SELECT c.id, c.node_id, n.name AS node_name, c.name, c.state, c.checked_at, c.stale_after_seconds,
                    c.http_status, c.tls_error, c.cert_not_after
             FROM monitor_uptime_check c JOIN monitor_node n ON n.id = c.node_id
             WHERE n.user_id = $1 ORDER BY c.id LIMIT $2`,
            [userId, MAX_UPTIME_CHECKS_PER_ACCOUNT],
        )
        return rows.map(toCheckFacts)
    }
}
