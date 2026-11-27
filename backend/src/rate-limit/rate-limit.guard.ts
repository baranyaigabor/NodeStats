import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable } from '@nestjs/common'
import { NodeQuota } from '../monitor/node-quota.js'
import { nodeCredentialHash } from '../monitor/credential.js'
import type { Request, Response } from 'express'
import { RateLimitService } from './rate-limit.service.js'

@Injectable()
export class RateLimitGuard implements CanActivate {
    constructor(
        private readonly rateLimitService: RateLimitService,
        private readonly nodeQuota: NodeQuota,
    ) {}

    async canActivate(context: ExecutionContext) {
        if (context.getType() !== 'http') {
            return true
        }

        const http = context.switchToHttp()
        const request = http.getRequest<Request>()
        const response = http.getResponse<Response>()
        if (request.method === 'GET' && request.path === '/api/health/live') return true
        const routePath = typeof request.route?.path === 'string' ? request.route.path : request.path
        let principal = request.ip || request.socket.remoteAddress || 'unknown'
        let limitOverride: number | undefined
        let scaledNodeId: string | undefined
        if (request.method === 'POST' && request.path === '/api/monitor/samples') {
            // Agents behind the same proxy have independent quotas; arbitrary credentials share the IP quota.
            const digest = nodeCredentialHash(request.headers.authorization)
            const node = digest && this.nodeQuota.principal(digest)
            if (node) {
                principal = 'node-' + node
                scaledNodeId = node
            }
        } else if (request.method === 'GET') {
            const nodeMatch =
                /^\/api\/monitor\/nodes\/([0-9a-f-]{36})\/(live|tasks|workload-actions|history(?:\/batch)?)$/i.exec(
                    request.path,
                )
            if (nodeMatch) scaledNodeId = nodeMatch[1]
            else if (/^\/api\/monitor\/tree$/i.test(request.path)) {
                const fastestMs = this.nodeQuota.fastestInterval?.() ?? null
                if (fastestMs != null && fastestMs < 2000) {
                    const windowSeconds = Number(process.env.RATE_LIMIT_WINDOW_SECONDS || 60)
                    const defaultLimit = Number(process.env.RATE_LIMIT_MAX_REQUESTS || 120)
                    const needed = Math.ceil((windowSeconds * 1000) / Math.max(250, fastestMs)) * 2
                    limitOverride = Math.min(12_000, Math.max(defaultLimit, needed))
                }
            }
        }
        if (scaledNodeId) {
            const refreshMs = this.nodeQuota.intervalForNode(scaledNodeId)
            if (refreshMs != null && refreshMs < 2000) {
                const windowSeconds = Number(process.env.RATE_LIMIT_WINDOW_SECONDS || 60)
                const defaultLimit = Number(process.env.RATE_LIMIT_MAX_REQUESTS || 120)
                const needed = Math.ceil((windowSeconds * 1000) / Math.max(10, refreshMs)) * 2
                limitOverride = Math.min(12_000, Math.max(defaultLimit, needed))
            }
        }
        const key = [
            'rate-limit',
            this.sanitizeKeyPart(principal),
            request.method,
            this.sanitizeKeyPart(routePath || request.url),
        ].join(':')
        const result = await this.rateLimitService.consume(key, limitOverride)
        const remaining = Math.max(result.limit - result.count, 0)

        response.setHeader('X-RateLimit-Limit', result.limit.toString())
        response.setHeader('X-RateLimit-Remaining', remaining.toString())
        response.setHeader('X-RateLimit-Reset', result.resetSeconds.toString())

        if (!result.allowed) {
            response.setHeader('Retry-After', result.resetSeconds.toString())
            throw new HttpException('Rate limit exceeded', HttpStatus.TOO_MANY_REQUESTS)
        }

        return true
    }

    private sanitizeKeyPart(value: string) {
        return value.replace(/[^a-zA-Z0-9_.:-]/g, '_')
    }
}
