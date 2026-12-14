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
const Uptime = panel('uptime/UptimePanel.tsx')
const Drift = panel('drift/DriftPanel.tsx')
const ServiceMap = panel('service-map/ServiceMapPanel.tsx')
const WorkloadDeep = panel('workload-deep/WorkloadDeepPanel.tsx')

const SAMPLE_TIME = Date.parse('2026-12-14T01:44:30.000Z')
const text = (html) =>
    html
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
const render = (Component, sections, overrides = {}) =>
    renderToStaticMarkup(
        createElement(Component, {
            nodeId: 'node-1',
            sections,
            nowMs: SAMPLE_TIME,
            refreshIntervalMs: 10_000,
            active: true,
            ...overrides,
        }),
    )
const rendered = (Component, sections, overrides) => text(render(Component, sections, overrides))
const missing = (name, freshness) => section(name, undefined, { freshness })
const policy = (flags) => section('capabilities', { policy: flags })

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

test('an empty check list says how to add one and an unreadable list is not shown as checks', () => {
    assert.match(rendered(Uptime, { uptimeChecks: section('uptimeChecks', { checks: [] }) }), /No checks configured/)
    assert.match(rendered(Uptime, { uptimeChecks: section('uptimeChecks', { checks: 5 }) }), /Checks 0/)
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
    assert.match(incomplete, /Docker is not readable/)
    assert.match(incomplete, /Kubernetes is not running/)
    assert.match(incomplete, /The report is incomplete/)
    assert.match(incomplete, /does not prove there is none/)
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
