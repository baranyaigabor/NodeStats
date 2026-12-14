import { Body, Controller, Delete, Get, Header, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { AuditQuerySchema, AuditRuleInputSchema } from '@fullstack-starter/shared'
import { parseRequest } from '../event-support/request-parse.js'
import { AuditReadService } from './audit-read.service.js'
import { AuditRulesService } from './audit-rules.service.js'

/** HTTP surface of the audit events of a node and the burst rules. Everything is bound to the authenticated account. */
@Controller('monitor')
export class AuditController {
    constructor(
        private readonly audit: AuditReadService,
        private readonly rules: AuditRulesService,
    ) {}

    @Get('nodes/:id/audit-events')
    @Header('Cache-Control', 'no-store')
    events(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Query() query: unknown) {
        return this.audit.nodeEvents(session.user.id, id, parseRequest(AuditQuerySchema, query))
    }

    @Get('nodes/:id/audit-events/summary')
    @Header('Cache-Control', 'no-store')
    summary(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Query() query: unknown) {
        return this.audit.nodeSummary(session.user.id, id, parseRequest(AuditQuerySchema, query))
    }

    @Get('audit/rules')
    @Header('Cache-Control', 'no-store')
    listRules(@Session() session: UserSession) {
        return this.rules.list(session.user.id)
    }

    @Post('audit/rules')
    @Header('Cache-Control', 'no-store')
    createRule(@Session() session: UserSession, @Body() body: unknown) {
        return this.rules.create(session.user.id, parseRequest(AuditRuleInputSchema, body))
    }

    @Put('audit/rules/:id')
    @Header('Cache-Control', 'no-store')
    updateRule(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        return this.rules.update(session.user.id, id, parseRequest(AuditRuleInputSchema, body))
    }

    @Delete('audit/rules/:id')
    @Header('Cache-Control', 'no-store')
    async deleteRule(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        await this.rules.remove(session.user.id, id)
        return { ok: true as const }
    }
}
