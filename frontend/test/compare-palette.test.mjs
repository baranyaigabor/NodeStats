import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const palette = loadTsModule(new URL('../src/components/monitor/compare/compare-palette.ts', import.meta.url))

const source = (overrides = {}) => {
    const calls = []
    return {
        calls,
        value: {
            account: 'user-alice',
            hasTargets: true,
            copyLink: () => calls.push('copy'),
            exportSnapshot: () => calls.push('export'),
            ...overrides,
        },
    }
}

test('the provider belongs to the account and offers share and export actions', () => {
    const { value } = source()
    const provider = palette.buildComparePaletteProvider(value)
    assert.equal(provider.id, palette.COMPARE_PALETTE_PROVIDER_ID)
    assert.equal(provider.account, 'user-alice')
    assert.deepEqual(
        provider.entries.map(({ id, kind, icon }) => [id, kind, icon]),
        [
            ['action:compare:copy-link', 'action', 'link'],
            ['action:compare:export-snapshot', 'action', 'download'],
        ],
    )
})

test('entries run the page actions', () => {
    const { value, calls } = source()
    const [copy, exportEntry] = palette.buildComparePaletteProvider(value).entries
    copy.run()
    exportEntry.run()
    assert.deepEqual(calls, ['copy', 'export'])
})

test('entries are enabled with a selection and disabled with the reason without one', () => {
    const [enabled] = palette.buildComparePaletteProvider(source().value).entries
    assert.deepEqual(enabled.availability(), { enabled: true })
    const entries = palette.buildComparePaletteProvider(source({ hasTargets: false }).value).entries
    for (const entry of entries) {
        assert.deepEqual(entry.availability(), {
            enabled: false,
            code: 'unsupported',
            reason: 'Select at least one node or workload first.',
        })
    }
})
