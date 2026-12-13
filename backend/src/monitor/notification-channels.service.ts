import { BadRequestException, HttpException, HttpStatus, Injectable, ServiceUnavailableException } from '@nestjs/common'
import { nodeOnlineTimeoutMs } from '@fullstack-starter/shared'
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { CacheService } from '../cache/cache.service.js'
import { DatabaseService } from '../database/database.service.js'
import { MailService } from '../mail/mail.service.js'
import { RateLimitService } from '../rate-limit/rate-limit.service.js'

const channelNames = ['discord', 'telegram', 'slack', 'email'] as const
export type Channel = (typeof channelNames)[number]
export type ChannelDestination =
    | { channel: 'discord'; url: string }
    | { channel: 'telegram'; token: string; chatId: string }
    | { channel: 'slack'; url: string }
    | { channel: 'email' }

type ResolvedDestination = Exclude<ChannelDestination, { channel: 'email' }> | { channel: 'email'; email: string }
type ChannelRow = {
    channel: Channel
    enabled: boolean
    destination: string
    excluded_node_ids: string[]
}
type ChannelUpdate = {
    enabled: boolean
    destination?: ChannelDestination | null
    excludedNodeIds?: string[]
}
type HostAlert = { id: string; rule: string; status: 'firing' | 'resolved'; at: number }
type Notification = { title: string; body: string }
type ObservedNode = {
    id: string
    name: string
    last_seen: Date | null
    sample_at: Date | null
    refresh_interval_ms: number | null
}

const columns = 'channel, enabled, destination, excluded_node_ids'
const deliveryError = 'Delivery failed. Check this channel’s settings and try again.'
const suppressDiscordEmbeds = 1 << 2
const testMessage = { title: 'NodeStats test notification', body: 'This channel can receive NodeStats alerts.' }

@Injectable()
export class NotificationChannelsService {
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

    async get(userId: string) {
        const rows = await this.rows(userId)
        const states = await Promise.all(
            channelNames.map(async (channel) => [
                channel,
                await this.status(
                    userId,
                    rows.find((row) => row.channel === channel),
                ),
            ]),
        )
        return Object.fromEntries(states)
    }

    private async status(userId: string, row?: ChannelRow) {
        const lastError = row?.enabled ? await this.cache.get(errorKey(userId, row)) : null
        return {
            configured: Boolean(row),
            enabled: row?.enabled === true,
            excludedNodeIds: row?.excluded_node_ids ?? [],
            ...(lastError && { lastError }),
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
                    : update.destination && encryptDestination(userId, update.destination)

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
                const saved = await client.query<ChannelRow>(
                    `INSERT INTO monitor_notification_channel (user_id,channel,enabled,destination,excluded_node_ids)
                     VALUES ($1,$2,$3,$4,$5)
                     ON CONFLICT (user_id,channel) DO UPDATE SET
                         enabled=EXCLUDED.enabled,
                         destination=EXCLUDED.destination,
                         excluded_node_ids=EXCLUDED.excluded_node_ids
                     RETURNING ` + columns,
                    [userId, channel, update.enabled, destination, exclusions],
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
        return this.status(userId, row)
    }

    async test(userId: string, channel: Channel) {
        if (!(await this.rateLimit.consume('notifications:test:' + userId, 4)).allowed)
            throw new HttpException('Wait before sending another test.', HttpStatus.TOO_MANY_REQUESTS)
        const config = (await this.rows(userId)).find((row) => row.channel === channel)
        if (!config) throw new BadRequestException('Save a destination before sending a test.')
        await this.deliver(userId, config, testMessage)
    }

    async publish(userId: string, alerts: HostAlert[]) {
        const now = Date.now()
        const current = alerts
            .filter(({ at }) => at >= now - 5 * 60_000 && at <= now + 15_000)
            .map((alert) => ({ ...alert, id: alert.id.toLowerCase() }))
        if (!current.length) return
        if (!(await this.rateLimit.consume('notifications:publish:' + userId, 12)).allowed)
            throw new HttpException('Too many notifications. Try again shortly.', HttpStatus.TOO_MANY_REQUESTS)
        const rows = (await this.rows(userId)).filter(({ enabled }) => enabled)
        if (!rows.length) return

        const nodeIds = [...new Set(current.map(({ id }) => id))]
        const { rows: nodes } = await this.database.pool.query<ObservedNode>(
            'SELECT id, name, last_seen, sample_at, refresh_interval_ms FROM monitor_node WHERE user_id=$1 AND id=ANY($2::uuid[])',
            [userId, nodeIds],
        )
        const observed = new Map(nodes.map((node) => [node.id, node]))
        const eligible = rows.map((row) => new Set(row.excluded_node_ids))
        const candidates = current.filter((alert) => {
            const node = observed.get(alert.id)
            return (
                node && supportedByTelemetry(alert, node, now) && eligible.some((excluded) => !excluded.has(alert.id))
            )
        })
        const fresh = await Promise.all(
            candidates.map(async (alert) => {
                const id = createHash('sha256')
                    .update(JSON.stringify([userId, alert.id, alert.rule, alert.status]))
                    .digest('hex')
                const claimed = await this.cache.client.set('notifications:transition:' + id, '1', 'EX', 30, 'NX')
                return claimed === 'OK' ? alert : undefined
            }),
        )
        if (!fresh.some(Boolean)) return

        // Settings can change while the webhook batch is being prepared. Pending alerts must not reach a replacement destination.
        const latest = await this.rows(userId)
        await Promise.allSettled(
            rows.map(async (row) => {
                const config = latest.find((entry) => entry.channel === row.channel)
                if (!config?.enabled || config.destination !== row.destination) return
                const excluded = new Set(config.excluded_node_ids)
                const selected = fresh.filter((alert): alert is HostAlert => Boolean(alert && !excluded.has(alert.id)))
                if (!selected.length) return
                const details = selected.slice(0, 6).map((alert) => formatAlert(alert, observed.get(alert.id)!.name))
                const message =
                    details.length === 1
                        ? details[0]
                        : {
                              title: selected.length + ' NodeStats alerts',
                              body: [
                                  ...details.map(({ title, body }) => title + ' · ' + body),
                                  ...(selected.length > details.length ? ['Open NodeStats for the full list.'] : []),
                              ].join('\n'),
                          }
                await this.deliver(userId, config, message)
            }),
        )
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

    private async deliver(userId: string, row: ChannelRow, message: Notification) {
        const key = errorKey(userId, row)
        let destination: ResolvedDestination
        try {
            const configured = decryptDestination(userId, row)
            destination =
                configured.channel === 'email' ? { ...configured, email: await this.verifiedEmail(userId) } : configured
        } catch {
            await this.cache.set(key, deliveryError, 86_400)
            throw new ServiceUnavailableException(deliveryError)
        }
        if (!(await this.rateLimit.consume(deliveryTarget(destination), 12)).allowed) {
            const reason = 'This destination has received too many notifications. Try again shortly.'
            await this.cache.set(key, reason, 60)
            throw new HttpException(reason, HttpStatus.TOO_MANY_REQUESTS)
        }
        try {
            if (destination.channel === 'email') {
                await this.mail.send({ to: destination.email, subject: message.title, text: message.body })
            } else {
                await sendWebhook(destination, message)
            }
        } catch {
            await this.cache.set(key, deliveryError, 86_400)
            throw new ServiceUnavailableException(deliveryError)
        }
        await this.cache.del(key)
    }
}

function supportedByTelemetry(alert: HostAlert, node: ObservedNode, now: number) {
    if (alert.rule !== 'offline') {
        // Sample values can advance between the browser observation and this request, especially on fast collectors.
        return node.sample_at !== null && alert.at <= node.sample_at.getTime()
    }
    if (!node.last_seen) return false
    const lastSeen = node.last_seen.getTime()
    const timeout = nodeOnlineTimeoutMs(node.refresh_interval_ms)
    return alert.status === 'firing'
        ? alert.at - lastSeen >= timeout
        : now - lastSeen < timeout || Math.abs(alert.at - lastSeen) < timeout
}

function deliveryTarget(destination: ResolvedDestination) {
    let target
    switch (destination.channel) {
        case 'email':
            target = destination.email.toLowerCase()
            break
        case 'discord':
            target = new URL(destination.url).pathname.split('/').at(-2)
            break
        case 'slack': {
            const url = new URL(destination.url)
            target = [url.host, ...url.pathname.split('/').slice(2, 4)]
            break
        }
        case 'telegram':
            target = [destination.token.split(':')[0], destination.chatId.toLowerCase()]
            break
    }
    const hash = createHash('sha256')
        .update(JSON.stringify([destination.channel, target]))
        .digest('hex')
    return 'notifications:target:' + hash
}

function errorKey(userId: string, row: ChannelRow) {
    const id = createHash('sha256')
        .update(JSON.stringify([userId, row.channel, row.destination]))
        .digest('hex')
    return 'notifications:error:' + id
}

function destinationKey() {
    return createHmac('sha256', process.env.BETTER_AUTH_SECRET!).update('nodestats-web-notifications-v1').digest()
}

function encryptDestination(userId: string, destination: ChannelDestination) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', destinationKey(), nonce).setAAD(
        Buffer.from(JSON.stringify([userId, destination.channel])),
    )
    const message = Buffer.concat([cipher.update(JSON.stringify(destination)), cipher.final()])
    return Buffer.concat([nonce, cipher.getAuthTag(), message]).toString('base64')
}

function decryptDestination(userId: string, row: ChannelRow): ChannelDestination {
    const packet = Buffer.from(row.destination, 'base64')
    const decipher = createDecipheriv('aes-256-gcm', destinationKey(), packet.subarray(0, 12))
        .setAAD(Buffer.from(JSON.stringify([userId, row.channel])))
        .setAuthTag(packet.subarray(12, 28))
    return JSON.parse(Buffer.concat([decipher.update(packet.subarray(28)), decipher.final()]).toString('utf8'))
}

function formatAlert(alert: HostAlert, node: string): Notification {
    const rule = alert.rule.startsWith('restart:')
        ? 'Workload stop/start rate'
        : {
              cpu: 'CPU usage',
              gpu: 'GPU usage',
              memory: 'Memory usage',
              disk: 'Disk usage',
              upload: 'Upload rate',
              download: 'Download rate',
              offline: 'Node availability',
          }[alert.rule]
    return {
        title: rule + (alert.status === 'firing' ? ' alert' : ' alert resolved'),
        // eslint-disable-next-line no-control-regex -- Remove control characters from delivered node names.
        body: node.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, 100),
    }
}

async function sendWebhook(destination: Exclude<ChannelDestination, { channel: 'email' }>, message: Notification) {
    const text = message.title + '\n' + message.body
    let url: string
    let body: object
    switch (destination.channel) {
        case 'discord':
            url = destination.url + '?wait=true'
            body = { content: text, allowed_mentions: { parse: [] }, flags: suppressDiscordEmbeds }
            break
        case 'telegram':
            url = `https://api.telegram.org/bot${destination.token}/sendMessage`
            body = { chat_id: destination.chatId, text, link_preview_options: { is_disabled: true } }
            break
        case 'slack':
            url = destination.url
            body = {
                text: text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'),
                unfurl_links: false,
                unfurl_media: false,
            }
            break
    }
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
    })
    const success = destination.channel === 'slack' ? response.status === 200 : response.ok
    if (!success || destination.channel === 'discord') {
        await response.body?.cancel()
        if (!success) throw new Error('Notification provider returned an error.')
        return
    }
    const accepted =
        destination.channel === 'slack' ? (await response.text()).trim() === 'ok' : (await response.json()).ok === true
    if (!accepted) throw new Error('Notification provider returned an error.')
}
