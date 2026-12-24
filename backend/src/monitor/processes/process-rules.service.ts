import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import {
    PROCESS_ALERT_RULE_PREFIX,
    PROCESS_RULE_MAX_RULES,
    ProcessRuleInputSchema,
    type ProcessRule,
    type ProcessRuleInput,
    type ProcessRuleList,
    type ProcessRuleUpdate,
} from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { AlertEngine } from '../alerts/alert-engine.js'
import { toIso } from '../event-support/iso.js'
import { requireOwnedNode } from '../event-support/owned-node.js'
import { parseRequest } from '../event-support/request-parse.js'
import { closeIncidents, forgetIncidents, ruleIncidentKeys } from '../event-support/rule-incidents.js'
import { ProcessRulesStore, type ProcessRuleRecord } from './process-rules.store.js'

function toRule(record: ProcessRuleRecord): ProcessRule {
    return {
        id: record.id,
        nodeId: record.node_id,
        processName: record.process_name,
        kind: record.kind,
        threshold: record.threshold,
        durationMinutes: record.duration_minutes,
        noData: record.no_data,
        enabled: record.enabled,
        confirmed: record.confirmed,
        seenAt: record.seen_at ? toIso(record.seen_at) : null,
        createdAt: toIso(record.created_at),
        updatedAt: toIso(record.updated_at),
    }
}

/** Manages process alert rules of an account and closes incidents when rules are disabled, changed, or deleted. */
@Injectable()
export class ProcessRulesService {
    constructor(
        private readonly database: DatabaseService,
        private readonly store: ProcessRulesStore,
        private readonly engine: AlertEngine,
    ) {}

    /** Lists the process alert rules of an account, optionally filtered by owned node. */
    async list(userId: string, nodeId?: string): Promise<ProcessRuleList> {
        if (nodeId) await requireOwnedNode(this.database.pool, userId, nodeId)
        const rows = await this.store.list(userId, nodeId)
        return { rules: rows.map(toRule) }
    }

    /**
     * Creates a process alert rule for an owned node.
     * @throws BadRequestException When the account already has {@link PROCESS_RULE_MAX_RULES} rules.
     * @throws NotFoundException When `nodeId` does not belong to `userId`.
     */
    async create(userId: string, input: ProcessRuleInput): Promise<ProcessRule> {
        await requireOwnedNode(this.database.pool, userId, input.nodeId)
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            await client.query("SELECT pg_advisory_xact_lock(hashtextextended('process-rule:' || $1, 0))", [userId])
            const count = await this.store.countForUser(client, userId)
            if (count >= PROCESS_RULE_MAX_RULES) {
                throw new BadRequestException(`An account can have at most ${PROCESS_RULE_MAX_RULES} process rules.`)
            }
            const created = await this.store.insert(client, userId, {
                nodeId: input.nodeId,
                processName: input.processName,
                kind: input.kind,
                threshold: input.kind === 'notRunning' ? null : input.threshold,
                durationMinutes: input.durationMinutes,
                noData: input.noData,
                enabled: input.enabled,
                confirmed: input.confirmed,
            })
            await client.query('COMMIT')
            return toRule(created)
        } catch (error) {
            await client.query('ROLLBACK')
            throw error
        } finally {
            client.release()
        }
    }

    /**
     * Partially updates an owned process alert rule and re-validates the merged rule definition.
     * Closes open incidents when disabled or when the kind, node, or watched process changes.
     */
    async update(userId: string, id: string, patch: ProcessRuleUpdate, now = Date.now()): Promise<ProcessRule> {
        const existing = await this.store.find(userId, id)
        if (!existing) throw new NotFoundException('Rule not found')

        const nextKind = patch.kind ?? existing.kind
        const mergedRaw = {
            kind: nextKind,
            nodeId: patch.nodeId ?? existing.node_id,
            processName: patch.processName ?? existing.process_name,
            threshold:
                patch.threshold !== undefined
                    ? patch.threshold
                    : nextKind === 'notRunning'
                      ? null
                      : existing.threshold !== null
                        ? existing.threshold
                        : undefined,
            durationMinutes: patch.durationMinutes ?? existing.duration_minutes,
            noData: patch.noData ?? existing.no_data,
            enabled: patch.enabled ?? existing.enabled,
            confirmed: patch.confirmed ?? existing.confirmed,
        }
        const merged = parseRequest(ProcessRuleInputSchema, mergedRaw)
        await requireOwnedNode(this.database.pool, userId, merged.nodeId)

        const targetChanged = existing.node_id !== merged.nodeId || existing.process_name !== merged.processName
        const kindChanged = existing.kind !== merged.kind
        const shouldClose = !merged.enabled || targetChanged || kindChanged
        if (shouldClose) {
            await closeIncidents(this.engine, userId, await this.keysOf(userId, id), now)
        }
        const updated = await this.store.update(userId, id, {
            nodeId: merged.nodeId,
            processName: merged.processName,
            kind: merged.kind,
            threshold: merged.kind === 'notRunning' ? null : merged.threshold,
            durationMinutes: merged.durationMinutes,
            noData: merged.noData,
            enabled: merged.enabled,
            confirmed: merged.confirmed,
            resetSeen: targetChanged,
            resetRestarts: targetChanged || kindChanged,
        })
        if (!updated) throw new NotFoundException('Rule not found')
        return toRule(updated)
    }

    /** Deletes an owned rule and closes and forgets all of its incidents. */
    async remove(userId: string, id: string, now = Date.now()): Promise<void> {
        const existing = await this.store.find(userId, id)
        if (!existing) throw new NotFoundException('Rule not found')
        const keys = await this.keysOf(userId, id)
        await closeIncidents(this.engine, userId, keys, now)
        await forgetIncidents(this.engine, userId, keys)
        await this.store.remove(userId, id)
    }

    private async keysOf(userId: string, ruleId: string): Promise<string[]> {
        return ruleIncidentKeys(this.database.pool, userId, `${PROCESS_ALERT_RULE_PREFIX}${ruleId}:`, false)
    }
}
