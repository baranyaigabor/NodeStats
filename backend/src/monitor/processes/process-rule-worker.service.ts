import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'
import { PROCESS_ALERT_RULE_PREFIX } from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { AlertEngine } from '../alerts/alert-engine.js'
import type { AlertTarget } from '../alerts/alert-types.js'
import { PeriodicTask } from '../alerts/periodic-task.js'
import { nextAccountPage } from '../event-support/account-paging.js'
import { closeIncidents, forgetIncidents, ruleIncidentKeys } from '../event-support/rule-incidents.js'
import { MonitorService } from '../monitor.service.js'
import {
    evaluateProcessRule,
    parseRestartState,
    processRuleIdOfKey,
    type ProcessRuleSpec,
} from './process-rule-targets.js'
import { ProcessRulesStore, type ProcessRuleRecord } from './process-rules.store.js'

/** Pause between two evaluation passes. */
export const PROCESS_RULE_INTERVAL_MS = 30_000

/** Most accounts one pass evaluates. The next pass continues after the last one. */
export const MAX_PROCESS_ACCOUNTS_PER_PASS = 100

/** Most engine targets of one account in one pass. */
export const MAX_PROCESS_TARGETS_PER_ACCOUNT = 200

function toRuleSpec(record: ProcessRuleRecord): ProcessRuleSpec {
    return {
        id: record.id,
        nodeId: record.node_id,
        processName: record.process_name,
        kind: record.kind,
        threshold: record.threshold,
        durationMinutes: record.duration_minutes,
        noData: record.no_data,
        confirmed: record.confirmed,
        seenAt: record.seen_at,
        restartState: parseRestartState(record.restart_timestamps),
    }
}

/**
 * Evaluates process alert rules through the shared alert engine and registers `monitor_process_rule` as a watch-list
 * provider with {@link MonitorService} so agents automatically collect `watchedProcesses` for enabled rules.
 */
@Injectable()
export class ProcessRuleWorker implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(ProcessRuleWorker.name)
    private readonly task = new PeriodicTask(
        'Process rule evaluation',
        PROCESS_RULE_INTERVAL_MS,
        () => this.tick(),
        this.logger,
    )
    private cursor = ''
    private registered = false

    constructor(
        private readonly database: DatabaseService,
        private readonly store: ProcessRulesStore,
        private readonly engine: AlertEngine,
        private readonly moduleRef: ModuleRef,
    ) {}

    onModuleInit() {
        this.registerWatchProvider()
        this.task.start()
    }

    onModuleDestroy() {
        this.task.stop()
    }

    private registerWatchProvider(): void {
        if (this.registered) return
        try {
            const monitor = this.moduleRef.get(MonitorService, { strict: false })
            if (monitor && typeof monitor.registerProcessWatchProvider === 'function') {
                monitor.registerProcessWatchProvider((nodeId, client) => this.store.watchedProcessNames(client, nodeId))
                this.registered = true
            }
        } catch {
            // Standalone unit/contract contexts may boot ProcessesModule without MonitorModule.
        }
    }

    private async tick(): Promise<void> {
        await this.evaluateDue(Date.now())
    }

    /**
     * Evaluates the next batch of accounts that have enabled process rules or open `process:` incidents.
     * @param now Epoch milliseconds of this pass, injectable for tests.
     */
    async evaluateDue(now: number): Promise<number> {
        const accounts = await this.nextAccounts()
        for (const userId of accounts) {
            try {
                await this.evaluateAccount(userId, now)
            } catch (error) {
                this.logger.warn('A process rule evaluation failed. ' + (error instanceof Error ? error.message : ''))
            }
        }
        return accounts.length
    }

    /**
     * Evaluates every enabled process rule of one account and closes incidents that no active rule backs any more.
     * @param userId Owner account.
     * @param now Epoch milliseconds.
     */
    async evaluateAccount(userId: string, now: number): Promise<void> {
        const rules = (await this.store.enabledRules(userId)).map(toRuleSpec)
        const nodeIds = [...new Set(rules.map((rule) => rule.nodeId))]
        const factsByNode = await this.store.nodeSectionFacts(userId, nodeIds)

        const targets: AlertTarget[] = []
        const seenUpdates: { id: string; at: Date }[] = []
        const restartUpdates: { id: string; state: ReturnType<typeof parseRestartState> }[] = []

        for (const rule of rules) {
            const evaluated = evaluateProcessRule(rule, factsByNode.get(rule.nodeId), now)
            if (evaluated.markSeenAt) seenUpdates.push({ id: rule.id, at: evaluated.markSeenAt })
            if (evaluated.nextRestartState) restartUpdates.push({ id: rule.id, state: evaluated.nextRestartState })
            if (evaluated.target) targets.push(evaluated.target)
        }

        for (const update of seenUpdates) await this.store.markSeen(update.id, update.at)
        for (const update of restartUpdates) await this.store.saveRestartState(update.id, update.state)

        const bounded = targets
            .sort((left, right) => (left.rule < right.rule ? -1 : left.rule > right.rule ? 1 : 0))
            .slice(0, MAX_PROCESS_TARGETS_PER_ACCOUNT)

        await this.engine.apply(userId, bounded, now)
        await this.closeOrphans(userId, new Set(bounded.map((target) => target.rule)), now)
    }

    private async closeOrphans(userId: string, expected: ReadonlySet<string>, now: number): Promise<void> {
        const keys = await ruleIncidentKeys(this.database.pool, userId, PROCESS_ALERT_RULE_PREFIX, false)
        const orphans = keys.filter((key) => !expected.has(key))
        if (!orphans.length) return
        const existing = await this.store.ruleIds(userId)
        const staleOrphans = orphans.filter((key) => !existing.has(processRuleIdOfKey(key) ?? ''))
        if (staleOrphans.length) {
            await closeIncidents(this.engine, userId, staleOrphans, now)
            await forgetIncidents(this.engine, userId, staleOrphans)
        }
    }

    private async nextAccounts(): Promise<string[]> {
        const page = await nextAccountPage(
            (after) => this.store.accountsAfter(after, MAX_PROCESS_ACCOUNTS_PER_PASS),
            this.cursor,
            MAX_PROCESS_ACCOUNTS_PER_PASS,
        )
        this.cursor = page.cursor
        return page.accounts
    }
}
