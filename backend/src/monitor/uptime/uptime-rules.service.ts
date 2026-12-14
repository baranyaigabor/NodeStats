import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import {
    UPTIME_ALERT_RULE_PREFIX,
    UPTIME_MAX_RULES,
    type UptimeRule,
    type UptimeRuleInput,
    type UptimeRuleKind,
    type UptimeRuleList,
    type AlertNoDataBehavior,
} from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { AlertEngine } from '../alerts/alert-engine.js'
import { toIso } from '../event-support/iso.js'
import { requireOwnedNode } from '../event-support/owned-node.js'
import { closeIncidents, forgetIncidents, ruleIncidentKeys } from '../event-support/rule-incidents.js'
import { ruleIdOfKey } from './uptime-rule-targets.js'

type RuleRecord = {
    id: string
    kind: UptimeRuleKind
    threshold: number
    node_id: string | null
    check_name: string | null
    no_data: AlertNoDataBehavior
    enabled: boolean
    created_at: Date
    updated_at: Date
}

const RULE_COLUMNS = 'id, kind, threshold, node_id, check_name, no_data, enabled, created_at, updated_at'

function thresholdOf(input: UptimeRuleInput): number {
    return input.kind === 'tls-expiry' ? input.daysBefore : input.downMinutes
}

function toRule(record: RuleRecord): UptimeRule {
    const tls = record.kind === 'tls-expiry'
    return {
        id: record.id,
        kind: record.kind,
        daysBefore: tls ? record.threshold : null,
        downMinutes: tls ? null : record.threshold,
        nodeId: record.node_id,
        checkName: record.check_name,
        noData: record.no_data,
        enabled: record.enabled,
        createdAt: toIso(record.created_at),
        updatedAt: toIso(record.updated_at),
    }
}

/** Manages the uptime alert rules of an account and closes the incidents of rules that stop applying. */
@Injectable()
export class UptimeRulesService {
    constructor(
        private readonly database: DatabaseService,
        private readonly engine: AlertEngine,
    ) {}

    /**
     * Lists the rules of an account, oldest first.
     * @param userId Owner account.
     */
    async list(userId: string): Promise<UptimeRuleList> {
        const { rows } = await this.database.pool.query<RuleRecord>(
            `SELECT ${RULE_COLUMNS} FROM monitor_uptime_rule WHERE user_id = $1 ORDER BY created_at, id`,
            [userId],
        )
        return { rules: rows.map(toRule) }
    }

    /**
     * Creates a rule.
     * @param userId Owner account.
     * @param input Validated rule.
     * @throws BadRequestException When the account already has the most rules.
     * @throws NotFoundException When the node of the rule is not the account's.
     */
    async create(userId: string, input: UptimeRuleInput): Promise<UptimeRule> {
        await this.assertScope(userId, input)
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended('uptime-rule:' || $1, 0))", [userId])
            const { rows: counted } = await client.query<{ count: string }>(
                'SELECT count(*) FROM monitor_uptime_rule WHERE user_id = $1',
                [userId],
            )
            if (Number(counted[0]?.count ?? 0) >= UPTIME_MAX_RULES)
                throw new BadRequestException(`An account can have at most ${UPTIME_MAX_RULES} uptime rules.`)
            const { rows } = await client.query<RuleRecord>(
                `INSERT INTO monitor_uptime_rule (user_id, kind, threshold, node_id, check_name, no_data, enabled)
                 VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${RULE_COLUMNS}`,
                [userId, input.kind, thresholdOf(input), input.nodeId, input.checkName, input.noData, input.enabled],
            )
            await client.query('COMMIT')
            return toRule(rows[0] as RuleRecord)
        } catch (error) {
            await client.query('ROLLBACK')
            throw error
        } finally {
            client.release()
        }
    }

    /**
     * Replaces a rule. Incidents of a rule that was disabled or changed its kind are closed with a recovery.
     * @param userId Owner account.
     * @param id Rule id.
     * @param input Validated rule.
     * @param now Epoch milliseconds, injectable for tests.
     * @throws NotFoundException When the rule or its node is not the account's.
     */
    async update(userId: string, id: string, input: UptimeRuleInput, now = Date.now()): Promise<UptimeRule> {
        await this.assertScope(userId, input)
        const existing = await this.find(userId, id)
        const keys = await this.keysOf(userId, id)
        const reset = !input.enabled || existing.kind !== input.kind
        if (reset) await closeIncidents(this.engine, userId, keys, now)
        const { rows } = await this.database.pool.query<RuleRecord>(
            `UPDATE monitor_uptime_rule
             SET kind = $3, threshold = $4, node_id = $5, check_name = $6, no_data = $7, enabled = $8, updated_at = now()
             WHERE id = $1 AND user_id = $2 RETURNING ${RULE_COLUMNS}`,
            [id, userId, input.kind, thresholdOf(input), input.nodeId, input.checkName, input.noData, input.enabled],
        )
        return toRule(rows[0] as RuleRecord)
    }

    /**
     * Deletes a rule and closes its incidents with a recovery.
     * @param userId Owner account.
     * @param id Rule id.
     * @param now Epoch milliseconds, injectable for tests.
     * @throws NotFoundException When the rule is not the account's.
     */
    async remove(userId: string, id: string, now = Date.now()): Promise<void> {
        await this.find(userId, id)
        const keys = await this.keysOf(userId, id)
        await closeIncidents(this.engine, userId, keys, now)
        await forgetIncidents(this.engine, userId, keys)
        await this.database.pool.query('DELETE FROM monitor_uptime_rule WHERE id = $1 AND user_id = $2', [id, userId])
    }

    private async assertScope(userId: string, input: UptimeRuleInput): Promise<void> {
        if (input.nodeId !== null) await requireOwnedNode(this.database.pool, userId, input.nodeId)
    }

    private async find(userId: string, id: string): Promise<RuleRecord> {
        const { rows } = await this.database.pool.query<RuleRecord>(
            `SELECT ${RULE_COLUMNS} FROM monitor_uptime_rule WHERE id = $1 AND user_id = $2`,
            [id, userId],
        )
        const record = rows[0]
        if (!record) throw new NotFoundException('Rule not found')
        return record
    }

    private async keysOf(userId: string, ruleId: string): Promise<string[]> {
        const keys = await ruleIncidentKeys(this.database.pool, userId, UPTIME_ALERT_RULE_PREFIX, false)
        return keys.filter((key) => ruleIdOfKey(key) === ruleId)
    }
}
