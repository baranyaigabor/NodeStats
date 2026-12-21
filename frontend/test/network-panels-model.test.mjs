import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/network/', import.meta.url)
const load = (name) => loadTsModule(new URL(name, dir), {})
const example = (name) =>
    JSON.parse(readFileSync(new URL(`../../docs/spec/sections/examples/${name}.json`, import.meta.url), 'utf8'))

const sections = load('network-sections.ts')
const listeners = load('listeners-model.ts')
const mesh = load('mesh-model.ts')
const audit = load('audit-model.ts')

const section = (name, payload, overrides = {}) => ({
    name,
    freshness: 'current',
    partial: false,
    payload,
    ...overrides,
})
const NOW = Date.parse('2026-12-14T12:00:00.000Z')

test('the listeners example reads as a partial report with its reason and every entry', () => {
    const reading = sections.readListeners(section('listeners', example('listeners')))
    assert.equal(reading.availability, 'ok')
    assert.equal(reading.partial, true)
    assert.deepEqual(reading.partialReasons, ['otherNamespace'])
    assert.equal(reading.total, 10)
    assert.equal(reading.skipped, 0)
    assert.equal(reading.listeners.length, example('listeners').listeners.length)
})

test('a section without data reads as undefined and not as an empty list', () => {
    assert.equal(sections.readListeners(undefined), undefined)
    assert.equal(sections.readListeners(section('listeners', undefined, { freshness: 'denied' })), undefined)
    assert.equal(sections.readMeshVpn(section('meshVpn', undefined, { freshness: 'unknown' })), undefined)
    assert.equal(sections.readAuthEvents(section('authEvents', undefined, { freshness: 'unsupported' })), undefined)
})

test('a malformed listener is counted and the others stay', () => {
    const payload = {
        availability: 'ok',
        listeners: [{ port: 22, protocol: 'tcp', family: 'ipv4', address: '0.0.0.0' }, { port: 'x' }],
    }
    const reading = sections.readListeners(section('listeners', payload))
    assert.equal(reading.listeners.length, 1)
    assert.equal(reading.skipped, 1)
})

test('an availability the agent reports other than ok keeps the state apart from an empty list', () => {
    const reading = sections.readListeners(section('listeners', { availability: 'denied', listeners: [] }))
    assert.equal(reading.availability, 'denied')
    assert.equal(reading.listeners.length, 0)
})

const entries = sections.readListeners(section('listeners', example('listeners'))).listeners
const rows = listeners.toListenerRows(entries)

test('exposure follows the bind address and keeps IPv4 and IPv6 apart', () => {
    assert.equal(listeners.classifyExposure('0.0.0.0', true), 'all-interfaces')
    assert.equal(listeners.classifyExposure('::', undefined), 'all-interfaces')
    assert.equal(listeners.classifyExposure('127.0.0.53', false), 'loopback')
    assert.equal(listeners.classifyExposure('::1', false), 'loopback')
    assert.equal(listeners.classifyExposure('::ffff:127.0.0.1', false), 'loopback')
    assert.equal(listeners.classifyExposure('10.0.0.4', false), 'interface')
    const keys = rows.filter(({ port }) => port === 22).map(({ key }) => key)
    assert.equal(new Set(keys).size, 2)
})

test('a reused pid with another start identity is another process', () => {
    assert.notEqual(listeners.ownerKey({ pid: 10, started: 'a' }), listeners.ownerKey({ pid: 10, started: 'b' }))
    assert.equal(
        listeners.ownerKey({ pid: 10, started: 'a' }),
        listeners.ownerKey({ pid: 10, started: 'a', name: 'x' }),
    )
    assert.equal(listeners.ownerKey({ name: 'sshd' }), 'name:sshd')
})

test('sorting is stable and reversible and never reshuffles equal values', () => {
    const asc = listeners.sortListeners(rows, { key: 'port', direction: 'asc' })
    const desc = listeners.sortListeners(rows, { key: 'port', direction: 'desc' })
    assert.deepEqual(
        asc.map(({ port }) => port),
        [...asc.map(({ port }) => port)].sort((a, b) => a - b),
    )
    assert.deepEqual(
        desc.map(({ port }) => port),
        [...asc.map(({ port }) => port)].reverse(),
    )
    const shuffled = [...rows].reverse()
    assert.deepEqual(
        listeners.sortListeners(shuffled, { key: 'exposure', direction: 'asc' }).map(({ key }) => key),
        listeners.sortListeners(rows, { key: 'exposure', direction: 'asc' }).map(({ key }) => key),
    )
    assert.equal(listeners.sortListeners(rows, { key: 'exposure', direction: 'asc' })[0].exposure, 'all-interfaces')
})

test('filters combine and the query matches port, address, protocol and owner', () => {
    const base = listeners.NO_LISTENER_FILTER
    assert.equal(listeners.filterListeners(rows, base).length, rows.length)
    const wildcard = listeners.filterListeners(rows, { ...base, wildcardOnly: true })
    assert.ok(wildcard.length > 0 && wildcard.every(({ exposure }) => exposure === 'all-interfaces'))
    const sshV6 = listeners.filterListeners(rows, { ...base, query: 'sshd', family: 'ipv6' })
    assert.ok(sshV6.length > 0 && sshV6.every(({ family }) => family === 'ipv6'))
    assert.equal(
        listeners.filterListeners(rows, { ...base, query: '22' }).every(({ port }) => String(port).startsWith('22')),
        true,
    )
    assert.equal(listeners.filterListeners(rows, { ...base, query: 'no-such-process' }).length, 0)
})

test('grouping puts a socket without a visible owner into its own last group instead of guessing', () => {
    const owned = rows.find(({ owners }) => owners.length > 0)
    const orphan = { ...owned, key: 'udp/ipv4/0.0.0.0/5353', port: 5353, owners: [] }
    const groups = listeners.groupByProcess([orphan, ...rows])
    const last = groups[groups.length - 1]
    assert.equal(last.unknownOwner, true)
    assert.equal(last.key, listeners.UNKNOWN_OWNER_KEY)
    assert.equal(last.label, listeners.UNKNOWN_OWNER_LABEL)
    assert.ok(groups.slice(0, -1).every(({ unknownOwner }) => !unknownOwner))
})

test('a socket shared by two processes appears in both groups', () => {
    const shared = {
        ...rows[0],
        owners: [
            { key: 'pid:1:a', pid: 1, started: 'a', name: 'alpha' },
            { key: 'pid:2:b', pid: 2, started: 'b', name: 'beta' },
        ],
    }
    const groups = listeners.groupByProcess([shared])
    assert.deepEqual(
        groups.map(({ label }) => label),
        ['alpha (1)', 'beta (2)'],
    )
})

test('the summary counts each dimension and the unowned sockets', () => {
    const summary = listeners.summarizeListeners(rows)
    assert.equal(summary.total, rows.length)
    assert.equal(summary.tcp + summary.udp, rows.length)
    assert.equal(summary.ipv4 + summary.ipv6, rows.length)
    assert.equal(summary.unknownOwner, rows.filter(({ owners }) => owners.length === 0).length)
})

test('coverage explains every reason and the list that is shorter than the total', () => {
    const reading = sections.readListeners(section('listeners', example('listeners')))
    const sentences = listeners.describeCoverage(reading)
    assert.equal(sentences.length, 1)
    assert.match(sentences[0], /another network namespace/)
    assert.equal(listeners.unlistedCount(reading), 10 - reading.listeners.length)
    assert.deepEqual(listeners.describeCoverage({ ...reading, partial: false }), [])
    assert.deepEqual(listeners.describeCoverage({ ...reading, partialReasons: [] }), [
        'The agent marked the list as partial.',
    ])
    assert.match(listeners.describeCoverage({ ...reading, partialReasons: ['newReason'] })[0], /newReason/)
})

test('a permission gap says the sockets of uninspectable processes are left out, with the count when the agent gives it', () => {
    const reading = sections.readListeners(section('listeners', example('listeners')))
    const [plain] = listeners.describeCoverage({ ...reading, partialReasons: ['permission'] })
    assert.match(plain, /left out of the list/)
    assert.match(plain, /not listed without an owner/)
    assert.doesNotMatch(plain, /no owner or are not listed/)
    const counted = sections.readListeners(
        section('listeners', { ...example('listeners'), partialReasons: ['permission'], uninspectableProcesses: 3 }),
    )
    assert.equal(counted.uninspectable, 3)
    assert.match(listeners.describeCoverage(counted)[0], /^3 processes could not be inspected/)
    assert.match(listeners.describeCoverage({ ...counted, uninspectable: 1 })[0], /^1 process could not be inspected/)
    assert.doesNotMatch(listeners.describeCoverage({ ...counted, uninspectable: 0 })[0], /could not be inspected\. /)
    const older = sections.readListeners(section('listeners', example('listeners')))
    assert.equal(older.uninspectable, undefined)
})

const meshReading = () => sections.readMeshVpn(section('meshVpn', example('meshVpn')))

test('the mesh example keeps an unsupported adapter apart from a running one', () => {
    const reading = meshReading()
    assert.deepEqual(
        reading.adapters.map(({ kind, status }) => [kind, status]),
        [
            ['wireguard', 'unsupported'],
            ['tailscale', 'ok'],
        ],
    )
    const tailscale = reading.adapters[1]
    assert.equal(tailscale.total, 53)
    assert.equal(mesh.unlistedPeers(tailscale), 53 - tailscale.peers.length)
    assert.equal(mesh.adapterName('wireguard'), 'WireGuard')
    assert.equal(mesh.adapterName('headscale'), 'headscale')
})

test('path, handshake and backend states are worded and a value of a newer agent stays as text', () => {
    assert.equal(mesh.pathView('direct').tone, 'ok')
    assert.equal(mesh.pathView('derp').label, 'Relayed (DERP)')
    assert.deepEqual([mesh.pathView('quic').label, mesh.pathView('quic').tone], ['quic', 'muted'])
    assert.equal(mesh.pathView(undefined).label, 'Not reported')
    assert.equal(mesh.handshakeView('never').tone, 'warn')
    assert.equal(mesh.backendStateView('needsLogin').label, 'Needs login')
    assert.equal(mesh.pathView('constructor').label, 'constructor')
})

test('a peer with no online state is unknown and neither online nor offline', () => {
    assert.equal(mesh.onlineView(undefined).label, 'Unknown')
    assert.equal(mesh.onlineView(true).label, 'Online')
    assert.equal(mesh.onlineView(false).label, 'Offline')
})

test('peers sort online first, then unknown, then offline, by name', () => {
    const peers = [
        { peerId: 'ffffffffffff', name: 'zeta', online: false },
        { peerId: 'eeeeeeeeeeee', online: undefined },
        { peerId: 'dddddddddddd', name: 'beta', online: true },
        { peerId: 'cccccccccccc', name: 'alpha', online: true },
    ]
    assert.deepEqual(
        mesh.sortPeers(peers).map((peer) => mesh.peerDisplayName(peer)),
        ['alpha', 'beta', 'eeeeeeee', 'zeta'],
    )
    assert.equal(mesh.shortPeerId('abcdef0123456789'), 'abcdef01')
    const summary = mesh.summarizePeers([
        ...peers,
        { peerId: 'g', online: true, path: 'direct' },
        { peerId: 'h', path: 'relay' },
    ])
    assert.deepEqual(
        [summary.total, summary.online, summary.offline, summary.unknown, summary.direct, summary.relayed],
        [6, 3, 1, 2, 1, 1],
    )
})

test('a malformed adapter or peer is counted and the others stay', () => {
    const payload = {
        adapters: [{ kind: 'tailscale', status: 'ok', peers: [{ peerId: 'a' }, { name: 'no id' }] }, { status: 'ok' }],
    }
    const reading = sections.readMeshVpn(section('meshVpn', payload))
    assert.equal(reading.adapters.length, 1)
    assert.equal(reading.skippedAdapters, 1)
    assert.equal(reading.adapters[0].peers.length, 1)
    assert.equal(reading.adapters[0].skippedPeers, 1)
})

const authReading = () => sections.readAuthEvents(section('authEvents', example('authEvents')))

test('the audit example reads with its journal coverage, counters and sessions', () => {
    const reading = authReading()
    assert.equal(reading.coverage, 'journal')
    assert.equal(reading.eventsStatus, 'ok')
    assert.equal(reading.events.length, example('authEvents').events.length)
    assert.equal(
        audit.remoteSessionCount(reading),
        example('authEvents').sessions.items.filter(({ remote }) => remote === true).length,
    )
    assert.equal(audit.coverageView(reading.coverage).label, 'systemd journal')
})

test('every coverage source is named and an unknown one keeps its own name', () => {
    assert.equal(audit.coverageView('authlog').label, 'auth.log')
    assert.equal(audit.coverageView('eventlog').label, 'Windows Event Log')
    assert.equal(audit.coverageView('unifiedlog').label, 'Unified log')
    assert.equal(audit.coverageView('none').label, 'No readable source')
    assert.equal(audit.coverageView(undefined).label, 'Source not reported')
    assert.equal(audit.coverageView('syslog-ng').label, 'syslog-ng')
})

test('known kinds are ordered first and an unknown kind follows by name', () => {
    assert.deepEqual(audit.orderKinds(['zzz', 'privilegeUse', 'aaa', 'loginFailure', 'loginSuccess']), [
        'loginSuccess',
        'loginFailure',
        'privilegeUse',
        'aaa',
        'zzz',
    ])
    assert.equal(audit.kindView('loginFailure').tone, 'danger')
    assert.equal(audit.kindView('novel').label, 'Other')
    assert.equal(audit.kindView('novel').tone, 'muted')
})

test('the kinds of the Windows and macOS sources have their own wording and a cleared log is a danger', () => {
    assert.equal(audit.kindView('logoff').label, 'Logoff')
    assert.equal(audit.kindView('logoff').tone, 'muted')
    assert.equal(audit.kindView('logCleared').label, 'Event log cleared')
    assert.equal(audit.kindView('logCleared').tone, 'danger')
    assert.deepEqual(audit.orderKinds(['logCleared', 'other', 'logoff', 'loginSuccess']), [
        'loginSuccess',
        'logoff',
        'logCleared',
        'other',
    ])
})

test('a service or kind the viewer does not know is shown as other and is summed with the other ones', () => {
    assert.equal(audit.serviceLabel('rdp'), 'rdp')
    assert.equal(audit.serviceLabel('console'), 'console')
    assert.equal(audit.serviceLabel('gdm'), 'other')
    assert.equal(audit.serviceLabel(null), 'any')
    assert.equal(audit.serviceLabel(undefined), 'any')
    assert.equal(audit.normalizeKind('loginFailure'), 'loginFailure')
    assert.equal(audit.normalizeKind('somethingNew'), 'other')
    const counters = [
        { bucketStart: '2026-05-01T10:00:00Z', kind: 'somethingNew', service: 'gdm', count: 2 },
        { bucketStart: '2026-05-01T10:05:00Z', kind: 'alsoNew', service: 'other', count: 3 },
        { bucketStart: '2026-05-01T10:05:00Z', kind: 'logCleared', service: 'system', count: 1 },
    ]
    assert.deepEqual(audit.totalsByKind(counters), [
        { kind: 'logCleared', total: 1, services: [{ service: 'system', count: 1 }] },
        { kind: 'other', total: 5, services: [{ service: 'other', count: 5 }] },
    ])
})

test('the history query asks for the window and the granularity of the range', () => {
    const [day, week, month] = audit.AUDIT_RANGES
    const query = new URLSearchParams(audit.auditQuery(week, NOW))
    assert.equal(query.get('granularity'), 'hour')
    assert.equal(Date.parse(query.get('to')) - Date.parse(query.get('from')), 7 * 24 * 3_600_000)
    assert.equal(new URLSearchParams(audit.auditQuery(day, NOW)).get('granularity'), 'hour')
    assert.equal(new URLSearchParams(audit.auditQuery(month, NOW)).get('granularity'), 'day')
    assert.equal(audit.DEFAULT_AUDIT_RANGE.id, '7d')
})

test('a timeline separates a real zero from a time before the source reported anything', () => {
    const [day] = audit.AUDIT_RANGES
    const window = audit.windowOf(day, NOW)
    const first = new Date(NOW - 5 * 3_600_000).toISOString()
    const counters = [
        { bucketStart: first, kind: 'loginSuccess', service: 'sshd', count: 3 },
        { bucketStart: first, kind: 'loginFailure', service: 'sshd', count: 2 },
    ]
    const timeline = audit.buildTimeline(counters, day, window)
    const firstBin = timeline.bins.find(({ total }) => total > 0)
    assert.equal(firstBin.total, 5)
    assert.equal(firstBin.covered, true)
    assert.equal(timeline.bins[0].covered, false)
    assert.equal(timeline.bins[0].total, 0)
    const afterwards = timeline.bins[timeline.bins.length - 1]
    assert.equal(afterwards.covered, true)
    assert.equal(afterwards.total, 0)
    assert.equal(timeline.maxTotal, 5)
    assert.deepEqual(timeline.kinds, ['loginSuccess', 'loginFailure'])
})

test('a timeline files a kind it does not know under other', () => {
    const [day] = audit.AUDIT_RANGES
    const window = audit.windowOf(day, NOW)
    const at = new Date(NOW - 2 * 3_600_000).toISOString()
    const timeline = audit.buildTimeline(
        [
            { bucketStart: at, kind: 'novel', service: 'rdp', count: 4 },
            { bucketStart: at, kind: 'logCleared', service: 'system', count: 1 },
        ],
        day,
        window,
    )
    assert.deepEqual(timeline.kinds, ['logCleared', 'other'])
    assert.equal(timeline.maxTotal, 5)
})

test('a timeline never grows beyond its bin bound', () => {
    const [, , month] = audit.AUDIT_RANGES
    const far = { from: '2000-01-01T00:00:00.000Z', to: new Date(NOW).toISOString() }
    assert.ok(audit.buildTimeline([], month, far).bins.length <= 800)
})

test('totals per kind sum the services and sort the busiest service first', () => {
    const totals = audit.totalsByKind([
        { bucketStart: 'x', kind: 'loginFailure', service: 'sshd', count: 4 },
        { bucketStart: 'y', kind: 'loginFailure', service: 'sshd', count: 1 },
        { bucketStart: 'y', kind: 'loginFailure', service: 'sudo', count: 7 },
        { bucketStart: 'y', kind: 'loginFailure', service: null, count: 1 },
        { bucketStart: 'y', kind: 'loginSuccess', service: 'sshd', count: 9 },
    ])
    assert.deepEqual(
        totals.map(({ kind, total }) => [kind, total]),
        [
            ['loginSuccess', 9],
            ['loginFailure', 13],
        ],
    )
    assert.deepEqual(totals[1].services, [
        { service: 'sudo', count: 7 },
        { service: 'sshd', count: 5 },
        { service: 'any', count: 1 },
    ])
})

test('top sources stay empty unless the agent shared users and addresses', () => {
    assert.deepEqual(audit.topSources(authReading()), { users: [], addresses: [] })
    const reading = {
        events: [
            {
                kind: 'loginFailure',
                users: [{ name: 'root', count: 4 }],
                addresses: [{ name: '203.0.113.5', count: 4 }],
            },
            {
                kind: 'invalidUser',
                users: [
                    { name: 'admin', count: 2 },
                    { name: 'root', count: 1 },
                ],
                addresses: [],
            },
            { kind: 'loginSuccess', users: [{ name: 'alice', count: 9 }], addresses: [] },
        ],
    }
    const top = audit.topSources(reading)
    assert.deepEqual(top.users, [
        { name: 'root', count: 5 },
        { name: 'admin', count: 2 },
    ])
    assert.deepEqual(top.addresses, [{ name: '203.0.113.5', count: 4 }])
})

test('counters are delivered by a current source and by an unknown one only when the agent names a reason', () => {
    assert.equal(audit.deliversCounters({ status: 'ok' }), true)
    assert.equal(audit.deliversCounters({ status: 'stale' }), true)
    assert.equal(audit.deliversCounters({ status: 'unknown', reason: 'stateNotWritable' }), true)
    assert.equal(audit.deliversCounters({ status: 'unknown', reason: null }), false)
    assert.equal(audit.deliversCounters({ status: 'unknown' }), false)
    assert.equal(audit.deliversCounters({ status: 'denied' }), false)
    assert.equal(audit.deliversCounters({ status: 'unsupported', reason: 'novel' }), false)
})

test('counters are unconfirmed when the status is not ok or the agent gives a reason', () => {
    assert.equal(audit.countersUnconfirmed({ status: 'ok' }), false)
    assert.equal(audit.countersUnconfirmed({ status: 'ok', reason: null }), false)
    assert.equal(audit.countersUnconfirmed({ status: 'ok', reason: '' }), false)
    assert.equal(audit.countersUnconfirmed({ status: 'ok', reason: 'novel' }), true)
    assert.equal(audit.countersUnconfirmed({ status: 'stale' }), true)
    assert.equal(audit.countersUnconfirmed({ status: 'unknown', reason: 'stateNotWritable' }), true)
    assert.equal(audit.countersUnconfirmed({ status: 'denied' }), true)
})

test('the history query asks for one service only when the viewer picks one', () => {
    const week = audit.AUDIT_RANGES[1]
    assert.equal(new URLSearchParams(audit.auditQuery(week, NOW)).has('service'), false)
    assert.equal(new URLSearchParams(audit.auditQuery(week, NOW, audit.EVERY_SERVICE)).has('service'), false)
    const rdp = new URLSearchParams(audit.auditQuery(week, NOW, 'rdp'))
    assert.equal(rdp.get('service'), 'rdp')
    assert.equal(rdp.get('granularity'), 'hour')
})

test('the service choices are every service followed by the services of the contract', () => {
    const values = audit.AUDIT_SERVICE_OPTIONS.map(({ value }) => value)
    assert.deepEqual(values, ['every', 'sshd', 'sudo', 'su', 'login', 'console', 'rdp', 'network', 'system', 'other'])
    assert.equal(audit.AUDIT_SERVICE_OPTIONS[0].label, 'Every service')
    assert.equal(audit.parseServiceFilter('rdp'), 'rdp')
    assert.equal(audit.parseServiceFilter('every'), 'every')
    assert.equal(audit.parseServiceFilter('novel'), 'every')
})

test('the live counters are filtered by service and an unknown service counts as other', () => {
    const counters = [
        { bucketStart: 'a', kind: 'loginFailure', service: 'rdp', count: 3 },
        { bucketStart: 'a', kind: 'loginFailure', service: 'sshd', count: 5 },
        { bucketStart: 'a', kind: 'loginFailure', service: 'novel', count: 2 },
        { bucketStart: 'a', kind: 'loginFailure', service: null, count: 1 },
        { bucketStart: 'a', kind: 'loginFailure', count: 4 },
    ]
    assert.equal(audit.filterByService(counters, 'every').length, 5)
    assert.deepEqual(
        audit.filterByService(counters, 'rdp').map(({ count }) => count),
        [3],
    )
    assert.deepEqual(
        audit.filterByService(counters, 'other').map(({ count }) => count),
        [2],
    )
    assert.deepEqual(audit.filterByService(counters, 'console'), [])
})
