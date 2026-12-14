import assert from 'node:assert/strict'
import test from 'node:test'
import { MonitorTreeRateLimitGuard } from '../dist/rate-limit/rate-limit.guard.js'

const treeScope = '_api_monitor_tree'

/**
 * Builds a guard backed by a recording rate limit service stub.
 * @param {(key: string, limitOverride?: number) => { allowed: boolean }} decide Chooses whether a bucket still has capacity.
 * @returns {{ guard: MonitorTreeRateLimitGuard, consumed: { key: string, limitOverride?: number }[] }} The guard and the recorded consumptions.
 */
function createGuard(decide = () => ({ allowed: true })) {
    const consumed = []
    const service = {
        windowSeconds: 60,
        async consume(key, limitOverride) {
            consumed.push({ key, limitOverride })
            const limit = limitOverride ?? 120
            return { ...decide(key, limitOverride), count: 1, resetSeconds: 30, limit }
        },
    }
    return { guard: new MonitorTreeRateLimitGuard(service), consumed }
}

/**
 * Runs the guard for a monitor tree request.
 * @param {MonitorTreeRateLimitGuard} guard The guard under test.
 * @param {{ accountId?: string, summary?: boolean }} options Request shape.
 * @returns {Promise<{ headers: Record<string, string> }>} The response headers written by the guard.
 */
async function runRequest(guard, { accountId, summary = false } = {}) {
    const headers = {}
    const request = {
        method: 'GET',
        path: '/api/monitor/tree',
        ip: '203.0.113.9',
        query: summary ? { summary: '1' } : {},
        session: accountId ? { user: { id: accountId } } : null,
        socket: { remoteAddress: '203.0.113.9' },
    }
    const response = {
        setHeader(name, value) {
            headers[name] = value
        },
    }
    await guard.canActivate({ switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }) })
    return { headers }
}

test('MonitorTreeRateLimitGuard gives full tree views three windows of capacity per account and summaries ten', async () => {
    const { guard, consumed } = createGuard()

    await runRequest(guard, { accountId: 'user-1' })
    await runRequest(guard, { accountId: 'user-1', summary: true })

    assert.deepEqual(consumed, [
        { key: `rate-limit:${treeScope}:account:full:user-1`, limitOverride: 180 },
        { key: `rate-limit:${treeScope}:aggregate`, limitOverride: 12_000 },
        { key: `rate-limit:${treeScope}:account:summary:user-1`, limitOverride: 600 },
        { key: `rate-limit:${treeScope}:aggregate`, limitOverride: 12_000 },
    ])
})

test('MonitorTreeRateLimitGuard rejects an account that exhausted its own bucket before touching the shared aggregate', async () => {
    const { guard, consumed } = createGuard((key) => ({ allowed: !key.includes(':account:full:') }))

    await assert.rejects(runRequest(guard, { accountId: 'user-1' }), { status: 429 })

    assert.equal(consumed.length, 1)
})

test('MonitorTreeRateLimitGuard rejects every account once the shared aggregate is exhausted', async () => {
    const { guard } = createGuard((key) => ({ allowed: !key.endsWith(':aggregate') }))

    await assert.rejects(runRequest(guard, { accountId: 'user-2' }), { status: 429 })
})

test('MonitorTreeRateLimitGuard keeps anonymous requests on a per-address bucket with the default limit', async () => {
    const { guard, consumed } = createGuard()

    const { headers } = await runRequest(guard)

    assert.deepEqual(consumed, [{ key: `rate-limit:203.0.113.9:GET:${treeScope}`, limitOverride: undefined }])
    assert.equal(headers['X-RateLimit-Limit'], '120')
})
