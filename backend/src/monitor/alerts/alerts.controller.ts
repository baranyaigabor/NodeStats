import {
    BadRequestException,
    Body,
    Controller,
    Delete,
    Get,
    Header,
    HttpCode,
    Param,
    Post,
    Put,
    Query,
} from '@nestjs/common'
import {
    alertMuteInputSchema,
    alertQuickMuteInputSchema,
    alertSettingsInputSchema,
    type AlertMute,
    type AlertMuteList,
    type AlertOverview,
    type AlertSettings,
} from '@fullstack-starter/shared'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { z } from 'zod'
import { AlertMutesService } from './alert-mutes.service.js'
import { AlertOverviewService, DEFAULT_EVENT_LIMIT } from './alert-overview.service.js'
import { AlertSettingsService } from './alert-settings.service.js'

const muteId = z.uuid()

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
    const result = schema.safeParse(input)
    if (!result.success) throw new BadRequestException(result.error.issues[0]?.message ?? 'Invalid alert request.')
    return result.data
}

/** Account alert API: settings, overview of incidents and events, and snoozes. */
@Controller('monitor/alerts')
export class AlertsController {
    constructor(
        private readonly settings: AlertSettingsService,
        private readonly overview: AlertOverviewService,
        private readonly mutes: AlertMutesService,
    ) {}

    @Get('settings')
    @Header('Cache-Control', 'no-store')
    getSettings(@Session() session: UserSession): Promise<AlertSettings> {
        return this.settings.get(session.user.id)
    }

    @Put('settings')
    @Header('Cache-Control', 'no-store')
    updateSettings(@Session() session: UserSession, @Body() input: unknown): Promise<AlertSettings> {
        return this.settings.update(session.user.id, parse(alertSettingsInputSchema, input))
    }

    @Get('overview')
    @Header('Cache-Control', 'no-store')
    getOverview(@Session() session: UserSession, @Query('events') events?: string): Promise<AlertOverview> {
        const limit = events === undefined ? DEFAULT_EVENT_LIMIT : parse(z.coerce.number().int().min(1), events)
        return this.overview.overview(session.user.id, limit)
    }

    @Get('mutes')
    @Header('Cache-Control', 'no-store')
    listMutes(@Session() session: UserSession): Promise<AlertMuteList> {
        return this.mutes.list(session.user.id)
    }

    @Put('mutes')
    @Header('Cache-Control', 'no-store')
    setMute(@Session() session: UserSession, @Body() input: unknown): Promise<AlertMute> {
        return this.mutes.set(session.user.id, parse(alertMuteInputSchema, input))
    }

    @Post('mutes/quick')
    @HttpCode(200)
    @Header('Cache-Control', 'no-store')
    quickMute(@Session() session: UserSession, @Body() input: unknown): Promise<AlertMute> {
        return this.mutes.quick(session.user.id, parse(alertQuickMuteInputSchema, input ?? {}))
    }

    @Delete('mutes/:id')
    @Header('Cache-Control', 'no-store')
    clearMute(@Session() session: UserSession, @Param('id') id: string): Promise<{ ok: true }> {
        return this.mutes.clear(session.user.id, parse(muteId, id))
    }
}
