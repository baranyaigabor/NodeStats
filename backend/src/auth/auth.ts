import { applicationOrigin, trustedOrigins } from '@fullstack-starter/shared'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { bearer, captcha, twoFactor } from 'better-auth/plugins'
import { APIError, addOAuthServerContext, createAuthMiddleware, getOAuthState } from 'better-auth/api'
import { deleteSessionCookie } from 'better-auth/cookies'
import { generateRandomString } from 'better-auth/crypto'
import { expo } from '@better-auth/expo'
import { github as githubProvider } from 'better-auth/social-providers'
import type { CacheService } from '../cache/cache.service.js'
import { completeDesktopOAuth, desktopOAuthOrigin, nativeOAuthInitiation } from './native-oauth.js'
import type { DatabaseService } from '../database/database.service.js'
import type { MailService } from '../mail/mail.service.js'
import { accountLogo } from '../mail/templates/account-email.js'
import { renderResetPasswordEmail } from '../mail/templates/reset-password-email.js'
import { renderSignInCodeEmail } from '../mail/templates/sign-in-code-email.js'

const resetExpiryMinutes = 60
const codeExpiryMinutes = 5

function providerCredentials(prefix: string) {
    const clientId = process.env[`${prefix}_CLIENT_ID`]?.trim()
    const clientSecret = process.env[`${prefix}_CLIENT_SECRET`]?.trim()
    return clientId && clientSecret ? { clientId, clientSecret } : undefined
}

export function turnstileAllowedHostnames(env: Record<string, string | undefined>): string[] {
    const appDomain = env.APP_DOMAIN?.trim().toLowerCase()
    const nativeDomain = env.CLOUDFLARE_NATIVE_API_DOMAIN?.trim().toLowerCase()
    const nativeUrlHost = env.NATIVE_API_URL?.trim()
        ? URL.parse(env.NATIVE_API_URL.trim())?.hostname.toLowerCase()
        : undefined
    return [
        ...new Set([
            ...(appDomain ? [appDomain] : []),
            ...(nativeDomain ? [nativeDomain] : []),
            ...(nativeUrlHost ? [nativeUrlHost] : []),
            ...(env.NODE_ENV === 'production' ? [] : ['localhost']),
        ]),
    ]
}

export const createAuth = (databaseService: DatabaseService, mailService: MailService, cache?: CacheService) => {
    const appName = process.env.APP_NAME?.trim() || 'Fullstack Starter'
    const authBaseUrl = `${applicationOrigin(process.env)}/api/auth`
    const apple = providerCredentials('APPLE')
    const github = providerCredentials('GITHUB')
    const google = providerCredentials('GOOGLE')
    const microsoft = providerCredentials('MICROSOFT')
    const desktopOrigin = process.env.NATIVE_AUTH_ENABLED === 'true' ? desktopOAuthOrigin() : undefined
    const desktopGitHubCredentials = providerCredentials('GITHUB_DESKTOP')
    const desktopGitHub =
        github && desktopGitHubCredentials && desktopOrigin && desktopOrigin !== new URL(authBaseUrl).origin
            ? githubProvider(desktopGitHubCredentials)
            : undefined
    const allowedOrigins = [
        ...new Set([
            ...trustedOrigins(process.env),
            ...(desktopOrigin ? [desktopOrigin] : []),
            ...(apple ? ['https://appleid.apple.com'] : []),
        ]),
    ]
    const turnstileSecret = process.env.TURNSTILE_SECRET_KEY?.trim()
    const allowedTurnstileHosts = turnstileAllowedHostnames(process.env)
    const appleStateCookie = apple && authBaseUrl.startsWith('https://')
    return betterAuth({
        disabledPaths: [
            '/two-factor/enable',
            '/two-factor/disable',
            '/two-factor/get-totp-uri',
            '/two-factor/verify-totp',
            '/two-factor/generate-backup-codes',
            '/two-factor/verify-backup-code',
        ],
        hooks: {
            before: createAuthMiddleware(async (ctx) => {
                if (ctx.path === '/sign-in/social') {
                    if (ctx.body?.idToken) {
                        throw new APIError('BAD_REQUEST', { message: 'Continue through the provider sign-in page.' })
                    }
                    const desktopFlow = nativeOAuthInitiation.getStore()
                    if (desktopFlow && desktopOrigin) {
                        await addOAuthServerContext({ desktopFlow })
                        const socialProviders =
                            desktopGitHub && ctx.body?.provider === 'github'
                                ? [desktopGitHub, ...ctx.context.socialProviders]
                                : ctx.context.socialProviders
                        return { context: { context: { baseURL: `${desktopOrigin}/api/auth`, socialProviders } } }
                    }
                }
                if (
                    ctx.path === '/callback/:id' &&
                    desktopOrigin &&
                    ctx.request &&
                    new URL(ctx.request.url).origin === desktopOrigin
                ) {
                    const socialProviders =
                        desktopGitHub && ctx.params?.id === 'github'
                            ? [desktopGitHub, ...ctx.context.socialProviders]
                            : ctx.context.socialProviders
                    return { context: { context: { baseURL: `${desktopOrigin}/api/auth`, socialProviders } } }
                }
                if (ctx.path === '/two-factor/send-otp') {
                    const challenge = ctx.context.createAuthCookie('two_factor')
                    if (!(await ctx.getSignedCookie(challenge.name, ctx.context.secret))) {
                        throw new APIError('UNAUTHORIZED', {
                            code: 'INVALID_TWO_FACTOR_COOKIE',
                            message: 'Sign-in expired. Start again to request a code.',
                        })
                    }
                    if (!['smtp', 'ses', 'resend'].includes(process.env.MAIL_PROVIDER || '')) {
                        throw new APIError('SERVICE_UNAVAILABLE', {
                            message: 'Sign-in email is temporarily unavailable.',
                        })
                    }
                }
                if (ctx.path === '/two-factor/verify-otp' && ctx.body?.trustDevice) {
                    throw new APIError('BAD_REQUEST', { message: 'Email verification is required at each sign-in.' })
                }
            }),
            after: createAuthMiddleware(async (ctx) => {
                if (ctx.path !== '/two-factor/verify-otp') return
                // Better Auth creates this session only after accepting the emailed code.
                const user = ctx.context.newSession?.user
                if (user && !user.emailVerified)
                    await ctx.context.internalAdapter.updateUser(user.id, { emailVerified: true })
            }),
        },
        databaseHooks: {
            account: {
                create: {
                    before: async (account, ctx) => {
                        if (account.providerId === 'credential' && ctx?.path === '/reset-password') {
                            throw new APIError('BAD_REQUEST', { message: 'Use your OAuth provider to sign in.' })
                        }
                    },
                },
            },
            session: {
                create: {
                    before: async (session, ctx) => {
                        if (ctx?.path === '/sign-in/social') return false
                        if (ctx?.path !== '/callback/:id') return

                        const state = await getOAuthState()
                        if (!state || state.link) return false
                        // Start the existing email-code challenge before OAuth can create a session.
                        const maxAge = 600
                        const cookie = ctx.context.createAuthCookie('two_factor', { maxAge })
                        const identifier = `2fa-${generateRandomString(20)}`
                        const expiresAt = new Date(Date.now() + maxAge * 1000)
                        const adapter = ctx.context.internalAdapter
                        await adapter.createVerificationValue({ identifier, value: session.userId, expiresAt })
                        await adapter.createVerificationValue({
                            identifier: `2fa-attempts-${identifier}`,
                            value: '0',
                            expiresAt,
                        })

                        const desktopFlow = state.serverContext?.desktopFlow
                        if (typeof desktopFlow === 'string') {
                            const provider = ctx.params?.id
                            const completed =
                                cache && typeof provider === 'string'
                                    ? await completeDesktopOAuth(cache, desktopFlow, provider, identifier)
                                    : undefined
                            if (!completed) {
                                throw new APIError('BAD_REQUEST', {
                                    code: 'NATIVE_OAUTH_EXPIRED',
                                    message: 'Desktop sign-in expired. Start again in the app.',
                                })
                            }
                            throw new APIError('NO_CONTENT')
                        }

                        const origin = applicationOrigin(process.env)
                        const next = new URL(state.callbackURL, origin)
                        const login = new URL('/login', origin)
                        login.searchParams.set('oauthCode', '1')
                        if (next.origin === login.origin) {
                            login.searchParams.set('redirectTo', next.pathname + next.search)
                        }

                        deleteSessionCookie(ctx)
                        await ctx.setSignedCookie(cookie.name, identifier, ctx.context.secret, cookie.attributes)
                        throw ctx.redirect(login.href)
                    },
                },
            },
            user: {
                create: {
                    before: async (user) => ({ data: { ...user, twoFactorEnabled: true } }),
                },
            },
        },
        basePath: '/api/auth',
        baseURL: authBaseUrl,
        trustedOrigins: allowedOrigins,
        socialProviders: {
            apple,
            github,
            google,
            microsoft: microsoft && {
                ...microsoft,
                tenantId: process.env.MICROSOFT_TENANT_ID?.trim() || 'common',
            },
        },
        account: {
            encryptOAuthTokens: true,
            accountLinking: {
                // Older password accounts may have completed an email-code challenge without setting this flag.
                // Better Auth still requires the incoming provider to verify the matching address.
                requireLocalEmailVerified: false,
            },
        },
        secret: process.env.BETTER_AUTH_SECRET,
        advanced: {
            cookiePrefix: process.env.APP_ID || 'fullstack-starter',
            // Apple returns by cross-site form POST. Keep the signed OAuth state cookie available.
            cookies: appleStateCookie ? { state: { attributes: { sameSite: 'none', secure: true } } } : undefined,
        },
        database: drizzleAdapter(databaseService.db, {
            provider: 'pg',
        }),
        user: {
            fields: {
                image: 'profileImage',
            },
        },
        emailAndPassword: {
            enabled: true,
            autoSignIn: false,
            customSyntheticUser: ({ coreFields, additionalFields, id }) => ({
                ...coreFields,
                ...additionalFields,
                twoFactorEnabled: true,
                id,
            }),
            revokeSessionsOnPasswordReset: true,
            resetPasswordTokenExpiresIn: resetExpiryMinutes * 60,
            sendResetPassword: async ({ user, url }) => {
                if (
                    !(await databaseService.db.query.account.findFirst({
                        where: (account, { and, eq, isNotNull }) =>
                            and(
                                eq(account.userId, user.id),
                                eq(account.providerId, 'credential'),
                                isNotNull(account.password),
                            ),
                    }))
                )
                    return
                const email = await renderResetPasswordEmail({
                    appName,
                    resetUrl: url,
                    expiresInMinutes: resetExpiryMinutes,
                })

                await mailService.send(
                    {
                        to: user.email,
                        subject: `Reset your ${appName} password`,
                        ...email,
                    },
                    [accountLogo],
                )
            },
        },
        plugins: [
            twoFactor({
                totpOptions: { disable: true },
                otpOptions: {
                    period: codeExpiryMinutes,
                    allowedAttempts: 5,
                    storeOTP: 'encrypted',
                    sendOTP: async ({ user, otp }) => {
                        const email = await renderSignInCodeEmail({
                            appName,
                            code: otp,
                            expiresInMinutes: codeExpiryMinutes,
                        })

                        await mailService.send(
                            {
                                to: user.email,
                                subject: `Your ${appName} sign-in code`,
                                ...email,
                            },
                            [accountLogo],
                        )
                    },
                },
            }),
            ...(process.env.EXPO_AUTH_ENABLED === 'true' ? [expo()] : []),
            ...(process.env.NATIVE_AUTH_ENABLED === 'true' ? [bearer({ requireSignature: true })] : []),
            ...(turnstileSecret
                ? [
                      captcha({
                          provider: 'cloudflare-turnstile',
                          secretKey: turnstileSecret,
                          allowedHostnames: allowedTurnstileHosts,
                      }),
                  ]
                : []),
        ],
    })
}
