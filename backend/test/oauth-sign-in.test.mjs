import assert from 'node:assert/strict'
import test from 'node:test'
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { NativeAuthService } from '../dist/auth/native-auth.service.js'
import { hashNativeSecret } from '../dist/auth/native-oauth.js'
import { createAuth } from '../dist/auth/auth.js'
import { responseCookies } from '../../tests/support/mail.mjs'

test('OAuth links verified matching emails and requires an email code before creating a session', async () => {
    const origin = 'https://web.example.test'
    const desktopOrigin = 'https://api.example.test'
    Object.assign(process.env, {
        APP_DOMAIN: '',
        APP_URL: origin,
        BETTER_AUTH_SECRET: 'oauth-test-secret-but-long-enough',
        DEV_APP_DOMAIN: '',
        PROD_APP_DOMAIN: '',
        NODE_ENV: 'test',
        NATIVE_AUTH_ENABLED: 'true',
        NATIVE_APP_SCHEME: 'nodestats-test',
        NATIVE_API_URL: desktopOrigin + '/api',
        APPLE_CLIENT_ID: 'test',
        APPLE_CLIENT_SECRET: 'test',
        MICROSOFT_CLIENT_ID: 'test',
        MICROSOFT_CLIENT_SECRET: 'test',
        GITHUB_CLIENT_ID: 'test',
        GITHUB_CLIENT_SECRET: 'test',
        GOOGLE_CLIENT_ID: 'test',
        GOOGLE_CLIENT_SECRET: 'test',
        MAIL_PROVIDER: 'smtp',
        TURNSTILE_SECRET_KEY: '',
    })
    const db = { user: [], account: [], session: [], verification: [], twoFactor: [] }
    const mail = []
    const database = {
        db: {
            query: { account: { findFirst: async () => undefined } },
        },
    }
    const flows = new Map()
    const cache = {
        get: async (key) => flows.get(key),
        set: async (key, value) => flows.set(key, value),
        client: {
            eval: async (_script, _keys, key, expected, updated) => {
                if (flows.get(key) !== expected) return 0
                if (updated === undefined) flows.delete(key)
                else flows.set(key, updated)
                return 1
            },
        },
    }
    const configured = createAuth(database, { send: async (message) => mail.push(message) }, cache)
    const auth = betterAuth({ ...configured.options, database: memoryAdapter(db) })
    const nativeAuth = new NativeAuthService(cache, { instance: auth })
    const ctx = await auth.$context
    const profiles = {
        apple: { id: 'apple-1', email: 'apple@example.test', emailVerified: true, name: 'Apple User' },
        microsoft: { id: 'microsoft-1', email: 'ms@example.test', emailVerified: true, name: 'Microsoft User' },
        github: { id: 'github-1', email: 'password@example.test', emailVerified: true, name: 'GitHub User' },
        google: { id: 'google-1', email: 'oauth@example.test', emailVerified: true, name: 'Google User' },
    }
    const tokenExchanges = []
    for (const provider of ctx.socialProviders) {
        if (!Object.hasOwn(profiles, provider.id)) continue
        provider.validateAuthorizationCode = async ({ redirectURI }) => {
            tokenExchanges.push(redirectURI)
            return { accessToken: 'test-access-token' }
        }
        provider.getUserInfo = async () => ({ user: profiles[provider.id], data: profiles[provider.id] })
        provider.accountSubject = ({ profile }) => profile.id
    }

    const request = (path, body, cookie, host = origin) =>
        auth.handler(
            new Request(host + '/api/auth' + path, {
                method: body === undefined ? 'GET' : 'POST',
                headers: {
                    origin,
                    ...(cookie ? { cookie } : {}),
                    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
                },
                body: body === undefined ? undefined : JSON.stringify(body),
            }),
        )
    async function callback(provider) {
        const start = await request('/sign-in/social', {
            provider,
            callbackURL: '/profile',
            errorCallbackURL: '/login',
            disableRedirect: true,
        })
        assert.equal(start.status, 200)
        const state = new URL((await start.json()).url).searchParams.get('state')
        assert.ok(state)
        return request(
            `/callback/${provider}?code=test-code&state=${encodeURIComponent(state)}`,
            undefined,
            responseCookies(start),
        )
    }
    async function verifyEmail(response, address) {
        const redirect = new URL(response.headers.get('location'), origin)
        assert.equal(redirect.pathname, '/login')
        assert.equal(redirect.searchParams.get('oauthCode'), '1')
        assert.equal(redirect.searchParams.get('redirectTo'), '/profile')
        assert.equal(response.headers.get('set-auth-token'), null)
        const challenge = responseCookies(response)
        assert.match(challenge, /\.two_factor=/)
        const sessionCount = db.session.length
        assert.equal(await (await request('/get-session', undefined, challenge)).json(), null)
        assert.equal((await request('/two-factor/send-otp', {}, challenge)).status, 200)
        const message = mail.pop()
        assert.equal(message.to, address)
        const code = message.text.match(/^\d{6}$/m)[0]
        const verify = await request('/two-factor/verify-otp', { code }, challenge)
        assert.equal(verify.status, 200)
        assert.equal(db.session.length, sessionCount + 1)
        return (await verify.json()).user
    }

    const password = 'real-password-for-test'
    const email = profiles.github.email
    const signup = await request('/sign-up/email', { email, name: 'Existing user', password })
    assert.equal(signup.status, 200)
    const original = (await signup.json()).user
    assert.equal((await request('/sign-in/email', { email, password: 'wrong-password' })).status, 401)
    const passwordLogin = await request('/sign-in/email', { email, password })
    assert.equal((await passwordLogin.json()).twoFactorRedirect, true)
    assert.equal(db.session.length, 0)
    const githubResponse = await callback('github')
    assert.equal(db.session.length, 0)
    assert.equal((await verifyEmail(githubResponse, email)).id, original.id)
    assert.equal(db.user.length, 1)

    const googleResponse = await callback('google')
    assert.equal(db.session.length, 1)
    const oauthUser = await verifyEmail(googleResponse, profiles.google.email)
    profiles.github = { ...profiles.google, id: 'github-2', emailVerified: false }
    const rejected = await callback('github')
    assert.equal(new URL(rejected.headers.get('location'), origin).searchParams.get('error'), 'account_not_linked')
    assert.equal(
        db.account.some((account) => account.accountId === 'github-2'),
        false,
    )
    profiles.github.emailVerified = true
    const linked = await callback('github')
    assert.equal(db.session.length, 2)
    assert.equal((await verifyEmail(linked, oauthUser.email)).id, oauthUser.id)
    assert.equal(db.user.length, 2)
    assert.equal((await request('/sign-in/email', { email: oauthUser.email, password })).status, 401)
    assert.equal((await request('/request-password-reset', { email: oauthUser.email })).status, 200)
    assert.equal(mail.length, 0)

    const verifier = 'x'.repeat(43)
    const desktopState = 'z'.repeat(43)
    const startDesktop = (provider) => ({
        provider,
        challenge: hashNativeSecret(verifier),
        state: desktopState,
    })
    for (const [provider, providerOrigin] of Object.entries({
        apple: 'https://appleid.apple.com',
        github: 'https://github.com',
        google: 'https://accounts.google.com',
        microsoft: 'https://login.microsoftonline.com',
    })) {
        const { flow, browserUrl } = await nativeAuth.start(startDesktop(provider))
        assert.equal(browserUrl, `${desktopOrigin}/api/native-auth/oauth/${flow}`)
        const poll = { flow, state: desktopState, verifier }
        assert.deepEqual(await nativeAuth.pollDesktopOAuth(poll), { status: 'pending' })
        const browser = await nativeAuth.openDesktopOAuth(flow)
        await assert.rejects(() => nativeAuth.openDesktopOAuth(flow), /expired|started/)
        const providerUrl = new URL(browser.location)
        assert.equal(providerUrl.origin, providerOrigin)
        const callbackPath = `/callback/${provider}`
        const redirectUri = desktopOrigin + '/api/auth' + callbackPath
        assert.equal(providerUrl.searchParams.get('redirect_uri'), redirectUri)
        const params = new URLSearchParams({ code: 'test-code', state: providerUrl.searchParams.get('state') })
        const browserCookies = browser.cookies.map((cookie) => cookie.split(';')[0]).join('; ')
        if (provider === 'apple') {
            assert.equal(providerUrl.searchParams.get('response_mode'), 'form_post')
            assert.ok(browser.cookies.some((cookie) => /\.state=.*;\s*Secure;\s*SameSite=None/i.test(cookie)))
            const posted = await auth.handler(
                new Request(redirectUri, {
                    method: 'POST',
                    headers: { origin: providerOrigin, cookie: browserCookies },
                    body: params,
                }),
            )
            assert.equal(posted.headers.get('location'), `${redirectUri}?${params}`)
        }
        const sessionCount = db.session.length
        const desktopCallback = await request(`${callbackPath}?${params}`, undefined, browserCookies, desktopOrigin)
        assert.equal(tokenExchanges.at(-1), redirectUri)
        assert.equal(desktopCallback.status, 204)
        assert.equal(desktopCallback.headers.get('location'), null)
        assert.doesNotMatch(responseCookies(desktopCallback), /\.two_factor=/)
        assert.equal(db.session.length, sessionCount)

        await assert.rejects(() => nativeAuth.pollDesktopOAuth({ ...poll, verifier: 'y'.repeat(43) }), /expired/)
        const { status, setCookie } = await nativeAuth.pollDesktopOAuth(poll)
        assert.equal(status, 'ready')
        const desktopCookie = setCookie.split(';')[0]
        await assert.rejects(() => nativeAuth.pollDesktopOAuth(poll), /expired/)
        assert.equal(await (await request('/get-session', undefined, desktopCookie)).json(), null)
        assert.equal((await request('/two-factor/send-otp', {}, desktopCookie)).status, 200)
        const desktopMail = mail.pop()
        assert.equal(desktopMail.to, profiles[provider].email)
        const desktopCode = desktopMail.text.match(/^\d{6}$/m)[0]
        const verified = await request('/two-factor/verify-otp', { code: desktopCode }, desktopCookie)
        assert.equal(verified.status, 200)
        assert.ok(verified.headers.get('set-auth-token'))
        assert.equal((await verified.json()).user.email, profiles[provider].email)
        assert.equal(db.session.length, sessionCount + 1)
    }

    const poll = { state: desktopState, verifier }
    const cancelled = await nativeAuth.start(startDesktop('github'))
    await nativeAuth.openDesktopOAuth(cancelled.flow)
    await nativeAuth.failDesktopOAuth(cancelled.flow, 'access_denied')
    assert.deepEqual(await nativeAuth.pollDesktopOAuth({ ...poll, flow: cancelled.flow }), { status: 'cancelled' })
    await assert.rejects(() => nativeAuth.openDesktopOAuth(cancelled.flow), /expired/)

    // GitHub OAuth Apps can register one callback. The API host can use its own client.
    process.env.GITHUB_DESKTOP_CLIENT_ID = 'desktop-github'
    process.env.GITHUB_DESKTOP_CLIENT_SECRET = 'desktop-secret'
    try {
        const configured = createAuth(database, { send: async () => {} }, cache)
        const splitAuth = betterAuth({ ...configured.options, database: memoryAdapter(db) })
        const splitNativeAuth = new NativeAuthService(cache, { instance: splitAuth })
        const { flow } = await splitNativeAuth.start(startDesktop('github'))
        const desktop = await splitNativeAuth.openDesktopOAuth(flow)
        assert.equal(new URL(desktop.location).searchParams.get('client_id'), 'desktop-github')
        const web = await splitAuth.api.signInSocial({
            body: { provider: 'github', callbackURL: '/profile', disableRedirect: true },
            headers: new Headers({ origin }),
        })
        assert.equal(new URL(web.url).searchParams.get('client_id'), 'test')
    } finally {
        delete process.env.GITHUB_DESKTOP_CLIENT_ID
        delete process.env.GITHUB_DESKTOP_CLIENT_SECRET
    }
})
