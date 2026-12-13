/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process tests use CommonJS. */
const assert = require('node:assert/strict')
const { mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const test = require('node:test')
const { createPrometheusAlerts } = require('../src/prometheus-alerts.cjs')
const {
    evaluatePrometheusAlert,
    initialPrometheusAlertStatus,
    readPrometheusAlertSample,
} = require('../../shared/dist/prometheus-alerts.cjs')

const rule = { name: 'Checkout latency', expression: 'max(up)', comparison: 'above', threshold: 1, durationSeconds: 30 }
const base = { account: null, endpoint: 'http://127.0.0.1:19090/prometheus/' }
const result = (type, samples) => JSON.stringify({ status: 'success', data: { resultType: type, result: samples } })
const value = (n) => ({ kind: 'value', value: n })

test('sustained alerts differentiate no data, errors, normal and firing', () => {
    const pending = evaluatePrometheusAlert(rule, initialPrometheusAlertStatus, value(2), 1000)
    assert.equal(pending.state, 'pending')
    const firing = evaluatePrometheusAlert(rule, pending, value(2), 31_000)
    assert.equal(firing.state, 'firing')
    assert.equal(firing.lastFiredAt, 31_000)
    assert.equal(evaluatePrometheusAlert(rule, firing, value(2), 61_000).lastFiredAt, 31_000)
    const missing = evaluatePrometheusAlert(rule, firing, { kind: 'no-data' }, 61_000)
    assert.equal(missing.state, 'no-data')
    assert.equal(missing.since, null)
    assert.equal(missing.lastFiredAt, 31_000)
    assert.equal(evaluatePrometheusAlert(rule, missing, value(2), 91_000).state, 'pending')
    assert.equal(evaluatePrometheusAlert(rule, firing, { kind: 'error' }, 61_000).state, 'error')
    assert.equal(evaluatePrometheusAlert(rule, pending, value(2), 122_000).state, 'pending')
    assert.equal(evaluatePrometheusAlert(rule, firing, value(1), 61_000).state, 'normal')
})

test('instant result reader accepts a numeric sample, identifies missing data and rejects non-aggregated results', () => {
    assert.deepEqual(readPrometheusAlertSample(200, result('scalar', [0, '0'])), value(0))
    assert.deepEqual(readPrometheusAlertSample(200, result('vector', [{ value: [0, '-0.25'] }])), value(-0.25))
    assert.deepEqual(readPrometheusAlertSample(200, result('vector', [])), { kind: 'no-data' })
    assert.deepEqual(readPrometheusAlertSample(200, result('scalar', [0, 'NaN'])), { kind: 'no-data' })
    assert.deepEqual(readPrometheusAlertSample(200, result('vector', [{ value: [0, '1'] }, { value: [0, '2'] }])), {
        kind: 'error',
    })
    assert.deepEqual(readPrometheusAlertSample(400, '{"status":"error"}'), { kind: 'error' })
})

test('desktop service evaluates without a renderer and persists a native firing transition', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'nodestats-prometheus-alerts-'))
    const routed = []
    const fired = []
    const options = {
        filename: join(directory, 'alerts.json'),
        getAccount: async () => 'verified',
        notify: (alerts) => fired.push(...alerts),
        query: async (url) => {
            routed.push(new URL(url))
            return { status: 200, body: result('vector', [{ value: [0, '2'] }]) }
        },
    }
    const service = createPrometheusAlerts(options)
    t.after(async () => {
        service.stop()
        await rm(directory, { recursive: true, force: true })
    })
    await assert.rejects(service.request({ ...base, account: 'different', action: 'list' }), /account/i)
    const [saved] = await service.request({ ...base, action: 'create', rule: { ...rule, durationSeconds: 0 } })
    assert.equal(saved.state, 'waiting')
    service.start()
    for (let i = 0; i < 50 && !fired.length; i++) await delay(10)
    assert.deepEqual(fired, [{ account: null, name: rule.name, value: 2 }])
    assert.equal(routed[0].pathname, '/prometheus/api/v1/query')
    assert.equal(routed[0].searchParams.get('query'), rule.expression)
    const recovered = createPrometheusAlerts(options)
    const [persisted] = await recovered.request({ ...base, action: 'list' })
    assert.equal(persisted.state, 'firing')
    assert.equal(persisted.id, saved.id)
    assert.deepEqual(await recovered.request({ ...base, action: 'delete', id: persisted.id }), [])
    await assert.rejects(
        service.request({ ...base, endpoint: 'https://user:pass@prometheus.test/', action: 'list' }),
        /credentials/,
    )
})
