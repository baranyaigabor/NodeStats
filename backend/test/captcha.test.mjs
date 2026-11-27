import assert from 'node:assert/strict'
import test from 'node:test'
import { captcha } from 'better-auth/plugins'
import { renderCaptchaFrameHtml } from '../dist/app.controller.js'
import { turnstileAllowedHostnames } from '../dist/auth/auth.js'

test('email authentication requires CAPTCHA and verifies provider responses and hostname', async (t) => {
    let calls = 0
    let verified = true
    let hostname = 'app.example.test'
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        assert.equal(String(url), 'https://challenges.cloudflare.com/turnstile/v0/siteverify')
        assert.equal(JSON.parse(init.body).response, 'one-use-token')
        calls++
        return Response.json({ success: verified, hostname })
    })
    const plugin = captcha({
        provider: 'cloudflare-turnstile',
        secretKey: 'test-secret',
        allowedHostnames: ['app.example.test'],
    })
    const context = { options: { basePath: '/api/auth' }, logger: { error() {}, warn() {} } }
    for (const endpoint of ['sign-in/email', 'sign-up/email']) {
        const url = `https://app.example.test/api/auth/${endpoint}`
        const missing = await plugin.onRequest(new Request(url, { method: 'POST' }), context)
        assert.equal(missing.response.status, 400)
        const request = new Request(url, { method: 'POST', headers: { 'x-captcha-response': 'one-use-token' } })
        verified = true
        hostname = 'app.example.test'
        assert.equal(await plugin.onRequest(request, context), undefined)
        verified = false
        assert.equal((await plugin.onRequest(request, context)).response.status, 403)
        verified = true
        hostname = 'untrusted.example.test'
        assert.equal((await plugin.onRequest(request, context)).response.status, 403)
    }
    assert.equal(calls, 6)
})

test('turnstileAllowedHostnames includes native API hostnames without duplicates', () => {
    assert.deepEqual(
        turnstileAllowedHostnames({
            NODE_ENV: 'production',
            APP_DOMAIN: 'nodestats.hu',
            CLOUDFLARE_NATIVE_API_DOMAIN: 'api.nodestats.hu',
            NATIVE_API_URL: 'https://api.nodestats.hu/api',
        }),
        ['nodestats.hu', 'api.nodestats.hu'],
    )
    assert.deepEqual(
        turnstileAllowedHostnames({
            NODE_ENV: 'development',
            APP_DOMAIN: 'nodestats.hu',
        }),
        ['nodestats.hu', 'localhost'],
    )
})

test('renderCaptchaFrameHtml binds parentOrigin and Turnstile events safely', () => {
    const html = renderCaptchaFrameHtml('0x4AAAAA_test', 'app://localhost')
    assert.match(html, /"0x4AAAAA_test"/)
    assert.match(html, /"app:\/\/localhost"/)
    assert.match(html, /turnstile-widget/)
    assert.match(html, /typeof api\.render !== 'function'/)
    assert.match(html, /nodestats-turnstile/)
    assert.match(html, /https:\/\/challenges\.cloudflare\.com\/turnstile\/v0\/api\.js\?render=explicit/)
})
