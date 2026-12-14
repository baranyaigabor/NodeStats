import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTsModule } from './ts-graph.mjs'

const monitorDir = new URL('../src/components/monitor/', import.meta.url)

const replacements = {
    './sections.css': {},
    './section-http': { httpSectionTransport: { list: async () => [], read: async () => undefined } },
    '@/components/monitor/useWorkspaceVisibility': { useWorkspaceVisibility: () => true },
    '@/lib/use-session': { useSession: () => ({ data: null }) },
    '../../palette/palette-context': { usePaletteProvider() {} },
}
const load = (name) => loadTsModule(new URL(name, monitorDir), replacements)

const { panelRegistry } = load('sections/registry.ts')
const { processWatchPanel, PROCESS_SAMPLE_SECTION } = load('process-watch/process-watch-panel.ts')

const section = (overrides = {}) => ({
    name: PROCESS_SAMPLE_SECTION,
    freshness: 'current',
    partial: true,
    payload: { limit: 50, processes: [] },
    ...overrides,
})
const applies = (sections) => processWatchPanel.appliesTo({ platform: 'linux', sections })

test('the process selector is registered once on the node overview', () => {
    assert.equal(panelRegistry.forPlacement('node').filter(({ id }) => id === 'watched-processes').length, 1)
    assert.deepEqual(processWatchPanel.sectionNames, [PROCESS_SAMPLE_SECTION])
})

test('the selector works through the server, so the local machine gets an explanation instead of a failing panel', () => {
    assert.equal(processWatchPanel.requiresServer, true)
})

test('the selector applies to a host that shares its processes, and a denied section keeps it', () => {
    assert.equal(applies({ [PROCESS_SAMPLE_SECTION]: section() }), true)
    assert.equal(applies({ [PROCESS_SAMPLE_SECTION]: section({ freshness: 'denied', payload: undefined }) }), true)
})

test('the selector stays out for a host that never reported the sample or does not have it', () => {
    assert.equal(applies({}), false)
    assert.equal(applies({ [PROCESS_SAMPLE_SECTION]: section({ freshness: 'unknown', payload: undefined }) }), false)
    assert.equal(
        applies({ [PROCESS_SAMPLE_SECTION]: section({ freshness: 'unsupported', payload: undefined }) }),
        false,
    )
})

test('a payload of an unknown shape leaves the selector out instead of breaking the host detail', () => {
    assert.equal(applies({ [PROCESS_SAMPLE_SECTION]: section({ payload: { processes: 'many' } }) }), false)
})
