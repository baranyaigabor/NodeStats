import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsModule } from './ts-graph.mjs'
import {
    imageFreshnessPayload,
    section,
    workloadDeepPayload,
    workloadInventoryPayload,
} from './workload-deep-fixtures.mjs'

const base = new URL('../src/components/monitor/', import.meta.url)
const stylesheets = Object.fromEntries(
    ['./insights.css', './network.css', './uptime.css', './drift.css', './service-map.css', './workload-deep.css'].map(
        (name) => [name, {}],
    ),
)
const panel = (path) => loadTsModule(new URL(path, base), stylesheets).default
const example = (name) =>
    JSON.parse(readFileSync(new URL(`../../docs/spec/sections/examples/${name}.json`, import.meta.url), 'utf8'))

const Listeners = panel('network/ListenersPanel.tsx')
const MeshVpn = panel('network/MeshVpnPanel.tsx')
const AuditEvents = panel('network/AuditEventsPanel.tsx')
const AuditRuleForm = panel('network/AuditRuleForm.tsx')
const Uptime = panel('uptime/UptimePanel.tsx')
const Drift = panel('drift/DriftPanel.tsx')
const ServiceMap = panel('service-map/ServiceMapPanel.tsx')
const WorkloadDeep = panel('workload-deep/WorkloadDeepPanel.tsx')
const ServiceMapDrawer = panel('service-map/ServiceMapDrawer.tsx')
const graphLayout = loadTsModule(new URL('service-map/graph-layout.ts', base), stylesheets)
const mapModel = loadTsModule(new URL('service-map/map-model.ts', base), stylesheets)

const SAMPLE_TIME = Date.parse('2026-12-14T01:44:30.000Z')
const text = (html) =>
    html
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
const render = (Component, { capabilities, ...sections }, overrides = {}) =>
    renderToStaticMarkup(
        createElement(Component, {
            nodeId: 'node-1',
            sections,
            capabilities,
            nowMs: SAMPLE_TIME,
            refreshIntervalMs: 10_000,
            active: true,
            ...overrides,
        }),
    )
const rendered = (Component, sections, overrides) => text(render(Component, sections, overrides))
const missing = (name, freshness) => section(name, undefined, { freshness })
const OPT_IN_FLAGS = ['networkInventory', 'vpnInventory', 'auditEvents', 'trafficSummary']
const policy = (flags) => ({
    state: 'current',
    connected: true,
    effective: Object.fromEntries(OPT_IN_FLAGS.map((flag) => [flag, flags[flag] === true])),
    reasons: Object.fromEntries(
        OPT_IN_FLAGS.map((flag) => [flag, flags[flag] === false ? 'capabilityMissing' : 'notSupported']).filter(
            ([flag]) => flags[flag] !== true,
        ),
    ),
})

test('listening ports show the partial example with owners, exposure, the reason and the unlisted rest', () => {
    const output = rendered(Listeners, {
        listeners: section('listeners', example('listeners')),
        capabilities: policy({}),
    })
    assert.match(output, /sshd \(1242\)/)
    assert.match(output, /All interfaces/)
    assert.match(output, /Loopback only/)
    assert.match(output, /Partial list/)
    assert.match(output, /another network namespace/)
    assert.match(output, /6 more listeners are not in this list/)
})

test('a stale listener report is still shown and a denied socket table is never an empty table', () => {
    assert.match(
        rendered(Listeners, {
            listeners: section('listeners', example('listeners'), { freshness: 'stale' }),
            capabilities: policy({}),
        }),
        /sshd \(1242\)/,
    )
    const denied = rendered(Listeners, {
        listeners: section('listeners', { availability: 'denied', listeners: [] }),
        capabilities: policy({ networkInventory: true }),
    })
    assert.match(denied, /The socket table is not readable/)
    assert.doesNotMatch(denied, /No listening/)
})

test('the opt-in listener inventory explains itself when it is off, waiting, denied or unsupported', () => {
    const flagged = (flag, listeners) =>
        rendered(Listeners, { listeners, capabilities: policy({ networkInventory: flag }) })
    assert.match(flagged(false, missing('listeners', 'unknown')), /allow_network_inventory = true/)
    assert.match(flagged(true, missing('listeners', 'unknown')), /enabled, nothing reported yet/)
    assert.match(flagged(true, missing('listeners', 'denied')), /not readable/)
    assert.match(flagged(true, missing('listeners', 'unsupported')), /not available here/)
})

test('the mesh example shows the unsupported adapter apart from the running one and the relay path', () => {
    const output = rendered(MeshVpn, { meshVpn: section('meshVpn', example('meshVpn')), capabilities: policy({}) })
    assert.match(output, /WireGuard/)
    assert.match(output, /not available on this platform/)
    assert.match(output, /Tailscale Running/)
    assert.match(output, /Relayed \(DERP\)/)
    assert.match(output, /Never/)
    assert.match(output, /51 more peers are not in this list/)
})

test('the mesh panel explains an inventory that is off or denied', () => {
    assert.match(
        rendered(MeshVpn, { meshVpn: missing('meshVpn', 'unknown'), capabilities: policy({ vpnInventory: false }) }),
        /allow_vpn_inventory = true/,
    )
    assert.match(rendered(MeshVpn, { meshVpn: missing('meshVpn', 'denied'), capabilities: policy({}) }), /not readable/)
})

test('the audit example shows its coverage source, the sessions and that nothing is shared about people', () => {
    const output = rendered(AuditEvents, {
        authEvents: section('authEvents', example('authEvents')),
        capabilities: policy({}),
    })
    assert.match(output, /Source: systemd journal/)
    assert.match(output, /Sessions 8/)
    assert.match(output, /Remote sessions 2/)
    assert.match(output, /User names and addresses are not shared/)
})

test('a Windows report names the event log, spells out a cleared log and files an unknown service as other', () => {
    const output = rendered(AuditEvents, {
        authEvents: section('authEvents', {
            eventsStatus: 'ok',
            coverage: 'eventlog',
            sourceStatus: { eventlog: 'ok' },
            includeSources: false,
            events: [
                { kind: 'loginSuccess', service: 'rdp', bucketStart: '2026-12-14T01:30:00Z', count: 4 },
                { kind: 'logoff', service: 'console', bucketStart: '2026-12-14T01:30:00Z', count: 2 },
                { kind: 'logCleared', service: 'system', bucketStart: '2026-12-14T01:35:00Z', count: 1 },
                { kind: 'loginFailure', service: 'brandNew', bucketStart: '2026-12-14T01:35:00Z', count: 3 },
            ],
            sessions: { status: 'ok', source: 'wts', total: 0, items: [] },
        }),
        capabilities: policy({}),
    })
    assert.match(output, /Source: Windows Event Log/)
    assert.match(output, /eventlog: ok/)
    assert.match(output, /Event log cleared 1 system 1/)
    assert.match(output, /Logoff 2 console 2/)
    assert.match(output, /Login failed 3 other 3/)
    assert.match(output, /\(wts\)/)
})

test('the documented Windows, macOS and denied Windows reports name their source and what is wrong', () => {
    const render = (name) =>
        rendered(AuditEvents, { authEvents: section('authEvents', example(name)), capabilities: policy({}) })
    const windows = render('authEventsWindows')
    assert.match(windows, /Source: Windows Event Log/)
    assert.match(windows, /eventlog: ok/)
    assert.match(windows, /Logoff \d+ .*console \d+/)
    assert.match(windows, /Login succeeded 914 console 754 · sshd 158 · network 2/)
    assert.match(
        windows,
        /Active sessions Session User Type From Service State Since 1 not shared console Local Console active/,
    )
    const macos = render('authEventsMacos')
    assert.match(macos, /Source: Unified log/)
    assert.match(macos, /unifiedlog: ok/)
    assert.match(macos, /Privilege use \d+ sudo \d+/)
    const denied = render('authEventsWindowsDenied')
    assert.match(denied, /Source: No readable source/)
    assert.match(denied, /eventlog: denied/)
    assert.match(denied, /Login events is not readable/)
})

test('an agent that cannot save its position says why and its counts are not trusted', () => {
    const output = rendered(AuditEvents, {
        authEvents: section('authEvents', {
            ...example('authEvents'),
            eventsStatus: 'unknown',
            eventsReason: 'stateNotWritable',
        }),
        capabilities: policy({}),
    })
    assert.match(output, /The agent cannot save its reading position/)
    assert.match(output, /not trusted/)
    assert.match(output, /Counted in .* \(unconfirmed\)/)
    assert.match(output, /Unconfirmed counts/)
    const unconfirmedTable = render(AuditEvents, {
        authEvents: section('authEvents', {
            ...example('authEvents'),
            eventsStatus: 'unknown',
            eventsReason: 'stateNotWritable',
        }),
        capabilities: policy({}),
    })
    assert.match(unconfirmedTable, /aria-label="Events by kind, unconfirmed counts"/)
    const strange = rendered(AuditEvents, {
        authEvents: section('authEvents', { ...example('authEvents'), eventsStatus: 'unknown', eventsReason: 'novel' }),
        capabilities: policy({}),
    })
    assert.match(strange, /Reason: novel/)
})

test('a confirmed report shows no unconfirmed mark and a denied one shows no zero count', () => {
    const confirmed = rendered(AuditEvents, {
        authEvents: section('authEvents', example('authEvents')),
        capabilities: policy({}),
    })
    assert.doesNotMatch(confirmed, /nconfirmed/)
    const denied = rendered(AuditEvents, {
        authEvents: section('authEvents', {
            eventsStatus: 'denied',
            coverage: 'none',
            sourceStatus: { journal: 'denied' },
            events: [],
        }),
        capabilities: policy({}),
    })
    assert.match(denied, /Counted in the report —/)
    assert.doesNotMatch(denied, /Unconfirmed counts/)
    const stale = rendered(AuditEvents, {
        authEvents: section('authEvents', { ...example('authEvents'), eventsStatus: 'stale' }),
        capabilities: policy({}),
    })
    assert.match(stale, /Unconfirmed counts/)
})

test('the audit panel offers a service filter with every service of the contract', () => {
    const html = render(AuditEvents, {
        authEvents: section('authEvents', example('authEvents')),
        capabilities: policy({}),
    })
    const output = text(html)
    assert.match(output, /Service Every service sshd sudo su login console rdp network system other/)
    assert.match(html, /<select class="insight-select"[^>]*>\s*<option value="every" selected="">Every service/)
})

test('the audit panel offers the failed login rules and says it is reading them', () => {
    const output = rendered(AuditEvents, {
        authEvents: section('authEvents', example('authEvents')),
        capabilities: policy({}),
    })
    assert.match(output, /Failed login alert rules/)
    assert.match(output, /Each node is its own incident/)
    assert.match(output, /Loading the rules/)
    assert.doesNotMatch(output, /Requires a connected server/)
})

test('on the local machine the rules block is disabled and explained while the agent report stays', () => {
    const html = render(
        AuditEvents,
        {
            authEvents: section('authEvents', example('authEvents')),
            capabilities: policy({}),
        },
        { local: true },
    )
    const output = text(html)
    assert.match(output, /Failed login alert rules/)
    assert.match(output, /Requires a connected server and a paired agent\./)
    assert.match(html, /<button[^>]*disabled=""[^>]*aria-describedby="[^"]+"[^>]*>\s*Add failed login rule/)
    assert.doesNotMatch(output, /Loading the rules/)
    assert.doesNotMatch(output, /could not be read/)
    assert.match(output, /Source: systemd journal/)
    assert.match(output, /Sessions 8/)
    assert.match(output, /Login succeeded 24 sshd 24/)
    assert.match(output, /The server keeps no history of this machine/)
    assert.doesNotMatch(output, /Loading the stored history/)
    assert.doesNotMatch(output, /24 hours 7 days 30 days/)
    assert.match(output, /Service Every service sshd/)
})

test('on the local machine a zero count is a real zero and not a history that never arrives', () => {
    const output = rendered(
        AuditEvents,
        {
            authEvents: section('authEvents', { ...example('authEvents'), events: [] }),
            capabilities: policy({}),
        },
        { local: true },
    )
    assert.match(output, /No authentication events in this window/)
    assert.doesNotMatch(output, /Loading the stored history/)
})

test('the rule form starts from its draft, names every kind and service and labels its fields', () => {
    const draft = {
        threshold: '5',
        windowMinutes: '15',
        kinds: ['loginFailure', 'invalidUser'],
        services: ['rdp'],
        scope: 'all',
        noData: 'resolve',
        enabled: false,
    }
    const html = renderToStaticMarkup(
        createElement(AuditRuleForm, {
            initial: draft,
            nodeId: 'node-1',
            title: 'Edit failed login rule',
            submitLabel: 'Save rule',
            onSave: async () => undefined,
            onCancel: () => undefined,
        }),
    )
    const output = text(html)
    assert.match(html, /aria-label="Edit failed login rule"/)
    assert.match(html, /value="5"/)
    assert.match(html, /value="15"/)
    assert.match(output, /Failed events \(threshold\)/)
    assert.match(output, /Window in minutes/)
    assert.match(output, /Login failed Invalid user/)
    assert.match(output, /sshd sudo su login console rdp network system other/)
    assert.match(output, /Treat as healthy/)
    assert.match(output, /Every node/)
    assert.match(output, /Save rule Cancel/)
    assert.equal((html.match(/type="checkbox"/g) ?? []).length, 2 + 9 + 1)
    assert.equal((html.match(/checked=""/g) ?? []).length, 3)
})

test('a denied journal is explained and an unsupported platform or a disabled policy has its own sentence', () => {
    const denied = rendered(AuditEvents, {
        authEvents: section('authEvents', {
            eventsStatus: 'denied',
            coverage: 'none',
            sourceStatus: { journal: 'denied', authlog: 'unknown' },
            events: [],
        }),
        capabilities: policy({}),
    })
    assert.match(denied, /Source: No readable source/)
    assert.match(denied, /journal: denied/)
    assert.match(denied, /Login events is not readable/)
    assert.match(
        rendered(AuditEvents, { authEvents: missing('authEvents', 'unsupported'), capabilities: policy({}) }),
        /no event source it can use/,
    )
    assert.match(
        rendered(AuditEvents, {
            authEvents: missing('authEvents', 'unknown'),
            capabilities: policy({ auditEvents: false }),
        }),
        /allow_audit_events = true/,
    )
})

const uptimeSections = (overrides = {}) => ({
    uptimeChecks: section('uptimeChecks', example('uptimeChecks'), overrides),
})

test('the uptime example is judged at the time of the sample: an expired certificate, a failing one and a healthy tcp check', () => {
    const output = rendered(Uptime, uptimeSections())
    assert.match(output, /Up 1 Down 2 Unknown 0 Stale 0/)
    assert.match(output, /Invalid, Expired 1078 d ago/)
    assert.match(output, /Invalid, 29 d left/)
    assert.match(output, /sshd.*Up.*0 ms/)
})

test('a real zero latency is shown as 0 ms and a missing one as a dash', () => {
    const output = rendered(Uptime, uptimeSections())
    assert.match(output, /0 ms/)
    assert.match(output, /expired cert.*Down.*—/)
})

test('every result is stale when no new result arrived for hours and a stale check is never up', () => {
    const output = rendered(Uptime, uptimeSections(), { nowMs: SAMPLE_TIME + 3 * 3_600_000 })
    assert.match(output, /Stale 3/)
    assert.match(output, /Up 0/)
    assert.doesNotMatch(output, />Up</)
})

test('a certificate rule action is offered only for a check with a certificate and starts as checking', () => {
    const output = rendered(Uptime, uptimeSections())
    assert.match(output, /Checking alert rules/)
    assert.equal((output.match(/Checking alert rules/g) ?? []).length, 2)
})

test('on the local machine the checks of the agent stay and the rule actions are disabled and explained', () => {
    const html = render(Uptime, uptimeSections(), { local: true })
    const output = text(html)
    assert.match(output, /Up 1 Down 2 Unknown 0 Stale 0/)
    assert.match(output, /Alert rules need a server/)
    assert.match(output, /Requires a connected server and a paired agent\./)
    assert.doesNotMatch(output, /Checking alert rules|Alert rules unavailable/)
    assert.equal((output.match(/Create 14 day certificate rule/g) ?? []).length, 2)
    assert.equal((html.match(/<button[^>]*disabled=""[^>]*aria-describedby="[^"]+"/g) ?? []).length, 2)
})

test('a server node keeps its rule actions and has no server note', () => {
    const output = rendered(Uptime, uptimeSections())
    assert.doesNotMatch(output, /Alert rules need a server|Requires a connected server/)
})

test('an empty check list says how to add one and an unreadable list is not shown as checks', () => {
    assert.match(rendered(Uptime, { uptimeChecks: section('uptimeChecks', { checks: [] }) }), /No checks configured/)
    assert.match(rendered(Uptime, { uptimeChecks: section('uptimeChecks', { checks: 5 }) }), /Checks 0/)
})

test('an empty check list on a server node keeps the config.toml hint and has no settings link', () => {
    const html = render(Uptime, { uptimeChecks: section('uptimeChecks', { version: 1, checks: [], rejected: [] }) })
    assert.match(text(html), /No checks configured/)
    assert.match(text(html), /uptime table of config\.toml/)
    assert.doesNotMatch(html, /#agent-settings-uptime/)
})

test('an empty check list on the local machine links to the uptime editor of the agent settings', () => {
    const html = render(
        Uptime,
        { uptimeChecks: section('uptimeChecks', { version: 1, checks: [], rejected: [] }) },
        { local: true },
    )
    assert.match(text(html), /No checks configured/)
    assert.match(html, /<a href="\/desktop#agent-settings-uptime">Add a check in the agent settings<\/a>/)
    assert.doesNotMatch(text(html), /config\.toml/)
})

test('the drift log shows the partial inventory as unknown fields and never as removals', () => {
    const output = rendered(Drift, {
        inventory: section('inventory', example('inventory')),
        workloadInventory: missing('workloadInventory', 'unknown'),
        capabilities: policy({}),
    })
    assert.match(output, /latest host inventory is partial/)
    assert.match(output, /cpu\.model/)
    assert.match(output, /unknown, not removed/)
})

const MAP_ENGINE_OK = [{ engine: 'docker', status: 'ok' }]
const mapSections = (payload, overrides) => ({
    serviceMap: section('serviceMap', payload, overrides),
    capabilities: policy({}),
})
const GRAPH = {
    engines: MAP_ENGINE_OK,
    nodes: [
        { id: 'docker/local/_/network/app', kind: 'network', name: 'app' },
        { id: 'docker/local/_/container/web', kind: 'container', name: 'web' },
    ],
    edges: [{ from: 'docker/local/_/network/app', to: 'docker/local/_/container/web', type: 'configured' }],
}

test('a current service map draws its nodes as selectable elements and says that no traffic was measured', () => {
    const html = render(ServiceMap, mapSections(GRAPH))
    const output = text(html)
    assert.match(output, /Current/)
    assert.match(output, /Nodes 2 Configured edges 1 Observed edges 0/)
    assert.match(output, /Configured connections only/)
    assert.match(html, /role="group" aria-label="Service map graph\. Arrow keys move between nodes/)
    assert.equal((html.match(/role="button"/g) ?? []).length >= 2, true)
    assert.equal((html.match(/tabindex="0"/g) ?? []).length, 1)
    assert.match(html, /aria-label="Zoom in"/)
    assert.match(html, /aria-label="Fit the whole graph"/)
})

const manyNodes = (count) =>
    Array.from({ length: count }, (_, index) => ({
        id: `docker/local/_/container/worker-${String(index).padStart(3, '0')}`,
        kind: 'container',
        name: `worker-${String(index).padStart(3, '0')}`,
        engine: 'docker',
    }))

test('a map of many nodes offers a finder and a small one does not', () => {
    const large = render(ServiceMap, mapSections({ engines: MAP_ENGINE_OK, nodes: manyNodes(40), edges: [] }))
    assert.match(large, /role="search"/)
    assert.match(large, /Find a node/)
    assert.match(large, /Find one of 40 nodes/)
    assert.doesNotMatch(render(ServiceMap, mapSections(GRAPH)), /Find a node/)
    assert.doesNotMatch(
        render(ServiceMap, mapSections({ engines: MAP_ENGINE_OK, nodes: manyNodes(11), edges: [] })),
        /Find a node/,
    )
    assert.match(
        render(ServiceMap, mapSections({ engines: MAP_ENGINE_OK, nodes: manyNodes(12), edges: [] })),
        /Find one of 12 nodes/,
    )
})

test('on the local machine the service map is the report of the agent and no stored map is awaited', () => {
    const output = rendered(ServiceMap, mapSections(GRAPH), { local: true })
    assert.match(output, /The server keeps no map of this machine/)
    assert.match(output, /Nodes 2 Configured edges 1 Observed edges 0/)
    const absent = { serviceMap: missing('serviceMap', 'unknown'), capabilities: policy({}) }
    assert.doesNotMatch(rendered(ServiceMap, absent, { local: true }), /Loading the service map/)
    assert.match(rendered(ServiceMap, absent), /Loading the service map/)
    assert.doesNotMatch(rendered(ServiceMap, mapSections(GRAPH)), /The server keeps no map of this machine/)
})

test('a stale map is the last known topology and a denied engine is a missing source, not an empty map', () => {
    const stale = rendered(ServiceMap, mapSections(GRAPH, { freshness: 'stale' }))
    assert.match(stale, /Last known topology: stale/)
    const denied = rendered(
        ServiceMap,
        mapSections({ engines: [{ engine: 'kubernetes', status: 'denied' }], nodes: [], edges: [] }),
    )
    assert.match(denied, /Some engines contribute no nodes/)
    assert.match(denied, /missing source and not an empty map/)
    assert.doesNotMatch(denied, /real empty map/)
    assert.match(denied, /No nodes from the sources that could be read/)
})

test('a map that was read completely and has no nodes is a real empty map', () => {
    assert.match(
        rendered(ServiceMap, mapSections({ engines: MAP_ENGINE_OK, nodes: [], edges: [] })),
        /This is a real empty map/,
    )
})

test('a malformed node marks the map partial and keeps the others', () => {
    const output = rendered(ServiceMap, mapSections({ ...GRAPH, nodes: [...GRAPH.nodes, { id: 7 }] }))
    assert.match(output, /Partial/)
    assert.match(output, /Nodes 2/)
})

const TRAFFIC_NODES = [
    { id: 'docker/local/_/container/web', kind: 'container', name: 'web' },
    { id: 'docker/local/_/container/db', kind: 'container', name: 'db' },
]
const OBSERVED = {
    from: 'docker/local/_/container/web',
    to: 'docker/local/_/container/db',
    type: 'observed',
    protocol: 'tcp',
    port: 5432,
    connections: 7,
}
const summaryOf = (overrides = {}) => ({
    method: 'procNetTcp',
    attribution: 'supported',
    workloads: 4,
    unobserved: 0,
    connections: 36,
    attributed: 20,
    inbound: 16,
    internal: 0,
    unattributed: 0,
    ambiguous: 0,
    truncated: false,
    ...overrides,
})
const trafficMap = (payload, overrides, flags = {}) => ({
    serviceMap: section(
        'serviceMap',
        { engines: MAP_ENGINE_OK, nodes: TRAFFIC_NODES, edges: [OBSERVED], ...payload },
        overrides,
    ),
    capabilities: policy({ trafficSummary: true, ...flags }),
})

test('a granted connection sample says that it is a sample and counts how every connection ended up', () => {
    const output = rendered(ServiceMap, trafficMap({ trafficAccess: 'available', traffic: summaryOf() }))
    assert.match(output, /Observed edges are a sample/)
    assert.match(output, /never requests, errors or bytes/)
    assert.match(output, /Source: procNetTcp/)
    assert.match(output, /Attribution: supported/)
    assert.match(output, /Connections read 36 Attributed 20 Inbound 16 Internal 0 Unattributed 0 Ambiguous 0/)
    assert.doesNotMatch(output, /Lower bound/)
})

test('connections that cannot be told to a workload and a cut read are flagged and the counts are a lower bound', () => {
    const output = rendered(
        ServiceMap,
        trafficMap({
            trafficAccess: 'available',
            traffic: summaryOf({ unattributed: 3, ambiguous: 2, truncated: true }),
        }),
    )
    assert.match(output, /5 connections could not be told to a workload and draw no edge/)
    assert.match(output, /counts are a lower bound/)
    assert.match(output, /Lower bound/)
})

test('a platform that cannot attribute connections says so instead of drawing guesses or an empty map', () => {
    const output = rendered(
        ServiceMap,
        trafficMap({
            edges: [],
            trafficAccess: 'available',
            traffic: summaryOf({
                method: 'netstat',
                attribution: 'unsupported',
                attributed: 0,
                unattributed: 36,
                inbound: 0,
            }),
        }),
    )
    assert.match(output, /Connections cannot be attributed to workloads here/)
    assert.match(output, /36 established connections of the machine were counted as unattributed \(netstat\)/)
    assert.match(output, /Attribution: unsupported/)
})

test('an empty connection window is a measurement and an unreadable source is not', () => {
    const empty = rendered(
        ServiceMap,
        trafficMap({
            edges: [],
            trafficAccess: 'available',
            traffic: summaryOf({ connections: 0, attributed: 0, inbound: 0 }),
        }),
    )
    assert.match(empty, /No established connection at the time of the read/)
    assert.doesNotMatch(empty, /Connections are not readable|Connections could not be read/)
    for (const [access, title] of [
        ['denied', /Connections are not readable/],
        ['unavailable', /Connections are unavailable/],
        ['unknown', /Connections could not be read/],
    ]) {
        const output = rendered(ServiceMap, trafficMap({ edges: [], trafficAccess: access }))
        assert.match(output, title, access)
        assert.match(output, /not an empty window/, access)
        assert.doesNotMatch(output, /No established connection at the time/, access)
    }
})

test('a stale connection sample is not shown as the present one', () => {
    const output = rendered(
        ServiceMap,
        trafficMap({ trafficAccess: 'available', traffic: summaryOf() }, { freshness: 'stale' }),
    )
    assert.match(output, /last report of the agent, which is stale/)
})

test('a map without the grant explains the opt-in with its key and one that the platform cannot serve says so', () => {
    const off = rendered(ServiceMap, trafficMap({ trafficAccess: 'unsupported' }, undefined, { trafficSummary: false }))
    assert.match(off, /Observed edges are switched off/)
    assert.match(off, /allow_traffic_summary = true/)
    const platform = rendered(ServiceMap, trafficMap({ trafficAccess: 'unsupported' }))
    assert.match(platform, /No connection source on this platform/)
    assert.doesNotMatch(platform, /allow_traffic_summary/)
})

test('the drawer shows the connections an observed edge was seen with and never invents bytes', () => {
    const draw = (edge) =>
        rendered(
            ServiceMapDrawer,
            {},
            {
                layout: graphLayout.layoutGraph(TRAFFIC_NODES, [edge]),
                nodeId: OBSERVED.from,
                overlay: mapModel.EMPTY_OVERLAY,
            },
        )
    const counted = draw(OBSERVED)
    assert.match(counted, /observed.*tcp\/5432.*7 connections sampled/)
    assert.doesNotMatch(counted, /bytes| B\b/)
    assert.match(draw({ ...OBSERVED, connections: undefined }), /no counts reported/)
})

const deepSections = (overrides = {}) => ({
    workloadDeep: section('workloadDeep', workloadDeepPayload),
    imageFreshness: section('imageFreshness', imageFreshnessPayload),
    workloadInventory: section('workloadInventory', workloadInventoryPayload),
    ...overrides,
})
const pod = { id: 'kubernetes.api', kind: 'kubernetes', name: 'api-7d9', running: true }
const redis = { id: 'docker.redis', kind: 'docker', name: 'redis', running: true }

test('the deep panel puts the out of memory exit beside the crash loop waiting reason', () => {
    const output = rendered(WorkloadDeep, deepSections(), { workload: pod })
    assert.match(output, /Out of memory CrashLoopBackOff out of memory · exit 137 · OOMKilled/)
    assert.match(output, /Out of memory 1 Crash loop 0/)
})

test('a plain crash loop is not called out of memory', () => {
    const worker = { id: 'kubernetes.worker', kind: 'kubernetes', name: 'worker-5b4', running: true }
    const output = rendered(WorkloadDeep, deepSections(), { workload: worker })
    assert.match(output, /Crash loop CrashLoopBackOff exit 1 · Error/)
    assert.doesNotMatch(output, /out of memory/)
})

test('volume claims show a percentage only where usage was measured', () => {
    const output = rendered(WorkloadDeep, deepSections(), { workload: pod })
    assert.match(output, /data-api.*90 % used.*9 GiB of 10 GiB/)
    assert.match(output, /data-cold.*Not mounted/)
    assert.match(output, /data-new.*Usage not available/)
    assert.equal((output.match(/ % used/g) ?? []).length, 1)
    const html = render(WorkloadDeep, deepSections(), { workload: pod })
    assert.equal((html.match(/role="meter"/g) ?? []).length, 1)
})

test('recreated container generations are labeled and the registry freshness is tied to the image', () => {
    const output = rendered(WorkloadDeep, deepSections(), { workload: redis })
    assert.match(output, /Generation 1 of 2/)
    assert.match(output, /Generation 2 of 2/)
    assert.match(output, /Up to date docker\.io\/library\/redis:7/)
})

test('the registry check is described as off, and an unreachable registry is unknown and never current', () => {
    const off = rendered(
        WorkloadDeep,
        deepSections({ imageFreshness: section('imageFreshness', { enabled: false, images: [] }) }),
        { workload: redis },
    )
    assert.match(off, /Registry check is off/)
    assert.match(off, /registry_check\.enabled/)
    const payload = {
        ...imageFreshnessPayload,
        images: [{ reference: 'docker.io/library/redis:7', state: 'unknown', reason: 'registryUnreachable' }],
    }
    const unreachable = rendered(WorkloadDeep, deepSections({ imageFreshness: section('imageFreshness', payload) }), {
        workload: redis,
    })
    assert.match(unreachable, /Unknown/)
    assert.match(unreachable, /could not be reached/)
    assert.doesNotMatch(unreachable, /Up to date/)
    assert.match(
        rendered(WorkloadDeep, deepSections({ imageFreshness: missing('imageFreshness', 'unknown') }), {
            workload: redis,
        }),
        /Registry freshness is not reported/,
    )
})

test('without a selected workload the panel asks for one, and a denied or incomplete report says so', () => {
    assert.match(rendered(WorkloadDeep, deepSections()), /Select a workload/)
    const denied = rendered(WorkloadDeep, deepSections({ workloadDeep: missing('workloadDeep', 'denied') }), {
        workload: pod,
    })
    assert.match(denied, /not readable/)
    const incomplete = rendered(
        WorkloadDeep,
        deepSections({
            workloadDeep: section('workloadDeep', {
                engines: { docker: 'denied', kubernetes: 'unavailable' },
                complete: false,
                containers: [],
                claims: [],
            }),
        }),
        { workload: pod },
    )
    assert.doesNotMatch(incomplete, /Docker is not readable/)
    assert.match(incomplete, /Kubernetes is not running/)
    assert.match(incomplete, /The report is incomplete/)
    assert.match(incomplete, /does not prove there is none/)
    const dockerWorkload = rendered(
        WorkloadDeep,
        deepSections({
            workloadDeep: section('workloadDeep', {
                engines: { docker: 'denied', kubernetes: 'unavailable' },
                complete: true,
                containers: [],
                claims: [],
            }),
        }),
        { workload: redis },
    )
    assert.match(dockerWorkload, /Docker is not readable/)
    assert.doesNotMatch(dockerWorkload, /Kubernetes is not running/)
})

test('a partial section with a malformed record counts it instead of hiding the others', () => {
    const payload = { ...workloadDeepPayload, containers: [...workloadDeepPayload.containers, { name: 'no id' }] }
    const output = rendered(
        WorkloadDeep,
        deepSections({ workloadDeep: section('workloadDeep', payload, { partial: true }) }),
        { workload: redis },
    )
    assert.match(output, /1 records could not be read/)
    assert.match(output, /Generation 1 of 2/)
})
