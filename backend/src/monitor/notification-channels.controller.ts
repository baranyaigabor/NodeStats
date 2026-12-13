import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, Post, Put } from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { z } from 'zod'
import { NotificationChannelsService, type Channel, type ChannelDestination } from './notification-channels.service.js'

const discordWebhook =
    /^https:\/\/(?:discord\.com|discordapp\.com)(\/api\/(?:v\d{1,2}\/)?webhooks\/\d{17,20}\/[A-Za-z0-9_-]{1,200})$/i
const slackWebhook =
    /^https:\/\/hooks\.slack(?:-gov)?\.com\/services\/[A-Za-z0-9_-]{1,200}\/[A-Za-z0-9_-]{1,200}\/[A-Za-z0-9_-]{1,200}$/i
export const notificationChannel = z.enum(['discord', 'telegram', 'slack', 'email'])
const destinations = {
    discord: z.strictObject({
        url: z.string().trim().regex(discordWebhook, 'Enter a valid Discord webhook URL.'),
    }),
    telegram: z.strictObject({
        token: z
            .string()
            .trim()
            .regex(/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/, 'Enter a valid Telegram bot token.'),
        chatId: z
            .string()
            .trim()
            .regex(/^-?[1-9]\d{0,19}$|^@[A-Za-z0-9_]{5,32}$/, 'Enter a valid Telegram chat ID or channel username.'),
    }),
    slack: z.strictObject({
        url: z.string().trim().regex(slackWebhook, 'Enter a valid Slack incoming webhook URL.'),
    }),
    email: z.strictObject({}),
}
const saveOptions = z.object({
    enabled: z.boolean(),
    excludedNodeIds: z.array(z.uuid()).max(10_000).optional(),
})
export const notificationChannelInput = saveOptions.extend({
    destination: z
        .union([destinations.discord, destinations.telegram, destinations.slack, destinations.email])
        .nullable()
        .optional(),
})
export const notificationChannelPublishInput = z.object({
    alerts: z
        .array(
            z.object({
                id: z.uuid(),
                rule: z
                    .string()
                    .regex(
                        /^(?:cpu|gpu|memory|disk|upload|download|offline|restart:workload\.(?:docker|kubernetes|vm)\.[a-f0-9]{1,132})$/,
                    ),
                status: z.enum(['firing', 'resolved']),
                at: z.number().int().nonnegative(),
            }),
        )
        .max(256),
})

@Controller('monitor/notification-channels')
export class NotificationChannelsController {
    constructor(private readonly channels: NotificationChannelsService) {}

    @Get()
    @Header('Cache-Control', 'no-store')
    list(@Session() session: UserSession) {
        return this.channels.get(session.user.id)
    }

    @Put(':channel')
    @Header('Cache-Control', 'no-store')
    save(@Session() session: UserSession, @Param('channel') rawChannel: string, @Body() input: unknown) {
        const channel = parse(notificationChannel, rawChannel)
        const { destination, ...options } = parse(saveOptions.extend({ destination: z.unknown().optional() }), input)
        return this.channels.save(session.user.id, channel, {
            ...options,
            destination: parseDestination(channel, destination),
        })
    }

    @Post(':channel/test')
    @HttpCode(200)
    async test(@Session() session: UserSession, @Param('channel') rawChannel: string) {
        await this.channels.test(session.user.id, parse(notificationChannel, rawChannel))
        return { ok: true as const }
    }

    @Post('publish')
    @HttpCode(200)
    async publish(@Session() session: UserSession, @Body() input: unknown) {
        const { alerts } = parse(notificationChannelPublishInput, input)
        await this.channels.publish(session.user.id, alerts)
        return { ok: true as const }
    }
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
    const result = schema.safeParse(input)
    if (!result.success)
        throw new BadRequestException(result.error.issues[0]?.message ?? 'Invalid notification settings.')
    return result.data
}

function parseDestination(channel: Channel, raw: unknown): ChannelDestination | null | undefined {
    if (raw === undefined || raw === null) return raw
    switch (channel) {
        case 'discord': {
            const { url } = parse(destinations.discord, raw)
            const path = new URL(url).pathname
            return { channel, url: 'https://discord.com' + path }
        }
        case 'telegram':
            return { channel, ...parse(destinations.telegram, raw) }
        case 'slack':
            return { channel, url: new URL(parse(destinations.slack, raw).url).href }
        case 'email':
            parse(destinations.email, raw)
            return { channel }
    }
}
