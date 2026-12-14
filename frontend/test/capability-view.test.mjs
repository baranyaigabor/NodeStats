import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/sections/', import.meta.url)
const SECOND = 1000
const NOW = Date.parse('2026-12-14T12:00:00.000Z')
const ago = (ms) => new Date(NOW - ms).toISOString()

let resource = { status: 'ready', sections: [] }
const replacements = {
    './sections.css': {},
    '@/lib/monitor/sections/use-node-sections': { useNodeSections: () => resource },
    './panel-lazy': { lazyPanelComponent: (definition) => definition.component, resetLazyPanel() {} },
    './use-now': { useNow: () => NOW },
    '@/components/monitor/useWorkspaceVisibility': { useWorkspaceVisibility: () => true },
    '../../palette/palette-context': { usePaletteProvider() {} },
}
const load = (name) => loadTsModule(new URL(name, dir), replacements)

const capabilityView = load('capability-view.ts')
const model = load('section-status-model.ts')
const registry = load('registry.ts')
const hosts = load('SectionPanels.tsx')

const section = (overrides = {}) => ({ name: 'listeners', freshness: 'current', partial: false, ...overrides })
const withData = (name) => section({ name, payload: {}, collectedAt: ago(SECOND) })
const view = (overrides = {}) => ({
    state: 'current',
    connected: true,
    effective: { networkInventory: false },
    reasons: { networkInventory: 'capabilityMissing' },
    ...overrides,
})

const received = []
const Recorder = (props) => {
    received.push(props)
    return createElement('i', { id: 'recorded-body' })
}
const panel = (sectionNames) => ({
    id: 'recorded',
    title: 'Recorded panel',
    group: 'network',
    placement: 'node',
    sectionNames,
    component: Recorder,
})
const host = (sectionNames, capabilities, sections) => {
    received.length = 0
    resource = { status: 'ready', sections }
    return renderToStaticMarkup(
        createElement(hosts.SectionPanels, {
            placement: 'node',
            registry: registry.createPanelRegistry([panel(sectionNames)]),
            nodeId: 'node-1',
            local: false,
            capabilities,
            active: true,
            refreshIntervalMs: 2000,
        }),
    )
}

test('the capability view is no section: the stored names skip it and the declaration is recognised', () => {
    assert.equal(capabilityView.CAPABILITY_VIEW_SECTION, 'capabilities')
    assert.deepEqual(capabilityView.storedSectionNames(panel(['listeners', 'capabilities'])), ['listeners'])
    assert.deepEqual(capabilityView.storedSectionNames(panel(['listeners'])), ['listeners'])
    assert.deepEqual(capabilityView.storedSectionNames(panel(['capabilities'])), [])
    assert.equal(capabilityView.readsCapabilityView(panel(['listeners', 'capabilities'])), true)
    assert.equal(capabilityView.readsCapabilityView(panel(['listeners'])), false)
})

test('a panel that explains a missing section itself is mounted without data and keeps the state as its badge', () => {
    const summarize = (sections, overrides = {}) =>
        model.summarizePanel({ sections, resource: 'ready', nowMs: NOW, mountsWithoutData: true, ...overrides })
    const unknown = summarize([section({ freshness: 'unknown' })])
    assert.equal(unknown.body, 'content')
    assert.equal(unknown.status.state, 'unknown')
    assert.deepEqual(unknown.issues, [])
    assert.equal(summarize([section({ freshness: 'denied' })]).status.state, 'denied')
    const bare = summarize([])
    assert.equal(bare.body, 'content')
    assert.equal(bare.status, undefined)
    assert.deepEqual(bare.issues, [])
    assert.equal(summarize([], { resource: 'loading' }).body, 'loading')
    assert.equal(summarize([], { resource: 'error', error: 'Down' }).body, 'error')
    const without = model.summarizePanel({
        sections: [section({ freshness: 'unknown' })],
        resource: 'ready',
        nowMs: NOW,
    })
    assert.equal(without.body, 'empty')
})

test('the host passes the capability view as a prop and never lists it as a section that was not reported', () => {
    const html = host(
        ['listeners', 'workloadInventory', 'capabilities'],
        view({ effective: { networkInventory: true }, reasons: {} }),
        [withData('listeners')],
    )
    assert.match(html, /data-body="content"/)
    assert.match(html, /workloadInventory: Never reported/)
    assert.doesNotMatch(html, /capabilities: /)
    assert.equal(received.length, 1)
    assert.deepEqual(Object.keys(received[0].sections), ['listeners', 'workloadInventory'])
    assert.equal(received[0].capabilities.effective.networkInventory, true)
})

test('a panel that declares the capability view is mounted when its section is missing, with no footer row', () => {
    const html = host(['listeners', 'capabilities'], view(), [])
    assert.match(html, /data-body="content"/)
    assert.match(html, /id="recorded-body"/)
    assert.match(html, /Never reported/)
    assert.doesNotMatch(html, /capabilities/)
    assert.doesNotMatch(html, /section-notes/)
    assert.equal(received[0].capabilities.reasons.networkInventory, 'capabilityMissing')
    const unlisted = host(['listeners', 'capabilities'], undefined, [])
    assert.match(unlisted, /id="recorded-body"/)
    assert.doesNotMatch(unlisted, /capabilities/)
    assert.equal(received[0].capabilities, undefined)
})

test('a panel that reads only the capability view is mounted without a badge or a footer', () => {
    const html = host(['capabilities'], view(), [])
    assert.match(html, /data-body="content"/)
    assert.match(html, /id="recorded-body"/)
    assert.doesNotMatch(html, /capabilities|Never reported|section-notes/)
    assert.deepEqual(received[0].sections, {})
})

test('a panel that does not declare the capability view still waits for data and shows why there is none', () => {
    const html = host(['listeners'], view(), [])
    assert.match(html, /data-body="empty"/)
    assert.doesNotMatch(html, /id="recorded-body"/)
    assert.equal(received.length, 0)
})
