import assert from 'node:assert/strict'
import test from 'node:test'
import { betterAuth } from 'better-auth'
import { memoryAdapter } from 'better-auth/adapters/memory'
import { createAuth } from '../dist/auth/auth.js'
import { responseCookies } from '../../tests/support/mail.mjs'

test('Apple sign-in links a verified email to the existing password account', async (t) => {
    for (const [name, value] of Object.entries({
        APPLE_CLIENT_ID: 'test-apple-client',
        APPLE_CLIENT_SECRET: 'test-apple-secret',
        BETTER_AUTH_SECRET: 'test-secret-for-apple-account-linking',
    })) {
        const previous = process.env[name]
        t.after(() => {
            if (previous === undefined) delete process.env[name]
            else process.env[name] = previous
        })
        process.env[name] = value
    }

    const { options } = createAuth({ db: {} }, {})
    const store = { user: [], account: [], session: [], verification: [], twoFactor: [] }
    const auth = betterAuth({ ...options, database: memoryAdapter(store), logger: { disabled: true } })
    const context = await auth.$context
    const apple = context.socialProviders.find(({ id }) => id === 'apple')
    const origin = new URL(options.baseURL).origin
    const email = 'registered@example.test'
    const password = 'Test-password-for-apple-linking!'

    function request(path, { body, cookie } = {}) {
        return auth.handler(
            new Request(new URL(`${options.baseURL}/${path}`), {
                method: body ? 'POST' : 'GET',
                headers: {
                    origin,
                    ...(body && { 'content-type': 'application/json' }),
                    ...(cookie && { cookie }),
                },
                body: body && JSON.stringify(body),
            }),
        )
    }

    t.mock.method(apple, 'validateAuthorizationCode', async () => ({ accessToken: 'test-apple-token' }))
    let emailVerified = false
    t.mock.method(apple, 'getUserInfo', async () => ({
        user: { id: 'apple-subject', name: 'Apple Profile', email: 'Registered@example.test', emailVerified },
        data: { sub: 'apple-subject' },
    }))

    const registered = await request('sign-up/email', { body: { name: 'Existing Profile', email, password } })
    assert.equal(registered.status, 200)
    const { user } = await registered.json()
    assert.equal(user.emailVerified, false)

    const callbackURL = `${origin}/dashboard`
    async function signInWithApple() {
        const start = await request('sign-in/social', { body: { provider: 'apple', callbackURL } })
        assert.equal(start.status, 200)
        const authorize = new URL((await start.json()).url)
        const query = new URLSearchParams({ code: 'test-apple-code', state: authorize.searchParams.get('state') })
        return request(`callback/apple?${query}`, { cookie: responseCookies(start) })
    }

    const unverified = await signInWithApple()
    assert.equal(new URL(unverified.headers.get('location')).searchParams.get('error'), 'account_not_linked')
    assert.equal(store.session.length, 0)
    assert.deepEqual(
        store.account.map(({ providerId }) => providerId),
        ['credential'],
    )

    emailVerified = true
    const signedIn = await signInWithApple()
    assert.equal(signedIn.headers.get('location'), `${origin}/login?oauthCode=1&redirectTo=%2Fdashboard`)
    const session = await request('get-session', { cookie: responseCookies(signedIn) })
    assert.equal(await session.json(), null)
    assert.equal(store.session.length, 0)
    assert.equal(store.user.length, 1)
    assert.equal(store.account.find(({ providerId }) => providerId === 'apple').userId, user.id)

    const passwordSignIn = await request('sign-in/email', { body: { email, password } })
    assert.equal((await passwordSignIn.json()).twoFactorRedirect, true)
    const passwordSession = await request('get-session', { cookie: responseCookies(passwordSignIn) })
    assert.equal(await passwordSession.json(), null)
})

test('only a successful email sign-in code verifies a password account email', async (t) => {
    const previous = { secret: process.env.BETTER_AUTH_SECRET, provider: process.env.MAIL_PROVIDER }
    t.after(() => {
        for (const [key, value] of Object.entries({
            BETTER_AUTH_SECRET: previous.secret,
            MAIL_PROVIDER: previous.provider,
        })) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    })
    process.env.BETTER_AUTH_SECRET = 'test-secret-for-email-otp-verification'
    process.env.MAIL_PROVIDER = 'smtp'
    let code
    const { options } = createAuth(
        { db: {} },
        {
            send: async ({ text }) => {
                code = text.match(/\b\d{6}\b/)?.[0]
            },
        },
    )
    const store = { user: [], account: [], session: [], verification: [], twoFactor: [] }
    const auth = betterAuth({ ...options, database: memoryAdapter(store), logger: { disabled: true } })
    const origin = new URL(options.baseURL).origin
    const email = 'verify@example.test'
    const password = 'Test-password-for-email-verification!'
    const request = (path, body, cookie) =>
        auth.handler(
            new Request(new URL(`${options.baseURL}/${path}`), {
                method: 'POST',
                headers: { origin, 'content-type': 'application/json', ...(cookie && { cookie }) },
                body: JSON.stringify(body),
            }),
        )

    assert.equal((await request('sign-up/email', { name: 'OTP Profile', email, password })).status, 200)
    const signIn = await request('sign-in/email', { email, password })
    assert.equal((await signIn.json()).twoFactorRedirect, true)
    const cookie = responseCookies(signIn)
    assert.equal((await request('two-factor/send-otp', {}, cookie)).status, 200)
    assert.match(code, /^\d{6}$/)

    const wrongCode = code === '000000' ? '111111' : '000000'
    assert.equal((await request('two-factor/verify-otp', { code: wrongCode }, cookie)).status, 401)
    assert.equal(store.user[0].emailVerified, false)
    assert.equal((await request('two-factor/verify-otp', { code }, cookie)).status, 200)
    assert.equal(store.user[0].emailVerified, true)
})
