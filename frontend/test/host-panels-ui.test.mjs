import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsModule } from './ts-graph.mjs'
import { golden, linuxMemoryBreakdown } from './support/host-fixtures.mjs'

const dir = new URL('../src/components/monitor/sections/', import.meta.url)
const localDir = new URL('../src/lib/monitor/sections/', import.meta.url)

const providers = []
const desktop = { current: undefined }
const transport = {
    list: async () => [],
    read: async (_nodeId, name) => ({ name, freshness: 'unknown', partial: false }),
}
const replacements = {
    './sections.css': {},
    './section-http': { httpSectionTransport: transport },
    '@/components/monitor/useWorkspaceVisibility': { useWorkspaceVisibility: () => true },
    '@/lib/use-session': { useSession: () => ({ data: { user: { id: 'user-1' } } }) },
    '../../palette/palette-context': { usePaletteProvider: (provider) => providers.push(provider) },
    '@/lib/native/desktop': { desktopPlatform: () => desktop.current },
}
const load = (name) => loadTsModule(new URL(name, dir), replacements)
const loadLocal = (name) => loadTsModule(new URL(name, localDir), replacements)

const registryModule = load('registry.ts')
const entryStatus = load('entry-status.ts')
const applicability = load('panel-applicability.ts')
const paletteModule = load('panel-palette.ts')
const revealModule = load('reveal-panel.ts')
const hosts = load('SectionPanels.tsx')
const local = loadLocal('section-local.ts')

const panel = (overrides = {}) => ({
    id: 'memory-breakdown',
    title: 'Memory breakdown',
    group: 'memory',
    placement: 'node',
    sectionNames: ['memoryBreakdown'],
    component: async () => ({ default: () => null }),
    ...overrides,
})
const scope = (overrides = {}) => ({
    nodeId: 'node-1',
    nodeName: 'Build server',
    local: false,
    active: true,
    refreshIntervalMs: 1000,
    ...overrides,
})
const render = (element) => renderToStaticMarkup(element)

test('an entry status maps the five hardware words to the section states and a missing one to never reported', () => {
    assert.deepEqual(['ok', 'stale', 'unknown', 'denied', 'unsupported', undefined].map(entryStatus.entryState), [
        'current',
        'stale',
        'unknown',
        'denied',
        'unsupported',
        'unknown',
    ])
    assert.equal(entryStatus.entryHasValues('ok'), true)
    assert.equal(entryStatus.entryHasValues('stale'), true)
    for (const status of ['unknown', 'denied', 'unsupported', undefined]) {
        assert.equal(entryStatus.entryHasValues(status), false, String(status))
    }
})

test('the reason of an entry replaces the generic sentence and a denied entry gets the hint after it', () => {
    assert.equal(entryStatus.describeEntryStatus('unsupported', 'no battery').detail, 'no battery')
    assert.equal(
        entryStatus.describeEntryStatus('denied', 'the counter is withheld', 'Try again as admin.').detail,
        'The counter is withheld. Try again as admin.',
    )
    assert.equal(
        entryStatus.describeEntryStatus('denied', undefined, 'Try again as admin.').detail,
        'Try again as admin.',
    )
    assert.equal(entryStatus.describeEntryStatus('ok', 'may not read: fan', 'ignored').detail, 'may not read: fan')
    assert.equal(entryStatus.describeEntryStatus('denied').label, 'Permission missing')
    assert.notEqual(entryStatus.describeEntryStatus('unknown').detail, entryStatus.describeEntryStatus('denied').detail)
})

test('an optional panel applies when its section carries something and a denied section keeps it for the hint', () => {
    const schema = { safeParse: (value) => (value && value.ok ? { success: true, data: value } : { success: false }) }
    const hasContent = (payload) => payload.items > 0
    const applies = (candidate) => applicability.appliesWhenReported(candidate, schema, hasContent)
    assert.equal(applies(undefined), false)
    assert.equal(applies({ name: 'x', freshness: 'unknown', partial: false }), false)
    assert.equal(applies({ name: 'x', freshness: 'unsupported', partial: false }), false)
    assert.equal(applies({ name: 'x', freshness: 'denied', partial: false }), true)
    assert.equal(applies({ name: 'x', freshness: 'current', partial: false, payload: { ok: true, items: 0 } }), false)
    assert.equal(applies({ name: 'x', freshness: 'current', partial: false, payload: { ok: true, items: 2 } }), true)
    assert.equal(applies({ name: 'x', freshness: 'current', partial: false, payload: { ok: false } }), false)
})

test('a palette entry names the panel, its node and its group and carries the keywords of the panel', () => {
    const entry = paletteModule.panelEntry(
        { definition: panel({ keywords: ['treemap', 'ram'] }), run() {} },
        { nodeId: 'node-1', nodeName: 'Build server' },
    )
    assert.equal(entry.id, 'panel:node-1:memory-breakdown')
    assert.equal(entry.title, 'Memory breakdown')
    assert.equal(entry.subtitle, 'Build server · Memory')
    assert.equal(entry.badge, 'Panel')
    assert.equal(entry.kind, 'view')
    assert.ok(entry.keywords.includes('treemap') && entry.keywords.includes('memory breakdown'))
    assert.deepEqual(entry.availability(), { enabled: true })
})

test('the provider of a placement belongs to one account and one node and keeps one entry per panel', () => {
    const provider = paletteModule.buildPanelProvider({
        nodeId: 'node-1',
        account: 'user-1',
        placement: 'node',
        jumps: [
            { definition: panel(), run() {} },
            { definition: panel({ id: 'os-limits', title: 'OS limits', group: 'system' }), run() {} },
        ],
    })
    assert.equal(provider.id, 'section-panels:node-1:node')
    assert.equal(provider.account, 'user-1')
    assert.deepEqual(
        provider.entries.map(({ id }) => id),
        ['panel:node-1:memory-breakdown', 'panel:node-1:os-limits'],
    )
    assert.equal(paletteModule.panelElementId('node-1', 'os-limits'), 'section-panel-node-1-os-limits')
})

test('the host registers one palette entry for every panel it shows and none for the placements it does not render', () => {
    providers.length = 0
    const created = registryModule.createPanelRegistry([
        panel(),
        panel({ id: 'os-limits', title: 'OS limits', group: 'system', sectionNames: ['osLimits'] }),
        panel({ id: 'workload-panel', title: 'Workload panel', placement: 'workload' }),
    ])
    render(createElement(hosts.SectionPanels, { placement: 'node', registry: created, ...scope() }))
    const registered = providers.at(-1)
    assert.deepEqual(
        registered.entries.map(({ id }) => id),
        ['panel:node-1:memory-breakdown', 'panel:node-1:os-limits'],
    )
    assert.equal(registered.account, 'user-1')
})

test('an optional panel stays out of the host and the palette until its section applies', () => {
    providers.length = 0
    const created = registryModule.createPanelRegistry([
        panel({ id: 'gpu-details', title: 'GPU details', group: 'gpu', appliesTo: () => true }),
        panel(),
    ])
    const html = render(createElement(hosts.SectionPanels, { placement: 'node', registry: created, ...scope() }))
    assert.doesNotMatch(html, /GPU details/)
    assert.match(html, /Memory breakdown/)
    assert.deepEqual(
        providers.at(-1).entries.map(({ id }) => id),
        ['panel:node-1:memory-breakdown'],
    )
})

test('the panel frame carries the element id the palette scrolls to and can take the focus', () => {
    const created = registryModule.createPanelRegistry([panel()])
    const html = render(createElement(hosts.SectionPanels, { placement: 'node', registry: created, ...scope() }))
    assert.match(html, /id="section-panel-node-1-memory-breakdown"/)
    assert.match(html, /tabindex="-1"/)
})

test('revealing a panel scrolls to it and focuses it, softly unless motion is reduced', async () => {
    const calls = []
    const element = {
        scrollIntoView: (options) => calls.push(['scroll', options]),
        focus: (options) => calls.push(['focus', options]),
    }
    const original = { document: globalThis.document, window: globalThis.window }
    globalThis.document = { getElementById: (id) => (id === 'section-panel-node-1-os-limits' ? element : null) }
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5))
    globalThis.window = { matchMedia: () => ({ matches: false }), setTimeout }
    try {
        revealModule.revealPanel('node-1', 'os-limits')
        await settle()
        globalThis.window = { matchMedia: () => ({ matches: true }), setTimeout }
        revealModule.revealPanel('node-1', 'os-limits')
        revealModule.revealPanel('node-1', 'missing')
        await settle()
    } finally {
        globalThis.document = original.document
        globalThis.window = original.window
    }
    assert.deepEqual(calls, [
        ['scroll', { behavior: 'smooth', block: 'start' }],
        ['focus', { preventScroll: true }],
        ['scroll', { behavior: 'auto', block: 'start' }],
        ['focus', { preventScroll: true }],
    ])
})

test('the sections of a local snapshot are read with the same tolerant reader as the server response', () => {
    const sections = local.sectionsFromLocalSnapshot({
        memoryBreakdown: { status: 'ok', payload: linuxMemoryBreakdown, collectedAt: '2026-12-14T12:00:00.000Z' },
        gpuDetails: { status: 'unsupported' },
    })
    assert.deepEqual(sections.map(({ name }) => name).sort(), ['gpuDetails', 'memoryBreakdown'])
    const memory = sections.find(({ name }) => name === 'memoryBreakdown')
    assert.equal(memory.freshness, 'current')
    assert.equal(memory.payload.basis, 'linuxMeminfo')
    assert.equal(sections.find(({ name }) => name === 'gpuDetails').freshness, 'unsupported')
})

test('a snapshot without sections, or with something that is not a table of sections, reads as no sections', () => {
    assert.deepEqual(local.sectionsFromLocalSnapshot(undefined), [])
    assert.deepEqual(local.sectionsFromLocalSnapshot(null), [])
    assert.deepEqual(local.sectionsFromLocalSnapshot('nope'), [])
    assert.deepEqual(local.sectionsFromLocalSnapshot(42), [])
})

test('the local transport reads the desktop snapshot and reports a section the shell never sent as never reported', async () => {
    desktop.current = {
        localSnapshot: async () => ({
            node: {},
            sample: {},
            status: {},
            sections: { power: { status: 'ok', payload: golden('power-none') } },
        }),
    }
    const signal = new AbortController().signal
    const listed = await local.localSectionTransport.list('local', signal)
    assert.deepEqual(
        listed.map(({ name }) => name),
        ['power'],
    )
    const read = await local.localSectionTransport.read('local', 'power', signal)
    assert.equal(read.name, 'power')
    const missing = await local.localSectionTransport.read('local', 'gpuDetails', signal)
    assert.equal(missing.freshness, 'unknown')
    assert.equal(missing.payload, undefined)
})

test('outside the desktop shell, and with a shell that predates sections, the local transport has nothing to say', async () => {
    const signal = new AbortController().signal
    desktop.current = undefined
    assert.deepEqual(await local.localSectionTransport.list('local', signal), [])
    desktop.current = { localSnapshot: async () => ({ node: {}, sample: {}, status: {} }) }
    assert.deepEqual(await local.localSectionTransport.list('local', signal), [])
    const aborted = new AbortController()
    aborted.abort()
    desktop.current = { localSnapshot: async () => ({ sections: {} }) }
    await assert.rejects(local.localSectionTransport.list('local', aborted.signal))
})
