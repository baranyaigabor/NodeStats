import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTsModule } from './ts-graph.mjs'
import { NODE_A, NODE_B, NOW, WINDOW, WORKLOAD_A } from './compare-fixtures.mjs'

const { desktopComparePath } = loadTsModule(new URL('../src/components/desktop/compare-deep-link.ts', import.meta.url))
const link = loadTsModule(new URL('../src/components/monitor/compare/compare-link.ts', import.meta.url))

const scheme = 'nodestats'
const open = (value) => desktopComparePath(value, scheme, NOW)
const complete = `nodestats://compare?t=${NODE_A},${NODE_B}~${WORKLOAD_A}&from=${WINDOW.from}&to=${WINDOW.to}&ch=memory&u=user-alice`

test('a comparison link restores the selection, window, channel and account as the page path', () => {
    const result = open(complete)
    assert.equal(result.ok, true)
    const decoded = link.decodeCompareQuery(new URL(result.path, 'app://localhost').searchParams, NOW)
    assert.equal(decoded.ok, true)
    assert.equal(decoded.fresh, false)
    assert.deepEqual(JSON.parse(JSON.stringify(decoded.state)), {
        account: 'user-alice',
        targets: [{ nodeId: NODE_A }, { nodeId: NODE_B, workloadId: WORKLOAD_A }],
        window: WINDOW,
        channel: 'memory',
    })
    assert.ok(result.path.startsWith('/compare?'))
})

test('the page path is rebuilt from the decoded state and never forwards unknown parameters', () => {
    const result = open(`${complete}&redirectTo=//evil.test&connect=1`)
    assert.equal(result.ok, true)
    assert.equal(result.path.includes('redirectTo'), false)
    assert.equal(result.path.includes('evil'), false)
    assert.equal(result.path.includes('connect'), false)
})

test('a link without a window opens with a fresh window ending now', () => {
    const result = open(`nodestats://compare?t=${NODE_A}`)
    assert.equal(result.ok, true)
    const decoded = link.decodeCompareQuery(new URL(result.path, 'app://localhost').searchParams, NOW)
    assert.equal(decoded.state.window.to, new Date(NOW).toISOString())
    assert.deepEqual(JSON.parse(JSON.stringify(decoded.state.targets)), [{ nodeId: NODE_A }])
})

test('damaged comparison links report why they cannot open instead of opening something else', () => {
    const cases = [
        [`nodestats://compare?t=not-a-node&from=${WINDOW.from}&to=${WINDOW.to}`, /valid node or workload/],
        [`nodestats://compare?t=${NODE_A},${NODE_A}&from=${WINDOW.from}&to=${WINDOW.to}`, /same item twice/],
        [`nodestats://compare?from=${WINDOW.to}&to=${WINDOW.from}`, /end after it starts/],
        [`nodestats://compare?from=2026-12-14T11:00:00Z&to=2026-12-15T12:00:00Z`, /future/],
        [`nodestats://compare?from=${WINDOW.from}&to=${WINDOW.to}&ch=disk`, /unknown metric channel/],
        [`nodestats://compare?from=${WINDOW.from}&to=${WINDOW.to}&u=a/b`, /invalid account/],
        [`nodestats://compare?t=${NODE_A}#fragment`, /not valid/],
        [`nodestats://user@compare?t=${NODE_A}`, /not valid/],
        [`nodestats://compare/extra?t=${NODE_A}`, /not valid/],
    ]
    for (const [value, message] of cases) {
        const result = open(value)
        assert.equal(result.ok, false, value)
        assert.match(result.error, message, value)
    }
})

test('links that are not comparison links are left to the other handlers', () => {
    for (const value of [
        'nodestats://workspace?node=this-machine',
        'nodestats://auth/callback?flow=fixture',
        'https://example.test/compare?t=x',
        'otherscheme://compare?t=x',
        'not a url',
        `nodestats://compare?u=${'a'.repeat(9000)}`,
    ])
        assert.equal(open(value), null, value.slice(0, 60))
    assert.equal(desktopComparePath(complete, undefined, NOW), null)
})
