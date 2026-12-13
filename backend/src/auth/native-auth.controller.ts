import {
    BadRequestException,
    Body,
    Controller,
    ForbiddenException,
    Get,
    Header,
    Headers,
    Param,
    Post,
    Query,
    Res,
} from '@nestjs/common'
import { AllowAnonymous, Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { applicationOrigin, nativeOrigins } from '@fullstack-starter/shared'
import type { Response } from 'express'
import { NativeAuthService } from './native-auth.service.js'

@Controller('native-auth')
export class NativeAuthController {
    constructor(private readonly nativeAuth: NativeAuthService) {}
    private checkOrigin(origin: string | undefined, browser = false) {
        const allowed = browser ? [applicationOrigin(process.env)] : nativeOrigins(process.env)
        if (!origin || !allowed.includes(origin)) throw new ForbiddenException('Invalid native authentication origin')
    }
    @Post('start')
    @AllowAnonymous()
    @Header('Cache-Control', 'no-store')
    start(@Body() body: unknown, @Headers('origin') origin?: string) {
        this.checkOrigin(origin)
        return this.nativeAuth.start(body)
    }
    @Get('oauth/:flow')
    @AllowAnonymous()
    @Header('Cache-Control', 'no-store')
    @Header('Referrer-Policy', 'no-referrer')
    async oauth(@Param('flow') flow: string, @Res() res: Response) {
        const opened = await this.nativeAuth.openDesktopOAuth(flow)
        if (!opened) {
            res.status(204).end()
            return
        }
        if (opened.cookies.length) res.append('Set-Cookie', opened.cookies)
        res.redirect(opened.location)
    }

    @Get('oauth/:flow/error')
    @AllowAnonymous()
    @Header('Cache-Control', 'no-store')
    @Header('Referrer-Policy', 'no-referrer')
    async oauthError(@Param('flow') flow: string, @Query('error') error: string | undefined, @Res() res: Response) {
        await this.nativeAuth.failDesktopOAuth(flow, error)
        res.status(204).end()
    }

    @Post('oauth/poll')
    @AllowAnonymous()
    @Header('Cache-Control', 'no-store')
    async oauthPoll(
        @Body() body: unknown,
        @Res({ passthrough: true }) res: Response,
        @Headers('origin') origin?: string,
    ) {
        this.checkOrigin(origin)
        const { status, setCookie } = await this.nativeAuth.pollDesktopOAuth(body)
        if (setCookie) res.append('Set-Cookie', setCookie)
        return { status }
    }

    @Post('authorize')
    @Header('Cache-Control', 'no-store')
    authorize(@Body() body: { flow?: string }, @Session() session: UserSession, @Headers('origin') origin?: string) {
        this.checkOrigin(origin, true)
        if (typeof body?.flow !== 'string') throw new BadRequestException('Missing sign-in request')
        return this.nativeAuth.authorize(body.flow, session.user.id)
    }
    @Post('exchange')
    @AllowAnonymous()
    @Header('Cache-Control', 'no-store')
    exchange(@Body() body: unknown, @Headers('origin') origin?: string) {
        this.checkOrigin(origin)
        return this.nativeAuth.exchange(body)
    }
    @Post('reset-handoff')
    @AllowAnonymous()
    @Header('Cache-Control', 'no-store')
    resetHandoff(@Body() body: { flow?: string; token?: string }, @Headers('origin') origin?: string) {
        this.checkOrigin(origin, true)
        if (typeof body?.flow !== 'string' || typeof body?.token !== 'string')
            throw new BadRequestException('Invalid reset handoff')
        return this.nativeAuth.resetHandoff(body.flow, body.token)
    }
    @Post('web-handoff')
    @Header('Cache-Control', 'no-store')
    createWebHandoff(@Session() session: UserSession, @Headers('origin') origin?: string) {
        this.checkOrigin(origin)
        return this.nativeAuth.createWebHandoff(session.user.id)
    }
    @Post('web-handoff/consume')
    @AllowAnonymous()
    @Header('Cache-Control', 'no-store')
    async consumeWebHandoff(
        @Body() body: unknown,
        @Res({ passthrough: true }) res: Response,
        @Headers('origin') origin?: string,
    ) {
        this.checkOrigin(origin, true)
        const { userId, setCookie } = await this.nativeAuth.consumeWebHandoff(body)
        res.append('Set-Cookie', setCookie)
        return { ok: true as const, userId }
    }
}
