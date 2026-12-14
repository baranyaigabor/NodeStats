import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/uptime/', import.meta.url)
const example = JSON.parse(
    readFileSync(new URL('../../docs/spec/sections/examples/uptimeChecks.json', import.meta.url), 'utf8'),
)

const NODE_ID = '11111111-1111-4111-8111-111111111111'
const RULE_ID = '22222222-2222-4222-8222-222222222222'
const NOW = Date.parse('2026-12-14T01:44:30.000Z')
const DAY = 86_400_000

const requests = []
const fakeMonitor = async (path, method, body) => {
    requests.push({ path, method, body })
    return {
        id: RULE_ID,
        kind: body.kind,
        daysBefore: body.daysBefore,
        downMinutes: null,
        nodeId: body.nodeId,
        checkName: body.checkName,
        noData: 'keep',
        enabled: true,
        createdAt: '2026-12-14T00:00:00.000Z',
        updatedAt: '2026-12-14T00:00:00.000Z',
    }
}
const replacements = {
    '../data': { monitor: fakeMonitor },
    '@/lib/api/api-helper': { parseApiResponse: (value, schema) => schema.parse(value) },
}
const load = (name) => loadTsModule(new URL(name, dir), replacements)
const sectionModule = load('uptime-section.ts')
const model = load('uptime-model.ts')
const geometry = load('sparkline-geometry.ts')
const client = load('uptime-client.ts')

const section = (payload, overrides = {}) => ({
    name: 'uptimeChecks',
    freshness: 'current',
    partial: false,
    payload,
    ...overrides,
})
const check = (overrides = {}) => ({
    name: 'site',
    kind: 'http',
    target: 'https://example.test/',
    state: 'up',
    lastProbeOk: true,
    consecutiveFailures: 0,
    intervalSeconds: 60,
    checkedAt: new Date(NOW - 30_000).toISOString(),
    ...overrides,
})
const rule = (overrides = {}) => ({
    id: RULE_ID,
    kind: 'tls-expiry',
    daysBefore: 14,
    downMinutes: null,
    nodeId: null,
    checkName: null,
    noData: 'keep',
    enabled: true,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
    ...overrides,
})

test('the docs example reads every check, including the expired and the self-signed certificate', () => {
    const reading = sectionModule.readUptimeChecks(section(example))
    assert.equal(reading.checks.length, example.checks.length)
    assert.equal(reading.skipped, 0)
    const expired = reading.checks.find(({ name }) => name === 'expired cert')
    assert.equal(expired.tls.daysRemaining, -1078)
    assert.equal(expired.state, 'down')
})

test('a section without data is undefined and a malformed check is counted instead of hiding the others', () => {
    assert.equal(sectionModule.readUptimeChecks(section(undefined, { freshness: 'denied' })), undefined)
    assert.equal(sectionModule.readUptimeChecks(undefined), undefined)
    const reading = sectionModule.readUptimeChecks(
        section({ checks: [check(), { name: 3 }], rejected: [{ name: 'bad', reason: 'unsafe' }, 5] }),
    )
    assert.equal(reading.checks.length, 1)
    assert.equal(reading.rejected.length, 1)
    assert.equal(reading.skipped, 2)
})

test('staleness follows three intervals within five minutes and one day', () => {
    assert.equal(model.staleAfterSeconds(10), 300)
    assert.equal(model.staleAfterSeconds(120), 360)
    assert.equal(model.staleAfterSeconds(1_000_000), 86_400)
    assert.equal(model.staleAfterSeconds(undefined), 300)
    assert.equal(model.isStaleResult(new Date(NOW - 299_000).toISOString(), 10, NOW), false)
    assert.equal(model.isStaleResult(new Date(NOW - 301_000).toISOString(), 10, NOW), true)
    assert.equal(model.isStaleResult(undefined, 10, NOW), false)
})

test('a stale check is never shown as up and keeps the state the agent judged', () => {
    const old = check({ checkedAt: new Date(NOW - 3600_000).toISOString() })
    const [row] = model.buildRows([old], undefined, NOW)
    assert.equal(row.health, 'stale')
    assert.equal(row.reportedState, 'up')
})

test('rows order down first, then stale, unknown and up, and merge the server record by name', () => {
    const stored = [
        {
            id: RULE_ID,
            name: 'a-site',
            target: 'https://a.test/',
            stateSince: '2026-12-10T00:00:00.000Z',
            checkedAt: '2026-12-14T01:44:00.000Z',
        },
    ]
    const rows = model.buildRows(
        [
            check({ name: 'z-up' }),
            check({ name: 'a-site' }),
            check({ name: 'b-down', state: 'down', lastProbeOk: false }),
            check({ name: 'c-unknown', state: 'unknown' }),
            check({ name: 'd-stale', checkedAt: new Date(NOW - 7200_000).toISOString() }),
        ],
        stored,
        NOW,
    )
    assert.deepEqual(
        rows.map(({ name }) => name),
        ['b-down', 'd-stale', 'c-unknown', 'a-site', 'z-up'],
    )
    const merged = rows.find(({ name }) => name === 'a-site')
    assert.equal(merged.serverId, RULE_ID)
    assert.equal(merged.since, '2026-12-10T00:00:00.000Z')
    const summary = model.summarizeRows(rows)
    assert.deepEqual([summary.total, summary.up, summary.down, summary.unknown, summary.stale], [5, 2, 1, 1, 1])
})

test('a real zero latency stays zero and a missing one stays missing', () => {
    const [zero, missing] = model.buildRows(
        [check({ name: 'a', latencyMs: 0 }), check({ name: 'b', latencyMs: undefined })],
        undefined,
        NOW,
    )
    assert.equal(zero.latencyMs, 0)
    assert.equal(missing.latencyMs, undefined)
})

test('certificate days count from the expiry and the current time, not from the stored number', () => {
    const view = model.judgeCertificate(
        { notAfter: new Date(NOW + 10 * DAY + 1000).toISOString(), daysRemaining: 99 },
        NOW,
    )
    assert.equal(view.daysLeft, 10)
    assert.equal(view.tone, 'warn')
    assert.equal(view.label, '10 d left')
})

test('certificate tones: urgent within a week, warning within the rule window, ok beyond, invalid is always a problem', () => {
    const at = (days) => ({ notAfter: new Date(NOW + days * DAY + 1000).toISOString() })
    assert.equal(model.judgeCertificate(at(30), NOW).tone, 'ok')
    assert.equal(model.judgeCertificate(at(14), NOW).tone, 'warn')
    assert.equal(model.judgeCertificate(at(7), NOW).tone, 'danger')
    assert.equal(model.judgeCertificate(at(0), NOW).label, 'Expires today')
    const expired = model.judgeCertificate({ notAfter: new Date(NOW - 3 * DAY).toISOString() }, NOW)
    assert.equal(expired.tone, 'danger')
    assert.match(expired.label, /^Expired \d+ d ago$/)
    const invalid = model.judgeCertificate({ ...at(60), error: 'rejected' }, NOW)
    assert.equal(invalid.tone, 'danger')
    assert.match(invalid.label, /^Invalid, /)
})

test('a certificate without an expiry is unknown or invalid and never a number of days', () => {
    assert.deepEqual(model.judgeCertificate({}, NOW), { error: undefined, tone: 'muted', label: 'Expiry unknown' })
    assert.equal(model.judgeCertificate({ error: 'bad' }, NOW).tone, 'danger')
    assert.equal(model.judgeCertificate(undefined, NOW), undefined)
    assert.equal(model.judgeCertificate({ daysRemaining: 5 }, NOW).daysLeft, 5)
})

test('the docs example is judged with its expired and its fresh certificate', () => {
    const reading = sectionModule.readUptimeChecks(section(example))
    const rows = model.buildRows(reading.checks, undefined, NOW)
    const expired = rows.find(({ name }) => name === 'expired cert')
    assert.equal(expired.certificate.tone, 'danger')
    assert.ok(expired.certificate.daysLeft < -1000)
    assert.equal(model.summarizeRows(rows).certificateWarnings > 0, true)
})

test('only an https check or a check with a certificate can have a certificate rule', () => {
    const [plain, secure] = model.buildRows(
        [check({ name: 'a', kind: 'tcp', target: '10.0.0.1:22' }), check({ name: 'b', target: 'HTTPS://x.test' })],
        undefined,
        NOW,
    )
    assert.equal(plain.hasCertificate, false)
    assert.equal(secure.hasCertificate, true)
})

test('a covering rule needs the 14 day window, to be enabled and to match node and check', () => {
    const find = (rules) => model.coveringCertificateRule(rules, NODE_ID, 'site')
    assert.equal(find([]), undefined)
    assert.ok(find([rule()]))
    assert.ok(find([rule({ daysBefore: 30 })]))
    assert.equal(find([rule({ daysBefore: 7 })]), undefined)
    assert.equal(find([rule({ enabled: false })]), undefined)
    assert.equal(find([rule({ kind: 'check-down' })]), undefined)
    assert.equal(find([rule({ nodeId: '33333333-3333-4333-8333-333333333333' })]), undefined)
    assert.ok(find([rule({ nodeId: NODE_ID, checkName: 'site' })]))
    assert.equal(find([rule({ checkName: 'other' })]), undefined)
})

test('the rule action never offers a rule while the rules are unknown', () => {
    assert.equal(model.ruleCoverage({ status: 'loading' }, NODE_ID, 'site').state, 'checking')
    const failed = model.ruleCoverage({ status: 'error', error: 'offline' }, NODE_ID, 'site')
    assert.deepEqual([failed.state, failed.message], ['unavailable', 'offline'])
    assert.equal(model.ruleCoverage({ status: 'ready', rules: [] }, NODE_ID, 'site').state, 'missing')
    assert.equal(model.ruleCoverage({ status: 'ready', rules: [rule()] }, NODE_ID, 'site').state, 'covered')
})

test('history points are oldest first and a failed probe keeps no latency', () => {
    const points = model.toHistoryPoints([
        { at: '2026-12-14T01:02:00.000Z', state: 'down', latencyMs: null },
        { at: '2026-12-14T01:00:00.000Z', state: 'up', latencyMs: 0 },
        { at: 'garbage', state: 'up', latencyMs: 5 },
    ])
    assert.deepEqual(
        points.map(({ state, latencyMs }) => [state, latencyMs]),
        [
            ['up', 0],
            ['down', undefined],
        ],
    )
    assert.ok(points[0].atMs < points[1].atMs)
})

test('availability counts only judged probes and is undefined without any', () => {
    const point = (state) => ({ atMs: 0, state })
    assert.equal(model.availabilityPercent([]), undefined)
    assert.equal(model.availabilityPercent([point('unknown')]), undefined)
    assert.equal(model.availabilityPercent([point('up'), point('down'), point('up'), point('unknown')]), (2 / 3) * 100)
})

const BOX = { width: 100, height: 40 }
const FROM = 0
const TO = 1000

test('the state strip colors each stretch by the earlier probe and draws nothing before the first one', () => {
    const points = [
        { atMs: 200, state: 'up', latencyMs: 10 },
        { atMs: 600, state: 'down' },
    ]
    const strip = geometry.buildStateStrip(points, FROM, TO, BOX)
    assert.deepEqual(strip, [
        { x: 20, width: 40, state: 'up' },
        { x: 60, width: 40, state: 'down' },
    ])
    assert.deepEqual(geometry.buildStateStrip([], FROM, TO, BOX), [])
})

test('the latency line breaks at a probe without latency and a single value is a dot', () => {
    const points = [
        { atMs: 100, state: 'up', latencyMs: 10 },
        { atMs: 300, state: 'up', latencyMs: 20 },
        { atMs: 500, state: 'down' },
        { atMs: 700, state: 'up', latencyMs: 0 },
    ]
    const path = geometry.buildLatencyPath(points, FROM, TO, BOX)
    assert.equal(path.split('M').length - 1, 2)
    assert.match(path, /L/)
    assert.equal(geometry.buildLatencyPath([{ atMs: 1, state: 'down' }], FROM, TO, BOX), '')
    assert.equal(geometry.peakLatency(points), 20)
    assert.equal(geometry.peakLatency([{ atMs: 1, state: 'down' }]), undefined)
    assert.equal(geometry.peakLatency([{ atMs: 1, state: 'up', latencyMs: 0 }]), 0)
})

test('the certificate rule input is the 14 day template of exactly one check on one node', () => {
    const input = client.certificateRuleInput(NODE_ID, 'site')
    assert.deepEqual(
        { kind: input.kind, daysBefore: input.daysBefore, nodeId: input.nodeId, checkName: input.checkName },
        { kind: 'tls-expiry', daysBefore: 14, nodeId: NODE_ID, checkName: 'site' },
    )
    assert.throws(() => client.certificateRuleInput('not-a-uuid', 'site'))
    assert.throws(() => client.certificateRuleInput(NODE_ID, ''))
})

test('creating the rule posts the template once and returns the stored rule', async () => {
    requests.length = 0
    const created = await client.createCertificateRule(NODE_ID, 'site')
    assert.equal(requests.length, 1)
    assert.deepEqual([requests[0].path, requests[0].method], ['/uptime/rules', 'POST'])
    assert.equal(requests[0].body.daysBefore, 14)
    assert.equal(created.id, RULE_ID)
})

test('every event kind has wording', () => {
    assert.deepEqual(Object.keys(model.EVENT_VIEWS).sort(), [
        'certificate_renewed',
        'down',
        'recovered',
        'tls_error',
        'tls_ok',
    ])
})
