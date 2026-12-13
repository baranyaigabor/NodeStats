import assert from 'node:assert/strict'
import test from 'node:test'
import {
    latestPrometheusRows,
    makeCheckoutDashboard,
    metricPrometheusExpression,
    newPrometheusDashboard,
    prometheusPanelForm,
    readPrometheusDashboards,
    samePrometheusConnection,
    writePrometheusDashboards,
} from '../src/components/monitor/prometheus-dashboards.ts'
import { applyPrometheusFilters } from '../src/components/monitor/prometheus-query.ts'

test('checkout dashboard stores four reusable PromQL panels with a remembered source', () => {
    const source = { kind: 'direct', endpoint: 'https://prometheus.example.test/metrics' }
    const dashboard = makeCheckoutDashboard(source)
    assert.deepEqual(
        dashboard.panels.map(({ title }) => title),
        ['Request rate', 'Error rate', 'p95 latency', 'CPU usage'],
    )
    assert.equal(dashboard.metricScope, 'checkout_requests_total')
    assert.deepEqual(readPrometheusDashboards(writePrometheusDashboards([dashboard])), [dashboard])
    for (const { expression } of dashboard.panels) {
        const job = applyPrometheusFilters(expression, {
            host: 'node-1:9090',
            service: 'checkout',
            serviceLabel: 'job',
        })
        assert.match(job, /instance=~"node-1:9090",job=~"checkout"/)
        assert.doesNotMatch(job, /\{\{/)
    }
})

test('dashboard storage validates expressions, source URLs and version', () => {
    assert.throws(() => readPrometheusDashboards('{"version":3,"dashboards":[]}'), /unsupported/)
    assert.throws(
        () =>
            newPrometheusDashboard('Unsafe', {
                kind: 'direct',
                endpoint: 'https://user:token@prometheus.example.test',
            }),
        /without credentials/,
    )
    assert.throws(() => metricPrometheusExpression('up}'), /valid Prometheus metric/)
    assert.equal(
        prometheusPanelForm.safeParse({ title: 'Query', expression: '', unit: '', visualization: 'stat' }).success,
        false,
    )
    const connection = { kind: 'direct', endpoint: 'https://prometheus.example.test/metrics/' }
    assert.equal(
        samePrometheusConnection(connection, { kind: 'direct', endpoint: 'https://prometheus.example.test/metrics' }),
        true,
    )
    assert.equal(samePrometheusConnection(connection, { kind: 'managed' }), false)
})

test('stat and table choose the latest finite observation independently per series', () => {
    const series = [
        { key: 'a', label: 'Host A' },
        { key: 'b', label: 'Host B' },
        { key: 'c', label: 'Unknown' },
    ]
    assert.deepEqual(
        latestPrometheusRows(series, [
            { at: 1000, a: 12, b: null, c: null },
            { at: 2000, a: null, b: 0, c: null },
            { at: 3000, a: null, b: Infinity, c: null },
        ]),
        [
            { key: 'a', label: 'Host A', value: 12, at: 1000 },
            { key: 'b', label: 'Host B', value: 0, at: 2000 },
        ],
    )
})
