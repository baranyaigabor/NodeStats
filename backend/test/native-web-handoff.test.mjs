import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import test from 'node:test'
import { NativeAuthService } from '../dist/auth/native-auth.service.js'

test('NativeAuthService issues single-use web handoff codes and sets signed session cookies', async () => {
    const previous = {
        NATIVE_AUTH_ENABLED: process.env.NATIVE_AUTH_ENABLED,
        APP_ID: process.env.APP_ID,
        NODE_ENV: process.env.NODE_ENV,
        PROD_APP_DOMAIN: process.env.PROD_APP_DOMAIN,
    }
    process.env.NATIVE_AUTH_ENABLED = 'true'
    process.env.APP_ID = 'nodestats-test'
    process.env.NODE_ENV = 'production'
    process.env.PROD_APP_DOMAIN = 'nodestats.hu'

    const store = new Map()
    const secret = 'test-secret-key-for-hmac-signing'
    const cache = {
        async set(key, value, ttl) {
            store.set(key, { value, ttl })
        },
        client: {
            async eval(_script, _numKeys, key) {
                const entry = store.get(key)
                if (!entry) return null
                store.delete(key)
                return entry.value
            },
        },
    }
    const auth = {
        instance: {
            $context: Promise.resolve({
                secret,
                sessionConfig: { expiresIn: 604800 },
                authCookies: {
                    sessionToken: {
                        name: '__Secure-nodestats-test.session_token',
                        attributes: {
                            httpOnly: true,
                            sameSite: 'lax',
                            path: '/',
                            secure: true,
                        },
                    },
                },
                internalAdapter: {
                    async createSession(userId) {
                        return { token: `session-token-for-${userId}`, expiresAt: new Date(Date.now() + 604800_000) }
                    },
                },
            }),
        },
    }

    try {
        const service = new NativeAuthService(cache, auth)
        const handoff = await service.createWebHandoff('user-42')
        assert.equal(handoff.expiresIn, 60)

        const target = new URL(handoff.browserUrl)
        assert.equal(target.origin, 'https://nodestats.hu')
        assert.equal(target.pathname, '/native/handoff')
        assert.equal(target.search, '')

        const code = new URLSearchParams(target.hash.slice(1)).get('code')
        assert.match(code ?? '', /^[a-f0-9]{64}$/)

        const codeHash = createHash('sha256').update(code).digest('base64url')
        const expectedKey = `native-web-handoff:nodestats-test:${codeHash}`
        assert.deepEqual(store.get(expectedKey), { value: JSON.stringify({ userId: 'user-42' }), ttl: 60 })

        const consumed = await service.consumeWebHandoff({ code })
        assert.equal(consumed.userId, 'user-42')
        assert.equal(store.has(expectedKey), false)

        const token = 'session-token-for-user-42'
        const signature = createHmac('sha256', secret).update(token).digest('base64')
        const expectedCookieValue = encodeURIComponent(`${token}.${signature}`)
        assert.ok(consumed.setCookie.startsWith(`__Secure-nodestats-test.session_token=${expectedCookieValue};`))
        assert.match(consumed.setCookie, /Max-Age=604800/)
        assert.match(consumed.setCookie, /Path=\//)
        assert.match(consumed.setCookie, /\bHttpOnly\b/)
        assert.match(consumed.setCookie, /\bSecure\b/)
        assert.match(consumed.setCookie, /SameSite=Lax/)

        await assert.rejects(() => service.consumeWebHandoff({ code }), /expired or already used/i)
        await assert.rejects(() => service.consumeWebHandoff({ code: 'not-a-valid-code' }), /Invalid sign-in handoff/)
    } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    }
})
