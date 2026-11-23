import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common'
import { trustedOrigins } from '@fullstack-starter/shared'
import type { Request } from 'express'

@Injectable()
export class CookieOriginGuard implements CanActivate {
    canActivate(context: ExecutionContext) {
        if (context.getType() !== 'http') return true
        const request = context.switchToHttp().getRequest<Request>()
        if (!request.headers.cookie || ['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return true

        let origin = request.headers.origin
        if (!origin && request.headers.referer) origin = URL.parse(request.headers.referer)?.origin
        if (origin && trustedOrigins(process.env).includes(origin)) return true
        if (!origin && request.headers['sec-fetch-site'] === 'same-origin') return true
        throw new ForbiddenException('A trusted origin is required for cookie-authenticated changes')
    }
}
