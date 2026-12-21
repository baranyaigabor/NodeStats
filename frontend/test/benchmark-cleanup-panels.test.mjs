import test from 'node:test'
import assert from 'node:assert/strict'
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

const { panelRegistry, createPanelRegistry } = load('sections/registry.ts')
const { benchmarkPanel, BENCHMARK_SECTION } = load('benchmark/benchmark-panel.ts')
const { cleanupPanel, CLEANUP_INVENTORY_SECTION } = load('cleanup/cleanup-panel.ts')

const section = (name, overrides = {}) => ({ name, freshness: 'current', partial: false, payload: {}, ...overrides })
const applies = (definition, sections) => definition.appliesTo({ platform: 'linux', sections })

test('the benchmark and cleanup panels are registered on the node overview and the registry stays valid', () => {
    const registered = panelRegistry.forPlacement('node').map(({ id }) => id)
    assert.ok(registered.includes('benchmark'))
    assert.ok(registered.includes('cleanup'))
    assert.doesNotThrow(() => createPanelRegistry(panelRegistry.all()))
})

test('both panels read exactly the section their agent reports and keep their own capability explanation', () => {
    assert.deepEqual(benchmarkPanel.sectionNames, [BENCHMARK_SECTION])
    assert.deepEqual(cleanupPanel.sectionNames, [CLEANUP_INVENTORY_SECTION])
    assert.equal(benchmarkPanel.requiresCapability, undefined)
    assert.equal(cleanupPanel.requiresCapability, undefined)
})

test('both panels work through the server, so the local machine gets an explanation instead of a failing panel', () => {
    assert.equal(benchmarkPanel.requiresServer, true)
    assert.equal(cleanupPanel.requiresServer, true)
})

test('only the cleanup panel brings a local transport, so the benchmark keeps asking for a server on the local machine', () => {
    assert.equal(cleanupPanel.localTransport, true)
    assert.equal(benchmarkPanel.localTransport, undefined)
})

test('the benchmark panel applies once the host reported its section and stays out for a host that never did', () => {
    const reported = { [BENCHMARK_SECTION]: section(BENCHMARK_SECTION, { payload: { version: 1, lastResult: null } }) }
    assert.equal(applies(benchmarkPanel, reported), true)
    assert.equal(
        applies(benchmarkPanel, {
            [BENCHMARK_SECTION]: section(BENCHMARK_SECTION, { freshness: 'unknown', payload: undefined }),
        }),
        false,
    )
    assert.equal(
        applies(benchmarkPanel, {
            [BENCHMARK_SECTION]: section(BENCHMARK_SECTION, { freshness: 'unsupported', payload: undefined }),
        }),
        false,
    )
    assert.equal(applies(benchmarkPanel, {}), false)
})

test('a denied section keeps the panel, because a missing permission is something the viewer can act on', () => {
    const denied = section(BENCHMARK_SECTION, { freshness: 'denied', payload: undefined })
    assert.equal(applies(benchmarkPanel, { [BENCHMARK_SECTION]: denied }), true)
    const deniedInventory = section(CLEANUP_INVENTORY_SECTION, { freshness: 'denied', payload: undefined })
    assert.equal(applies(cleanupPanel, { [CLEANUP_INVENTORY_SECTION]: deniedInventory }), true)
})

test('the cleanup panel applies to a reported inventory, an empty one included, and not to a missing one', () => {
    const inventory = section(CLEANUP_INVENTORY_SECTION, { payload: { version: 1, resources: [] } })
    assert.equal(applies(cleanupPanel, { [CLEANUP_INVENTORY_SECTION]: inventory }), true)
    assert.equal(applies(cleanupPanel, {}), false)
    const stale = section(CLEANUP_INVENTORY_SECTION, { freshness: 'stale', payload: { version: 1 } })
    assert.equal(applies(cleanupPanel, { [CLEANUP_INVENTORY_SECTION]: stale }), true)
})

test('a malformed payload leaves the panel out instead of breaking the host detail', () => {
    const malformed = section(BENCHMARK_SECTION, { payload: { version: 'one', lastResult: 7 } })
    assert.equal(applies(benchmarkPanel, { [BENCHMARK_SECTION]: malformed }), false)
})
