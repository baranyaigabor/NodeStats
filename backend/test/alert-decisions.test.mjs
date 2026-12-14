import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
    alertDeliverySource,
    alertMuteApplies,
    alertRuleFamily,
    isServerEvaluatedRule,
} from '@fullstack-starter/shared'
import { parsePrometheusAlertRule } from '@fullstack-starter/shared/prometheus-alerts'
import { normalizeAlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import { prometheusRuleKey, prometheusTarget } from '../dist/monitor/alerts/prometheus-observations.js'
import { formatAlertEvent, sanitizeText } from '../dist/monitor/alerts/alert-message.js'
import { enabledHostRules, hostRuleParams, observeHostRule } from '../dist/monitor/alerts/host-observations.js'
import { decideDelivery } from '../dist/monitor/alerts/suppression.js'
import { clockIn, isTimeZone, parseInZone } from '../dist/monitor/alerts/time-zone.js'

const NOW = Date.parse('2026-03-10T12:00:00Z')
const SECOND = 1000
const nodeId = '0b1c0d1e-0405-4607-8809-0a0b0c0d0e01'
const otherNodeId = '0b1c0d1e-0405-4607-8809-0a0b0c0d0e02'

function node(overrides = {}) {
    return {
        id: nodeId,
        name: 'Build server',
        lastSeen: NOW - SECOND,
        sampleAt: NOW - SECOND,
        refreshIntervalMs: 2000,
        readings: { cpu: 50, gpu: null, memory: 40, storage: 70, upload: 0, download: 0 },
        ...overrides,
    }
}

const preferences = normalizeAlertPreferences({ threshold: 90, durationSeconds: 120, offlineSeconds: 30 })

test('a metric above its threshold is breached and below it is healthy', () => {
    const breached = observeHostRule('cpu', node({ readings: { ...node().readings, cpu: 95 } }), preferences, 'ok', NOW)
    assert.equal(breached.kind, 'breached')
    assert.equal(breached.value, 95)
    assert.equal(observeHostRule('cpu', node(), preferences, 'ok', NOW).kind, 'healthy')
})

test('a firing metric holds inside the recovery margin and recovers below it', () => {
    const near = node({ readings: { ...node().readings, cpu: 87 } })
    assert.equal(observeHostRule('cpu', near, preferences, 'firing', NOW).kind, 'hold')
    assert.equal(observeHostRule('cpu', near, preferences, 'pending', NOW).kind, 'healthy')
    const low = node({ readings: { ...node().readings, cpu: 80 } })
    assert.equal(observeHostRule('cpu', low, preferences, 'firing', NOW).kind, 'healthy')
})

test('a stale sample, a missing reading and an impossible value are unknown and never zero', () => {
    const stale = node({ sampleAt: NOW - 60 * SECOND })
    assert.equal(observeHostRule('cpu', stale, preferences, 'ok', NOW).kind, 'unknown')
    assert.equal(observeHostRule('gpu', node(), preferences, 'ok', NOW).kind, 'unknown')
    const impossible = node({ readings: { ...node().readings, cpu: 400 } })
    assert.equal(observeHostRule('cpu', impossible, preferences, 'ok', NOW).kind, 'unknown')
    const future = node({ sampleAt: NOW + 60 * SECOND })
    assert.equal(observeHostRule('cpu', future, preferences, 'ok', NOW).kind, 'unknown')
    const zero = node({ readings: { ...node().readings, cpu: 0 } })
    assert.equal(observeHostRule('cpu', zero, preferences, 'ok', NOW).kind, 'healthy')
})

test('network rules compare MiB per second and use a proportional recovery margin', () => {
    const rules = normalizeAlertPreferences({ upload: true, uploadThreshold: 10 })
    const fast = node({ readings: { ...node().readings, upload: 12 * 1024 ** 2 } })
    assert.equal(observeHostRule('upload', fast, rules, 'ok', NOW).kind, 'breached')
    const near = node({ readings: { ...node().readings, upload: 9.8 * 1024 ** 2 } })
    assert.equal(observeHostRule('upload', near, rules, 'firing', NOW).kind, 'hold')
    const calm = node({ readings: { ...node().readings, upload: 5 * 1024 ** 2 } })
    assert.equal(observeHostRule('upload', calm, rules, 'firing', NOW).kind, 'healthy')
})

test('offline is breached only after the node online timeout and unknown before the first contact', () => {
    assert.equal(observeHostRule('offline', node(), preferences, 'ok', NOW).kind, 'healthy')
    const silent = node({ lastSeen: NOW - 120 * SECOND })
    assert.equal(observeHostRule('offline', silent, preferences, 'ok', NOW).kind, 'breached')
    const never = node({ lastSeen: null })
    assert.equal(observeHostRule('offline', never, preferences, 'ok', NOW).kind, 'unknown')
})

test('rule parameters follow the preferences and the documented no-data defaults', () => {
    assert.deepEqual(hostRuleParams('offline', preferences, {}), {
        forDurationMs: 30 * SECOND,
        maxGapMs: 60 * SECOND,
        noData: 'resolve',
    })
    assert.equal(hostRuleParams('cpu', preferences, {}).forDurationMs, 120 * SECOND)
    assert.equal(hostRuleParams('cpu', preferences, {}).noData, 'keep')
    assert.equal(hostRuleParams('cpu', preferences, { cpu: 'fire' }).noData, 'fire')
    assert.deepEqual(enabledHostRules(preferences), ['offline', 'cpu', 'gpu', 'memory'])
    assert.deepEqual(enabledHostRules(normalizeAlertPreferences({ offline: false, cpu: false, disk: true })), [
        'gpu',
        'memory',
        'disk',
    ])
})

test('the delivery source is the server only for a connected account that enabled server evaluation', () => {
    const base = { account: 'alice', serverEvaluation: true }
    assert.equal(alertDeliverySource({ ...base, rule: 'cpu' }), 'server')
    assert.equal(alertDeliverySource({ ...base, rule: 'offline' }), 'server')
    assert.equal(alertDeliverySource({ ...base, rule: 'restart:workload.docker.abc' }), 'local')
    assert.equal(alertDeliverySource({ ...base, serverEvaluation: false, rule: 'cpu' }), 'local')
    assert.equal(alertDeliverySource({ ...base, account: null, rule: 'cpu' }), 'local')
    assert.equal(alertDeliverySource({ ...base, account: undefined, rule: 'cpu' }), 'local')
    assert.equal(isServerEvaluatedRule('prometheus:0b1c0d1e-0405-4607-8809-0a0b0c0d0e01'), true)
    assert.equal(isServerEvaluatedRule('restart:workload.docker.abc'), false)
})

test('mutes apply by account, node and rule family until they expire', () => {
    const until = NOW + 60 * 60 * SECOND
    const target = { nodeId, rule: 'cpu' }
    assert.equal(alertMuteApplies({ scope: { kind: 'account' }, mutedUntil: until }, target, NOW), true)
    assert.equal(
        alertMuteApplies({ scope: { kind: 'node', nodeId: nodeId.toUpperCase() }, mutedUntil: until }, target, NOW),
        true,
    )
    assert.equal(
        alertMuteApplies({ scope: { kind: 'node', nodeId: otherNodeId }, mutedUntil: until }, target, NOW),
        false,
    )
    assert.equal(alertMuteApplies({ scope: { kind: 'rule', rule: 'cpu' }, mutedUntil: until }, target, NOW), true)
    assert.equal(alertMuteApplies({ scope: { kind: 'rule', rule: 'memory' }, mutedUntil: until }, target, NOW), false)
    assert.equal(alertMuteApplies({ scope: { kind: 'account' }, mutedUntil: NOW }, target, NOW), false)
    assert.equal(alertRuleFamily('restart:workload.docker.abc'), 'restarts')
    assert.equal(
        alertMuteApplies(
            { scope: { kind: 'rule', rule: 'restarts' }, mutedUntil: until },
            { nodeId, rule: 'restart:workload.docker.abc' },
            NOW,
        ),
        true,
    )
})

function decision(overrides = {}) {
    return decideDelivery({
        transition: 'firing',
        now: NOW,
        announced: false,
        lastNotifiedAt: null,
        preferences: normalizeAlertPreferences({ recovery: true }),
        timeZone: 'UTC',
        mutes: [],
        target: { nodeId, rule: 'cpu' },
        ...overrides,
    })
}

test('a firing transition is delivered unless it is snoozed, quiet, in maintenance or in cooldown', () => {
    assert.deepEqual(decision(), { deliver: true })
    const until = NOW + 600 * SECOND
    assert.deepEqual(decision({ mutes: [{ scope: { kind: 'account' }, mutedUntil: until }] }), {
        deliver: false,
        reason: 'snoozed',
        snoozedUntil: until,
    })
    const later = until + 600 * SECOND
    const snoozed = decision({
        mutes: [
            { scope: { kind: 'account' }, mutedUntil: until },
            { scope: { kind: 'node', nodeId }, mutedUntil: later },
        ],
    })
    assert.equal(snoozed.snoozedUntil, later)
    const quiet = normalizeAlertPreferences({ quietStart: '11:00', quietEnd: '13:00' })
    assert.equal(decision({ preferences: quiet }).reason, 'quiet-hours')
    assert.equal(decision({ preferences: quiet, timeZone: 'Asia/Tokyo' }).deliver, true)
    const maintenance = normalizeAlertPreferences({
        maintenanceStart: '2026-03-10T11:30',
        maintenanceEnd: '2026-03-10T12:30',
    })
    assert.equal(decision({ preferences: maintenance }).reason, 'maintenance')
    const cooldown = normalizeAlertPreferences({ cooldownMinutes: 10 })
    assert.equal(decision({ preferences: cooldown, lastNotifiedAt: NOW - 5 * 60 * SECOND }).reason, 'cooldown')
    assert.equal(decision({ preferences: cooldown, lastNotifiedAt: NOW - 11 * 60 * SECOND }).deliver, true)
})

test('a recovery needs an announced incident and the recovery preference', () => {
    assert.equal(decision({ transition: 'resolved' }).reason, 'not-announced')
    assert.equal(decision({ transition: 'resolved', announced: true }).deliver, true)
    const quiet = normalizeAlertPreferences({ recovery: false })
    assert.equal(decision({ transition: 'resolved', announced: true, preferences: quiet }).reason, 'recovery-disabled')
    const muted = decision({
        transition: 'resolved',
        announced: true,
        mutes: [{ scope: { kind: 'rule', rule: 'cpu' }, mutedUntil: NOW + SECOND }],
    })
    assert.equal(muted.reason, 'snoozed')
})

test('time zone helpers resolve wall clock time and offset free local dates', () => {
    assert.equal(clockIn(Date.parse('2026-03-10T12:00:00Z'), 'Europe/Budapest'), '13:00')
    assert.equal(clockIn(Date.parse('2026-07-10T12:00:00Z'), 'Europe/Budapest'), '14:00')
    assert.equal(clockIn(Date.parse('2026-03-10T23:30:00Z'), 'Asia/Tokyo'), '08:30')
    assert.equal(parseInZone('2026-07-10T14:00', 'Europe/Budapest'), Date.parse('2026-07-10T12:00:00Z'))
    assert.equal(parseInZone('2026-03-10T12:00:00Z', 'Europe/Budapest'), Date.parse('2026-03-10T12:00:00Z'))
    assert.equal(parseInZone('2026-03-10T12:00:00+02:00', 'UTC'), Date.parse('2026-03-10T10:00:00Z'))
    assert.ok(Number.isNaN(parseInZone('', 'UTC')))
    assert.equal(isTimeZone('Europe/Budapest'), true)
    assert.equal(isTimeZone('Mars/Olympus'), false)
})

test('alert messages are sanitized and describe the cause', () => {
    const firing = formatAlertEvent({
        rule: 'cpu',
        transition: 'firing',
        cause: 'condition',
        nodeName: 'Node\u202e\n<b>',
        detail: 'CPU 95% (limit 90%).',
    })
    assert.equal(firing.title, 'CPU usage alert')
    assert.equal(firing.body, 'Node  <b> · CPU 95% (limit 90%).')
    const noData = formatAlertEvent({ rule: 'offline', transition: 'resolved', cause: 'no-data', nodeName: 'Edge' })
    assert.equal(noData.title, 'Node availability alert resolved')
    assert.match(noData.body, /No data/)
    const reminder = formatAlertEvent({
        rule: 'prometheus:0b1c0d1e-0405-4607-8809-0a0b0c0d0e01',
        ruleName: 'Queue depth',
        transition: 'reminder',
        cause: 'snooze-expired',
        nodeName: null,
    })
    assert.equal(reminder.title, 'Queue depth alert still firing')
    assert.equal(sanitizeText('a\u0000b', 10), 'a b')
})

test('Prometheus rules validate the no-data behavior and map samples to observations', () => {
    const base = { name: 'Queue', expression: 'max(queue)', comparison: 'above', threshold: 10, durationSeconds: 60 }
    assert.equal('noData' in parsePrometheusAlertRule(base), false)
    assert.equal(parsePrometheusAlertRule({ ...base, noData: 'fire' }).noData, 'fire')
    assert.throws(() => parsePrometheusAlertRule({ ...base, noData: 'ignore' }), /keep, resolve or fire/)

    const id = '0B1C0D1E-0405-4607-8809-0A0B0C0D0E01'
    const alert = { ...base, id, state: 'waiting', value: null, checkedAt: null, since: null, lastFiredAt: null }
    assert.equal(prometheusRuleKey(id), 'prometheus:' + id.toLowerCase())
    const target = (sample, overrides = {}) => prometheusTarget({ ...alert, ...overrides }, sample)
    assert.deepEqual(target({ kind: 'value', value: 12.3456 }).observe('ok', NOW), {
        kind: 'breached',
        at: NOW,
        value: 12.3456,
        detail: 'Value 12.35 is above 10.',
    })
    assert.equal(target({ kind: 'value', value: 3 }).observe('ok', NOW).kind, 'healthy')
    assert.equal(target({ kind: 'value', value: 3 }, { comparison: 'below' }).observe('ok', NOW).kind, 'breached')
    assert.equal(target({ kind: 'no-data' }).observe('ok', NOW).kind, 'unknown')
    assert.equal(target({ kind: 'error' }).observe('ok', NOW).kind, 'unknown')
    assert.deepEqual(target({ kind: 'error' }).params, {
        forDurationMs: 60 * SECOND,
        maxGapMs: 90 * SECOND,
        noData: 'keep',
    })
    assert.equal(target({ kind: 'error' }, { noData: 'resolve' }).params.noData, 'resolve')
})
