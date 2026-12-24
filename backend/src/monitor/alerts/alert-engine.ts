import { Injectable, Optional } from '@nestjs/common'
import { attachAlertEvidence } from '@fullstack-starter/shared'
import type { PoolClient } from 'pg'
import { formatAlertEvent } from './alert-message.js'
import {
    ACCOUNT_NODE_KEY,
    type AlertClient,
    type AlertContext,
    type AlertEventRecord,
    type AlertTarget,
    type StoredAlertState,
} from './alert-types.js'
import { DatabaseService } from '../../database/database.service.js'
import { enqueueDeliveries, insertEvent, loadContext } from './event-repository.js'
import { EvidenceCollectorService } from './evidence/evidence-collector.service.js'
import {
    discardRuleStates,
    lockStates,
    needsWrite,
    saveStates,
    type LockedState,
    type StateWrite,
} from './state-repository.js'
import { advanceAlert, type AlertEffect, type AlertObservation } from './state-machine.js'
import { decideDelivery, type DeliveryDecision } from './suppression.js'

type IncidentRow = { rule_key: string; node_id: string | null; node_name: string | null; rule_name: string | null }

export const RETIRE_DETAIL = 'Alert rule disabled.'
const MAX_REMINDERS_PER_PASS = 200

/** Summary of one evaluation pass. */
export type AlertApplyResult = { events: number; delivered: number }

function eventKey(target: AlertTarget, episode: number, transition: string, extra?: number): string {
    return [
        target.rule,
        target.nodeId ?? ACCOUNT_NODE_KEY,
        episode,
        transition,
        ...(extra === undefined ? [] : [extra]),
    ].join('|')
}

/**
 * Durable alert engine. It owns the transactional pipeline that turns observations into state, deduplicated events and
 * queued deliveries. Every pass locks the affected state rows, so any number of workers and restarts agree on one
 * history.
 */
@Injectable()
export class AlertEngine {
    constructor(
        private readonly database: DatabaseService,
        @Optional() private readonly evidence?: EvidenceCollectorService,
    ) {}

    private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
        const client = await this.database.pool.connect()
        try {
            await client.query('BEGIN')
            const result = await work(client)
            await client.query('COMMIT')
            return result
        } catch (error) {
            await client.query('ROLLBACK')
            throw error
        } finally {
            client.release()
        }
    }

    /**
     * Evaluates targets and records the resulting transitions.
     * @param userId Owner account.
     * @param targets Rules and nodes to evaluate.
     * @param now Epoch milliseconds of this evaluation.
     */
    apply(userId: string, targets: readonly AlertTarget[], now: number): Promise<AlertApplyResult> {
        if (!targets.length) return Promise.resolve({ events: 0, delivered: 0 })
        return this.transaction(async (client) => {
            const context = await loadContext(client, userId)
            const locked = await lockStates(client, userId, targets)
            return this.advanceAll(client, userId, locked, context, now)
        })
    }

    /**
     * Closes open incidents of rules that were disabled. A firing incident ends with a recorded resolved event.
     * @param userId Owner account.
     * @param rules Rule keys that are no longer evaluated.
     * @param now Epoch milliseconds.
     * @param detail Text of the closing event, which names why the incident ended.
     */
    async retire(
        userId: string,
        rules: readonly string[],
        now: number,
        detail: string = RETIRE_DETAIL,
    ): Promise<AlertApplyResult> {
        if (!rules.length) return { events: 0, delivered: 0 }
        const { rows } = await this.database.pool.query<IncidentRow>(
            `SELECT s.rule_key, s.node_id, n.name AS node_name, p.rule->>'name' AS rule_name
             FROM monitor_alert_state s
             LEFT JOIN monitor_node n ON n.id = s.node_id
             LEFT JOIN monitor_prometheus_alert p ON 'prometheus:' || p.id::text = s.rule_key
             WHERE s.user_id=$1 AND s.rule_key = ANY($2::text[]) AND s.state IN ('pending','firing')`,
            [userId, rules],
        )
        const targets = rows.map((row) => incidentTarget(row, detail))
        return this.apply(userId, targets, now)
    }

    /**
     * Removes the incident state of rules that no longer exist.
     * @param userId Owner account.
     * @param rule Rule key.
     */
    async discard(userId: string, rule: string): Promise<void> {
        await discardRuleStates(this.database.pool, userId, rule)
    }

    /**
     * Sends the reminder of incidents that fired while a snooze was active and are still firing after it ended.
     * An incident that was already announced before the snooze is never repeated.
     * @param userId Owner account.
     * @param now Epoch milliseconds.
     */
    async remindAfterSnooze(userId: string, now: number): Promise<AlertApplyResult> {
        const { rows } = await this.database.pool.query<IncidentRow>(
            `SELECT s.rule_key, s.node_id, n.name AS node_name, p.rule->>'name' AS rule_name
             FROM monitor_alert_state s
             LEFT JOIN monitor_node n ON n.id = s.node_id
             LEFT JOIN monitor_prometheus_alert p ON 'prometheus:' || p.id::text = s.rule_key
             WHERE s.user_id=$1 AND s.state='firing' AND s.snoozed_until IS NOT NULL AND s.snoozed_until <= $2
               AND s.announced_episode < s.episode
             ORDER BY s.snoozed_until LIMIT $3`,
            [userId, new Date(now), MAX_REMINDERS_PER_PASS],
        )
        if (!rows.length) return { events: 0, delivered: 0 }
        const targets = rows.map((row) => incidentTarget(row))
        return this.transaction(async (client) => {
            const context = await loadContext(client, userId)
            const locked = await lockStates(client, userId, targets)
            return this.remindAll(client, userId, locked, context, now)
        })
    }

    /**
     * Lists the accounts that currently have a snoozed firing incident whose snooze has ended.
     * @param now Epoch milliseconds.
     */
    async accountsWithEndedSnooze(now: number): Promise<string[]> {
        const { rows } = await this.database.pool.query<{ user_id: string }>(
            `SELECT DISTINCT user_id FROM monitor_alert_state
             WHERE state='firing' AND snoozed_until IS NOT NULL AND snoozed_until <= $1 AND announced_episode < episode
             LIMIT 100`,
            [new Date(now)],
        )
        return rows.map((row) => row.user_id)
    }

    private async advanceAll(
        client: AlertClient,
        userId: string,
        locked: readonly LockedState[],
        context: AlertContext,
        now: number,
    ): Promise<AlertApplyResult> {
        const result: AlertApplyResult = { events: 0, delivered: 0 }
        const writes: StateWrite[] = []
        for (const entry of locked) {
            const observation = entry.target.observe(entry.stored.machine.state, now)
            const { state, effects } = advanceAlert(entry.stored.machine, observation, entry.target.params)
            let next: StoredAlertState = {
                ...entry.stored,
                machine: state,
                detail: observation.detail ?? entry.stored.detail,
            }
            for (const effect of effects) {
                const outcome = await this.record(client, userId, entry.target, next, effect, observation, context, now)
                next = outcome.stored
                result.events += outcome.recorded ? 1 : 0
                result.delivered += outcome.queued
            }
            if (needsWrite(entry.stored, next)) writes.push({ target: entry.target, stored: next })
        }
        await saveStates(client, userId, writes)
        return result
    }

    private async record(
        client: AlertClient,
        userId: string,
        target: AlertTarget,
        stored: StoredAlertState,
        effect: AlertEffect,
        observation: AlertObservation,
        context: AlertContext,
        now: number,
    ): Promise<{ stored: StoredAlertState; recorded: boolean; queued: number }> {
        const decision = decideDelivery({
            transition: effect.transition,
            now,
            announced: stored.announcedEpisode === effect.episode,
            lastNotifiedAt: stored.lastNotifiedAt,
            preferences: context.preferences,
            timeZone: context.timeZone,
            mutes: context.mutes,
            target: { nodeId: target.nodeId, rule: target.rule },
        })
        const message = formatAlertEvent({
            rule: target.rule,
            transition: effect.transition,
            cause: effect.cause,
            nodeName: target.nodeName || null,
            ruleName: target.ruleName,
            detail: observation.detail,
        })
        let eventData = observation.data
        if (effect.transition === 'firing' && target.nodeId && this.evidence) {
            try {
                const collected = await this.evidence.collect({
                    userId,
                    nodeId: target.nodeId,
                    rule: target.rule,
                    atMs: effect.at,
                    ruleName: target.ruleName,
                    observationData: observation.data,
                })
                if (collected) eventData = attachAlertEvidence(eventData, collected)
            } catch {
                // Evidence collection is strictly fail-open so alerts are never blocked or aborted.
            }
        }
        const event: Omit<AlertEventRecord, 'id'> = {
            userId,
            nodeId: target.nodeId,
            nodeName: target.nodeName,
            rule: target.rule,
            episode: effect.episode,
            transition: effect.transition,
            reason: effect.cause,
            idempotencyKey: eventKey(target, effect.episode, effect.transition),
            occurredAt: effect.at,
            ...message,
            suppressedReason: decision.deliver ? null : decision.reason,
            ...(eventData ? { data: eventData } : {}),
        }
        const eventId = await insertEvent(client, event)
        const queued =
            eventId && decision.deliver
                ? await enqueueDeliveries(client, userId, eventId, target.nodeId, context.recipients)
                : 0
        return { stored: afterTransition(stored, effect, decision, now), recorded: eventId !== null, queued }
    }

    private async remindAll(
        client: AlertClient,
        userId: string,
        locked: readonly LockedState[],
        context: AlertContext,
        now: number,
    ): Promise<AlertApplyResult> {
        const result: AlertApplyResult = { events: 0, delivered: 0 }
        const writes: StateWrite[] = []
        for (const { target, stored } of locked) {
            const due = stored.machine.state === 'firing' && stored.snoozedUntil !== null && stored.snoozedUntil <= now
            if (!due || stored.announcedEpisode >= stored.machine.episode) continue
            const decision = decideDelivery({
                transition: 'reminder',
                now,
                announced: false,
                lastNotifiedAt: stored.lastNotifiedAt,
                preferences: context.preferences,
                timeZone: context.timeZone,
                mutes: context.mutes,
                target: { nodeId: target.nodeId, rule: target.rule },
            })
            if (!decision.deliver && decision.reason === 'snoozed') {
                writes.push({ target, stored: { ...stored, snoozedUntil: decision.snoozedUntil } })
                continue
            }
            const reminded = await this.recordReminder(client, userId, target, stored, decision, context, now)
            result.events += reminded.recorded ? 1 : 0
            result.delivered += reminded.queued
            writes.push({ target, stored: reminded.stored })
        }
        await saveStates(client, userId, writes)
        return result
    }

    private async recordReminder(
        client: AlertClient,
        userId: string,
        target: AlertTarget,
        stored: StoredAlertState,
        decision: DeliveryDecision,
        context: AlertContext,
        now: number,
    ): Promise<{ stored: StoredAlertState; recorded: boolean; queued: number }> {
        const message = formatAlertEvent({
            rule: target.rule,
            transition: 'reminder',
            cause: 'snooze-expired',
            nodeName: target.nodeName || null,
            ruleName: target.ruleName,
            detail: stored.detail,
        })
        const eventId = await insertEvent(client, {
            userId,
            nodeId: target.nodeId,
            nodeName: target.nodeName,
            rule: target.rule,
            episode: stored.machine.episode,
            transition: 'reminder',
            reason: 'snooze-expired',
            idempotencyKey: eventKey(target, stored.machine.episode, 'reminder', stored.snoozedUntil ?? now),
            occurredAt: now,
            ...message,
            suppressedReason: decision.deliver ? null : decision.reason,
        })
        const queued =
            eventId && decision.deliver
                ? await enqueueDeliveries(client, userId, eventId, target.nodeId, context.recipients)
                : 0
        const announced = decision.deliver
        return {
            stored: {
                ...stored,
                announcedEpisode: announced ? stored.machine.episode : stored.announcedEpisode,
                lastNotifiedAt: announced ? now : stored.lastNotifiedAt,
                snoozedUntil: null,
            },
            recorded: eventId !== null,
            queued,
        }
    }
}

function afterTransition(
    stored: StoredAlertState,
    effect: AlertEffect,
    decision: DeliveryDecision,
    now: number,
): StoredAlertState {
    if (effect.transition === 'resolved') return { ...stored, snoozedUntil: null }
    if (decision.deliver)
        return { ...stored, announcedEpisode: effect.episode, lastNotifiedAt: now, snoozedUntil: null }
    return { ...stored, snoozedUntil: decision.reason === 'snoozed' ? decision.snoozedUntil : null }
}

/**
 * Builds a target that closes an open incident with a healthy observation.
 * @param incident Rule and node of the incident.
 * @param detail Text of the closing event, which names why the incident ended.
 */
export function closingTarget(
    incident: { rule: string; nodeId: string | null; nodeName: string; ruleName?: string | null },
    detail: string = RETIRE_DETAIL,
): AlertTarget {
    const observation = (at: number): AlertObservation => ({ kind: 'healthy', at, detail })
    return {
        rule: incident.rule,
        nodeId: incident.nodeId,
        nodeName: incident.nodeName,
        ruleName: incident.ruleName,
        params: { forDurationMs: 0, maxGapMs: 0, noData: 'keep' },
        observe: (_previous, now) => observation(now),
    }
}

function incidentTarget(row: IncidentRow, detail: string = RETIRE_DETAIL): AlertTarget {
    return closingTarget(
        { rule: row.rule_key, nodeId: row.node_id, nodeName: row.node_name ?? '', ruleName: row.rule_name },
        detail,
    )
}
