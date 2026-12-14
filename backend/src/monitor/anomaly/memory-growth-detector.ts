import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import { memoryGrowthRuleKey, type MemoryGrowthConfig } from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { AlertEngine } from '../alerts/alert-engine.js'
import { stateKey } from '../alerts/state-repository.js'
import type { AlertTarget } from '../alerts/alert-types.js'
import { PeriodicTask } from '../alerts/periodic-task.js'
import { RULE_COLUMNS, toMemoryGrowthConfig, type StoredMemoryRule } from './anomaly-rules.service.js'
import { MemoryAnalysis, type SubjectAssessment } from './memory-analysis.js'
import { MEMORY_EVALUATION_INTERVAL_MS, MISSED_EVALUATIONS_ALLOWED, observeMemoryGrowth } from './memory-observation.js'
import { closingTargets, openMemoryIncidents } from './memory-incidents.js'

/** How often the detector looks for accounts that are due. */
export const DETECTOR_TICK_MS = 30_000

/** Most accounts one pass claims. */
export const MAX_RULES_PER_PASS = 10

/** Most nodes of one account that are evaluated. */
export const MAX_NODES_PER_RULE = 512

/** Most targets one transaction of the alert engine receives. */
export const TARGETS_PER_APPLY = 200

const VANISHED_DETAIL = 'The workload or process no longer reports its memory.'
const MS_PER_MINUTE = 60_000

type NodeRow = { id: string; name: string }

function targetOf(node: NodeRow, entry: SubjectAssessment, config: MemoryGrowthConfig): AlertTarget {
    return {
        rule: memoryGrowthRuleKey(entry.subject.id),
        nodeId: node.id,
        nodeName: node.name,
        params: {
            forDurationMs: config.confirmMinutes * MS_PER_MINUTE,
            maxGapMs: MEMORY_EVALUATION_INTERVAL_MS * (1 + MISSED_EVALUATIONS_ALLOWED),
            noData: config.noData,
        },
        observe: (previous, now) =>
            observeMemoryGrowth(entry.assessment, entry.subject, entry.parameters, previous, now),
    }
}

/**
 * Evaluates the memory growth rule of every enabled account against the stored memory history and feeds the result
 * into the alert engine, so events, snoozes, deduplication, quiet hours and channels behave like every other rule.
 * Each due account is claimed through `next_evaluation_at`, so any number of server processes share the work, and all
 * state lives in the database, so a restart resumes where the last pass stopped.
 */
@Injectable()
export class MemoryGrowthDetector implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(MemoryGrowthDetector.name)
    private readonly task = new PeriodicTask(
        'Memory growth detection',
        DETECTOR_TICK_MS,
        () => this.tick(),
        this.logger,
    )

    constructor(
        private readonly database: DatabaseService,
        private readonly engine: AlertEngine,
        private readonly analysis: MemoryAnalysis,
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
     * Claims the accounts that are due and evaluates them.
     * @param now Epoch milliseconds of this pass, injectable for tests.
     * @returns The number of evaluated accounts.
     */
    async evaluateDue(now: number): Promise<number> {
        const rules = await this.claim(now)
        for (const rule of rules) {
            try {
                await this.evaluateAccount(rule.user_id, toMemoryGrowthConfig(rule), now)
            } catch (error) {
                this.logger.warn('A memory growth evaluation failed. ' + (error instanceof Error ? error.message : ''))
            }
        }
        return rules.length
    }

    private async claim(now: number): Promise<StoredMemoryRule[]> {
        const { rows } = await this.database.pool.query<StoredMemoryRule>(
            `WITH due AS (
                 SELECT user_id FROM monitor_anomaly_rule
                 WHERE enabled AND next_evaluation_at <= $1
                 ORDER BY next_evaluation_at, user_id LIMIT $2 FOR UPDATE SKIP LOCKED
             )
             UPDATE monitor_anomaly_rule r
             SET next_evaluation_at = $1::timestamptz + ($3::int * interval '1 millisecond')
             FROM due WHERE r.user_id = due.user_id
             RETURNING r.user_id, ${RULE_COLUMNS.split(', ')
                 .map((column) => 'r.' + column)
                 .join(', ')}`,
            [new Date(now), MAX_RULES_PER_PASS, MEMORY_EVALUATION_INTERVAL_MS],
        )
        return rows
    }

    private async evaluateAccount(userId: string, config: MemoryGrowthConfig, now: number): Promise<void> {
        const { rows: nodes } = await this.database.pool.query<NodeRow>(
            'SELECT id, name FROM monitor_node WHERE user_id=$1 ORDER BY id LIMIT $2',
            [userId, MAX_NODES_PER_RULE],
        )
        const targets: AlertTarget[] = []
        for (const node of nodes)
            for (const entry of await this.analysis.assessNode(node.id, config, now))
                targets.push(targetOf(node, entry, config))
        for (let start = 0; start < targets.length; start += TARGETS_PER_APPLY)
            await this.engine.apply(userId, targets.slice(start, start + TARGETS_PER_APPLY), now)
        await this.closeVanished(
            userId,
            nodes.map(({ id }) => id),
            targets,
            now,
        )
    }

    private async closeVanished(
        userId: string,
        nodeIds: readonly string[],
        targets: readonly AlertTarget[],
        now: number,
    ): Promise<void> {
        const current = new Set(targets.map(({ rule, nodeId }) => stateKey(rule, nodeId)))
        const open = await openMemoryIncidents(this.database.pool, userId)
        const evaluated = new Set(nodeIds)
        const vanished = open.filter(
            ({ rule, nodeId }) => evaluated.has(nodeId) && !current.has(stateKey(rule, nodeId)),
        )
        if (vanished.length) await this.engine.apply(userId, closingTargets(vanished, VANISHED_DETAIL), now)
    }
}
