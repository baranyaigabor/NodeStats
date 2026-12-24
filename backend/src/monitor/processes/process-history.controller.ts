import { Controller, Get, Header, Param, ParseUUIDPipe, Query } from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { ProcessHistoryQuerySchema } from '@fullstack-starter/shared'
import { parseRequest } from '../event-support/request-parse.js'
import { ProcessHistoryService } from './process-history.service.js'

/** HTTP surface for per-node stored process history. Strictly scoped to the authenticated account. */
@Controller('monitor')
export class ProcessHistoryController {
    constructor(private readonly processHistory: ProcessHistoryService) {}

    @Get('nodes/:id/processes/history')
    @Header('Cache-Control', 'no-store')
    history(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Query() query: unknown) {
        return this.processHistory.history(session.user.id, id, parseRequest(ProcessHistoryQuerySchema, query))
    }
}
