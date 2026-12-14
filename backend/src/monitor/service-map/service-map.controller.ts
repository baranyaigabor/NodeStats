import { Controller, Get, Header, Param, ParseUUIDPipe, Query } from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { ServiceMapCompareQuerySchema } from '@fullstack-starter/shared'
import { parseRequest } from '../event-support/request-parse.js'
import { ServiceMapReadService } from './service-map-read.service.js'

/** HTTP surface of the service map of a node. Every route only reads data of the authenticated account. */
@Controller('monitor')
export class ServiceMapController {
    constructor(private readonly serviceMap: ServiceMapReadService) {}

    @Get('nodes/:id/service-map')
    @Header('Cache-Control', 'no-store')
    latest(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        return this.serviceMap.nodeMap(session.user.id, id)
    }

    @Get('nodes/:id/service-map/snapshots')
    @Header('Cache-Control', 'no-store')
    snapshots(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        return this.serviceMap.snapshots(session.user.id, id)
    }

    @Get('nodes/:id/service-map/compare')
    @Header('Cache-Control', 'no-store')
    compare(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Query() query: unknown) {
        return this.serviceMap.compare(session.user.id, id, parseRequest(ServiceMapCompareQuerySchema, query))
    }
}
