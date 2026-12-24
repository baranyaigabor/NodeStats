import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, Post, Put } from '@nestjs/common'
import { ntfyDestinationSchema, notificationChannelIdSchema, webhookDestinationSchema } from '@fullstack-starter/shared'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { z } from 'zod'
import {
    discordDestinationSchema,
    emailDestinationSchema,
    slackDestinationSchema,
    telegramDestinationSchema,
} from './alerts/providers/chat-providers.js'
import { ChannelConfigurationError } from './alerts/providers/contract.js'
import { channelProvider } from './alerts/providers/registry.js'
import { NotificationChannelsService, type Channel } from './notification-channels.service.js'

export const notificationChannel = notificationChannelIdSchema
const saveOptions = z.object({
    enabled: z.boolean(),
    excludedNodeIds: z.array(z.uuid()).max(10_000).optional(),
    /** Omitted keeps the stored switch; a new channel starts with its default (email on, others off). */
    includeLikelyCause: z.boolean().optional(),
})
export const notificationChannelInput = saveOptions.extend({
    destination: z
        .union([
            discordDestinationSchema,
            telegramDestinationSchema,
            slackDestinationSchema,
            emailDestinationSchema,
            ntfyDestinationSchema,
            webhookDestinationSchema,
        ])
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
                        /^(?:cpu|gpu|memory|disk|upload|download|offline|hardware_health:(?:smart|memoryEcc|stabilityFailure)|restart:workload\.(?:docker|kubernetes|vm)\.[a-f0-9]{1,132})$/,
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

function parseDestination(channel: Channel, raw: unknown): object | null | undefined {
    if (raw === undefined || raw === null) return raw
    try {
        return channelProvider(channel).validateConfiguration(raw) as object
    } catch (error) {
        if (error instanceof ChannelConfigurationError) throw new BadRequestException(error.message)
        throw error
    }
}
