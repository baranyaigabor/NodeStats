import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { PrometheusController } from '../dist/monitor/prometheus.controller.js'

test('only the configured account can query the deployment Prometheus source', async (t) => {
    const owner = { user: { id: 'prometheus-owner' } }
    const other = { user: { id: 'another-account' } }
    const calls = []
    const upstream = createServer(async (request, response) => {
        let body = ''
        for await (const chunk of request) body += chunk
        calls.push({ method: request.method, path: request.url, form: new URLSearchParams(body) })
        response.setHeader('content-type', 'application/json')
        response.end('{"status":"success","data":{"resultType":"matrix","result":[]}}')
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    t.after(() => upstream.close())
    const original = [process.env.NODESTATS_PROMETHEUS_URL, process.env.NODESTATS_PROMETHEUS_USER_ID]
    t.after(() => {
        for (const [index, key] of ['NODESTATS_PROMETHEUS_URL', 'NODESTATS_PROMETHEUS_USER_ID'].entries()) {
            if (original[index] === undefined) delete process.env[key]
            else process.env[key] = original[index]
        }
    })
    process.env.NODESTATS_PROMETHEUS_URL = 'http://127.0.0.1:' + upstream.address().port + '/monitoring'
    process.env.NODESTATS_PROMETHEUS_USER_ID = owner.user.id
    const controller = new PrometheusController({ consume: async () => ({ allowed: true }) })
    const payload = { expression: 'up', start: 1000, end: 1000 + 1_200_000 }
    assert.deepEqual(controller.source(other), { available: false })
    await assert.rejects(controller.query(other, payload), (error) => error.getStatus() === 404)
    assert.deepEqual(controller.source(owner), { available: true })
    await assert.rejects(
        controller.query(owner, { ...payload, end: payload.start }),
        (error) => error.getStatus() === 400,
    )
    assert.equal(calls.length, 0)
    const result = await controller.query(owner, payload)
    assert.equal(result.status, 200)
    assert.equal(result.step, 2)
    assert.equal(calls[0].method, 'POST')
    assert.equal(calls[0].path, '/monitoring/api/v1/query_range')
    assert.equal(calls[0].form.get('query'), 'up')
    assert.equal(calls[0].form.get('limit'), '21')
})

test('discovers bounded Prometheus label values for the configured account and metric', async (t) => {
    const owner = { user: { id: 'prometheus-owner' } }
    const calls = []
    const upstream = createServer((request, response) => {
        calls.push({ method: request.method, url: new URL(request.url, 'http://localhost') })
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ status: 'success', data: ['checkout', 'api', 'api', '', 34] }))
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    t.after(() => upstream.close())
    const original = [process.env.NODESTATS_PROMETHEUS_URL, process.env.NODESTATS_PROMETHEUS_USER_ID]
    t.after(() => {
        for (const [index, key] of ['NODESTATS_PROMETHEUS_URL', 'NODESTATS_PROMETHEUS_USER_ID'].entries()) {
            if (original[index] === undefined) delete process.env[key]
            else process.env[key] = original[index]
        }
    })
    process.env.NODESTATS_PROMETHEUS_URL = 'http://127.0.0.1:' + upstream.address().port + '/monitoring'
    process.env.NODESTATS_PROMETHEUS_USER_ID = owner.user.id
    const controller = new PrometheusController({ consume: async () => ({ allowed: true }) })
    const payload = { label: 'service', metric: 'checkout_requests_total', start: 1000, end: 2000 }

    await assert.rejects(controller.metadata({ user: { id: 'other' } }, payload), (error) => error.getStatus() === 404)
    await assert.rejects(
        controller.metadata(owner, { ...payload, label: 'owner' }),
        (error) => error.getStatus() === 400,
    )
    assert.deepEqual(await controller.metadata(owner, payload), { values: ['api', 'checkout'] })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].method, 'GET')
    assert.equal(calls[0].url.pathname, '/monitoring/api/v1/label/service/values')
    assert.equal(calls[0].url.searchParams.get('start'), '1')
    assert.equal(calls[0].url.searchParams.get('end'), '2')
    assert.equal(calls[0].url.searchParams.get('match[]'), '{__name__="checkout_requests_total"}')
    assert.equal(calls[0].url.searchParams.get('limit'), '200')
})
