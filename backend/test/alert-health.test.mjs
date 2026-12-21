import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
    alertDeliverySource,
    alertMuteApplies,
    alertRuleFamily,
    isServerEvaluatedRule,
} from '@fullstack-starter/shared'
import { normalizeAlertPreferences } from '@fullstack-starter/shared/workspace-panel'
import { formatAlertEvent } from '../dist/monitor/alerts/alert-message.js'
import {
    disabledHealthRules,
    enabledHealthChecks,
    healthRuleParams,
    observeHealthRule,
    toHealthSnapshot,
} from '../dist/monitor/alerts/health-observations.js'

const NOW = Date.parse('2026-03-10T12:00:00Z')
const MINUTE = 60_000
const NODE_ID = '0b1c0d1e-0405-4607-8809-0a0b0c0d0e01'

function snapshot({ checks, status = 'ok', collectedAt = NOW - MINUTE, intervalMs = 5 * MINUTE, payload } = {}) {
    return toHealthSnapshot({
        node_id: NODE_ID,
        node_name: 'Build server',
        payload: payload ?? { overall: 'critical', checks },
        status,
        tier: 'slow',
        collected_at: new Date(collectedAt),
        interval_ms: intervalMs,
    })
}

const critical = { id: 'smart', verdict: 'critical', reason: 'Drive disk0 reports a SMART failure.' }

test('a critical alertable check is breached with its reason and structured data', () => {
    const observation = observeHealthRule('smart', snapshot({ checks: [critical] }), NOW)
    assert.equal(observation.kind, 'breached')
    assert.equal(observation.detail, critical.reason)
    assert.deepEqual(observation.data, { kind: 'hardwareHealth', check: 'smart' })
})

test('ok and warning verdicts are healthy', () => {
    for (const verdict of ['ok', 'warning']) {
        const observation = observeHealthRule('memoryEcc', snapshot({ checks: [{ id: 'memoryEcc', verdict }] }), NOW)
        assert.equal(observation.kind, 'healthy')
    }
})

test('missing, unavailable, unsupported, stale, denied and unreadable sections prove nothing', () => {
    const unknown = (input) => observeHealthRule('smart', snapshot(input), NOW).kind
    assert.equal(unknown({ checks: [] }), 'unknown')
    assert.equal(unknown({ checks: [{ id: 'smart', verdict: 'unavailable' }] }), 'unknown')
    assert.equal(unknown({ checks: [{ id: 'smart', verdict: 'unsupported' }] }), 'unknown')
    assert.equal(unknown({ checks: [critical], collectedAt: NOW - 20 * MINUTE }), 'unknown')
    assert.equal(unknown({ checks: [critical], status: 'denied' }), 'unknown')
    assert.equal(unknown({ payload: 'not a section' }), 'unknown')
})

test('only the watched check decides the rule', () => {
    const checks = [critical, { id: 'stabilityFailure', verdict: 'ok' }]
    assert.equal(observeHealthRule('stabilityFailure', snapshot({ checks }), NOW).kind, 'healthy')
})

test('health rules fire on the first observation and keep state without data', () => {
    const params = healthRuleParams()
    assert.equal(params.forDurationMs, 0)
    assert.equal(params.noData, 'keep')
})

test('all health rules are on by default and a preference switches one off', () => {
    const defaults = normalizeAlertPreferences({})
    assert.deepEqual(enabledHealthChecks(defaults), ['smart', 'memoryEcc', 'stabilityFailure'])
    assert.deepEqual(disabledHealthRules(defaults), [])
    const reduced = normalizeAlertPreferences({ smartFailure: false, stabilityFailure: false })
    assert.deepEqual(enabledHealthChecks(reduced), ['memoryEcc'])
    assert.deepEqual(disabledHealthRules(reduced), ['hardware_health:smart', 'hardware_health:stabilityFailure'])
})

test('health rules belong to the hardware_health family and are evaluated by the server', () => {
    assert.equal(alertRuleFamily('hardware_health:smart'), 'hardware_health')
    assert.equal(isServerEvaluatedRule('hardware_health:memoryEcc'), true)
    assert.equal(isServerEvaluatedRule('hardware_health:unknown'), false)
    assert.equal(alertDeliverySource('hardware_health:smart', true), alertDeliverySource('cpu', true))
    assert.equal(
        alertMuteApplies(
            { scope: { kind: 'rule', rule: 'hardware_health' }, mutedUntil: NOW + MINUTE },
            { rule: 'hardware_health:smart', nodeId: NODE_ID },
            NOW,
        ),
        true,
    )
    assert.equal(
        alertMuteApplies(
            { scope: { kind: 'rule', rule: 'cpu' }, mutedUntil: NOW + MINUTE },
            { rule: 'hardware_health:smart', nodeId: NODE_ID },
            NOW,
        ),
        false,
    )
})

test('the alert message names the health rule', () => {
    const message = formatAlertEvent({
        rule: 'hardware_health:smart',
        nodeName: 'Build server',
        transition: 'firing',
        detail: critical.reason,
    })
    assert.match(message.title, /Drive SMART failure/)
    assert.match(message.body, /SMART failure/)
})
