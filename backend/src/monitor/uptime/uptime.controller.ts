import { Body, Controller, Delete, Get, Header, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { UptimeListQuerySchema, UptimeRuleInputSchema } from '@fullstack-starter/shared'
import { parseRequest } from '../event-support/request-parse.js'
import { UptimeReadService } from './uptime-read.service.js'
import { UptimeRulesService } from './uptime-rules.service.js'

/** HTTP surface of the uptime checks and their alert rules. Everything is bound to the authenticated account. */
@Controller('monitor')
export class UptimeController {
    constructor(
        private readonly uptime: UptimeReadService,
        private readonly rules: UptimeRulesService,
    ) {}

    @Get('uptime')
    @Header('Cache-Control', 'no-store')
    accountUptime(@Session() session: UserSession) {
        return this.uptime.accountUptime(session.user.id)
    }

    @Get('uptime/rules')
    @Header('Cache-Control', 'no-store')
    listRules(@Session() session: UserSession) {
        return this.rules.list(session.user.id)
    }

    @Post('uptime/rules')
    @Header('Cache-Control', 'no-store')
    createRule(@Session() session: UserSession, @Body() body: unknown) {
        return this.rules.create(session.user.id, parseRequest(UptimeRuleInputSchema, body))
    }

    @Put('uptime/rules/:id')
    @Header('Cache-Control', 'no-store')
    updateRule(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        return this.rules.update(session.user.id, id, parseRequest(UptimeRuleInputSchema, body))
    }

    @Delete('uptime/rules/:id')
    @Header('Cache-Control', 'no-store')
    async deleteRule(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        await this.rules.remove(session.user.id, id)
        return { ok: true as const }
    }

    @Get('nodes/:id/uptime')
    @Header('Cache-Control', 'no-store')
    nodeUptime(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        return this.uptime.nodeUptime(session.user.id, id)
    }

    @Get('nodes/:id/uptime/events')
    @Header('Cache-Control', 'no-store')
    events(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Query() query: unknown) {
        return this.uptime.events(session.user.id, id, parseRequest(UptimeListQuerySchema, query))
    }

    @Get('nodes/:id/uptime/:checkId/history')
    @Header('Cache-Control', 'no-store')
    history(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Param('checkId', ParseUUIDPipe) checkId: string,
        @Query() query: unknown,
    ) {
        return this.uptime.history(session.user.id, id, checkId, parseRequest(UptimeListQuerySchema, query))
    }
}
