import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/drift/', import.meta.url)
const monitorCalls = []
const replacements = {
    '../data': {
        monitor: async (path) => {
            monitorCalls.push(path)
            return {
                events: [],
                baselines: [],
                truncated: false,
                from: '2026-11-14T00:00:00.000Z',
                to: '2026-12-14T00:00:00.000Z',
            }
        },
    },
    '@/lib/api/api-helper': { parseApiResponse: (value) => value },
}
const model = loadTsModule(new URL('drift-model.ts', dir), replacements)
const client = loadTsModule(new URL('drift-client.ts', dir), replacements)
const panels = loadTsModule(new URL('drift-panels.ts', dir), {
    '../sections/section-types': { definePanel: (definition) => definition },
})

const NOW = new Date(2026, 11, 14, 12, 0, 0).getTime()
const event = (overrides = {}) => ({
    id: 'e1',
    scope: 'host',
    category: 'kernel',
    change: 'changed',
    subject: 'linux',
    attribute: 'version',
    oldValue: '6.1',
    newValue: '6.12',
    detectedAt: new Date(NOW - 3_600_000).toISOString(),
    ...overrides,
})
const CATEGORIES = ['os', 'kernel', 'cpu', 'memory', 'disk', 'engine', 'kubernetes', 'docker']

test('the window of a range ends now and asks for the bounded number of events', () => {
    const [week, month, quarter] = model.DRIFT_RANGES
    const query = new URLSearchParams(model.driftQuery(week, NOW, 500))
    assert.equal(Date.parse(query.get('to')) - Date.parse(query.get('from')), 7 * 86_400_000)
    assert.equal(query.get('limit'), '500')
    assert.equal(
        Date.parse(new URLSearchParams(model.driftQuery(quarter, NOW, 5)).get('to')) -
            Date.parse(new URLSearchParams(model.driftQuery(quarter, NOW, 5)).get('from')),
        90 * 86_400_000,
    )
    assert.equal(model.DEFAULT_DRIFT_RANGE, month)
})

test('the client reads the drift route of the node with the query of the window', async () => {
    monitorCalls.length = 0
    await client.readNodeDrift('node/1', model.DRIFT_RANGES[0], NOW)
    assert.equal(monitorCalls.length, 1)
    assert.match(monitorCalls[0], /^\/nodes\/node%2F1\/drift\?/)
    assert.match(monitorCalls[0], /limit=500/)
})

test('filters combine scope, change, category and a multi word query', () => {
    const events = [
        event({ id: 'a' }),
        event({
            id: 'b',
            scope: 'workloads',
            category: 'docker',
            change: 'added',
            subject: 'nginx',
            attribute: 'image',
            oldValue: null,
            newValue: 'nginx:1.27',
        }),
        event({
            id: 'c',
            scope: 'workloads',
            category: 'kubernetes',
            change: 'removed',
            subject: 'api',
            attribute: 'replicas',
            oldValue: '3',
            newValue: null,
        }),
    ]
    const ids = (filter) => model.filterDriftEvents(events, { ...model.NO_DRIFT_FILTER, ...filter }).map(({ id }) => id)
    assert.deepEqual(ids({}), ['a', 'b', 'c'])
    assert.deepEqual(ids({ scope: 'workloads' }), ['b', 'c'])
    assert.deepEqual(ids({ change: 'removed' }), ['c'])
    assert.deepEqual(ids({ category: 'kernel' }), ['a'])
    assert.deepEqual(ids({ query: 'NGINX 1.27' }), ['b'])
    assert.deepEqual(ids({ query: 'nginx replicas' }), [])
    assert.deepEqual(ids({ scope: 'host', change: 'added' }), [])
})

test('categories are listed in the order of the log and only when they occur', () => {
    const events = [event({ category: 'docker' }), event({ category: 'os' }), event({ category: 'docker' })]
    assert.deepEqual(model.presentCategories(events, CATEGORIES), ['os', 'docker'])
    assert.deepEqual(model.presentCategories([], CATEGORIES), [])
})

test('events group by local day, newest first, and an unreadable time is left out', () => {
    const yesterday = new Date(2026, 11, 13, 9, 0, 0).toISOString()
    const earlier = new Date(2026, 11, 14, 8, 0, 0).toISOString()
    const later = new Date(2026, 11, 14, 11, 0, 0).toISOString()
    const days = model.groupByDay([
        event({ id: 'y', detectedAt: yesterday }),
        event({ id: 'e', detectedAt: earlier }),
        event({ id: 'l', detectedAt: later }),
        event({ id: 'bad', detectedAt: 'nope' }),
    ])
    assert.deepEqual(
        days.map(({ day }) => day),
        ['2026-12-14', '2026-12-13'],
    )
    assert.deepEqual(
        days[0].events.map(({ id }) => id),
        ['l', 'e'],
    )
    assert.deepEqual(
        days[1].events.map(({ id }) => id),
        ['y'],
    )
})

test('a baseline is established, incomplete or missing, and an incomplete one says that no change proves nothing', () => {
    const established = model.baselineView({ scope: 'host', complete: true, facts: 12 }, 'host')
    assert.deepEqual([established.label, established.tone], ['Baseline established', 'ok'])
    const partial = model.baselineView({ scope: 'host', complete: false, facts: 4 }, 'host')
    assert.deepEqual([partial.label, partial.tone], ['Baseline incomplete', 'warn'])
    assert.match(partial.detail, /missing change means nothing/)
    const missing = model.baselineView(undefined, 'workloads')
    assert.deepEqual([missing.label, missing.tone, missing.scope], ['No inventory yet', 'muted', 'workloads'])
})

test('every scope has a baseline view, in the order of the scopes', () => {
    const views = model.baselineViews([{ scope: 'workloads', complete: true, facts: 3 }])
    assert.deepEqual(
        views.map(({ scope }) => scope),
        ['host', 'workloads'],
    )
    assert.equal(views[0].label, 'No inventory yet')
    assert.equal(views[1].label, 'Baseline established')
})

test('uncollected fields are unique and sorted, and none means a complete inventory', () => {
    assert.deepEqual(model.uncollectedFields(['memory.total', 'cpu.model', 'cpu.model']), ['cpu.model', 'memory.total'])
    assert.deepEqual(model.uncollectedFields(undefined), [])
})

test('the summary counts every kind of change', () => {
    const summary = model.summarizeDrift([
        event(),
        event({ change: 'added' }),
        event({ change: 'added' }),
        event({ change: 'removed' }),
    ])
    assert.deepEqual(summary, { total: 4, changed: 1, added: 2, removed: 1 })
})

test('every change and scope has its own wording', () => {
    assert.deepEqual(Object.keys(model.CHANGE_VIEWS).sort(), ['added', 'changed', 'removed'])
    assert.equal(model.SCOPE_LABELS.host, 'Host inventory')
    assert.equal(model.SCOPE_LABELS.workloads, 'Workload inventory')
})

test('the drift log works through the server, so the local machine gets an explanation instead of a failing panel', () => {
    assert.equal(panels.driftLogPanel.requiresServer, true)
    assert.equal(panels.driftLogPanel.placement, 'view')
})
