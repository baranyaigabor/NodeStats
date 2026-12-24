import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common'
import type { NotificationKind, NotificationMessage } from '@fullstack-starter/shared'
import { DatabaseService } from '../../database/database.service.js'
import { NotificationChannelsService, type Channel, type ChannelRow } from '../notification-channels.service.js'
import { channelAlertText, type ChannelAlertOptions } from './alert-message.js'
import { destinationFingerprint } from './event-repository.js'
import { PeriodicTask } from './periodic-task.js'
import { SINGLE_ATTEMPT_POLICY } from './providers/contract.js'

type ClaimedDelivery = {
    id: string
    user_id: string
    channel: Channel
    destination_fingerprint: string
    attempts: number
    event_id: string
    node_id: string | null
    node_name: string
    rule_key: string
    transition: 'firing' | 'resolved' | 'reminder'
    occurred_at: Date
    title: string
    body: string
    data: Record<string, unknown> | null
}

export const DISPATCH_INTERVAL_MS = 2_000
export const DISPATCH_BATCH_SIZE = 50
export const DISPATCH_CONCURRENCY = 8
export const DELIVERY_LEASE_MS = 60_000
export const MAX_DELIVERY_ATTEMPTS = 5
export const MAX_DELIVERY_AGE_MS = 60 * 60_000
export const RETRY_BACKOFF_MS: readonly number[] = [15_000, 60_000, 5 * 60_000, 15 * 60_000]

const kinds: Record<ClaimedDelivery['transition'], NotificationKind> = {
    firing: 'alert.firing',
    resolved: 'alert.resolved',
    reminder: 'alert.reminder',
}

const SKIPPED_REVOKED = 'Channel was changed, disabled or no longer includes this node.'
const SKIPPED_EXPIRED = 'Notification is too old to deliver.'
const RETRY_REASON = 'Delivery failed. A retry is scheduled.'
const FINAL_REASON = 'Delivery failed.'

function retryDelay(attempts: number): number {
    return RETRY_BACKOFF_MS[Math.min(attempts, RETRY_BACKOFF_MS.length) - 1]
}

/**
 * Delivers queued alert events. Every delivery row is claimed with a lease, so any number of workers can run this loop
 * and a crashed worker's rows are picked up again after the lease ends. A delivery is skipped when the destination was
 * replaced, disabled or now excludes the node, so a revoked channel never receives anything that was queued earlier.
 */
@Injectable()
export class AlertDispatcher implements OnModuleInit, OnModuleDestroy {
    private readonly logger = new Logger(AlertDispatcher.name)
    private readonly task = new PeriodicTask('Alert delivery', DISPATCH_INTERVAL_MS, () => this.tick(), this.logger)

    constructor(
        private readonly database: DatabaseService,
        private readonly channels: NotificationChannelsService,
    ) {}

    onModuleInit() {
        this.task.start()
    }

    onModuleDestroy() {
        this.task.stop()
    }

    private async tick(): Promise<void> {
        while ((await this.dispatchDue(new Date())) === DISPATCH_BATCH_SIZE) continue
    }

    /**
     * Claims and delivers every due delivery of one batch.
     * @param now Time of this pass, injectable for tests.
     * @returns The number of claimed deliveries.
     */
    async dispatchDue(now: Date): Promise<number> {
        const claimed = await this.claim(now)
        for (let start = 0; start < claimed.length; start += DISPATCH_CONCURRENCY)
            await Promise.all(
                claimed.slice(start, start + DISPATCH_CONCURRENCY).map((entry) => this.process(entry, now)),
            )
        return claimed.length
    }

    private async claim(now: Date): Promise<ClaimedDelivery[]> {
        const { rows } = await this.database.pool.query<ClaimedDelivery>(
            `WITH due AS (
                 SELECT id FROM monitor_alert_delivery
                 WHERE status='pending' AND next_attempt_at <= $1 AND (lease_until IS NULL OR lease_until <= $1)
                 ORDER BY next_attempt_at, id LIMIT $2 FOR UPDATE SKIP LOCKED
             ), claimed AS (
                 UPDATE monitor_alert_delivery d
                 SET attempts = d.attempts + 1, lease_until = $1::timestamptz + ($3::int * interval '1 millisecond')
                 FROM due WHERE d.id = due.id
                 RETURNING d.id, d.user_id, d.channel, d.destination_fingerprint, d.attempts, d.event_id
             )
             SELECT c.id, c.user_id, c.channel, c.destination_fingerprint, c.attempts, c.event_id,
                    e.node_id, e.node_name, e.rule_key, e.transition, e.occurred_at, e.title, e.body, e.data
             FROM claimed c JOIN monitor_alert_event e ON e.id = c.event_id
             ORDER BY e.occurred_at, c.id`,
            [now, DISPATCH_BATCH_SIZE, DELIVERY_LEASE_MS],
        )
        return rows
    }

    private async process(delivery: ClaimedDelivery, now: Date): Promise<void> {
        try {
            if (now.getTime() - delivery.occurred_at.getTime() > MAX_DELIVERY_AGE_MS)
                return await this.finish(delivery, 'skipped', SKIPPED_EXPIRED)
            const row = await this.currentChannel(delivery)
            if (!row) return await this.finish(delivery, 'skipped', SKIPPED_REVOKED)
            const outcome = await this.channels.attempt(
                delivery.user_id,
                row,
                toMessage(delivery, { includeLikelyCause: row.include_likely_cause }),
                SINGLE_ATTEMPT_POLICY,
            )
            if (outcome.status === 'delivered') return await this.finish(delivery, 'delivered', null, now)
            return await this.fail(delivery, outcome.retryable, now)
        } catch (error) {
            this.logger.warn('Alert delivery bookkeeping failed. ' + (error instanceof Error ? error.message : ''))
        }
    }

    private async currentChannel(delivery: ClaimedDelivery): Promise<ChannelRow | null> {
        const row = await this.channels.find(delivery.user_id, delivery.channel)
        if (!row?.enabled || destinationFingerprint(row.destination) !== delivery.destination_fingerprint) return null
        const excluded = delivery.node_id !== null && row.excluded_node_ids.includes(delivery.node_id.toLowerCase())
        return excluded ? null : row
    }

    private async fail(delivery: ClaimedDelivery, retryable: boolean, now: Date): Promise<void> {
        if (!retryable || delivery.attempts >= MAX_DELIVERY_ATTEMPTS)
            return this.finish(delivery, 'failed', FINAL_REASON)
        const next = new Date(now.getTime() + retryDelay(delivery.attempts))
        await this.database.pool.query(
            `UPDATE monitor_alert_delivery SET lease_until=NULL, next_attempt_at=$2, last_error=$3 WHERE id=$1`,
            [delivery.id, next, RETRY_REASON],
        )
    }

    private async finish(
        delivery: ClaimedDelivery,
        status: 'delivered' | 'skipped' | 'failed',
        reason: string | null,
        deliveredAt: Date | null = null,
    ): Promise<void> {
        await this.database.pool.query(
            `UPDATE monitor_alert_delivery SET status=$2, lease_until=NULL, delivered_at=$3, last_error=$4 WHERE id=$1`,
            [delivery.id, status, deliveredAt, reason],
        )
    }
}

/** Builds the message of one channel. Likely-cause text and evidence depend on that channel's switch. */
function toMessage(delivery: ClaimedDelivery, options: ChannelAlertOptions): NotificationMessage {
    const text = channelAlertText({ title: delivery.title, body: delivery.body, data: delivery.data }, options)
    return {
        title: text.title,
        body: text.body,
        kind: kinds[delivery.transition],
        id: delivery.event_id,
        at: delivery.occurred_at.getTime(),
        rule: delivery.rule_key,
        node: delivery.node_id ? { id: delivery.node_id, name: delivery.node_name } : null,
        ...(text.data ? { data: text.data } : {}),
    }
}
