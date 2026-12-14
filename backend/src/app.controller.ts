import { integrationFeatures, nativeOrigins, SocialProviderSchema } from '@fullstack-starter/shared'
import type { HealthResponse, PublicConfig } from '@fullstack-starter/shared'
import {
    Controller,
    ForbiddenException,
    Get,
    Header,
    NotFoundException,
    Query,
    Res,
    ServiceUnavailableException,
} from '@nestjs/common'
import { ApiExcludeEndpoint } from '@nestjs/swagger'
import { AllowAnonymous, AuthService } from '@thallesp/nestjs-better-auth'
import type { Response } from 'express'
import type { createAuth } from './auth/auth.js'
import { CacheService } from './cache/cache.service.js'
import { DatabaseService } from './database/database.service.js'
import { SearchService } from './search/search.service.js'
import { VirusScannerService } from './virusscanner/virusscanner.service.js'

const turnstileSiteKeyPattern = /^[0-9A-Za-z_-]{1,128}$/

export function renderCaptchaFrameHtml(siteKey: string, parentOrigin: string): string {
    const serializedKey = JSON.stringify(siteKey).replaceAll('<', '\\u003c')
    const serializedOrigin = JSON.stringify(parentOrigin).replaceAll('<', '\\u003c')
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
html, body { margin: 0; padding: 0; background: transparent; color-scheme: dark; overflow: hidden; }
#turnstile-widget { min-height: 65px; width: 100%; filter: grayscale(1); }
</style>
</head>
<body>
<div id="turnstile-widget"></div>
<script>
(() => {
    const siteKey = ${serializedKey};
    const parentOrigin = ${serializedOrigin};
    const container = document.getElementById('turnstile-widget');
    let widget = null;
    const post = (payload) => {
        try {
            window.parent.postMessage({ type: 'nodestats-turnstile', ...payload }, parentOrigin);
        } catch {
            /* Ignore detached parent frame. */
        }
    };
    const reportSize = () => {
        const height = Math.max(65, Math.ceil(document.documentElement.scrollHeight));
        post({ event: 'resize', height });
    };
    const render = () => {
        const api = window.turnstile;
        if (!api || typeof api.render !== 'function' || !container || container.clientWidth === 0) return;
        const size = container.clientWidth >= 300 ? 'flexible' : 'compact';
        if (widget && widget.size === size) return;
        if (widget) {
            api.remove(widget.id);
            post({ event: 'token', token: null });
        }
        const id = api.render(container, {
            sitekey: siteKey,
            size,
            theme: 'dark',
            callback: (token) => { post({ event: 'token', token }); reportSize(); },
            'error-callback': () => { post({ event: 'token', token: null }); reportSize(); },
            'expired-callback': () => { post({ event: 'token', token: null }); reportSize(); },
            'timeout-callback': () => { post({ event: 'token', token: null }); reportSize(); },
        });
        widget = { id, size };
        reportSize();
    };
    window.__nsRenderTurnstile = render;
    window.addEventListener('message', (event) => {
        if (event.origin !== parentOrigin) return;
        if (event.data && event.data.type === 'nodestats-turnstile-reset' && window.turnstile && widget) {
            window.turnstile.reset(widget.id);
            post({ event: 'token', token: null });
        }
    });
    if (typeof ResizeObserver === 'function' && container) {
        new ResizeObserver(() => { render(); reportSize(); }).observe(container);
    }
    post({ event: 'ready' });
    render();
})();
</script>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer onload="window.__nsRenderTurnstile && window.__nsRenderTurnstile()"></script>
</body>
</html>`
}

@Controller()
@AllowAnonymous()
export class AppController {
    constructor(
        private readonly auth: AuthService<ReturnType<typeof createAuth>>,
        private readonly databaseService: DatabaseService,
        private readonly cacheService: CacheService,
        private readonly searchService: SearchService,
        private readonly virusScannerService: VirusScannerService,
    ) {}

    @Get('health')
    async getHealth(): Promise<HealthResponse> {
        try {
            await this.withTimeout(
                Promise.all([
                    this.databaseService.pool.query('select 1'),
                    this.cacheService.client.ping(),
                    ...(process.env.SEARCH_ENABLED === 'true' ? [this.searchService.health()] : []),
                    ...(process.env.VIRUS_SCAN_ENABLED === 'true' ? [this.virusScannerService.ping()] : []),
                ]),
                3_000,
            )
        } catch {
            throw new ServiceUnavailableException('A required service is unavailable')
        }

        return { status: 'ok' }
    }

    @Get('health/live')
    getLiveness(): HealthResponse {
        return { status: 'ok' }
    }

    @Get('config')
    @Header('Cache-Control', 'no-store')
    async getPublicConfig(): Promise<PublicConfig> {
        const { socialProviders } = await this.auth.instance.$context
        const siteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim()
        return {
            socialProviders: SocialProviderSchema.options.filter((id) =>
                socialProviders.some((provider) => provider.id === id),
            ),
            captcha: {
                enabled: Boolean(process.env.TURNSTILE_SECRET_KEY?.trim()),
                ...(siteKey && turnstileSiteKeyPattern.test(siteKey) ? { siteKey } : {}),
                expoReturnUrls:
                    process.env.EXPO_AUTH_ENABLED === 'true'
                        ? [
                              `${process.env.EXPO_APP_SCHEME || process.env.APP_ID}://captcha`,
                              ...(process.env.EXPO_WEB_ORIGIN
                                  ? [`${new URL(process.env.EXPO_WEB_ORIGIN).origin}/`]
                                  : []),
                              ...(process.env.NODE_ENV !== 'production' ? ['http://localhost:8081/'] : []),
                          ]
                        : [],
            },
            features: integrationFeatures(process.env),
            native: {
                enabled: process.env.NATIVE_AUTH_ENABLED === 'true',
                scheme: process.env.NATIVE_AUTH_ENABLED === 'true' ? process.env.NATIVE_APP_SCHEME! : null,
            },
        }
    }

    @Get('captcha/frame')
    @ApiExcludeEndpoint()
    getCaptchaFrame(@Query('origin') origin: string | undefined, @Res() response: Response) {
        const siteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim()
        if (!siteKey || !turnstileSiteKeyPattern.test(siteKey)) {
            throw new NotFoundException('Security check is not configured')
        }
        const allowedOrigins = nativeOrigins(process.env)
        if (!origin || !allowedOrigins.includes(origin)) {
            throw new ForbiddenException('Invalid security check origin')
        }

        response.setHeader('Content-Type', 'text/html; charset=utf-8')
        response.setHeader('Cache-Control', 'no-store')
        response.setHeader('X-Content-Type-Options', 'nosniff')
        response.setHeader('Referrer-Policy', 'no-referrer')
        response.setHeader(
            'Content-Security-Policy',
            [
                "default-src 'none'",
                "script-src 'unsafe-inline' https://challenges.cloudflare.com",
                'frame-src https://challenges.cloudflare.com',
                'connect-src https://challenges.cloudflare.com',
                "style-src 'unsafe-inline'",
                `frame-ancestors ${origin}`,
            ].join('; '),
        )
        response.send(renderCaptchaFrameHtml(siteKey, origin))
    }

    private async withTimeout<T>(promise: Promise<T>, timeoutMs: number) {
        let timeout: ReturnType<typeof setTimeout> | undefined

        try {
            return await Promise.race([
                promise,
                new Promise<never>((_, reject) => {
                    timeout = setTimeout(() => reject(new Error('Health check timed out')), timeoutMs)
                    timeout.unref()
                }),
            ])
        } finally {
            if (timeout) clearTimeout(timeout)
        }
    }
}
