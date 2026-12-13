import { applicationOrigin, trustedOrigins } from '@fullstack-starter/shared'
import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { bearer, captcha, twoFactor } from 'better-auth/plugins'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { expo } from '@better-auth/expo'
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

export const createAuth = (databaseService: DatabaseService, mailService: MailService) => {
    const appName = process.env.APP_NAME?.trim() || 'Fullstack Starter'
    const authBaseUrl = `${applicationOrigin(process.env)}/api/auth`
    const apple = providerCredentials('APPLE')
    const github = providerCredentials('GITHUB')
    const google = providerCredentials('GOOGLE')
    const microsoft = providerCredentials('MICROSOFT')
    const allowedOrigins = [...trustedOrigins(process.env), ...(apple ? ['https://appleid.apple.com'] : [])]
    const turnstileSecret = process.env.TURNSTILE_SECRET_KEY?.trim()
    const allowedTurnstileHosts = turnstileAllowedHostnames(process.env)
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
                if (
                    ctx.path === '/two-factor/send-otp' &&
                    !['smtp', 'ses', 'resend'].includes(process.env.MAIL_PROVIDER || '')
                ) {
                    throw new APIError('SERVICE_UNAVAILABLE', { message: 'Sign-in email is temporarily unavailable.' })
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
                // Better Auth still requires the OAuth provider to verify the matching address.
                requireLocalEmailVerified: false,
            },
        },
        secret: process.env.BETTER_AUTH_SECRET,
        advanced: { cookiePrefix: process.env.APP_ID || 'fullstack-starter' },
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
