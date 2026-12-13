import assert from 'node:assert/strict'
import test from 'node:test'
import {
    parsePrometheusRange,
    prometheusRangeUrl,
    readPrometheusResponse,
} from '../src/components/monitor/prometheus-query.ts'

const rangeResult = (result, extra = {}) =>
    JSON.stringify({ status: 'success', data: { resultType: 'matrix', result }, ...extra })

test('builds a bounded range request under the configured server prefix', () => {
    const bounds = { start: 1000, end: 3_601_000 }
    const expression = 'rate(process_cpu_seconds_total{job="prometheus"}[5m])'
    const url = prometheusRangeUrl('https://metrics.example.test/prometheus/', expression, bounds)
    assert.equal(url.pathname, '/prometheus/api/v1/query_range')
    assert.deepEqual(Object.fromEntries(url.searchParams), {
        query: expression,
        start: '1',
        end: '3601',
        step: '6',
        timeout: '10s',
        limit: '21',
    })
    for (const endpoint of [
        'file:///tmp/prometheus',
        'https://user:token@metrics.example.test',
        'https://metrics.example.test/?token=secret',
        'https://metrics.example.test/#fragment',
    ]) {
        assert.throws(() => prometheusRangeUrl(endpoint, 'up', bounds), /HTTP or HTTPS server URL/)
    }
})

test('normalizes numeric samples, missing samples, and native histogram gaps', () => {
    const matrix = [
        {
            metric: { job: 'prometheus', __name__: 'up' },
            values: [
                [2, '0'],
                [1, '1'],
                [3, '+Inf'],
            ],
        },
        {
            metric: { __name__: 'rate', host: 'local' },
            values: [[1.5, '2e-2']],
            histograms: [[2, { count: '1', sum: '1' }]],
        },
    ]
    const result = parsePrometheusRange(200, rangeResult(matrix, { warnings: ['query warning'] }))
    assert.deepEqual(result.series, [
        { key: 'series0', label: 'up{job="prometheus"}' },
        { key: 'series1', label: 'rate{host="local"}' },
    ])
    assert.deepEqual(result.points, [
        { at: 1000, series0: 1, series1: null },
        { at: 1500, series0: null, series1: 0.02 },
        { at: 2000, series0: 0, series1: null },
        { at: 3000, series0: null, series1: null },
    ])
    assert.equal(result.hasSamples, true)
    assert.equal(result.warnings[0], 'query warning')
    assert.match(result.warnings[1], /Native histogram/)
})

test('marks gaps between timestamps omitted by every series', () => {
    const body = rangeResult([
        {
            values: [
                [1, '1'],
                [2.00001, '2'],
                [5, '5'],
            ],
        },
    ])
    const result = parsePrometheusRange(200, body, 1000)
    assert.deepEqual(result.points, [
        { at: 1000, series0: 1 },
        { at: 2000.01, series0: 2 },
        { at: 3000.01, series0: null },
        { at: 5000, series0: 5 },
    ])
})

test('distinguishes empty query results, invalid responses, and upstream errors', () => {
    assert.equal(parsePrometheusRange(200, rangeResult([])).hasSamples, false)
    const series = Array.from({ length: 21 }, (_, id) => ({ values: [[1, String(id)]] }))
    const capped = parsePrometheusRange(200, rangeResult(series))
    assert.equal(capped.series.length, 20)
    assert.match(capped.warnings[0], /first 20 series/)
    assert.throws(() => parsePrometheusRange(401, 'Unauthorized'), /HTTP 401/)
    assert.throws(() => parsePrometheusRange(200, '<html>'), /server URL/)
    assert.throws(
        () => parsePrometheusRange(422, JSON.stringify({ status: 'error', error: 'parse error' })),
        /parse error/,
    )
})

test('bounds streamed browser response bytes and decodes split UTF-8', async () => {
    const stream = new ReadableStream({
        start(controller) {
            controller.enqueue(Uint8Array.from([0xc3]))
            controller.enqueue(Uint8Array.from([0xa9]))
            controller.close()
        },
    })
    assert.equal(await readPrometheusResponse(new Response(stream)), 'é')
    await assert.rejects(readPrometheusResponse(new Response(new Uint8Array(4 * 1024 * 1024 + 1))), /too much data/)
})

test('dashboard matcher templates preserve literal Prometheus label values', async () => {
    const { applyPrometheusFilters } = await import('../src/components/monitor/prometheus-query.ts')
    const template = 'rate(checkout_total{instance=~"{{host}}",{{serviceLabel}}=~"{{service}}"}[5m])'
    const result = applyPrometheusFilters(template, {
        host: 'edge.2+east:9090',
        service: 'gateway "checkout"',
        serviceLabel: 'job',
    })
    assert.equal(
        result,
        String.raw`rate(checkout_total{instance=~"edge\\.2\\+east:9090",job=~"gateway \"checkout\""}[5m])`,
    )
    assert.equal(applyPrometheusFilters(template, {}), 'rate(checkout_total{instance=~".*",service=~".*"}[5m])')
    assert.equal(
        applyPrometheusFilters('metric{other_instance=~"{{host}}"}', { host: 'edge' }),
        'metric{other_instance=~"{{host}}"}',
    )
})
