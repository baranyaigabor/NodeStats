import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable } from '@nestjs/common'
import { NodeQuota } from '../monitor/node-quota.js'
import { nodeCredentialHash } from '../monitor/credential.js'
import type { Request, Response } from 'express'
import { RateLimitService } from './rate-limit.service.js'

const monitorTreePath = '/api/monitor/tree'
const ipPrincipal = (request: Request) => request.ip || request.socket.remoteAddress || 'unknown'
const sanitizeKeyPart = (value: string) => value.replace(/[^a-zA-Z0-9_.:-]/g, '_')

function checkQuota(response: Response, result: Awaited<ReturnType<RateLimitService['consume']>>) {
    response.setHeader('X-RateLimit-Limit', result.limit.toString())
    response.setHeader('X-RateLimit-Remaining', Math.max(result.limit - result.count, 0).toString())
    response.setHeader('X-RateLimit-Reset', result.resetSeconds.toString())
    if (!result.allowed) {
        response.setHeader('Retry-After', result.resetSeconds.toString())
        throw new HttpException('Rate limit exceeded', HttpStatus.TOO_MANY_REQUESTS)
    }
}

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
        // The route guard runs after Better Auth has attached the verified session.
        if (['GET', 'HEAD'].includes(request.method) && /^\/api\/monitor\/tree\/?$/i.test(request.path)) return true
        const routePath = typeof request.route?.path === 'string' ? request.route.path : request.path
        let principal = ipPrincipal(request)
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
        } else if (request.method === 'POST' && request.path === '/api/monitor/samples/backfill') {
            // Keep backfill replay in its own per-node bucket so it can never starve live sample ingest.
            const digest = nodeCredentialHash(request.headers.authorization)
            const node = digest && this.nodeQuota.principal(digest)
            if (node) {
                principal = 'node-backfill-' + node
            }
        } else if (request.method === 'GET') {
            const nodeMatch =
                /^\/api\/monitor\/nodes\/([0-9a-f-]{36})\/(live|tasks|workload-actions|history(?:\/batch)?)$/i.exec(
                    request.path,
                )
            if (nodeMatch) scaledNodeId = nodeMatch[1]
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
            sanitizeKeyPart(principal),
            request.method,
            sanitizeKeyPart(routePath || request.url),
        ].join(':')
        checkQuota(response, await this.rateLimitService.consume(key, limitOverride))
        return true
    }
}

@Injectable()
export class MonitorTreeRateLimitGuard implements CanActivate {
    constructor(private readonly rateLimitService: RateLimitService) {}

    async canActivate(context: ExecutionContext) {
        const http = context.switchToHttp()
        const request = http.getRequest<Request & { session?: { user: { id: string } } | null }>()
        const response = http.getResponse<Response>()
        const accountId = request.session?.user.id
        const scope = sanitizeKeyPart(monitorTreePath)
        if (!accountId) {
            const key = `rate-limit:${sanitizeKeyPart(ipPrincipal(request))}:GET:${scope}`
            checkQuota(response, await this.rateLimitService.consume(key))
            return true
        }

        // Older desktop clients can request summaries four times a second.
        const summary = request.query.summary === '1'
        const view = summary ? 'summary' : 'full'
        const windowSeconds = this.rateLimitService.windowSeconds
        const account = await this.rateLimitService.consume(
            `rate-limit:${scope}:account:${view}:${accountId}`,
            (summary ? 10 : 3) * windowSeconds,
        )
        if (!account.allowed) checkQuota(response, account)
        const aggregate = await this.rateLimitService.consume(`rate-limit:${scope}:aggregate`, 200 * windowSeconds)
        checkQuota(response, aggregate.allowed ? account : aggregate)
        return true
    }
}
