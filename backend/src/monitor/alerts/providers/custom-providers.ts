import { createHmac } from 'node:crypto'
import {
    NTFY_DEFAULT_SERVER,
    WEBHOOK_SIGNATURE_HEADER,
    ntfyDestinationSchema,
    webhookDestinationSchema,
    type AlertWebhookPayload,
    type NotificationKind,
    type NotificationMessage,
    type NtfyDestination,
    type WebhookDestination,
} from '@fullstack-starter/shared'
import { parseDestination } from './chat-providers.js'
import { ChannelConfigurationError, statusFailure, type ChannelContext, type NotificationChannel } from './contract.js'
import { assertPublicHttpsUrl } from './target-guard.js'

const NTFY_PRIORITY_DEFAULT = 3
const NTFY_PRIORITY_HIGH = 4
const MILLISECONDS_PER_SECOND = 1000
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/
const HEADER_VALUE = /^[\x20-\x7e]{1,512}$/
const RESERVED_HEADERS = new Set([
    'host',
    'content-length',
    'content-type',
    'connection',
    'transfer-encoding',
    'user-agent',
    'upgrade',
    'proxy-authorization',
    'te',
    'trailer',
])
const ntfyTags: Record<NotificationKind, string[]> = {
    'alert.firing': ['rotating_light'],
    'alert.resolved': ['white_check_mark'],
    'alert.reminder': ['alarm_clock'],
    test: ['bell'],
}
const ntfyPriorities: Record<NotificationKind, number> = {
    'alert.firing': NTFY_PRIORITY_HIGH,
    'alert.resolved': NTFY_PRIORITY_DEFAULT,
    'alert.reminder': NTFY_PRIORITY_HIGH,
    test: NTFY_PRIORITY_DEFAULT,
}

export type NtfyConfig = { server: string; topic: string; token?: string }

function trimTrailingSlashes(path: string): string {
    return path.replace(/\/+$/, '')
}

function normalizedServer(raw: string | undefined): string {
    const url = assertPublicHttpsUrl(raw?.trim() || NTFY_DEFAULT_SERVER)
    if (url.search) throw new ChannelConfigurationError('Remove the query string from the ntfy server URL.')
    return url.origin + trimTrailingSlashes(url.pathname)
}

export const ntfyChannel: NotificationChannel<NtfyConfig> = {
    id: 'ntfy',
    validateConfiguration(input) {
        const parsed: NtfyDestination = parseDestination(ntfyDestinationSchema, input)
        return {
            server: normalizedServer(parsed.server),
            topic: parsed.topic,
            ...(parsed.token ? { token: parsed.token } : {}),
        }
    },
    describe: ({ server }) => ({ label: new URL(server).host }),
    deliveryTarget: ({ server, topic }) => new URL(server).host + '/' + topic,
    async send({ server, topic, token }, message, context) {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' }
        if (token) headers.Authorization = 'Bearer ' + token
        const response = await context.postPublic({
            url: server + '/',
            headers,
            body: JSON.stringify({
                topic,
                title: message.title,
                message: message.body,
                priority: ntfyPriorities[message.kind],
                tags: ntfyTags[message.kind],
            }),
            timeoutMs: context.timeoutMs,
        })
        if (response.status < 200 || response.status >= 300) throw statusFailure(response.status)
    },
}

export type WebhookConfig = {
    url: string
    secret?: string
    headers?: { name: string; value: string }[]
}

function validatedHeaders(headers: WebhookDestination['headers']): WebhookConfig['headers'] {
    if (!headers?.length) return undefined
    const seen = new Set<string>()
    for (const { name, value } of headers) {
        const key = name.toLowerCase()
        if (!HEADER_NAME.test(name) || !HEADER_VALUE.test(value))
            throw new ChannelConfigurationError('Enter valid webhook header names and values.')
        if (RESERVED_HEADERS.has(key) || key.startsWith('x-nodestats-'))
            throw new ChannelConfigurationError('This webhook header is reserved.')
        if (seen.has(key)) throw new ChannelConfigurationError('Webhook header names must be unique.')
        seen.add(key)
    }
    return headers.map(({ name, value }) => ({ name, value }))
}

/**
 * Builds the public webhook body of a notification.
 * @param message Notification to deliver.
 */
export function webhookPayload(message: NotificationMessage): AlertWebhookPayload {
    return {
        version: 1,
        id: message.id,
        type: message.kind,
        at: new Date(message.at).toISOString(),
        rule: message.rule,
        node: message.node,
        title: message.title,
        body: message.body,
        ...(message.data ? { data: message.data } : {}),
    }
}

/**
 * Signs a webhook body. Receivers recompute the HMAC over `<timestamp>.<body>` with the shared secret.
 * @param secret Shared secret of the destination.
 * @param body Serialized request body.
 * @param timestampSeconds Unix seconds placed in the signature header.
 */
export function signWebhook(secret: string, body: string, timestampSeconds: number): string {
    const digest = createHmac('sha256', secret).update(`${timestampSeconds}.${body}`).digest('hex')
    return `t=${timestampSeconds},v1=${digest}`
}

function webhookHeaders(config: WebhookConfig, message: NotificationMessage, body: string): Record<string, string> {
    const headers: Record<string, string> = {
        ...Object.fromEntries((config.headers ?? []).map(({ name, value }) => [name, value])),
        'Content-Type': 'application/json',
        'User-Agent': 'NodeStats-Alerts/1',
        'X-NodeStats-Event': message.kind,
        'X-NodeStats-Delivery': message.id,
    }
    if (config.secret)
        headers[WEBHOOK_SIGNATURE_HEADER] = signWebhook(
            config.secret,
            body,
            Math.floor(message.at / MILLISECONDS_PER_SECOND),
        )
    return headers
}

export const webhookChannel: NotificationChannel<WebhookConfig> = {
    id: 'webhook',
    validateConfiguration(input) {
        const parsed = parseDestination(webhookDestinationSchema, input)
        const url = assertPublicHttpsUrl(parsed.url)
        return {
            url: url.href,
            ...(parsed.secret ? { secret: parsed.secret } : {}),
            ...(parsed.headers?.length ? { headers: validatedHeaders(parsed.headers) } : {}),
        }
    },
    describe: ({ url }) => ({ label: new URL(url).host }),
    deliveryTarget: ({ url }) => new URL(url).host + new URL(url).pathname,
    async send(config: WebhookConfig, message: NotificationMessage, context: ChannelContext) {
        const body = JSON.stringify(webhookPayload(message))
        const response = await context.postPublic({
            url: config.url,
            headers: webhookHeaders(config, message, body),
            body,
            timeoutMs: context.timeoutMs,
        })
        if (response.status < 200 || response.status >= 300) throw statusFailure(response.status)
    },
}
