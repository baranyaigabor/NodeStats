/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createServer } = require('node:http')
const test = require('node:test')
const { queryPrometheus } = require('../src/prometheus.cjs')

test('desktop transport queries bounded metadata and instant results', async (t) => {
    const calls = []
    const server = createServer((request, response) => {
        calls.push({ method: request.method, url: new URL(request.url, 'http://localhost') })
        response.end('{"status":"success","data":["checkout"]}')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    const base = 'http://127.0.0.1:' + server.address().port + '/prometheus'
    const metadata = new URL(base + '/api/v1/label/service/values?start=1&end=2')
    metadata.searchParams.set('match[]', '{__name__="checkout_requests_total"}')

    assert.equal((await queryPrometheus(metadata.href)).status, 200)
    assert.equal((await queryPrometheus(base + '/api/v1/query?query=up')).status, 200)
    await assert.rejects(queryPrometheus(base + '/api/v1/label/owner/values?start=1&end=2'), /valid HTTP/)
    await assert.rejects(queryPrometheus(base + '/api/v1/label/job/values'), /valid HTTP/)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].method, 'GET')
    assert.equal(calls[0].url.pathname, '/prometheus/api/v1/label/service/values')
    assert.equal(calls[0].url.searchParams.get('limit'), '200')
    assert.equal(calls[0].url.searchParams.get('match[]'), '{__name__="checkout_requests_total"}')
    assert.equal(calls[1].url.pathname, '/prometheus/api/v1/query')
})
