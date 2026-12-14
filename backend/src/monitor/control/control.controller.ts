import { Body, Controller, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { ControlCommandSubmitSchema } from '@fullstack-starter/shared'
import { parse } from '../monitor.controller.js'
import { CommandService } from './command-service.js'

/** Account facing endpoints of the control channel: submit a command, read its status, read node capabilities. */
@Controller('monitor')
export class ControlController {
    constructor(private readonly commands: CommandService) {}

    @Post('nodes/:id/commands')
    submit(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
        return this.commands.submit(session.user.id, id, parse(ControlCommandSubmitSchema, body))
    }

    @Get('nodes/:id/commands/:commandId')
    status(
        @Session() session: UserSession,
        @Param('id', ParseUUIDPipe) id: string,
        @Param('commandId', ParseUUIDPipe) commandId: string,
    ) {
        return this.commands.status(session.user.id, id, commandId)
    }

    @Get('nodes/:id/control')
    control(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        return this.commands.nodeStatus(session.user.id, id)
    }
}
