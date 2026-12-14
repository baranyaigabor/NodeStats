import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common'
import { AllowAnonymous, Session, type UserSession } from '@thallesp/nestjs-better-auth'
import type { Request } from 'express'
import { EnrollmentCreateSchema, EnrollmentRedeemSchema } from '@fullstack-starter/shared'
import { parse } from '../monitor.controller.js'
import { EnrollmentService } from './enrollment.service.js'

const UNKNOWN_CLIENT = 'unknown'

/** Endpoints of dashboard driven enrollment: account facing management and the token based redeem. */
@Controller('monitor')
export class EnrollmentController {
    constructor(private readonly enrollments: EnrollmentService) {}

    @Post('enrollments')
    create(@Session() session: UserSession, @Body() body: unknown) {
        return this.enrollments.create(session.user.id, parse(EnrollmentCreateSchema, body ?? {}))
    }

    @Get('enrollments')
    list(@Session() session: UserSession) {
        return this.enrollments.list(session.user.id)
    }

    @Delete('enrollments/:id')
    revoke(@Session() session: UserSession, @Param('id', ParseUUIDPipe) id: string) {
        return this.enrollments.revoke(session.user.id, id)
    }

    @AllowAnonymous()
    @Post('enroll/redeem')
    redeem(@Req() request: Request, @Body() body: unknown) {
        const client = request.ip ?? request.socket.remoteAddress ?? UNKNOWN_CLIENT
        return this.enrollments.redeem(parse(EnrollmentRedeemSchema, body), client)
    }
}
