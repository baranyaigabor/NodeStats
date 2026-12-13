/* eslint-disable @typescript-eslint/no-require-imports -- Node CommonJS test uses require. */
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createEmailSignIn } = require('../src/email-sign-in.cjs')

test('email sign-in forwards captcha, uses credentials omit, and parses fallback Set-Cookie headers', async () => {
    const requests = []
    const emailSignIn = createEmailSignIn({
        apiUrl: 'https://api.nodestats.test/api',
        appId: 'nodestats-test-worktree',
        origin: 'app://localhost',
        request: async (url, options) => {
            requests.push({ url, options })
            assert.equal(options.credentials, 'omit')
            assert.equal(options.redirect, 'error')
            assert.equal(options.headers.Origin, 'app://localhost')
            if (url.endsWith('/sign-in/email')) {
                assert.equal(options.headers['x-captcha-response'], 'turnstile-token')
                return {
                    ok: true,
                    headers: {
                        get: (name) =>
                            name.toLowerCase() === 'set-cookie'
                                ? '__Secure-nodestats-test.two_factor=challenge-cookie; Path=/; HttpOnly'
                                : null,
                    },
                    json: async () => ({ twoFactorRedirect: true }),
                }
            }
            if (url.endsWith('/two-factor/send-otp')) {
                assert.equal(options.headers.Cookie, '__Secure-nodestats-test.two_factor=challenge-cookie')
                return { ok: true, headers: new Headers(), json: async () => ({ status: true }) }
            }
            if (url.endsWith('/two-factor/verify-otp')) {
                assert.equal(options.headers.Cookie, '__Secure-nodestats-test.two_factor=challenge-cookie')
                assert.deepEqual(JSON.parse(options.body), { code: '123456' })
                return {
                    ok: true,
                    headers: new Headers({ 'set-auth-token': 'signed.session-token' }),
                    json: async () => ({ status: true }),
                }
            }
            throw new Error(`Unexpected request: ${url}`)
        },
    })

    assert.deepEqual(
        await emailSignIn('start', {
            email: 'user@example.com',
            password: 'correct-horse',
            captcha: 'turnstile-token',
        }),
        { ok: true },
    )
    assert.deepEqual(await emailSignIn('send'), { ok: true })
    assert.deepEqual(await emailSignIn('verify', { code: '123456' }), { ok: true, token: 'signed.session-token' })
    assert.equal(requests.length, 3)
})

test('email sign-in rejects expired or invalid verification attempts', async () => {
    const emailSignIn = createEmailSignIn({
        apiUrl: 'https://api.nodestats.test/api',
        origin: 'app://localhost',
        request: async () => ({
            ok: true,
            headers: { getSetCookie: () => ['nodestats-test.two_factor=cookie-1; Path=/'] },
            json: async () => ({ twoFactorRedirect: true }),
        }),
    })

    await assert.rejects(() => emailSignIn('send'), /Sign-in expired/)
    await emailSignIn('start', { email: 'user@example.com', password: 'password-123' })
    await assert.rejects(() => emailSignIn('verify', { code: '12' }), /six-digit/)
})

test('desktop OAuth claims a challenge in the main process before sending an email code', async () => {
    const exchange = {
        flow: 'a'.repeat(64),
        state: 's'.repeat(43),
        verifier: 'v'.repeat(43),
    }
    const cookie = '__Secure-production-api.two_factor=desktop-challenge'
    const requests = []
    const emailSignIn = createEmailSignIn({
        apiUrl: 'https://api.nodestats.test/api',
        origin: 'app://localhost',
        request: async (url, options) => {
            requests.push(new URL(url).pathname)
            if (url.endsWith('/native-auth/oauth/poll')) {
                assert.deepEqual(JSON.parse(options.body), exchange)
                assert.equal(options.headers.Cookie, undefined)
                return Response.json({ status: 'ready' }, { headers: { 'set-cookie': cookie + '; HttpOnly; Path=/' } })
            }
            assert.equal(options.headers.Cookie, cookie)
            if (url.endsWith('/two-factor/send-otp')) return Response.json({ status: true })
            return Response.json({}, { headers: { 'set-auth-token': 'signed.session-token' } })
        },
    })
    await assert.rejects(() => emailSignIn('oauth', { ...exchange, verifier: 'short' }), /Invalid desktop sign-in/)
    assert.deepEqual(await emailSignIn('oauth', exchange), { ok: true, status: 'ready' })
    await emailSignIn('send')
    assert.deepEqual(await emailSignIn('verify', { code: '123456' }), { ok: true, token: 'signed.session-token' })
    assert.deepEqual(requests, [
        '/api/native-auth/oauth/poll',
        '/api/auth/two-factor/send-otp',
        '/api/auth/two-factor/verify-otp',
    ])
})

test('a late OAuth result cannot replace the newest sign-in challenge', async () => {
    const first = { flow: 'a'.repeat(64), state: 's'.repeat(43), verifier: 'v'.repeat(43) }
    const second = { ...first, flow: 'b'.repeat(64) }
    const oldResponse = Promise.withResolvers()
    const result = (value) =>
        Response.json({ status: 'ready' }, { headers: { 'set-cookie': 'api.two_factor=' + value } })
    const emailSignIn = createEmailSignIn({
        apiUrl: 'https://api.nodestats.test/api',
        origin: 'app://localhost',
        request: async (url, options) => {
            if (url.endsWith('/oauth/poll'))
                return JSON.parse(options.body).flow === first.flow ? oldResponse.promise : result('new')
            assert.equal(options.headers.Cookie, 'api.two_factor=new')
            return Response.json({ ok: true })
        },
    })
    const earlier = emailSignIn('oauth', first)
    assert.equal((await emailSignIn('oauth', second)).status, 'ready')
    oldResponse.resolve(result('old'))
    await assert.rejects(earlier, /new sign-in/)
    await emailSignIn('send')
})
