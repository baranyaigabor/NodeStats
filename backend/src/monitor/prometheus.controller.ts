import {
    BadGatewayException,
    BadRequestException,
    Body,
    Controller,
    GatewayTimeoutException,
    Get,
    Header,
    HttpCode,
    HttpException,
    NotFoundException,
    Post,
} from '@nestjs/common'
import { Session, type UserSession } from '@thallesp/nestjs-better-auth'
import { z } from 'zod'
import { RateLimitService } from '../rate-limit/rate-limit.service.js'

export const prometheusQuerySchema = z
    .object({
        expression: z.string().trim().min(1).max(2048),
        start: z.number().int().min(0),
        end: z.number().int().min(0).max(8.64e15),
    })
    .strict()

const metadataLimit = 200
const prometheusRangeLimitSeconds = 30 * 86_400
export const prometheusMetadataSchema = z
    .object({
        label: z.enum(['__name__', 'instance', 'service', 'job']),
        metric: z.string().min(1).max(256).optional(),
        start: z.number().int().min(0),
        end: z.number().int().max(8.64e15),
    })
    .strict()

export function configuredSource(userId: string): URL | undefined {
    const { NODESTATS_PROMETHEUS_URL: endpoint, NODESTATS_PROMETHEUS_USER_ID: owner } = process.env
    if (!endpoint || !owner || userId !== owner) return
    const url = URL.parse(endpoint)
    if (!url || !['http:', 'https:'].includes(url.protocol) || /[?#]/.test(url.href) || url.username || url.password)
        return
    return url
}

export async function readPrometheusReply(response: Response) {
    const decoder = new TextDecoder()
    let bytes = 0
    let body = ''
    for await (const chunk of response.body ?? []) {
        bytes += chunk.byteLength
        if (bytes > 4 * 1024 * 1024)
            throw new BadGatewayException('Prometheus returned too much data. Narrow the query or time range.')
        body += decoder.decode(chunk, { stream: true })
    }
    return body + decoder.decode()
}

function prometheusHeaders() {
    const headers = new Headers({ Accept: 'application/json' })
    const token = process.env.NODESTATS_PROMETHEUS_TOKEN?.trim()
    if (token) headers.set('Authorization', 'Bearer ' + token)
    return headers
}

@Controller('monitor/prometheus')
export class PrometheusController {
    constructor(private readonly rateLimit: RateLimitService) {}

    @Get('source')
    @Header('Cache-Control', 'no-store')
    source(@Session() session: UserSession) {
        return { available: Boolean(configuredSource(session.user.id)) }
    }

    @Post('metadata')
    @HttpCode(200)
    @Header('Cache-Control', 'no-store')
    async metadata(@Session() session: UserSession, @Body() input: unknown): Promise<{ values: string[] }> {
        const url = configuredSource(session.user.id)
        if (!url) throw new NotFoundException('A Prometheus source is unavailable for this account.')
        const parsed = prometheusMetadataSchema.safeParse(input)
        if (!parsed.success) throw new BadRequestException('Enter a supported Prometheus label and a valid time range.')
        const { label, metric, start, end } = parsed.data
        if (end <= start || end - start > prometheusRangeLimitSeconds * 1000)
            throw new BadRequestException('Choose a valid time range of up to 30 days.')
        const quota = await this.rateLimit.consume('monitor:prometheus:metadata:' + session.user.id, 30)
        if (!quota.allowed) throw new HttpException('Prometheus metadata rate limit exceeded.', 429)

        url.pathname = url.pathname.replace(/\/+$/, '') + '/api/v1/label/' + label + '/values'
        url.search = new URLSearchParams({
            start: String(start / 1000),
            end: String(end / 1000),
            limit: String(metadataLimit),
        }).toString()
        if (metric) url.searchParams.set('match[]', '{__name__=' + JSON.stringify(metric) + '}')
        const headers = prometheusHeaders()
        const signal = AbortSignal.timeout(12_000)
        try {
            const response = await fetch(url, { headers, redirect: 'error', signal })
            if (!response.ok) {
                void response.body?.cancel().catch(() => undefined)
                throw new BadGatewayException('Prometheus could not return its label values.')
            }
            const result = JSON.parse(await readPrometheusReply(response)) as {
                status?: unknown
                data?: unknown
            } | null
            if (result?.status !== 'success' || !Array.isArray(result.data))
                throw new BadGatewayException('Prometheus returned invalid label values.')
            const values = result.data
                .filter(
                    (value): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256,
                )
                .slice(0, metadataLimit)
            return { values: [...new Set(values)].sort() }
        } catch (error) {
            if (signal.aborted) throw new GatewayTimeoutException('Prometheus label discovery timed out.')
            if (error instanceof HttpException) throw error
            throw new BadGatewayException('The web server could not load Prometheus label values.')
        }
    }

    @Post('query')
    @HttpCode(200)
    @Header('Cache-Control', 'no-store')
    async query(@Session() session: UserSession, @Body() input: unknown) {
        const url = configuredSource(session.user.id)
        if (!url) throw new NotFoundException('A Prometheus source is unavailable for this account.')
        const parsed = prometheusQuerySchema.safeParse(input)
        if (!parsed.success)
            throw new BadRequestException('Enter a PromQL expression of up to 2,048 characters and a valid time range.')
        const { expression, start, end } = parsed.data
        if (end <= start || end - start > prometheusRangeLimitSeconds * 1000)
            throw new BadRequestException('Choose a valid time range of up to 30 days.')
        const quota = await this.rateLimit.consume('monitor:prometheus:' + session.user.id, 15)
        if (!quota.allowed) throw new HttpException('Prometheus query rate limit exceeded.', 429)

        const step = Math.max(1, Math.ceil((end - start) / 600_000))
        url.pathname = url.pathname.replace(/\/+$/, '') + '/api/v1/query_range'
        const form = new URLSearchParams({
            query: expression,
            start: String(start / 1000),
            end: String(end / 1000),
            step: String(step),
            timeout: '10s',
            limit: '21',
        })
        const headers = prometheusHeaders()
        const signal = AbortSignal.timeout(12_000)
        try {
            const response = await fetch(url, { method: 'POST', body: form, headers, redirect: 'error', signal })
            return { status: response.status, body: await readPrometheusReply(response), step }
        } catch (error) {
            if (signal.aborted) throw new GatewayTimeoutException('The Prometheus query timed out.')
            if (error instanceof HttpException) throw error
            throw new BadGatewayException('The web server could not reach its Prometheus source.')
        }
    }
}
