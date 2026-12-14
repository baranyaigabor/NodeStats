import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common'
import { AuthService } from '@thallesp/nestjs-better-auth'
import { createHmac, randomBytes } from 'node:crypto'
import {
    applicationOrigin,
    NativeExchangeSchema,
    NativeOAuthPollSchema,
    NativeStartSchema,
    NativeWebHandoffConsumeSchema,
    SocialProviderSchema,
} from '@fullstack-starter/shared'
import { CacheService } from '../cache/cache.service.js'
import type { createAuth } from './auth.js'

import {
    desktopOAuthOrigin,
    hashNativeSecret as hash,
    nativeAuthKey,
    nativeOAuthInitiation,
    type NativeFlow as Flow,
} from './native-oauth.js'

@Injectable()
export class NativeAuthService {
    constructor(
        private readonly cache: CacheService,
        private readonly auth: AuthService<ReturnType<typeof createAuth>>,
    ) {}

    private enabled() {
        if (process.env.NATIVE_AUTH_ENABLED !== 'true') throw new NotFoundException()
    }
    private key(flow: string) {
        if (!/^[a-f0-9]{64}$/.test(flow)) throw new BadRequestException('Invalid native sign-in request')
        return nativeAuthKey(flow)
    }
    private webHandoffKey(code: string) {
        if (!/^[a-f0-9]{64}$/.test(code)) throw new BadRequestException('Invalid sign-in handoff')
        return `native-web-handoff:${process.env.APP_ID}:${hash(code)}`
    }
    private serializeSessionCookie(
        name: string,
        value: string,
        attributes: {
            domain?: string
            httpOnly?: boolean
            maxAge?: number
            path?: string
            secure?: boolean
            sameSite?: string
            partitioned?: boolean
        },
        fallbackMaxAge?: number,
    ) {
        const parts = [`${name}=${value}`]
        const maxAge = typeof attributes.maxAge === 'number' ? attributes.maxAge : fallbackMaxAge
        if (typeof maxAge === 'number' && maxAge >= 0) parts.push(`Max-Age=${Math.floor(maxAge)}`)
        const lowerName = name.toLowerCase()
        const isHost = lowerName.startsWith('__host-')
        if (attributes.domain && !isHost) parts.push(`Domain=${attributes.domain}`)
        parts.push(`Path=${isHost ? '/' : attributes.path || '/'}`)
        if (attributes.httpOnly !== false) parts.push('HttpOnly')
        const sameSite = attributes.sameSite ? attributes.sameSite.toLowerCase() : 'lax'
        if (
            attributes.secure ||
            isHost ||
            lowerName.startsWith('__secure-') ||
            attributes.partitioned ||
            sameSite === 'none'
        )
            parts.push('Secure')
        parts.push(`SameSite=${sameSite.charAt(0).toUpperCase()}${sameSite.slice(1)}`)
        if (attributes.partitioned) parts.push('Partitioned')
        return parts.join('; ')
    }
    async createWebHandoff(userId: string) {
        this.enabled()
        const code = randomBytes(32).toString('hex')
        await this.cache.set(this.webHandoffKey(code), JSON.stringify({ userId }), 60)
        const url = new URL('/native/handoff', applicationOrigin(process.env))
        url.hash = new URLSearchParams({ code }).toString()
        return { browserUrl: url.toString(), expiresIn: 60 }
    }
    async consumeWebHandoff(body: unknown) {
        this.enabled()
        const parsed = NativeWebHandoffConsumeSchema.safeParse(body)
        if (!parsed.success) throw new BadRequestException('Invalid sign-in handoff')
        const key = this.webHandoffKey(parsed.data.code)
        const raw = await this.cache.client.eval(
            "local v = redis.call('GET', KEYS[1]); if v then redis.call('DEL', KEYS[1]); end; return v",
            1,
            key,
        )
        if (typeof raw !== 'string') throw new BadRequestException('Sign-in link expired or already used')
        const { userId } = JSON.parse(raw) as { userId?: string }
        if (!userId) throw new BadRequestException('Sign-in link expired or already used')
        const context = await this.auth.instance.$context
        const session = await context.internalAdapter.createSession(userId)
        if (!session) throw new BadRequestException('Could not create web session')
        const signature = createHmac('sha256', context.secret).update(session.token).digest('base64')
        const cookieValue = encodeURIComponent(`${session.token}.${signature}`)
        const { name, attributes } = context.authCookies.sessionToken
        const setCookie = this.serializeSessionCookie(name, cookieValue, attributes, context.sessionConfig?.expiresIn)
        return { userId, setCookie }
    }
    async start(body: unknown) {
        this.enabled()
        const parsed = NativeStartSchema.safeParse(body)
        if (!parsed.success) throw new BadRequestException('Invalid native sign-in request')
        const { intent, provider } = parsed.data
        if (provider) {
            const context = await this.auth.instance.$context
            if (intent !== 'sign-in' || !context.socialProviders.some((entry) => entry.id === provider)) {
                throw new BadRequestException('This sign-in provider is unavailable')
            }
        }
        const flow = randomBytes(32).toString('hex')
        await this.cache.set(this.key(flow), JSON.stringify(parsed.data), 300)
        if (provider) {
            const url = new URL(`/api/native-auth/oauth/${flow}`, desktopOAuthOrigin())
            return { flow, browserUrl: url.href, expiresIn: 300 }
        }
        const url = new URL(
            parsed.data.intent === 'password-reset' ? '/forgot-password' : '/native/connect',
            applicationOrigin(process.env),
        )
        if (parsed.data.intent === 'password-reset') url.searchParams.set('native', '1')
        url.searchParams.set('flow', flow)
        return { flow, browserUrl: url.toString(), expiresIn: 300 }
    }
    async openDesktopOAuth(flow: string) {
        this.enabled()
        const key = this.key(flow)
        const raw = await this.cache.get(key)
        const value = raw ? (JSON.parse(raw) as Flow) : undefined
        const provider = SocialProviderSchema.safeParse(value?.provider)
        if (!value || !provider.success || value.oauthStarted) {
            throw new BadRequestException('Desktop sign-in expired. Start again in the app.')
        }
        const started = await this.cache.client.eval(
            "if redis.call('GET',KEYS[1]) == ARGV[1] then redis.call('SET',KEYS[1],ARGV[2],'KEEPTTL'); return 1 else return 0 end",
            1,
            key,
            raw!,
            JSON.stringify({ ...value, oauthStarted: true }),
        )
        if (!started) throw new BadRequestException('Desktop sign-in already started')
        const origin = desktopOAuthOrigin()
        const errorCallbackURL = new URL(`/api/native-auth/oauth/${flow}/error`, origin).href
        try {
            const { headers, response } = await nativeOAuthInitiation.run(flow, () =>
                this.auth.instance.api.signInSocial({
                    body: { provider: provider.data, callbackURL: origin, errorCallbackURL, disableRedirect: true },
                    headers: new Headers({ origin }),
                    returnHeaders: true,
                }),
            )
            if (!response.url) throw new Error('No provider authorization URL')
            return { location: response.url, cookies: headers.getSetCookie() }
        } catch {
            await this.failDesktopOAuth(flow, undefined)
        }
    }

    async failDesktopOAuth(flow: string, reason: string | undefined) {
        this.enabled()
        const key = this.key(flow)
        const raw = await this.cache.get(key)
        const value = raw ? (JSON.parse(raw) as Flow) : undefined
        if (!value?.provider || !value.oauthStarted || value.otpChallenge || value.oauthFailure) return
        const failure = reason === 'access_denied' ? 'cancelled' : 'failed'
        await this.cache.client.eval(
            "if redis.call('GET',KEYS[1]) == ARGV[1] then redis.call('SET',KEYS[1],ARGV[2],'KEEPTTL'); return 1 else return 0 end",
            1,
            key,
            raw!,
            JSON.stringify({ ...value, oauthFailure: failure }),
        )
    }

    async pollDesktopOAuth(body: unknown) {
        this.enabled()
        const parsed = NativeOAuthPollSchema.safeParse(body)
        if (!parsed.success) throw new BadRequestException('Invalid native sign-in request')
        const { flow, state, verifier } = parsed.data
        const key = this.key(flow)
        const raw = await this.cache.get(key)
        const value = raw ? (JSON.parse(raw) as Flow) : undefined
        if (!value?.provider || value.state !== state || value.challenge !== hash(verifier)) {
            throw new BadRequestException('Desktop sign-in expired. Start again in the app.')
        }
        if (!value.otpChallenge && !value.oauthFailure) return { status: 'pending' as const }
        if (!(await this.consume(key, raw!))) throw new BadRequestException('Desktop sign-in already completed')
        if (value.oauthFailure) return { status: value.oauthFailure }

        const context = await this.auth.instance.$context
        const { name, attributes } = context.createAuthCookie('two_factor', { maxAge: 600 })
        const signature = createHmac('sha256', context.secret).update(value.otpChallenge!).digest('base64')
        const cookieValue = encodeURIComponent(`${value.otpChallenge}.${signature}`)
        return { status: 'ready' as const, setCookie: this.serializeSessionCookie(name, cookieValue, attributes) }
    }

    async authorize(flow: string, userId: string) {
        this.enabled()
        const key = this.key(flow)
        const raw = await this.cache.get(key)
        if (!raw) throw new BadRequestException('Sign-in request expired')
        const value = JSON.parse(raw) as Flow
        if (value.intent !== 'sign-in' || value.provider || value.codeHash)
            throw new BadRequestException('Sign-in request already approved')
        return this.approve(flow, key, raw, { ...value, userId })
    }
    async resetHandoff(flow: string, resetToken: string) {
        this.enabled()
        if (!/^[A-Za-z0-9_-]{16,256}$/.test(resetToken)) throw new BadRequestException('Invalid reset link')
        const key = this.key(flow)
        const raw = await this.cache.get(key)
        if (!raw) throw new BadRequestException('App reset request expired')
        const value = JSON.parse(raw) as Flow
        if (value.intent !== 'password-reset' || value.codeHash)
            throw new BadRequestException('Invalid app reset request')
        return this.approve(flow, key, raw, { ...value, resetToken })
    }
    private async approve(flow: string, key: string, raw: string, value: Flow) {
        const code = randomBytes(32).toString('hex')
        const updated = JSON.stringify({ ...value, codeHash: hash(code) })
        const accepted = await this.cache.client.eval(
            "if redis.call('GET',KEYS[1]) == ARGV[1] then redis.call('SET',KEYS[1],ARGV[2],'EX',60); return 1 else return 0 end",
            1,
            key,
            raw,
            updated,
        )
        if (!accepted) throw new BadRequestException('Sign-in request already consumed')
        const callback = new URL(
            `${process.env.NATIVE_APP_SCHEME}://auth/${value.intent === 'password-reset' ? 'reset' : 'callback'}`,
        )
        callback.search = new URLSearchParams({
            flow,
            code,
            state: value.state,
        }).toString()
        return { callbackUrl: callback.toString() }
    }
    async exchange(body: unknown) {
        this.enabled()
        const parsed = NativeExchangeSchema.safeParse(body)
        if (!parsed.success) throw new BadRequestException('Invalid native sign-in exchange')
        const { flow, code, state, verifier } = parsed.data
        const key = this.key(flow)
        const raw = await this.cache.get(key)
        const value: Flow | null = raw ? JSON.parse(raw) : null
        if (
            !value ||
            value.provider ||
            !(value.intent === 'password-reset' ? value.resetToken : value.userId) ||
            value.state !== state ||
            value.challenge !== hash(verifier) ||
            value.codeHash !== hash(code)
        )
            throw new BadRequestException('Invalid or expired native sign-in exchange')
        const consumed = await this.consume(key, raw!)
        if (!consumed) throw new BadRequestException('Sign-in request already consumed')
        if (value.intent === 'password-reset') return { resetToken: value.resetToken! }
        const context = await this.auth.instance.$context
        // A new session lets native logout revoke this device without logging out the browser.
        const session = await context.internalAdapter.createSession(value.userId!)
        if (!session) throw new BadRequestException('Could not create native session')
        const signature = createHmac('sha256', context.secret).update(session.token).digest('base64')
        return {
            token: encodeURIComponent(`${session.token}.${signature}`),
            expiresAt: session.expiresAt.toISOString(),
        }
    }
    private consume(key: string, raw: string) {
        return this.cache.client.eval(
            "if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) else return 0 end",
            1,
            key,
            raw,
        )
    }
}
