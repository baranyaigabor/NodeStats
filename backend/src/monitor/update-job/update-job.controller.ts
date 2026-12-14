import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { UpdateJobService } from './update-job.service.js'

/** Account facing read of the latest remote update of a node. An update is started through the command endpoint. */
@Controller('monitor')
export class UpdateJobController {
    constructor(private readonly updates: UpdateJobService) {}

    @Get('nodes/:id/update')
    latest(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        return this.updates.latest(session.user.id, id)
    }
}
