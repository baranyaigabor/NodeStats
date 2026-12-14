import { Controller, Get, Header, Param, ParseUUIDPipe, Query } from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { AuditQuerySchema } from '@fullstack-starter/shared'
import { parseRequest } from '../event-support/request-parse.js'
import { AuditReadService } from './audit-read.service.js'

/** HTTP surface of the audit events of a node. Both routes only read data of the authenticated account. */
@Controller('monitor')
export class AuditController {
    constructor(private readonly audit: AuditReadService) {}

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
}
