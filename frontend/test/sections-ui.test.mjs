import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/sections/', import.meta.url)
const SECOND = 1000
const NOW = Date.parse('2026-12-14T12:00:00.000Z')
const ago = (ms) => new Date(NOW - ms).toISOString()

const transport = {
    list: async () => [],
    read: async (_nodeId, name) => ({ name, freshness: 'unknown', partial: false }),
}
const replacements = {
    './sections.css': {},
    './section-http': { httpSectionTransport: transport },
    '@/components/monitor/useWorkspaceVisibility': { useWorkspaceVisibility: () => true },
    '@/lib/use-session': { useSession: () => ({ data: null }) },
    '../../palette/palette-context': { usePaletteProvider() {} },
}
const load = (name) => loadTsModule(new URL(name, dir), replacements)

const model = load('section-status-model.ts')
const registry = load('registry.ts')
const access = load('panel-access.ts')
const view = load('section-view.ts')
const lazyModule = load('panel-lazy.ts')
const badge = load('SectionStatusBadge.tsx').default
const freshnessView = load('SectionFreshness.tsx').default
const frameModule = load('SectionPanelFrame.tsx')
const hosts = load('SectionPanels.tsx')
const tabs = load('SectionViewTabs.tsx').default
const boundaryModule = load('PanelErrorBoundary.tsx')

const section = (overrides = {}) => ({ name: 'memoryBreakdown', freshness: 'current', partial: false, ...overrides })
const render = (element) => renderToStaticMarkup(element)
const panel = (overrides = {}) => ({
    id: 'memory-breakdown',
    title: 'Memory breakdown',
    group: 'memory',
    placement: 'node',
    sectionNames: ['memoryBreakdown'],
    component: async () => ({ default: () => null }),
    ...overrides,
})
const status = (state, options) => model.describeState(state, options)

test('every state has its own label, tone and sentence and the placeholder is never a zero', () => {
    const views = ['current', 'stale', 'unknown', 'denied', 'unsupported'].map((state) => status(state))
    assert.deepEqual(
        views.map(({ label }) => label),
        ['Current', 'Stale', 'Never reported', 'Permission missing', 'Not available'],
    )
    assert.deepEqual(
        views.map(({ tone }) => tone),
        ['ok', 'warn', 'muted', 'danger', 'muted'],
    )
    assert.equal(new Set(views.map(({ detail }) => detail)).size, 5)
    assert.equal(status('unsupported').detail, 'This data is not available on this platform.')
    assert.equal(status('unknown').detail, 'This host has not reported this data yet.')
})

test('a stale or current state names the age of its value', () => {
    assert.equal(status('current', { ageMs: 12 * SECOND }).detail, 'Updated 12 s ago.')
    assert.match(status('stale', { ageMs: 4 * 60 * SECOND }).detail, /Last updated 4 min ago/)
    assert.equal(status('stale').detail, 'Showing the last known value.')
})

test('a denied state points at the capability or the policy', () => {
    assert.match(status('denied').detail, /Check the agent policy of this host/)
    assert.match(status('denied', { capability: 'logRead' }).detail, /Allow log reading in the agent policy/)
    assert.match(status('denied', { capability: 'dockerControl' }).detail, /Allow Docker control/)
    assert.equal(status('denied', { detail: 'Custom.' }).detail, 'Custom.')
})

test('ages are phrased in seconds, minutes, hours and days', () => {
    const cases = [
        [0, 'just now'],
        [4 * SECOND, 'just now'],
        [5 * SECOND, '5 s ago'],
        [59 * SECOND, '59 s ago'],
        [60 * SECOND, '1 min ago'],
        [59 * 60 * SECOND, '59 min ago'],
        [3_600 * SECOND, '1 h ago'],
        [23 * 3_600 * SECOND, '23 h ago'],
        [48 * 3_600 * SECOND, '2 d ago'],
        [-5 * SECOND, 'just now'],
    ]
    for (const [ms, text] of cases) assert.equal(model.formatAge(ms), text, String(ms))
})

test('a real zero is shown as zero and only a missing value gets the placeholder', () => {
    assert.equal(model.formatSectionValue(0), '0')
    assert.equal(model.formatSectionValue(-0), '0')
    assert.equal(model.formatSectionValue(0, 'B'), '0 B')
    assert.equal(model.formatSectionValue(12.345, '%'), '12.35 %')
    for (const missing of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.equal(model.formatSectionValue(missing, 'B'), model.MISSING_VALUE)
    }
    assert.notEqual(model.formatSectionValue(0), model.MISSING_VALUE)
})

const summarize = (sections, overrides = {}) =>
    model.summarizePanel({ sections, resource: 'ready', nowMs: NOW, ...overrides })

test('a panel that is still reading shows the skeleton and a failed read shows the message', () => {
    assert.equal(summarize([], { resource: 'loading' }).body, 'loading')
    const failed = summarize([], { resource: 'error', error: 'Could not reach the server' })
    assert.equal(failed.body, 'error')
    assert.equal(failed.error, 'Could not reach the server')
    assert.equal(failed.status, undefined)
})

test('a panel with data shows it as current, or as stale when any section is stale, with the oldest age', () => {
    const fresh = summarize([section({ collectedAt: ago(3 * SECOND), payload: {} })])
    assert.equal(fresh.body, 'content')
    assert.equal(fresh.status.state, 'current')
    assert.equal(fresh.ageMs, 3 * SECOND)
    const mixed = summarize([
        section({ name: 'a', collectedAt: ago(3 * SECOND), payload: {} }),
        section({ name: 'b', freshness: 'stale', collectedAt: ago(90 * SECOND), payload: {} }),
    ])
    assert.equal(mixed.status.state, 'stale')
    assert.equal(mixed.ageMs, 90 * SECOND)
})

test('data counts only with a payload, and a payload of zero counts as data', () => {
    const zero = summarize([section({ payload: { used: 0 } })])
    assert.equal(zero.body, 'content')
    assert.equal(zero.status.state, 'current')
    const bare = summarize([section()])
    assert.equal(bare.body, 'empty')
    assert.equal(bare.status.state, 'unknown')
})

test('a panel without data explains why: permission first, then never reported, then not available', () => {
    const states = (...list) =>
        summarize(list.map((state, index) => section({ name: `s${index}`, freshness: state }))).status.state
    assert.equal(states('unsupported'), 'unsupported')
    assert.equal(states('unsupported', 'unknown'), 'unknown')
    assert.equal(states('unsupported', 'unknown', 'denied'), 'denied')
    assert.equal(states('unknown'), 'unknown')
    assert.match(summarize([section({ freshness: 'denied' })], { capability: 'logRead' }).status.detail, /log reading/)
    assert.equal(summarize([section({ freshness: 'unknown' })]).body, 'empty')
})

test('sections that are missing while others have data are listed as issues with their state', () => {
    const summary = summarize([
        section({ name: 'a', payload: {}, collectedAt: ago(SECOND) }),
        section({ name: 'b', freshness: 'denied' }),
        section({ name: 'c', freshness: 'unsupported' }),
    ])
    assert.equal(summary.body, 'content')
    assert.deepEqual(
        summary.issues.map(({ name, status: { state } }) => [name, state]),
        [
            ['b', 'denied'],
            ['c', 'unsupported'],
        ],
    )
})

test('a partial section is flagged on the panel and a section that missed its schedule turns stale', () => {
    const partial = summarize([section({ partial: true, payload: {}, collectedAt: ago(SECOND) })])
    assert.equal(partial.status.partial, true)
    const late = summarize([section({ payload: {}, collectedAt: ago(40 * SECOND), intervalMs: 10 * SECOND })])
    assert.equal(late.status.state, 'stale')
})

test('a refresh that failed is reported next to the data the panel keeps showing', () => {
    const summary = summarize([section({ payload: {}, collectedAt: ago(SECOND) })], {
        observation: { fetchedAt: NOW, validUntil: NOW + 30 * SECOND, failure: 'Could not reach the server' },
    })
    assert.equal(summary.body, 'content')
    assert.equal(summary.refreshFailure, 'Could not reach the server')
})

test('describeSection gives the state and the age of one section', () => {
    const fresh = model.describeSection(section({ payload: {}, collectedAt: ago(8 * SECOND) }), NOW)
    assert.equal(fresh.status.state, 'current')
    assert.equal(fresh.ageMs, 8 * SECOND)
    const denied = model.describeSection(
        section({ freshness: 'denied', collectedAt: ago(8 * SECOND) }),
        NOW,
        undefined,
        'logRead',
    )
    assert.equal(denied.ageMs, undefined)
    assert.match(denied.status.detail, /log reading/)
})

test('the status badge spells out each state and adds a partial badge', () => {
    const states = ['current', 'stale', 'unknown', 'denied', 'unsupported']
    const labels = ['Current', 'Stale', 'Never reported', 'Permission missing', 'Not available']
    states.forEach((state, index) => {
        const html = render(createElement(badge, { status: status(state) }))
        assert.match(html, new RegExp(`data-state="${state}"`))
        assert.match(html, new RegExp(labels[index]))
        assert.match(html, /class="sr-only"/)
        assert.doesNotMatch(html, /Partial/)
    })
    const partial = render(createElement(badge, { status: status('current', { partial: true }) }))
    assert.match(partial, /data-state="partial"/)
    assert.match(partial, /Partial/)
})

test('freshness shows the age only for a section that has a value', () => {
    const show = (state, ageMs) => render(createElement(freshnessView, { status: status(state), ageMs }))
    assert.match(show('current', 12 * SECOND), /Updated 12 s ago/)
    assert.match(show('stale', 4 * 60 * SECOND), /Last updated 4 min ago/)
    for (const state of ['unknown', 'denied', 'unsupported']) assert.doesNotMatch(show(state, 5 * SECOND), /ago/)
    assert.doesNotMatch(show('current', undefined), /ago|just now/)
})

const frame = (summary, children = 'BODY') =>
    render(createElement(frameModule.default, { title: 'Memory breakdown', summary }, children))

test('the frame shows the body only for a panel with data and the reason for every other state', () => {
    const content = frame(summarize([section({ payload: {}, collectedAt: ago(SECOND) })]))
    assert.match(content, /BODY/)
    assert.match(content, /data-body="content"/)
    assert.match(content, /<h2>Memory breakdown<\/h2>/)

    const loading = frame(summarize([], { resource: 'loading' }))
    assert.doesNotMatch(loading, /BODY/)
    assert.match(loading, /Loading Memory breakdown…/)

    const failed = frame(summarize([], { resource: 'error', error: 'Could not reach the server' }))
    assert.match(failed, /role="alert"/)
    assert.match(failed, /Could not reach the server Retrying…/)

    const expectations = [
        ['unknown', /Never reported/, /has not reported this data yet/],
        ['denied', /Permission missing/, /agent policy/],
        ['unsupported', /Not available/, /not available on this platform/],
    ]
    for (const [state, label, detail] of expectations) {
        const html = frame(summarize([section({ freshness: state })]))
        assert.doesNotMatch(html, /BODY/, state)
        assert.match(html, label)
        assert.match(html, detail)
        assert.match(html, /data-body="empty"/)
    }
})

test('the frame names the sections that are missing next to the data it shows', () => {
    const html = frame(
        summarize([
            section({ name: 'a', payload: {}, collectedAt: ago(SECOND) }),
            section({ name: 'gpuPower', freshness: 'denied' }),
        ]),
    )
    assert.match(html, /gpuPower: Permission missing/)
})

test('panels sort by group, then order, then id, whatever the registration order is', () => {
    const definitions = [
        panel({ id: 'zeta', group: 'storage' }),
        panel({ id: 'beta', group: 'memory', order: 20 }),
        panel({ id: 'alpha', group: 'memory', order: 20 }),
        panel({ id: 'first', group: 'memory', order: 1 }),
        panel({ id: 'cpu-one', group: 'cpu' }),
        panel({ id: 'default-order', group: 'memory' }),
    ]
    const expected = ['cpu-one', 'first', 'alpha', 'beta', 'default-order', 'zeta']
    for (const list of [definitions, [...definitions].reverse()]) {
        assert.deepEqual(
            registry
                .createPanelRegistry(list)
                .all()
                .map(({ id }) => id),
            expected,
        )
    }
})

test('the registry filters by placement and finds a panel by id', () => {
    const created = registry.createPanelRegistry([
        panel({ id: 'a', placement: 'node' }),
        panel({ id: 'b', placement: 'workload' }),
        panel({ id: 'c', placement: 'view' }),
        panel({ id: 'd', placement: 'node', order: 1 }),
    ])
    assert.deepEqual(
        created.forPlacement('node').map(({ id }) => id),
        ['d', 'a'],
    )
    assert.deepEqual(
        created.forPlacement('workload').map(({ id }) => id),
        ['b'],
    )
    assert.equal(created.find('c').placement, 'view')
    assert.equal(created.find('missing'), undefined)
    assert.deepEqual(registry.createPanelRegistry([]).all(), [])
})

test('an invalid or duplicate declaration fails loudly', () => {
    const rejects = (definitions, pattern) =>
        assert.throws(
            () => registry.createPanelRegistry(definitions),
            (error) => {
                assert.equal(error.name, 'PanelRegistrationError')
                assert.match(error.message, pattern)
                return true
            },
        )
    rejects([panel(), panel()], /registered twice/)
    rejects([panel({ id: 'Not Kebab' })], /kebab case/)
    rejects([panel({ id: '' })], /kebab case/)
    rejects([panel({ title: '  ' })], /title is empty/)
    rejects([panel({ placement: 'sidebar' })], /unknown placement/)
    rejects([panel({ group: 'gaming' })], /unknown navigation group/)
    rejects([panel({ sectionNames: [] })], /between 1 and 8/)
    rejects([panel({ sectionNames: Array.from({ length: 9 }, (_, index) => `s${index}`) })], /between 1 and 8/)
    rejects([panel({ sectionNames: ['Bad-Name'] })], /invalid section name/)
    rejects([panel({ sectionNames: ['a', 'a'] })], /duplicate section name/)
    rejects([panel({ order: Number.NaN })], /finite number/)
})

test('the registry collects declarations from module namespaces and ignores other exports', () => {
    const memory = panel({ id: 'memory-breakdown' })
    const queue = panel({ id: 'io-queue', group: 'storage' })
    const collected = registry.collectPanels({
        memory: { memoryPanel: memory, helper: () => 1, TITLE: 'x' },
        io: { queue, other: { id: 5 } },
    })
    assert.deepEqual(
        collected.map(({ id }) => id),
        ['memory-breakdown', 'io-queue'],
    )
    assert.equal(registry.isPanelDefinition(null), false)
    assert.equal(registry.isPanelDefinition({ id: 'x' }), false)
})

test('the application registry is valid and a build without panels adds nothing', () => {
    assert.ok(Array.isArray(registry.panelRegistry.all()))
    registry.createPanelRegistry(registry.panelRegistry.all())
})

const capabilityStatus = (overrides = {}) => ({
    state: 'current',
    connected: true,
    effective: { logRead: false, processKill: true },
    reasons: {},
    ...overrides,
})

test('capability gating hides what the host never offers, explains what it denies and trusts unknown hosts', () => {
    const needs = { requiresCapability: 'logRead' }
    assert.deepEqual(access.panelAccess({}, capabilityStatus()), { kind: 'allowed' })
    assert.deepEqual(access.panelAccess(needs, undefined), { kind: 'allowed' })
    assert.deepEqual(access.panelAccess(needs, capabilityStatus({ state: 'legacy' })), { kind: 'allowed' })
    assert.deepEqual(access.panelAccess(needs, capabilityStatus({ state: 'unknown' })), { kind: 'allowed' })
    assert.deepEqual(access.panelAccess({ requiresCapability: 'processKill' }, capabilityStatus()), { kind: 'allowed' })
    assert.deepEqual(access.panelAccess(needs, capabilityStatus({ reasons: { logRead: 'capabilityMissing' } })), {
        kind: 'hidden',
    })
    assert.deepEqual(access.panelAccess(needs, capabilityStatus({ reasons: { logRead: 'readOnly' } })), {
        kind: 'denied',
        reason: 'The host is in read-only mode.',
    })
    const unknownReason = access.panelAccess(needs, capabilityStatus({ state: 'stale' }))
    assert.equal(unknownReason.kind, 'denied')
    assert.match(unknownReason.reason, /has not reported what it allows/)
})

test('view keys round trip, reject anything unregistered and fall back to the overview', () => {
    const created = registry.createPanelRegistry([
        panel({ id: 'memory-map', placement: 'view' }),
        panel({ id: 'node-card', placement: 'node' }),
    ])
    assert.equal(view.sectionViewKey('memory-map'), 'section:memory-map')
    assert.equal(view.sectionViewPanelId('section:memory-map'), 'memory-map')
    assert.equal(view.sectionViewPanelId('section:Bad Id'), undefined)
    assert.equal(view.sectionViewPanelId('storage'), undefined)
    assert.equal(view.sectionViewPanelId(null), undefined)
    assert.equal(view.resolveHostView('storage', created), 'storage')
    assert.equal(view.resolveHostView('events', created), 'events')
    assert.equal(view.resolveHostView('section:memory-map', created), 'section:memory-map')
    assert.equal(view.resolveHostView('section:node-card', created), 'overview')
    assert.equal(view.resolveHostView('section:missing', created), 'overview')
    assert.equal(view.resolveHostView('nonsense', created), 'overview')
    assert.equal(view.resolveHostView(null, created), 'overview')
})

const scope = (overrides = {}) => ({
    nodeId: 'node-1',
    local: false,
    capabilities: undefined,
    active: true,
    refreshIntervalMs: 2000,
    ...overrides,
})
const host = (props) => render(createElement(hosts.SectionPanels, props))

test('an empty registry renders nothing, reads nothing and reserves no space', () => {
    const empty = registry.createPanelRegistry([])
    assert.equal(host({ placement: 'node', registry: empty, ...scope() }), '')
    assert.equal(host({ placement: 'workload', registry: empty, ...scope() }), '')
    assert.equal(render(createElement(hosts.SectionViewPanel, { view: 'section:x', registry: empty, ...scope() })), '')
    assert.equal(render(createElement(tabs, { view: 'overview', local: false, onSelect() {}, registry: empty })), '')
})

test('a placement renders only its own panels in display order, each in its own frame', () => {
    const created = registry.createPanelRegistry([
        panel({ id: 'storage-panel', title: 'Storage panel', group: 'storage' }),
        panel({ id: 'memory-panel', title: 'Memory panel', group: 'memory' }),
        panel({ id: 'workload-panel', title: 'Workload panel', placement: 'workload' }),
    ])
    const html = host({ placement: 'node', registry: created, ...scope() })
    assert.ok(html.indexOf('Memory panel') < html.indexOf('Storage panel'))
    assert.doesNotMatch(html, /Workload panel/)
    assert.equal(html.match(/<section /g).length, 2)
    assert.match(host({ placement: 'node', registry: created, ...scope({ local: true }) }), /Memory panel/)
})

test('a server backed panel of the local machine says what it requires and never loads its code', () => {
    let loads = 0
    const created = registry.createPanelRegistry([
        panel({
            id: 'server-panel',
            title: 'Server panel',
            requiresServer: true,
            component: async () => {
                loads += 1
                return { default: () => null }
            },
        }),
        panel({ id: 'memory-panel', title: 'Memory panel' }),
    ])
    const local = host({ placement: 'node', registry: created, ...scope({ local: true }) })
    assert.match(local, /Server panel/)
    assert.match(local, /Requires a connected server and a paired agent\./)
    assert.match(local, /Not available/)
    assert.doesNotMatch(local, /Could not reach the server/)
    assert.equal(local.match(/data-body="empty"/g).length, 1)
    assert.equal(local.match(/<section /g).length, 2)
    assert.match(local, /data-body="empty"/)
    assert.equal(loads, 0)
    const remote = host({ placement: 'node', registry: created, ...scope() })
    assert.doesNotMatch(remote, /Requires a connected server/)
    assert.match(remote, /data-body="loading"/)
})

test('a server backed panel with a local transport is drawn on the local machine and keeps the local scope', () => {
    const created = registry.createPanelRegistry([
        panel({
            id: 'cleanup-panel',
            title: 'Cleanup panel',
            requiresServer: true,
            localTransport: true,
        }),
        panel({ id: 'server-panel', title: 'Server panel', requiresServer: true }),
    ])
    const paired = { nodeId: 'paired-1' }
    for (const extra of [{}, { paired }]) {
        const local = host({
            placement: 'node',
            registry: created,
            ...scope({ nodeId: 'this-machine', local: true, ...extra }),
        })
        const cleanup = local.slice(local.indexOf('Cleanup panel'), local.indexOf('Server panel'))
        assert.match(cleanup, /data-body="loading"/)
        assert.doesNotMatch(cleanup, /Requires a connected server/)
    }
    const unpaired = host({ placement: 'node', registry: created, ...scope({ nodeId: 'this-machine', local: true }) })
    assert.match(unpaired.slice(unpaired.indexOf('Server panel')), /Requires a connected server and a paired agent\./)
})

test('on the local machine a server backed panel reads the paired node and stays in the frame of the shown node', () => {
    let loads = 0
    const created = registry.createPanelRegistry([
        panel({
            id: 'server-panel',
            title: 'Server panel',
            requiresServer: true,
            component: async () => {
                loads += 1
                return { default: () => null }
            },
        }),
        panel({ id: 'memory-panel', title: 'Memory panel' }),
    ])
    const paired = { nodeId: 'paired-1' }
    const local = host({
        placement: 'node',
        registry: created,
        ...scope({ nodeId: 'this-machine', local: true, paired }),
    })
    assert.match(local, /Server panel/)
    assert.doesNotMatch(local, /Requires a connected server/)
    assert.match(local, /id="section-panel-this-machine-server-panel"/)
    assert.doesNotMatch(local, /paired-1/)
    assert.equal(local.match(/data-body="loading"/g).length, 2)
    assert.equal(loads, 0)
    const unpaired = host({ placement: 'node', registry: created, ...scope({ nodeId: 'this-machine', local: true }) })
    assert.match(unpaired, /Requires a connected server and a paired agent\./)
    const remote = host({ placement: 'node', registry: created, ...scope({ paired }) })
    assert.doesNotMatch(remote, /Requires a connected server/)
})

test('a panel loads its code only once it has data, so a panel that is still reading never imports', () => {
    let loads = 0
    const created = registry.createPanelRegistry([
        panel({
            component: async () => {
                loads += 1
                return { default: () => null }
            },
        }),
    ])
    const html = host({ placement: 'node', registry: created, ...scope() })
    assert.match(html, /data-body="loading"/)
    assert.equal(loads, 0)
})

test('the lazy wrapper of a panel is created once and again after a reset', () => {
    const definition = panel()
    const first = lazyModule.lazyPanelComponent(definition)
    assert.equal(lazyModule.lazyPanelComponent(definition), first)
    lazyModule.resetLazyPanel(definition)
    assert.notEqual(lazyModule.lazyPanelComponent(definition), first)
    assert.notEqual(lazyModule.lazyPanelComponent(panel()), first)
})

test('capability gating in the host: hidden panels vanish and denied panels explain themselves without reading', () => {
    const created = registry.createPanelRegistry([
        panel({ id: 'hidden-panel', title: 'Hidden panel', requiresCapability: 'logRead' }),
        panel({ id: 'denied-panel', title: 'Denied panel', requiresCapability: 'processKill', group: 'storage' }),
        panel({ id: 'open-panel', title: 'Open panel', group: 'system' }),
    ])
    const capabilities = capabilityStatus({
        effective: { logRead: false, processKill: false },
        reasons: { logRead: 'capabilityMissing', processKill: 'readOnly' },
    })
    const html = host({ placement: 'node', registry: created, ...scope({ capabilities }) })
    assert.doesNotMatch(html, /Hidden panel/)
    assert.match(html, /Denied panel/)
    assert.match(html, /The host is in read-only mode\./)
    assert.match(html, /Allow process control in the agent policy/)
    assert.match(html, /Open panel/)
    const onlyDenied = registry.createPanelRegistry([panel({ requiresCapability: 'processKill' })])
    assert.match(host({ placement: 'node', registry: onlyDenied, ...scope({ capabilities }) }), /Permission missing/)
})

test('a view tab appears for each registered view the host offers and marks the selected one', () => {
    const created = registry.createPanelRegistry([
        panel({ id: 'memory-map', title: 'Memory map', placement: 'view' }),
        panel({ id: 'hidden-view', title: 'Hidden view', placement: 'view', requiresCapability: 'logRead' }),
        panel({ id: 'node-card', title: 'Node card', placement: 'node' }),
    ])
    const capabilities = capabilityStatus({ reasons: { logRead: 'capabilityMissing' } })
    const html = render(
        createElement(tabs, {
            view: 'section:memory-map',
            local: false,
            capabilities,
            onSelect() {},
            registry: created,
        }),
    )
    assert.match(html, /Memory map/)
    assert.match(html, /aria-pressed="true"/)
    assert.doesNotMatch(html, /Hidden view|Node card/)
    const localTabs = render(createElement(tabs, { view: 'overview', local: true, onSelect() {}, registry: created }))
    assert.match(localTabs, /Memory map/)
})

test('the error boundary swaps a failed panel for a message with a retry and logs no panel data', () => {
    const { default: Boundary, PANEL_FAILURE_MESSAGE } = boundaryModule
    assert.deepEqual(Boundary.getDerivedStateFromError(), { failed: true })
    const logged = []
    const original = console.error
    console.error = (...args) => logged.push(args.join(' '))
    try {
        const instance = new Boundary({ panelId: 'memory-breakdown', children: 'CHILD' })
        assert.equal(instance.render(), 'CHILD')
        instance.componentDidCatch(new Error('secret-payload exploded'))
        instance.state = { failed: true }
        const html = render(instance.render())
        assert.match(html, new RegExp(PANEL_FAILURE_MESSAGE))
        assert.match(html, /Try again/)
        assert.doesNotMatch(html, /secret/)
    } finally {
        console.error = original
    }
    assert.equal(logged.length, 1)
    assert.match(logged[0], /Panel "memory-breakdown" failed/)
})

test('a retry resets the failure and tells the owner to drop the failed load', () => {
    const { default: Boundary } = boundaryModule
    let resets = 0
    const instance = new Boundary({ panelId: 'x', children: 'CHILD', onReset: () => (resets += 1) })
    const states = []
    instance.setState = (next) => states.push(next)
    instance.retry()
    assert.equal(resets, 1)
    assert.deepEqual(states, [{ failed: false }])
})
