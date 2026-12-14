import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import {
    AUDIT_ALERT_RULE_PREFIX,
    AUDIT_MAX_RULES,
    type AlertNoDataBehavior,
    type AuditBurstKind,
    type AuditEventService,
    type AuditRule,
    type AuditRuleInput,
    type AuditRuleList,
} from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { AlertEngine } from '../alerts/alert-engine.js'
import { toIso } from '../event-support/iso.js'
import { requireOwnedNode } from '../event-support/owned-node.js'
import { closeIncidents, forgetIncidents, ruleIncidentKeys } from '../event-support/rule-incidents.js'

type RuleRecord = {
    id: string
    kinds: AuditBurstKind[]
    services: AuditEventService[]
    threshold: number
    window_minutes: number
    node_id: string | null
    no_data: AlertNoDataBehavior
    enabled: boolean
    created_at: Date
    updated_at: Date
}

const RULE_COLUMNS = 'id, kinds, services, threshold, window_minutes, node_id, no_data, enabled, created_at, updated_at'

function toRule(record: RuleRecord): AuditRule {
    return {
        id: record.id,
        threshold: record.threshold,
        windowMinutes: record.window_minutes,
        kinds: record.kinds,
        services: record.services,
        nodeId: record.node_id,
        noData: record.no_data,
        enabled: record.enabled,
        createdAt: toIso(record.created_at),
        updatedAt: toIso(record.updated_at),
    }
}

/** Manages the failed authentication burst rules of an account and closes the incidents of rules that stop applying. */
@Injectable()
export class AuditRulesService {
    constructor(
        private readonly database: DatabaseService,
        private readonly engine: AlertEngine,
    ) {}

    /**
     * Lists the rules of an account, oldest first.
     * @param userId Owner account.
     */
    async list(userId: string): Promise<AuditRuleList> {
        const { rows } = await this.database.pool.query<RuleRecord>(
            `SELECT ${RULE_COLUMNS} FROM monitor_audit_rule WHERE user_id = $1 ORDER BY created_at, id`,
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
    async create(userId: string, input: AuditRuleInput): Promise<AuditRule> {
        await this.assertScope(userId, input)
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended('audit-rule:' || $1, 0))", [userId])
            const { rows: counted } = await client.query<{ count: string }>(
                'SELECT count(*) FROM monitor_audit_rule WHERE user_id = $1',
                [userId],
            )
            if (Number(counted[0]?.count ?? 0) >= AUDIT_MAX_RULES)
                throw new BadRequestException(`An account can have at most ${AUDIT_MAX_RULES} authentication rules.`)
            const { rows } = await client.query<RuleRecord>(
                `INSERT INTO monitor_audit_rule
                     (user_id, kinds, services, threshold, window_minutes, node_id, no_data, enabled)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${RULE_COLUMNS}`,
                [
                    userId,
                    input.kinds,
                    input.services,
                    input.threshold,
                    input.windowMinutes,
                    input.nodeId,
                    input.noData,
                    input.enabled,
                ],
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
     * Replaces a rule. Incidents of a rule that was disabled are closed with a recovery.
     * @param userId Owner account.
     * @param id Rule id.
     * @param input Validated rule.
     * @param now Epoch milliseconds, injectable for tests.
     * @throws NotFoundException When the rule or its node is not the account's.
     */
    async update(userId: string, id: string, input: AuditRuleInput, now = Date.now()): Promise<AuditRule> {
        await this.assertScope(userId, input)
        await this.assertExists(userId, id)
        if (!input.enabled) await closeIncidents(this.engine, userId, await this.keysOf(userId, id), now)
        const { rows } = await this.database.pool.query<RuleRecord>(
            `UPDATE monitor_audit_rule
             SET kinds = $3, services = $4, threshold = $5, window_minutes = $6, node_id = $7, no_data = $8,
                 enabled = $9, updated_at = now()
             WHERE id = $1 AND user_id = $2 RETURNING ${RULE_COLUMNS}`,
            [
                id,
                userId,
                input.kinds,
                input.services,
                input.threshold,
                input.windowMinutes,
                input.nodeId,
                input.noData,
                input.enabled,
            ],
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
        await this.assertExists(userId, id)
        const keys = await this.keysOf(userId, id)
        await closeIncidents(this.engine, userId, keys, now)
        await forgetIncidents(this.engine, userId, keys)
        await this.database.pool.query('DELETE FROM monitor_audit_rule WHERE id = $1 AND user_id = $2', [id, userId])
    }

    private async assertScope(userId: string, input: AuditRuleInput): Promise<void> {
        if (input.nodeId !== null) await requireOwnedNode(this.database.pool, userId, input.nodeId)
    }

    private async assertExists(userId: string, id: string): Promise<void> {
        const { rowCount } = await this.database.pool.query(
            'SELECT 1 FROM monitor_audit_rule WHERE id = $1 AND user_id = $2',
            [id, userId],
        )
        if (!rowCount) throw new NotFoundException('Rule not found')
    }

    private async keysOf(userId: string, ruleId: string): Promise<string[]> {
        return ruleIncidentKeys(this.database.pool, userId, `${AUDIT_ALERT_RULE_PREFIX}${ruleId}:`, false)
    }
}
