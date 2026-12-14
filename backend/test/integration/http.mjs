import assert from 'node:assert/strict'
import { readResetLink, readSignInCode, responseCookies } from '../../../tests/support/mail.mjs'
import { createHmac, randomUUID } from 'node:crypto'

const base = process.env.TEST_APP_URL || 'http://localhost:18080'
const origin = new URL(base).origin
const localServices = process.env.TEST_LOCAL_SERVICES !== 'false'
let cookie = ''
async function request(path, { method = 'GET', body, authenticated = false, headers = {} } = {}) {
    return fetch(base + path, {
        method,
        redirect: 'manual',
        signal: AbortSignal.timeout(15000),
        headers: {
            Origin: origin,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
            ...(authenticated ? { Cookie: cookie } : {}),
            ...headers,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
    })
}
async function check(name, action) {
    try {
        await action()
        console.log('PASS', name)
    } catch (error) {
        console.log('FAIL', name, error.message)
        process.exitCode = 1
    }
}

await check('home page and security headers', async () => {
    const home = await request('/')
    assert.equal(home.status, 200)
    assert.ok(home.headers.get('content-security-policy'))
    assert.ok((await home.text()).includes('NodeStats'))
    const dashboard = await request('/user')
    assert.equal(dashboard.status, 307)
    assert.ok(dashboard.headers.get('location').includes('/login'))
    const r = await request('/login')
    assert.equal(r.status, 200)
    assert.ok(r.headers.get('content-security-policy'))
    assert.ok((await r.text()).includes('NodeStats'))
})
await check('readiness', async () => {
    const r = await request('/api/health')
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), { status: 'ok' })
})
await check('request correlation and stable errors', async () => {
    const requestId = 'integration-request-1'
    const ok = await request('/api/config', {
        headers: { 'x-request-id': requestId },
    })
    assert.equal(ok.headers.get('x-request-id'), requestId)
    const missing = await request('/api/does-not-exist', {
        headers: { 'x-request-id': requestId },
    })
    assert.equal(missing.status, 404)
    assert.equal(missing.headers.get('x-request-id'), requestId)
    assert.deepEqual(await missing.json(), {
        statusCode: 404,
        code: 'NOT_FOUND',
        message: 'Cannot GET /api/does-not-exist',
        requestId,
    })
    const replaced = await request('/api/config', {
        headers: { 'x-request-id': 'invalid request id' },
    })
    assert.match(replaced.headers.get('x-request-id'), /^[0-9a-f]{8}-[0-9a-f-]{27}$/)
})
await check('public configuration', async () => {
    const r = await request('/api/config')
    assert.equal(r.status, 200)
    const config = await r.json()
    assert.deepEqual(config.socialProviders, [])
    assert.equal(config.features.passwordReset, localServices)
    assert.equal(config.features.uploads, localServices)
})
await check('unauthenticated API protection', async () => {
    assert.equal((await request('/api/users/me')).status, 401)
})
await check('unauthenticated profile redirect', async () => {
    const r = await request('/profile')
    assert.equal(r.status, 307)
    assert.ok(r.headers.get('location').includes('/login'))
})
const email = `review-${Date.now()}@example.test`
const password = 'Disposable-review-password-2026!'
async function login(address, secret) {
    const first = await request('/api/auth/sign-in/email', {
        method: 'POST',
        body: { email: address, password: secret },
    })
    assert.equal(first.status, 200)
    assert.equal((await first.json()).twoFactorRedirect, true)
    assert.equal(first.headers.get('set-auth-token'), null)
    const headers = { Cookie: responseCookies(first) }
    assert.equal((await request('/api/users/me', { headers })).status, 401)
    const sent = await request('/api/auth/two-factor/send-otp', { method: 'POST', body: {}, headers })
    assert.equal(sent.status, 200)
    const code = await readSignInCode(address)
    const verified = await request('/api/auth/two-factor/verify-otp', { method: 'POST', body: { code }, headers })
    assert.equal(verified.status, 200)
    assert.equal((await verified.json()).user.email, address)
    return responseCookies(verified)
}

await check('email registration and mandatory second factor', async () => {
    const r = await request('/api/auth/sign-up/email', {
        method: 'POST',
        body: { name: 'Review User', email, password },
    })
    assert.equal(r.status, 200)
    const account = await r.json()
    assert.equal(account.user.email, email)
    assert.equal(account.token, null)
    cookie = await login(email, password)
})
await check('authenticated profile read', async () => {
    const r = await request('/api/users/me', { authenticated: true })
    assert.equal(r.status, 200)
    assert.equal((await r.json()).name, 'Review User')
})
await check('Prometheus scrape reads this host through its revocable credential', async () => {
    const post = (path, body, authenticated = false, headers = {}) =>
        request('/api/monitor/' + path, { method: 'POST', body, authenticated, headers })
    const start = await post('pair/start', { name: 'Scrape fixture', platform: 'linux' })
    assert.equal(start.status, 201)
    const { code, secret } = await start.json()
    assert.equal((await post('pair/approve', { code }, true)).status, 201)
    const poll = await post('pair/poll', { secret })
    assert.equal(poll.status, 201)
    const { nodeId, token: collector } = await poll.json()
    const sample = {
        at: new Date().toISOString(),
        metrics: [{ key: 'cpu.usage', label: 'CPU', group: 'cpu', unit: '%', value: 31 }],
    }
    const bearer = (token) => ({ Authorization: 'Bearer ' + token })
    assert.equal((await post('samples', sample, false, bearer(collector))).status, 201)
    const credential = 'nodes/' + nodeId + '/metrics-token'
    assert.equal((await post(credential, {})).status, 401)
    const issue = async () => {
        const response = await post(credential, {}, true)
        assert.equal(response.status, 201)
        assert.equal(response.headers.get('cache-control'), 'no-store')
        return (await response.json()).token
    }
    const scrape = (token) => request('/api/monitor/metrics', { headers: bearer(token) })
    const first = await issue()
    const output = await scrape(first)
    assert.equal(output.status, 200)
    const mediaType = output.headers
        .get('content-type')
        .split(';')
        .map((part) => part.trim())
    assert.equal(mediaType[0], 'text/plain')
    assert.ok(mediaType.includes('version=0.0.4'))
    assert.equal(output.headers.get('cache-control'), 'no-store')
    assert.match(await output.text(), /nodestats_cpu_utilization_percent 31 [0-9]+/)
    assert.equal((await scrape(collector)).status, 401)
    assert.equal((await post('samples', sample, false, bearer(first))).status, 401)
    const second = await issue()
    assert.equal((await scrape(first)).status, 401)
    assert.equal((await scrape(second)).status, 200)
    const revoke = await request('/api/monitor/' + credential, { method: 'DELETE', authenticated: true })
    assert.equal(revoke.status, 200)
    assert.equal((await scrape(second)).status, 401)
})
await check('profile validation', async () => {
    const r = await request('/api/users/me', {
        method: 'PATCH',
        authenticated: true,
        body: { name: 'x' },
    })
    assert.equal(r.status, 400)
})
await check('profile update', async () => {
    const r = await request('/api/users/me', {
        method: 'PATCH',
        authenticated: true,
        body: { name: 'Review Updated' },
    })
    assert.equal(r.status, 200)
    assert.equal((await r.json()).name, 'Review Updated')
})
await check('reject foreign image ownership', async () => {
    const r = await request('/api/users/me', {
        method: 'PATCH',
        authenticated: true,
        body: { imageKey: 'profile-images/someone-else/test.webp' },
    })
    assert.equal(r.status, 400)
})
await check('reject unsigned Stripe webhook', async () => {
    assert.equal(
        (
            await request('/api/payments/webhooks/stripe', {
                method: 'POST',
                body: {},
            })
        ).status,
        400,
    )
})
if (process.env.TEST_STRIPE_WEBHOOK_SECRET)
    await check('signed HTTP webhook, concurrent replay, tampering, and expiry', async () => {
        assert.match(process.env.TEST_RUN_ID || '', /^fullstack-test-/)
        const { Pool } = await import('pg')
        const pool = new Pool({
            connectionString: process.env.TEST_APP_DATABASE_URL,
        })
        const id = `evt_${randomUUID()}`
        const payload = JSON.stringify({
            id,
            object: 'event',
            type: 'integration.signature_test',
            data: { object: { id: 'isolated' } },
        })
        const sign = (time) =>
            `t=${time},v1=${createHmac('sha256', process.env.TEST_STRIPE_WEBHOOK_SECRET).update(`${time}.${payload}`).digest('hex')}`
        const now = Math.floor(Date.now() / 1000)
        const send = (body, signature) =>
            fetch(base + '/api/payments/webhooks/stripe', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'stripe-signature': signature,
                },
                body,
                signal: AbortSignal.timeout(15000),
            })
        try {
            assert.equal((await send(payload + ' ', sign(now))).status, 400)
            assert.equal((await send(payload, sign(now - 600))).status, 400)
            assert.equal(
                (await pool.query('select count(*)::int as count from payment_event where id = $1', [id])).rows[0]
                    .count,
                0,
            )
            const responses = await Promise.all(Array.from({ length: 4 }, () => send(payload, sign(now))))
            for (const response of responses) {
                assert.equal(response.status, 201, await response.clone().text())
                assert.deepEqual(await response.json(), { received: true })
            }
            const { rows } = await pool.query('select processed_at from payment_event where id = $1', [id])
            assert.equal(rows.length, 1)
            assert.ok(rows[0].processed_at)
        } finally {
            await pool.end()
        }
    })
await check('reject unconfigured checkout price', async () => {
    assert.equal(
        (
            await request('/api/payments/checkout/sessions', {
                method: 'POST',
                authenticated: true,
                body: { priceId: 'price_unknown', requestId: crypto.randomUUID() },
            })
        ).status,
        400,
    )
})
await check('logout revokes session', async () => {
    assert.equal(
        (
            await request('/api/auth/sign-out', {
                method: 'POST',
                authenticated: true,
                body: {},
            })
        ).status,
        200,
    )
    assert.equal((await request('/api/users/me', { authenticated: true })).status, 401)
})
await check('email login', async () => {
    cookie = await login(email, password)
})

await check('authenticated frontend route uses clone-specific cookie', async () => {
    assert.equal((await request('/profile', { authenticated: true })).status, 200)
})
await check('reject untrusted origin', async () => {
    const r = await request('/api/auth/sign-in/email', {
        method: 'POST',
        body: { email, password },
        headers: { Origin: 'https://untrusted.example.test' },
    })
    assert.equal(r.status, 403)
})
if (localServices)
    await check('local S3 upload, profile association, serving, and removal', async () => {
        const sharp = (await import('sharp')).default
        const png = await sharp({
            create: { width: 10, height: 10, channels: 3, background: '#4080ff' },
        })
            .png()
            .toBuffer()
        const form = new FormData()
        form.append('file', new Blob([png], { type: 'image/png' }), 'test.png')
        const response = await fetch(base + '/api/profile-images/optimize', {
            method: 'POST',
            headers: { Origin: origin, Cookie: cookie },
            body: form,
        })
        assert.equal(response.status, 201, await response.clone().text())
        const { key, publicUrl } = await response.json()
        assert.equal(new URL(publicUrl).origin, origin)
        assert.equal(
            (
                await request('/api/users/me', {
                    method: 'PATCH',
                    body: { imageKey: key },
                    authenticated: true,
                })
            ).status,
            200,
        )
        const image = await fetch(publicUrl)
        assert.equal(image.status, 200)
        assert.equal(image.headers.get('content-type'), 'image/webp')
        // A real uploaded key belonging to another authenticated account must fail.
        const otherEmail = `owner-${randomUUID()}@example.test`
        const other = await request('/api/auth/sign-up/email', {
            method: 'POST',
            body: {
                name: 'Other Account',
                email: otherEmail,
                password,
            },
        })
        assert.equal(other.status, 200)
        const otherCookie = await login(otherEmail, password)
        assert.equal(
            (
                await request('/api/users/me', {
                    method: 'PATCH',
                    body: { imageKey: key },
                    headers: { Cookie: otherCookie },
                })
            ).status,
            400,
        )
        assert.equal((await fetch(publicUrl)).status, 200, 'Rejected ownership must not remove the original image')
        assert.equal(
            (
                await request('/api/users/me', {
                    method: 'PATCH',
                    body: { imageKey: null },
                    authenticated: true,
                })
            ).status,
            200,
        )
        const invalid = new FormData()
        invalid.append('file', new Blob(['fake'], { type: 'image/png' }), 'fake.png')
        assert.equal(
            (
                await fetch(base + '/api/profile-images/optimize', {
                    method: 'POST',
                    headers: { Origin: origin, Cookie: cookie },
                    body: invalid,
                })
            ).status,
            400,
        )
        for (const [mime, content, expected] of [
            ['text/plain', png, 400],
            ['image/png', Buffer.alloc(5 * 1024 * 1024 + 1), 413],
        ]) {
            const rejected = new FormData()
            rejected.append('file', new Blob([content], { type: mime }), 'rejected.png')
            assert.equal(
                (
                    await fetch(base + '/api/profile-images/optimize', {
                        method: 'POST',
                        headers: { Origin: origin, Cookie: cookie },
                        body: rejected,
                        signal: AbortSignal.timeout(15000),
                    })
                ).status,
                expected,
                `Reject ${mime} upload of ${content.length} bytes`,
            )
        }
    })
if (localServices)
    await check('password reset delivery through Mailpit and new-password login', async () => {
        const reset = await request('/api/auth/request-password-reset', {
            method: 'POST',
            body: { email, redirectTo: origin + '/reset-password' },
        })
        assert.equal(reset.status, 200)
        const redirect = await fetch(await readResetLink(email), { redirect: 'manual' })
        const target = new URL(redirect.headers.get('location'))
        assert.equal(target.origin, origin)
        const token = target.searchParams.get('token')
        assert.ok(token)
        const newPassword = password + '-reset'
        assert.equal(
            (
                await request('/api/auth/reset-password', {
                    method: 'POST',
                    body: { token, newPassword },
                })
            ).status,
            200,
        )
        cookie = await login(email, newPassword)
        assert.equal(
            (
                await request('/api/auth/sign-in/email', {
                    method: 'POST',
                    body: { email, password },
                })
            ).status,
            401,
        )
    })
await check('liveness stays outside request quotas while readiness is limited', async () => {
    for (let i = 0; i < 105; i++) assert.equal((await request('/api/health/live')).status, 200)
    const readiness = await request('/api/health')
    assert.equal(readiness.status, 200)
    assert.equal(readiness.headers.get('x-ratelimit-limit'), '1000')
    assert.ok(Number(readiness.headers.get('x-ratelimit-remaining')) < 1000)
})
