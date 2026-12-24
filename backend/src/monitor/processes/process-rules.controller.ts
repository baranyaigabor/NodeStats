import { Body, Controller, Delete, Get, Header, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { ProcessRuleInputSchema, ProcessRuleListQuerySchema, ProcessRuleUpdateSchema } from '@fullstack-starter/shared'
import { parseRequest } from '../event-support/request-parse.js'
import { ProcessRulesService } from './process-rules.service.js'

/** HTTP surface for per-node process alert rules. Strictly scoped to the authenticated account. */
@Controller('monitor/process-rules')
export class ProcessRulesController {
    constructor(private readonly rules: ProcessRulesService) {}

    @Get()
    @Header('Cache-Control', 'no-store')
    list(@Session() session: UserSession, @Query() query: unknown) {
        const parsed = parseRequest(ProcessRuleListQuerySchema, query)
        return this.rules.list(session.user.id, parsed.nodeId)
    }

    @Post()
    @Header('Cache-Control', 'no-store')
    create(@Session() session: UserSession, @Body() body: unknown) {
        return this.rules.create(session.user.id, parseRequest(ProcessRuleInputSchema, body))
    }

    @Patch(':id')
    @Header('Cache-Control', 'no-store')
    update(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        return this.rules.update(session.user.id, id, parseRequest(ProcessRuleUpdateSchema, body))
    }

    @Delete(':id')
    @Header('Cache-Control', 'no-store')
    async remove(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        await this.rules.remove(session.user.id, id)
        return { ok: true as const }
    }
}
