import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import {
    HARDWARE_HEALTH_SECTION,
    SERVER_HOST_ALERT_RULES,
    hardwareHealthRuleKey,
    alertNoDataBehaviorSchema,
    serverHostAlertRuleSchema,
    type AlertNoDataBehavior,
    type AlertState,
    type ServerHostAlertRule,
} from '@fullstack-starter/shared'
import { normalizeAlertPreferences, type AlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import { z } from 'zod'
import { DatabaseService } from '../../database/database.service.js'
import { AlertEngine } from './alert-engine.js'
import type { AlertTarget } from './alert-types.js'
import {
    EVALUATION_INTERVAL_MS,
    enabledHostRules,
    hostRuleParams,
    observeHostRule,
    type HostNodeSnapshot,
} from './host-observations.js'
import {
    disabledHealthRules,
    enabledHealthChecks,
    healthRuleParams,
    observeHealthRule,
    toHealthSnapshot,
    type HealthNodeSnapshot,
    type HealthSectionRow,
} from './health-observations.js'
import { PeriodicTask } from './periodic-task.js'

type DueAccount = { user_id: string; preferences: unknown; no_data: unknown }

type NodeRow = {
    id: string
    name: string
    last_seen: Date | null
    sample_at: Date | null
    refresh_interval_ms: number | null
    cpu: number | null
    gpu: number | null
    memory: number | null
    storage: number | null
    upload: number | null
    download: number | null
}

export const MAX_ACCOUNTS_PER_PASS = 25
export const MAX_NODES_PER_ACCOUNT = 512

const HEALTH_SECTION_SQL = `SELECT s.node_id, n.name AS node_name, s.payload, s.status, s.tier, s.collected_at, s.interval_ms
    FROM monitor_node_section s JOIN monitor_node n ON n.id = s.node_id
    WHERE s.user_id=$1 AND s.name=$2 AND s.payload IS NOT NULL ORDER BY s.node_id LIMIT $3`

const noDataSchema = z.partialRecord(serverHostAlertRuleSchema, alertNoDataBehaviorSchema)

const readingColumn = (path: string) => `(jsonb_path_query_first(metrics, '${path}') #>> '{}')::float8`
const GPU_PATHS = [
    '$[*] ? (@.key == "gpu.usage" && @.unit == "%" && @.value.type() == "number").value',
    '$[*] ? (@.group == "gpu" && @.key like_regex "[.]usage$" && @.unit == "%" && @.value.type() == "number").value',
    '$[*] ? (@.group == "gpu" && @.unit == "%" && @.value.type() == "number").value',
]
const NODE_SNAPSHOT_SQL = `SELECT id, name, last_seen, sample_at, refresh_interval_ms,
    ${readingColumn('$[*] ? (@.key == "cpu.usage" && @.unit == "%" && @.value.type() == "number").value')} AS cpu,
    COALESCE(${GPU_PATHS.map(readingColumn).join(', ')}) AS gpu,
    ${readingColumn('$[*] ? (@.key == "memory.usage" && @.unit == "%" && @.value.type() == "number").value')} AS memory,
    ${readingColumn('$[*] ? (@.group == "storage" && @.key like_regex "[.]usage$" && @.unit == "%" && @.value.type() == "number").value')} AS storage,
    ${readingColumn('$[*] ? (@.key == "network.upload" && @.unit == "B/s" && @.value.type() == "number").value')} AS upload,
    ${readingColumn('$[*] ? (@.key == "network.download" && @.unit == "B/s" && @.value.type() == "number").value')} AS download
    FROM monitor_node WHERE user_id=$1 ORDER BY id LIMIT $2`

function toSnapshot(row: NodeRow): HostNodeSnapshot {
    return {
        id: row.id,
        name: row.name,
        lastSeen: row.last_seen?.getTime() ?? null,
        sampleAt: row.sample_at?.getTime() ?? null,
        refreshIntervalMs: row.refresh_interval_ms,
        readings: {
            cpu: row.cpu,
            gpu: row.gpu,
            memory: row.memory,
            storage: row.storage,
            upload: row.upload,
            download: row.download,
        },
    }
}

function hostTargets(
    nodes: readonly HostNodeSnapshot[],
    preferences: AlertPreferences,
    noData: Partial<Record<ServerHostAlertRule, AlertNoDataBehavior>>,
): AlertTarget[] {
    const rules = enabledHostRules(preferences)
    return nodes.flatMap((node) =>
        rules.map((rule) => ({
            rule,
            nodeId: node.id,
            nodeName: node.name,
            params: hostRuleParams(rule, preferences, noData),
            observe: (previous, now) => observeHostRule(rule, node, preferences, previous, now),
        })),
    )
}

function healthTargets(nodes: readonly HealthNodeSnapshot[], preferences: AlertPreferences): AlertTarget[] {
    const checks = enabledHealthChecks(preferences)
    return nodes.flatMap((node) =>
        checks.map((checkId) => ({
            rule: hardwareHealthRuleKey(checkId),
            nodeId: node.nodeId,
            nodeName: node.nodeName,
            params: healthRuleParams(),
            observe: (_previous: AlertState, now: number) => observeHealthRule(checkId, node, now),
        })),
    )
}

/**
 * Server side evaluator of the host alert rules for accounts that enabled server evaluation. Each due account is
 * claimed through its `next_evaluation_at`, so any number of server processes share the work without evaluating an
 * account twice at the same time. All state lives in the database, a restart resumes where the last pass stopped.
 */
@Injectable()
export class AlertEvaluator implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(AlertEvaluator.name)
    private readonly task = new PeriodicTask('Alert evaluation', EVALUATION_INTERVAL_MS, () => this.tick(), this.logger)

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
        const now = Date.now()
        await this.evaluateDue(now)
        for (const userId of await this.engine.accountsWithEndedSnooze(now))
            await this.engine.remindAfterSnooze(userId, now)
    }

    /**
     * Claims the accounts that are due and evaluates them.
     * @param now Epoch milliseconds of this pass, injectable for tests.
     * @returns The number of evaluated accounts.
     */
    async evaluateDue(now: number): Promise<number> {
        const accounts = await this.claim(now)
        for (const account of accounts) {
            try {
                await this.evaluateAccount(account, now)
            } catch (error) {
                this.logger.warn('An account evaluation failed. ' + (error instanceof Error ? error.message : ''))
            }
        }
        return accounts.length
    }

    private async claim(now: number): Promise<DueAccount[]> {
        const { rows } = await this.database.pool.query<DueAccount>(
            `WITH due AS (
                 SELECT user_id FROM monitor_alert_settings
                 WHERE server_evaluation AND next_evaluation_at <= $1
                 ORDER BY next_evaluation_at, user_id LIMIT $2 FOR UPDATE SKIP LOCKED
             )
             UPDATE monitor_alert_settings s
             SET next_evaluation_at = $1::timestamptz + ($3::int * interval '1 millisecond')
             FROM due WHERE s.user_id = due.user_id
             RETURNING s.user_id, s.preferences, s.no_data`,
            [new Date(now), MAX_ACCOUNTS_PER_PASS, EVALUATION_INTERVAL_MS],
        )
        return rows
    }

    private async evaluateAccount(account: DueAccount, now: number): Promise<void> {
        const preferences = normalizeAlertPreferences(
            account.preferences as Parameters<typeof normalizeAlertPreferences>[0],
        )
        const noData = noDataSchema.catch({}).parse(account.no_data)
        const { rows } = await this.database.pool.query<NodeRow>(NODE_SNAPSHOT_SQL, [
            account.user_id,
            MAX_NODES_PER_ACCOUNT,
        ])
        const { rows: sections } = await this.database.pool.query<HealthSectionRow>(HEALTH_SECTION_SQL, [
            account.user_id,
            HARDWARE_HEALTH_SECTION,
            MAX_NODES_PER_ACCOUNT,
        ])
        await this.engine.apply(
            account.user_id,
            [
                ...hostTargets(rows.map(toSnapshot), preferences, noData),
                ...healthTargets(sections.map(toHealthSnapshot), preferences),
            ],
            now,
        )
        const enabled = new Set<string>(enabledHostRules(preferences))
        await this.engine.retire(
            account.user_id,
            [...SERVER_HOST_ALERT_RULES.filter((rule) => !enabled.has(rule)), ...disabledHealthRules(preferences)],
            now,
        )
    }
}
