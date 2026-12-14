import { Controller, Get, Header, Param, ParseUUIDPipe, Query } from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { DriftQuerySchema } from '@fullstack-starter/shared'
import { parseRequest } from '../event-support/request-parse.js'
import { DriftReadService } from './drift-read.service.js'

/** HTTP surface of the drift log. Both routes only read data of the authenticated account. */
@Controller('monitor')
export class DriftController {
    constructor(private readonly drift: DriftReadService) {}

    @Get('drift')
    @Header('Cache-Control', 'no-store')
    accountDrift(@Session() session: UserSession, @Query() query: unknown) {
        return this.drift.accountDrift(session.user.id, parseRequest(DriftQuerySchema, query))
    }

    @Get('nodes/:id/drift')
    @Header('Cache-Control', 'no-store')
    nodeDrift(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Query() query: unknown) {
        return this.drift.nodeDrift(session.user.id, id, parseRequest(DriftQuerySchema, query))
    }
}
