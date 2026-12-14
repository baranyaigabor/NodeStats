import assert from 'node:assert/strict'
import test from 'node:test'
import {
    AUDIT_ALERT_RULE_PREFIX,
    UPTIME_ALERT_RULE_PREFIX,
    UptimeCheckResultSchema,
    alertMuteApplies,
    alertMuteRuleSchema,
    alertRuleFamily,
    ruleTemplateFamily,
} from '@fullstack-starter/shared'
import { wireCheck } from './support/uptime-wire.mjs'
import {
    certificateDaysLeft,
    deriveTransitions,
    normalizeResult,
    resultIsStale,
    safeTarget,
    staleAfterSeconds,
} from '../dist/monitor/uptime/uptime-result.js'
import {
    observeCheckDown,
    observeTlsExpiry,
    ruleCovers,
    ruleIdOfKey,
    uptimeRuleKey,
    uptimeTarget,
    uptimeTargets,
} from '../dist/monitor/uptime/uptime-rule-targets.js'

const DAY = 86_400_000
const NOW = Date.parse('2026-06-01T12:00:00Z')
const RECEIVED = new Date(NOW)
const parse = (value) =>
    UptimeCheckResultSchema.parse(wireCheck({ name: 'api', checkedAt: new Date(NOW - 5_000).toISOString(), ...value }))
const normalized = (value, timing = {}) => normalizeResult(parse(value), RECEIVED, timing)
const facts = (overrides = {}) => ({
    id: 'check-1',
    nodeId: 'node-1',
    nodeName: 'edge-1',
    name: 'api',
    up: true,
    checkedAt: new Date(NOW - 10_000),
    staleAfterSeconds: 900,
    httpStatus: null,
    tlsError: null,
    certNotAfter: null,
    ...overrides,
})

test('a target loses credentials, query and fragment and a host port target stays', () => {
    assert.equal(
        safeTarget('https://user:secret@example.com:8443/health?token=abc#frag'),
        'https://example.com:8443/health',
    )
    assert.equal(safeTarget('https://example.com/'), 'https://example.com')
    assert.equal(safeTarget('db.internal:5432'), 'db.internal:5432')
    assert.equal(safeTarget('tcp://admin:pw@db.internal:5432'), 'tcp://db.internal:5432')
    assert.equal(safeTarget('  not a url \u0007 '), 'not a url')
})

test('a result goes stale after three intervals within five minutes and one day', () => {
    assert.equal(staleAfterSeconds(undefined, undefined), 300)
    assert.equal(staleAfterSeconds(60, undefined), 300)
    assert.equal(staleAfterSeconds(600, undefined), 1800)
    assert.equal(staleAfterSeconds(undefined, 120_000), 360)
    assert.equal(staleAfterSeconds(86_400, undefined), 86_400)
    assert.equal(resultIsStale(new Date(NOW - 301_000), 300, RECEIVED), true)
    assert.equal(resultIsStale(new Date(NOW - 299_000), 300, RECEIVED), false)
})

test('a result is cleaned and its shown time never lies in the future', () => {
    const future = normalized({
        checkedAt: new Date(NOW + 3 * DAY).toISOString(),
        tlsError: 'bad\u202e cert\n chain',
        target: 'https://a.example/x?y=1',
    })
    assert.equal(future.checkedAt.getTime(), NOW)
    assert.equal(future.sourceAt.getTime(), NOW + 3 * DAY)
    assert.equal(future.tlsError, 'bad cert chain')
    assert.equal(future.target, 'https://a.example/x')
    assert.equal(normalized({ checkedAt: new Date(NOW - 30 * DAY).toISOString() }).checkedAt.getTime(), NOW - 7 * DAY)
    assert.equal(normalized({ up: false }).consecutiveFailures, 1)
    assert.equal(normalized({ up: true }).consecutiveFailures, 0)
})

test('a malformed result is rejected by the schema and a malformed optional field is dropped', () => {
    const entry = (value) => wireCheck({ name: 'api', checkedAt: new Date(NOW).toISOString(), ...value })
    for (const bad of [{ name: '' }, { name: 7 }])
        assert.equal(UptimeCheckResultSchema.safeParse(entry(bad)).success, false)
    assert.equal(UptimeCheckResultSchema.safeParse({ ...entry({}), state: 'maybe' }).success, false)
    assert.equal(UptimeCheckResultSchema.safeParse({ ...entry({}), state: undefined }).success, false)
    assert.equal(parse({ checkedAt: 'noon' }).checkedAt, undefined)
    assert.equal(parse({ latencyMs: -4 }).latencyMs, undefined)
    assert.equal(parse({ httpStatus: 99 }).httpStatus, undefined)
    assert.equal(parse({ tlsError: 'x'.repeat(2000), certNotAfter: 'soon' }).tls.notAfter, undefined)
})

test('the agent judgment decides the state and a check that is not judged yet changes nothing', () => {
    assert.equal(normalized({ up: true }).up, true)
    assert.equal(normalized({ up: false }).up, false)
    const unjudged = UptimeCheckResultSchema.parse({
        name: 'api',
        state: 'unknown',
        checkedAt: new Date(NOW).toISOString(),
    })
    assert.equal(normalizeResult(unjudged, RECEIVED, {}), null)
})

test('a result without its own time falls back to the collection time of the section', () => {
    const untimed = UptimeCheckResultSchema.parse({ name: 'api', state: 'up' })
    const collectedAt = new Date(NOW - 20_000).toISOString()
    assert.equal(normalizeResult(untimed, RECEIVED, { collectedAt }).sourceAt.getTime(), NOW - 20_000)
    assert.equal(normalizeResult(untimed, RECEIVED, {}), null)
})

test('the certificate, the failure text and the target are read from the shape of the agent', () => {
    const expired = normalized({
        up: false,
        failure: 'TLS validation failed: certificate has expired',
        tlsError: 'certificate has expired',
        certNotAfter: '2024-01-02T00:00:00Z',
    })
    assert.equal(expired.tlsError, 'certificate has expired')
    assert.equal(expired.certNotAfter.toISOString(), '2024-01-02T00:00:00.000Z')
    assert.equal(expired.failure, 'TLS validation failed: certificate has expired')
    assert.equal(
        deriveTransitions(null, expired).find((draft) => draft.kind === 'down').detail,
        'TLS validation failed: certificate has expired',
    )
    assert.equal(normalized({ up: true }).tlsError, null)
    assert.equal(normalized({ up: true }).certNotAfter, null)
})

test('state transitions are derived once per change', () => {
    const kinds = (previous, value) => deriveTransitions(previous, normalized(value)).map((draft) => draft.kind)
    const stored = (overrides = {}) => ({
        up: true,
        sourceAt: new Date(NOW - DAY),
        tlsError: null,
        certNotAfter: null,
        ...overrides,
    })
    assert.deepEqual(kinds(null, { up: true }), [])
    assert.deepEqual(kinds(null, { up: false, httpStatus: 503 }), ['down'])
    assert.deepEqual(kinds(stored(), { up: true }), [])
    assert.deepEqual(kinds(stored(), { up: false }), ['down'])
    assert.deepEqual(kinds(stored({ up: false }), { up: false }), [])
    assert.deepEqual(kinds(stored({ up: false }), { up: true, latencyMs: 40 }), ['recovered'])
    assert.deepEqual(kinds(stored(), { tlsError: 'certificate has expired', up: false }), ['down', 'tls_error'])
    assert.deepEqual(kinds(stored({ tlsError: 'expired' }), { tlsError: 'expired' }), [])
    assert.deepEqual(kinds(stored({ tlsError: 'expired' }), {}), ['tls_ok'])
    const renewed = stored({ certNotAfter: new Date(NOW + 5 * DAY) })
    assert.deepEqual(kinds(renewed, { certNotAfter: new Date(NOW + 95 * DAY).toISOString() }), ['certificate_renewed'])
    assert.deepEqual(kinds(renewed, { certNotAfter: new Date(NOW + 5 * DAY + 3600_000).toISOString() }), [])
    assert.equal(deriveTransitions(stored({ up: false }), normalized({ up: true, latencyMs: 40 }))[0].detail, '40 ms')
})

test('the days left of a certificate are whole days and negative once it expired', () => {
    assert.equal(certificateDaysLeft(null, RECEIVED), null)
    assert.equal(certificateDaysLeft(new Date(NOW + 14 * DAY + 1000), RECEIVED), 14)
    assert.equal(certificateDaysLeft(new Date(NOW + 3600_000), RECEIVED), 0)
    assert.equal(certificateDaysLeft(new Date(NOW - 3600_000), RECEIVED), -1)
})

test('the TLS rule is breached by an expiring or invalid certificate and healthy after a renewal', () => {
    const expiring = observeTlsExpiry(facts({ certNotAfter: new Date(NOW + 10 * DAY) }), 14, NOW)
    assert.deepEqual([expiring.kind, expiring.value], ['breached', 10])
    assert.match(expiring.detail, /expires in 10 days \(2026-06-11\)/)
    assert.equal(observeTlsExpiry(facts({ certNotAfter: new Date(NOW + 14 * DAY) }), 14, NOW).kind, 'breached')
    assert.equal(observeTlsExpiry(facts({ certNotAfter: new Date(NOW + 14 * DAY + 1) }), 14, NOW).kind, 'healthy')
    assert.match(
        observeTlsExpiry(facts({ certNotAfter: new Date(NOW - 2 * DAY) }), 14, NOW).detail,
        /expired 2 days ago/,
    )
    assert.match(observeTlsExpiry(facts({ certNotAfter: new Date(NOW + 3600_000) }), 14, NOW).detail, /expires today/)
    const invalid = observeTlsExpiry(facts({ tlsError: 'unable to get local issuer certificate' }), 14, NOW)
    assert.deepEqual(
        [invalid.kind, invalid.detail],
        ['breached', 'Certificate of "api" is not valid: unable to get local issuer certificate.'],
    )
    assert.equal(observeTlsExpiry(facts(), 14, NOW).kind, 'unknown')
    assert.equal(
        observeTlsExpiry(facts({ certNotAfter: new Date(NOW + 90 * DAY), checkedAt: new Date(NOW - 2 * DAY) }), 14, NOW)
            .kind,
        'unknown',
    )
})

test('the down rule observes up, down and a stale check', () => {
    assert.equal(observeCheckDown(facts(), NOW).kind, 'healthy')
    const down = observeCheckDown(facts({ up: false, httpStatus: 502 }), NOW)
    assert.deepEqual([down.kind, down.detail], ['breached', '"api" is down (HTTP 502).'])
    assert.equal(observeCheckDown(facts({ up: false, checkedAt: new Date(NOW - DAY) }), NOW).kind, 'unknown')
})

test('rule targets carry the stable key, the label and the pending window of the rule', () => {
    const tls = { id: 'r1', kind: 'tls-expiry', threshold: 14, nodeId: null, checkName: null, noData: 'keep' }
    const down = { id: 'r2', kind: 'check-down', threshold: 5, nodeId: 'node-1', checkName: 'api', noData: 'resolve' }
    const other = { id: 'r3', kind: 'check-down', threshold: 5, nodeId: 'node-2', checkName: null, noData: 'keep' }
    const check = facts()
    assert.equal(uptimeRuleKey('r1', 'check-1'), 'uptime:r1:check-1')
    assert.equal(ruleIdOfKey('uptime:r1:check-1'), 'r1')
    assert.equal(ruleIdOfKey('prometheus:r1'), null)
    assert.equal(ruleIdOfKey('uptime:only'), null)
    assert.equal(ruleCovers(tls, check), true)
    assert.equal(ruleCovers(down, check), true)
    assert.equal(ruleCovers(other, check), false)
    assert.equal(ruleCovers({ ...down, checkName: 'db' }, check), false)
    const target = uptimeTarget(down, check)
    assert.deepEqual(
        [target.rule, target.nodeId, target.nodeName, target.ruleName],
        ['uptime:r2:check-1', 'node-1', 'edge-1', 'Uptime check · api'],
    )
    assert.deepEqual(target.params, { forDurationMs: 300_000, maxGapMs: 300_000, noData: 'resolve' })
    assert.equal(uptimeTarget(tls, check).params.forDurationMs, 0)
    assert.equal(uptimeTarget(tls, check).ruleName, 'TLS certificate · api')
    assert.equal(uptimeTargets([tls, down, other], [check, facts({ id: 'check-2', name: 'db' })]).length, 3)
})

const RULE_ID = '7b1f8a5e-3c4d-4e6f-8a9b-0c1d2e3f4a5b'
const OTHER_RULE_ID = '8c2a9b6f-4d5e-4f70-9bac-1d2e3f4a5b6c'
const CHECK_ID = '9d3bac70-5e6f-4081-8cbd-2e3f4a5b6c7d'
const NODE_ID = 'ae4cbd81-6f70-4192-9dce-3f4a5b6c7d8e'

test('a snooze of one template rule covers every target of that rule and nothing else', () => {
    const family = `${UPTIME_ALERT_RULE_PREFIX}${RULE_ID}`
    assert.equal(ruleTemplateFamily(`${family}:${CHECK_ID}`), family)
    assert.equal(alertRuleFamily(`${family}:${CHECK_ID}`), family)
    assert.equal(
        alertRuleFamily(`${AUDIT_ALERT_RULE_PREFIX}${RULE_ID}:${NODE_ID}`),
        `${AUDIT_ALERT_RULE_PREFIX}${RULE_ID}`,
    )
    assert.equal(alertMuteRuleSchema.safeParse(family).success, true)
    assert.equal(alertMuteRuleSchema.safeParse(`${AUDIT_ALERT_RULE_PREFIX}${RULE_ID}`).success, true)
    const until = NOW + DAY
    const mute = { scope: { kind: 'rule', rule: family }, mutedUntil: until }
    const target = (rule) => ({ nodeId: NODE_ID, rule })
    assert.equal(alertMuteApplies(mute, target(`${family}:${CHECK_ID}`), NOW), true)
    assert.equal(alertMuteApplies(mute, target(`${family}:${NODE_ID}`), NOW), true)
    assert.equal(alertMuteApplies(mute, target(`${UPTIME_ALERT_RULE_PREFIX}${OTHER_RULE_ID}:${CHECK_ID}`), NOW), false)
    assert.equal(alertMuteApplies(mute, target('cpu'), NOW), false)
    assert.equal(alertMuteApplies({ ...mute, mutedUntil: NOW }, target(`${family}:${CHECK_ID}`), NOW), false)
})

test('only well formed template rule keys name a family', () => {
    for (const bad of [
        'uptime:',
        'uptime:not-a-uuid',
        `uptime:${RULE_ID.toUpperCase()}`,
        `uptime:${RULE_ID}:${CHECK_ID}`,
        `other:${RULE_ID}`,
        `${UPTIME_ALERT_RULE_PREFIX}${RULE_ID} `,
    ])
        assert.equal(alertMuteRuleSchema.safeParse(bad).success, false, bad)
    assert.equal(ruleTemplateFamily('uptime:broken'), null)
    assert.equal(ruleTemplateFamily(`uptime:${RULE_ID}`), null)
    assert.equal(alertRuleFamily('uptime:broken'), 'uptime:broken')
    assert.equal(alertRuleFamily('cpu'), 'cpu')
    assert.equal(alertRuleFamily('restart:workload.docker.abc'), 'restarts')
})
