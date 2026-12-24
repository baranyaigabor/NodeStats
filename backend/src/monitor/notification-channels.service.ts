import { BadRequestException, HttpException, HttpStatus, Injectable, ServiceUnavailableException } from '@nestjs/common'
import {
    NOTIFICATION_CHANNEL_IDS,
    alertDeliverySource,
    defaultIncludeLikelyCause,
    type NotificationChannelId,
    type NotificationMessage,
} from '@fullstack-starter/shared'
import { createHash, randomUUID } from 'node:crypto'
import { CacheService } from '../cache/cache.service.js'
import { DatabaseService } from '../database/database.service.js'
import { MailService } from '../mail/mail.service.js'
import { RateLimitService } from '../rate-limit/rate-limit.service.js'
import { decryptDestination, encryptDestination } from './alerts/destination-crypto.js'
import {
    ChannelDeliveryError,
    DEFAULT_DELIVERY_TIMEOUT_MS,
    SINGLE_ATTEMPT_POLICY,
    sendThroughChannel,
    testMessage,
    type ChannelContext,
    type DeliveryPolicy,
    type PublicPost,
} from './alerts/providers/contract.js'
import { postPublicHttps } from './alerts/providers/public-transport.js'
import { channelProvider } from './alerts/providers/registry.js'
import {
    buildReportedMessage,
    supportedByTelemetry,
    withinReportWindow,
    type ObservedNode,
    type ReportedAlert,
} from './alerts/reported-alerts.js'

export type Channel = NotificationChannelId

/** Stored channel row. `destination` is the encrypted provider configuration. */
export type ChannelRow = {
    channel: Channel
    enabled: boolean
    destination: string
    excluded_node_ids: string[]
    include_likely_cause: boolean
}

type ChannelUpdate = {
    enabled: boolean
    destination?: object | null
    excludedNodeIds?: string[]
    /** Omitted keeps the stored value; a new channel starts with the channel default (see `defaultIncludeLikelyCause`). */
    includeLikelyCause?: boolean
}

/** Result of one delivery attempt. A rate limited attempt is always worth retrying. */
export type DeliveryOutcome = { status: 'delivered' } | { status: 'failed'; retryable: boolean; rateLimited: boolean }

const columns = 'channel, enabled, destination, excluded_node_ids, include_likely_cause'
const deliveryError = 'Delivery failed. Check this channel’s settings and try again.'
const rateLimitedError = 'This destination has received too many notifications. Try again shortly.'
const DESTINATION_RATE_LIMIT = 12
const PUBLISH_RATE_LIMIT = 12
const TEST_RATE_LIMIT = 4
const ERROR_RETENTION_SECONDS = 86_400
const RATE_LIMIT_ERROR_SECONDS = 60
const CLAIM_SECONDS = 30
const DESCRIBED_CHANNELS: readonly Channel[] = ['ntfy', 'webhook']

/** Stores the account's notification destinations and delivers messages to them through the provider contract. */
@Injectable()
export class NotificationChannelsService {
    /** Outbound transport for user supplied HTTPS targets. Replaceable so tests never open a socket. */
    readonly transport: { postPublic: PublicPost } = { postPublic: postPublicHttps }

    constructor(
        private readonly database: DatabaseService,
        private readonly cache: CacheService,
        private readonly rateLimit: RateLimitService,
        private readonly mail: MailService,
    ) {}

    private async rows(userId: string) {
        const { rows } = await this.database.pool.query<ChannelRow>(
            'SELECT ' + columns + ' FROM monitor_notification_channel WHERE user_id=$1',
            [userId],
        )
        return rows
    }

    /**
     * Loads one stored channel of an account.
     * @param userId Owner account.
     * @param channel Channel id.
     */
    async find(userId: string, channel: Channel): Promise<ChannelRow | undefined> {
        return (await this.rows(userId)).find((row) => row.channel === channel)
    }

    async get(userId: string) {
        const rows = await this.rows(userId)
        const states = await Promise.all(
            NOTIFICATION_CHANNEL_IDS.map(async (channel) => [
                channel,
                await this.status(
                    userId,
                    channel,
                    rows.find((row) => row.channel === channel),
                ),
            ]),
        )
        return Object.fromEntries(states)
    }

    private async status(userId: string, channel: Channel, row?: ChannelRow) {
        const lastError = row?.enabled ? await this.cache.get(errorKey(userId, row)) : null
        const destination = row && this.describe(userId, row)
        return {
            configured: Boolean(row),
            enabled: row?.enabled === true,
            excludedNodeIds: row?.excluded_node_ids ?? [],
            includeLikelyCause: row?.include_likely_cause ?? defaultIncludeLikelyCause(channel),
            ...(destination && { destination }),
            ...(lastError && { lastError }),
        }
    }

    private describe(userId: string, row: ChannelRow) {
        if (!DESCRIBED_CHANNELS.includes(row.channel)) return undefined
        try {
            const provider = channelProvider(row.channel)
            return provider.describe(
                provider.validateConfiguration(decryptDestination(userId, row.channel, row.destination)),
            )
        } catch {
            return undefined
        }
    }

    async save(userId: string, channel: Channel, update: ChannelUpdate) {
        if (channel === 'email' && (update.enabled || update.destination)) await this.verifiedEmail(userId)

        const client = await this.database.pool.connect()
        let row: ChannelRow | undefined
        try {
            await client.query('BEGIN')
            await client.query(
                "SELECT pg_advisory_xact_lock(hashtextextended('notification:' || $1 || ':' || $2, 0))",
                [userId, channel],
            )
            const result = await client.query<ChannelRow>(
                'SELECT ' + columns + ' FROM monitor_notification_channel WHERE user_id=$1 AND channel=$2',
                [userId, channel],
            )
            const previous = result.rows[0]
            const destination =
                update.destination === undefined
                    ? previous?.destination
                    : update.destination && encryptDestination(userId, channel, update.destination)

            if (update.enabled && !destination)
                throw new BadRequestException('Save a destination before enabling this channel.')
            if (destination) {
                let exclusions = previous?.excluded_node_ids ?? []
                if (update.excludedNodeIds !== undefined) {
                    const ids = [...new Set(update.excludedNodeIds.map((id) => id.toLowerCase()))]
                    const { rows } = await client.query<{ id: string }>(
                        'SELECT id FROM monitor_node WHERE user_id=$1 AND id=ANY($2::uuid[])',
                        [userId, ids],
                    )
                    const owned = new Set(rows.map(({ id }) => id))
                    exclusions = ids.filter((id) => owned.has(id))
                }
                const includeLikelyCause =
                    update.includeLikelyCause ?? previous?.include_likely_cause ?? defaultIncludeLikelyCause(channel)
                const saved = await client.query<ChannelRow>(
                    `INSERT INTO monitor_notification_channel (user_id,channel,enabled,destination,excluded_node_ids,include_likely_cause)
                     VALUES ($1,$2,$3,$4,$5,$6)
                     ON CONFLICT (user_id,channel) DO UPDATE SET
                         enabled=EXCLUDED.enabled,
                         destination=EXCLUDED.destination,
                         excluded_node_ids=EXCLUDED.excluded_node_ids,
                         include_likely_cause=EXCLUDED.include_likely_cause
                     RETURNING ` + columns,
                    [userId, channel, update.enabled, destination, exclusions, includeLikelyCause],
                )
                row = saved.rows[0]
            } else if (previous) {
                await client.query('DELETE FROM monitor_notification_channel WHERE user_id=$1 AND channel=$2', [
                    userId,
                    channel,
                ])
            }
            await client.query('COMMIT')
        } catch (error) {
            await client.query('ROLLBACK')
            throw error
        } finally {
            client.release()
        }
        return this.status(userId, channel, row)
    }

    /**
     * Sends the test message through the same validated delivery path real alerts use.
     * @param userId Owner account.
     * @param channel Channel to test.
     */
    async test(userId: string, channel: Channel) {
        if (!(await this.rateLimit.consume('notifications:test:' + userId, TEST_RATE_LIMIT)).allowed)
            throw new HttpException('Wait before sending another test.', HttpStatus.TOO_MANY_REQUESTS)
        const config = await this.find(userId, channel)
        if (!config) throw new BadRequestException('Save a destination before sending a test.')
        await this.deliver(userId, config, testMessage(randomUUID(), Date.now()), SINGLE_ATTEMPT_POLICY)
    }

    /**
     * Delivers transitions reported by a client evaluator. Rules the server evaluates itself are dropped when the
     * account enabled server evaluation, so exactly one source delivers each incident.
     * @param userId Owner account.
     * @param alerts Transitions reported by the client.
     */
    async publish(userId: string, alerts: ReportedAlert[]) {
        const now = Date.now()
        const serverEvaluation = await this.serverEvaluation(userId)
        const current = alerts
            .filter((alert) => withinReportWindow(alert, now))
            .filter((alert) => alertDeliverySource({ account: userId, serverEvaluation, rule: alert.rule }) === 'local')
            .map((alert) => ({ ...alert, id: alert.id.toLowerCase() }))
        if (!current.length) return
        if (!(await this.rateLimit.consume('notifications:publish:' + userId, PUBLISH_RATE_LIMIT)).allowed)
            throw new HttpException('Too many notifications. Try again shortly.', HttpStatus.TOO_MANY_REQUESTS)
        const rows = (await this.rows(userId)).filter(({ enabled }) => enabled)
        if (!rows.length) return

        const observed = await this.observedNodes(userId, current)
        const eligible = rows.map((row) => new Set(row.excluded_node_ids))
        const candidates = current.filter((alert) => {
            const node = observed.get(alert.id)
            return (
                node && supportedByTelemetry(alert, node, now) && eligible.some((excluded) => !excluded.has(alert.id))
            )
        })
        const fresh = await this.claimTransitions(userId, candidates)
        if (!fresh.length) return

        const latest = await this.rows(userId)
        await Promise.allSettled(
            rows.map(async (row) => {
                const config = latest.find((entry) => entry.channel === row.channel)
                if (!config?.enabled || config.destination !== row.destination) return
                const excluded = new Set(config.excluded_node_ids)
                const selected = fresh.filter((alert) => !excluded.has(alert.id))
                if (!selected.length) return
                await this.deliver(userId, config, buildReportedMessage(selected, observed), SINGLE_ATTEMPT_POLICY)
            }),
        )
    }

    private async serverEvaluation(userId: string): Promise<boolean> {
        const { rows } = await this.database.pool.query<{ server_evaluation: boolean }>(
            'SELECT server_evaluation FROM monitor_alert_settings WHERE user_id=$1',
            [userId],
        )
        return rows[0]?.server_evaluation === true
    }

    private async observedNodes(userId: string, alerts: readonly ReportedAlert[]) {
        const nodeIds = [...new Set(alerts.map(({ id }) => id))]
        const { rows } = await this.database.pool.query<ObservedNode>(
            'SELECT id, name, last_seen, sample_at, refresh_interval_ms FROM monitor_node WHERE user_id=$1 AND id=ANY($2::uuid[])',
            [userId, nodeIds],
        )
        return new Map(rows.map((node) => [node.id, node]))
    }

    private async claimTransitions(userId: string, alerts: readonly ReportedAlert[]): Promise<ReportedAlert[]> {
        const claimed = await Promise.all(
            alerts.map(async (alert) => {
                const id = createHash('sha256')
                    .update(JSON.stringify([userId, alert.id, alert.rule, alert.status]))
                    .digest('hex')
                const result = await this.cache.client.set(
                    'notifications:transition:' + id,
                    '1',
                    'EX',
                    CLAIM_SECONDS,
                    'NX',
                )
                return result === 'OK' ? alert : undefined
            }),
        )
        return claimed.filter((alert): alert is ReportedAlert => alert !== undefined)
    }

    private async verifiedEmail(userId: string) {
        if (!process.env.MAIL_PROVIDER || process.env.MAIL_PROVIDER === 'disabled')
            throw new ServiceUnavailableException('Email delivery is unavailable.')
        const { rows } = await this.database.pool.query<{ email: string }>(
            'SELECT email FROM "user" WHERE id=$1 AND email_verified=TRUE',
            [userId],
        )
        if (!rows[0]) throw new BadRequestException('Verify your account email before setting up email delivery.')
        return rows[0].email
    }

    private channelContext(userId: string): ChannelContext {
        let email: Promise<string> | undefined
        return {
            fetch: (input, init) => globalThis.fetch(input, init),
            postPublic: this.transport.postPublic,
            mail: this.mail,
            accountEmail: () => (email ??= this.verifiedEmail(userId)),
            timeoutMs: DEFAULT_DELIVERY_TIMEOUT_MS,
        }
    }

    /**
     * Makes one delivery attempt of a message to a stored channel and records the outcome for the settings screen.
     * Used by the test action, immediate publication and the persistent dispatcher.
     * @param userId Owner account.
     * @param row Stored channel to deliver to.
     * @param message Notification to deliver.
     * @param policy Attempt limit of this call.
     */
    async attempt(
        userId: string,
        row: ChannelRow,
        message: NotificationMessage,
        policy: DeliveryPolicy = SINGLE_ATTEMPT_POLICY,
    ): Promise<DeliveryOutcome> {
        const key = errorKey(userId, row)
        const provider = channelProvider(row.channel)
        const context = this.channelContext(userId)
        let stored: unknown
        let target: string
        try {
            stored = provider.validateConfiguration(decryptDestination(userId, row.channel, row.destination))
            target = await provider.deliveryTarget(stored, context)
        } catch {
            await this.cache.set(key, deliveryError, ERROR_RETENTION_SECONDS)
            return { status: 'failed', retryable: false, rateLimited: false }
        }
        if (!(await this.rateLimit.consume(rateLimitKey(row.channel, target), DESTINATION_RATE_LIMIT)).allowed) {
            await this.cache.set(key, rateLimitedError, RATE_LIMIT_ERROR_SECONDS)
            return { status: 'failed', retryable: true, rateLimited: true }
        }
        try {
            await sendThroughChannel(provider, stored, message, context, policy)
        } catch (error) {
            await this.cache.set(key, deliveryError, ERROR_RETENTION_SECONDS)
            const retryable = error instanceof ChannelDeliveryError && error.retryable
            return { status: 'failed', retryable, rateLimited: false }
        }
        await this.cache.del(key)
        return { status: 'delivered' }
    }

    private async deliver(userId: string, row: ChannelRow, message: NotificationMessage, policy: DeliveryPolicy) {
        const outcome = await this.attempt(userId, row, message, policy)
        if (outcome.status === 'delivered') return
        if (outcome.rateLimited) throw new HttpException(rateLimitedError, HttpStatus.TOO_MANY_REQUESTS)
        throw new ServiceUnavailableException(deliveryError)
    }
}

function rateLimitKey(channel: Channel, target: string) {
    const hash = createHash('sha256')
        .update(JSON.stringify([channel, target]))
        .digest('hex')
    return 'notifications:target:' + hash
}

function errorKey(userId: string, row: ChannelRow) {
    const id = createHash('sha256')
        .update(JSON.stringify([userId, row.channel, row.destination]))
        .digest('hex')
    return 'notifications:error:' + id
}
