import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/insights/', import.meta.url)
const load = (name) => loadTsModule(new URL(name, dir), {})

const tolerant = load('tolerant.ts')
const sorting = load('sorting.ts')
const options = load('options.ts')
const format = load('insight-format.ts')
const optIn = load('opt-in.ts')
const sourceStatus = load('source-status.ts')

const NOW = Date.parse('2026-12-14T12:00:00.000Z')
const section = (overrides = {}) => ({
    name: 'listeners',
    freshness: 'current',
    partial: false,
    payload: {},
    ...overrides,
})

test('lenient drops a field that does not parse instead of failing the object', () => {
    const schema = z.object({ count: tolerant.lenient(z.number()), name: z.string() })
    assert.deepEqual(schema.parse({ count: 'many', name: 'a' }), { count: undefined, name: 'a' })
    assert.deepEqual(schema.parse({ count: 3, name: 'a' }), { count: 3, name: 'a' })
})

test('parseEntries keeps every valid entry and counts the malformed ones', () => {
    const schema = z.object({ id: z.string() })
    const result = tolerant.parseEntries(schema, [{ id: 'a' }, { id: 1 }, null, { id: 'b' }])
    assert.deepEqual(result.entries, [{ id: 'a' }, { id: 'b' }])
    assert.equal(result.skipped, 2)
    assert.deepEqual(tolerant.parseEntries(schema, undefined), { entries: [], skipped: 0 })
})

test('nextSort flips the direction of the same column and starts another column ascending', () => {
    const current = { key: 'port', direction: 'asc' }
    assert.deepEqual(sorting.nextSort(current, 'port'), { key: 'port', direction: 'desc' })
    assert.deepEqual(sorting.nextSort({ key: 'port', direction: 'desc' }, 'port'), { key: 'port', direction: 'asc' })
    assert.deepEqual(sorting.nextSort(current, 'owner'), { key: 'owner', direction: 'asc' })
    assert.equal(sorting.directionSign('asc'), 1)
    assert.equal(sorting.directionSign('desc'), -1)
})

test('compareText orders digits as numbers and ignores case', () => {
    assert.ok(sorting.compareText('port 9', 'port 10') < 0)
    assert.equal(sorting.compareText('SSHD', 'sshd'), 0)
})

test('parseOption falls back for a value the control does not offer', () => {
    assert.equal(options.parseOption(['all', 'tcp', 'udp'], 'udp', 'all'), 'udp')
    assert.equal(options.parseOption(['all', 'tcp', 'udp'], 'icmp', 'all'), 'all')
})

test('formatters keep a real zero and show the placeholder for a missing value', () => {
    assert.equal(format.formatLatency(0), '0 ms')
    assert.equal(format.formatLatency(12.4), '12 ms')
    assert.equal(format.formatLatency(undefined), '—')
    assert.equal(format.formatLatency(Number.NaN), '—')
    assert.equal(format.formatSince(undefined, NOW), '—')
    assert.equal(format.formatSince('not a date', NOW), '—')
    assert.equal(format.formatSince(new Date(NOW - 180_000).toISOString(), NOW), '3 min ago')
    assert.equal(format.formatDateTime(null), '—')
    assert.equal(format.timestampMs('2026-12-14T12:00:00.000Z'), NOW)
    assert.equal(format.timestampMs('x'), undefined)
})

test('durations are phrased in seconds, minutes, hours and days', () => {
    assert.equal(format.formatSeconds(0), '0 s')
    assert.equal(format.formatSeconds(45), '45 s')
    assert.equal(format.formatSeconds(300), '5 min')
    assert.equal(format.formatSeconds(3 * 3600), '3 h')
    assert.equal(format.formatSeconds(72 * 3600), '3 d')
    assert.equal(format.formatMillisecondsAsDuration(120_000), '2 min')
})

test('wholeDaysBetween rounds down and stays negative for the past', () => {
    const day = 86_400_000
    assert.equal(format.wholeDaysBetween(NOW, NOW + 14 * day + 1000), 14)
    assert.equal(format.wholeDaysBetween(NOW, NOW + day - 1), 0)
    assert.equal(format.wholeDaysBetween(NOW, NOW - day - 1), -2)
})

const FLAGS = ['networkInventory', 'vpnInventory', 'auditEvents', 'trafficSummary']
const capabilities = (flags, overrides = {}) => ({
    state: 'current',
    connected: true,
    effective: Object.fromEntries(FLAGS.map((flag) => [flag, flags[flag] === true])),
    reasons: Object.fromEntries(
        FLAGS.filter((flag) => flags[flag] !== true).map((flag) => [
            flag,
            flags[flag] === false ? 'capabilityMissing' : 'notSupported',
        ]),
    ),
    ...overrides,
})

test('a policy flag is on, off, unreported or legacy, and a missing flag is never read as off', () => {
    assert.equal(optIn.readPolicyFlag(capabilities({ networkInventory: true }), 'networkInventory'), 'on')
    assert.equal(optIn.readPolicyFlag(capabilities({ networkInventory: false }), 'networkInventory'), 'off')
    assert.equal(optIn.readPolicyFlag(capabilities({}), 'vpnInventory'), 'unreported')
    assert.equal(optIn.readPolicyFlag(undefined, 'auditEvents'), 'legacy')
    assert.equal(optIn.readPolicyFlag(capabilities({ trafficSummary: true }), 'trafficSummary'), 'on')
    assert.equal(optIn.readPolicyFlag(capabilities({ trafficSummary: false }), 'trafficSummary'), 'off')
})

test('a capability view that is not current says nothing about the policy, whatever it lists', () => {
    for (const state of ['stale', 'unknown']) {
        const view = capabilities({ networkInventory: false, auditEvents: true }, { state })
        assert.equal(optIn.readPolicyFlag(view, 'networkInventory'), 'unreported', state)
        assert.equal(optIn.readPolicyFlag(view, 'auditEvents'), 'unreported', state)
    }
    const legacy = capabilities({ networkInventory: false, auditEvents: true }, { state: 'legacy' })
    assert.equal(optIn.readPolicyFlag(legacy, 'networkInventory'), 'legacy')
    assert.equal(optIn.readPolicyFlag(legacy, 'auditEvents'), 'legacy')
    const readOnly = capabilities({ networkInventory: false }, { reasons: { networkInventory: 'readOnly' } })
    assert.equal(optIn.readPolicyFlag(readOnly, 'networkInventory'), 'unreported')
})

const gap = (overrides = {}) => ({
    section: undefined,
    capability: 'networkInventory',
    flag: 'unreported',
    subject: 'Listener inventory',
    deniedHint: 'Denied hint.',
    unsupportedHint: 'Unsupported hint.',
    ...overrides,
})

test('a section with data needs no explanation', () => {
    assert.equal(optIn.explainMissingSection(gap({ section: section() })), undefined)
    assert.equal(optIn.explainMissingSection(gap({ section: section({ freshness: 'stale' }) })), undefined)
})

test('a missing opt-in section names the config key when the policy is off or unreported', () => {
    const off = optIn.explainMissingSection(
        gap({ flag: 'off', section: section({ freshness: 'unknown', payload: undefined }) }),
    )
    assert.equal(off.state, 'off')
    assert.match(off.detail, /allow_network_inventory = true/)
    const unreported = optIn.explainMissingSection(gap({ flag: 'unreported' }))
    assert.equal(unreported.state, 'unreported')
    assert.match(unreported.detail, /allow_network_inventory/)
    const waiting = optIn.explainMissingSection(gap({ flag: 'on' }))
    assert.equal(waiting.state, 'waiting')
    assert.doesNotMatch(waiting.detail, /config\.toml/)
})

test('a host without a capability view is told to update its agent before it is told to edit a config file', () => {
    const legacy = optIn.explainMissingSection(gap({ flag: 'legacy' }))
    assert.equal(legacy.state, 'unreported')
    assert.match(legacy.detail, /An agent older than 0\.3\.0 never does/)
    assert.match(legacy.detail, /Update the agent to 0\.3\.0 or newer first/)
    assert.match(
        legacy.detail.slice(legacy.detail.indexOf('Then')),
        /allow_network_inventory = true in the config\.toml of the agent/,
    )
    const local = optIn.explainMissingSection(gap({ flag: 'legacy', localAgent: { platform: 'darwin' } }))
    assert.match(local.detail, /A desktop app older than 0\.3\.0 never does/)
    assert.match(local.detail, /Update the app to 0\.3\.0 or newer first/)
})

test('the local desktop machine is pointed at its own config file, which needs no restart', () => {
    const off = (platform) => optIn.explainMissingSection(gap({ flag: 'off', localAgent: { platform } })).detail
    assert.match(
        off('darwin'),
        /allow_network_inventory = true in ~\/Library\/Application Support\/NodeStats\/config\.toml/,
    )
    assert.match(off('win32'), /in %LOCALAPPDATA%\\NodeStats\\config\.toml/)
    assert.match(off('linux'), /in ~\/\.config\/NodeStats\/config\.toml/)
    assert.match(off(undefined), /config\.toml in the NodeStats folder of your user configuration directory/)
    assert.match(off('freebsd'), /NodeStats folder of your user configuration directory/)
    assert.match(off('darwin'), /nothing needs a restart/)
    assert.doesNotMatch(off('darwin'), /restart it/)
    const remote = optIn.explainMissingSection(gap({ flag: 'off' })).detail
    assert.match(remote, /in the config\.toml of the agent \(policy capability networkInventory\) and restart it\./)
    const unreported = optIn.explainMissingSection(gap({ flag: 'unreported', localAgent: { platform: 'darwin' } }))
    assert.match(unreported.detail, /Library\/Application Support\/NodeStats\/config\.toml/)
    assert.equal(optIn.localConfigPath('constructor'), optIn.localConfigPath(undefined))
})

test('a denied section while the policy is switched off is explained as switched off', () => {
    const withheld = optIn.explainMissingSection(
        gap({ flag: 'off', section: section({ freshness: 'denied', payload: undefined }) }),
    )
    assert.equal(withheld.state, 'off')
    assert.match(withheld.detail, /allow_network_inventory = true/)
})

test('denied and unsupported sections keep their own explanation unless the policy is off', () => {
    const denied = optIn.explainMissingSection(
        gap({ flag: 'on', section: section({ freshness: 'denied', payload: undefined }) }),
    )
    assert.deepEqual([denied.state, denied.detail], ['denied', 'Denied hint.'])
    const unreported = optIn.explainMissingSection(
        gap({ flag: 'unreported', section: section({ freshness: 'denied', payload: undefined }) }),
    )
    assert.equal(unreported.state, 'denied')
    const unsupported = optIn.explainMissingSection(
        gap({ flag: 'off', section: section({ freshness: 'unsupported', payload: undefined }) }),
    )
    assert.deepEqual([unsupported.state, unsupported.detail], ['unsupported', 'Unsupported hint.'])
})

test('every config key is named for its capability', () => {
    assert.deepEqual(optIn.OPT_IN_CONFIG_KEYS, {
        networkInventory: 'allow_network_inventory',
        vpnInventory: 'allow_vpn_inventory',
        auditEvents: 'allow_audit_events',
        trafficSummary: 'allow_traffic_summary',
    })
})

test('a source status note exists for every state except ok and the states stay apart', () => {
    assert.equal(sourceStatus.describeSourceStatus('ok', 'Login events'), undefined)
    const states = ['stale', 'unknown', 'denied', 'unsupported']
    const notes = states.map((state) => sourceStatus.describeSourceStatus(state, 'Login events'))
    assert.equal(new Set(notes.map(({ title }) => title)).size, 4)
    assert.deepEqual(
        notes.map(({ tone }) => tone),
        ['warn', 'info', 'danger', 'info'],
    )
    assert.match(notes[1].detail, /not the same as none/)
    assert.ok(notes.every(({ title }) => title.startsWith('Login events')))
})
