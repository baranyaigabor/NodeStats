import { z } from 'zod'
import {
    ChannelConfigurationError,
    ChannelDeliveryError,
    postFixedJson,
    statusFailure,
    type ChannelContext,
    type NotificationChannel,
} from './contract.js'
import type { NotificationMessage } from '@fullstack-starter/shared'

const SUPPRESS_DISCORD_EMBEDS = 1 << 2
const discordWebhook =
    /^https:\/\/(?:discord\.com|discordapp\.com)(\/api\/(?:v\d{1,2}\/)?webhooks\/\d{17,20}\/[A-Za-z0-9_-]{1,200})$/i
const slackWebhook =
    /^https:\/\/hooks\.slack(?:-gov)?\.com\/services\/[A-Za-z0-9_-]{1,200}\/[A-Za-z0-9_-]{1,200}\/[A-Za-z0-9_-]{1,200}$/i

export const discordDestinationSchema = z.strictObject({
    url: z.string().trim().regex(discordWebhook, 'Enter a valid Discord webhook URL.'),
})
export const telegramDestinationSchema = z.strictObject({
    token: z
        .string()
        .trim()
        .regex(/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/, 'Enter a valid Telegram bot token.'),
    chatId: z
        .string()
        .trim()
        .regex(/^-?[1-9]\d{0,19}$|^@[A-Za-z0-9_]{5,32}$/, 'Enter a valid Telegram chat ID or channel username.'),
})
export const slackDestinationSchema = z.strictObject({
    url: z.string().trim().regex(slackWebhook, 'Enter a valid Slack incoming webhook URL.'),
})
export const emailDestinationSchema = z.strictObject({ email: z.string().optional() })

export type DiscordConfig = z.infer<typeof discordDestinationSchema>
export type TelegramConfig = z.infer<typeof telegramDestinationSchema>
export type SlackConfig = z.infer<typeof slackDestinationSchema>
export type EmailConfig = z.infer<typeof emailDestinationSchema>

/**
 * Parses a destination with a zod schema and reports only the first safe validation message.
 * @param schema Destination schema.
 * @param input Untrusted destination.
 */
export function parseDestination<T>(schema: z.ZodType<T>, input: unknown): T {
    const result = schema.safeParse(input)
    if (!result.success)
        throw new ChannelConfigurationError(result.error.issues[0]?.message ?? 'Invalid notification settings.')
    return result.data
}

function plainText(message: NotificationMessage): string {
    return message.title + '\n' + message.body
}

async function discardBody(response: Response): Promise<void> {
    await response.body?.cancel()
}

export const discordChannel: NotificationChannel<DiscordConfig> = {
    id: 'discord',
    validateConfiguration(input) {
        const { url } = parseDestination(discordDestinationSchema, input)
        return { url: 'https://discord.com' + new URL(url).pathname }
    },
    describe: () => ({ label: 'Discord webhook' }),
    deliveryTarget: ({ url }) => new URL(url).pathname.split('/').at(-2) ?? '',
    async send({ url }, message, context) {
        const response = await postFixedJson(context, url + '?wait=true', {
            content: plainText(message),
            allowed_mentions: { parse: [] },
            flags: SUPPRESS_DISCORD_EMBEDS,
        })
        await discardBody(response)
        if (!response.ok) throw statusFailure(response.status)
    },
}

export const telegramChannel: NotificationChannel<TelegramConfig> = {
    id: 'telegram',
    validateConfiguration: (input) => parseDestination(telegramDestinationSchema, input),
    describe: ({ chatId }) => ({ label: 'Chat ' + chatId }),
    deliveryTarget: ({ token, chatId }) => token.split(':')[0] + '/' + chatId.toLowerCase(),
    async send({ token, chatId }, message, context) {
        const response = await postFixedJson(context, `https://api.telegram.org/bot${token}/sendMessage`, {
            chat_id: chatId,
            text: plainText(message),
            link_preview_options: { is_disabled: true },
        })
        if (!response.ok) {
            await discardBody(response)
            throw statusFailure(response.status)
        }
        if ((await response.json().catch(() => null))?.ok !== true)
            throw new ChannelDeliveryError('Notification provider returned an error.', false)
    },
}

export const slackChannel: NotificationChannel<SlackConfig> = {
    id: 'slack',
    validateConfiguration(input) {
        const { url } = parseDestination(slackDestinationSchema, input)
        return { url: new URL(url).href }
    },
    describe: () => ({ label: 'Slack webhook' }),
    deliveryTarget({ url }) {
        const parsed = new URL(url)
        return [parsed.host, ...parsed.pathname.split('/').slice(2, 4)].join('/')
    },
    async send({ url }, message, context) {
        const text = plainText(message).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
        const response = await postFixedJson(context, url, { text, unfurl_links: false, unfurl_media: false })
        if (response.status !== 200) {
            await discardBody(response)
            throw statusFailure(response.status)
        }
        if ((await response.text()).trim() !== 'ok')
            throw new ChannelDeliveryError('Notification provider returned an error.', false)
    },
}

export const emailChannel: NotificationChannel<EmailConfig> = {
    id: 'email',
    validateConfiguration: (input) => parseDestination(emailDestinationSchema, input),
    describe: () => ({ label: 'Verified account email' }),
    deliveryTarget: ({ email }) => (email ?? '').toLowerCase(),
    async send(config, message, context: ChannelContext) {
        const to = config.email ?? (await context.accountEmail())
        try {
            await context.mail.send({ to, subject: message.title, text: message.body })
        } catch {
            throw new ChannelDeliveryError('Email delivery failed.', true)
        }
    },
}
