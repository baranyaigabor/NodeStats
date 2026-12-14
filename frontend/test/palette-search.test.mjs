import test from 'node:test'
import assert from 'node:assert/strict'
import {
    DEFAULT_RESULT_LIMIT,
    DEFAULT_NODE_LIMIT,
    DEFAULT_VIEW_LIMIT,
    RECENT_LIMIT,
    createSearchIndex,
    defaultSections,
    normalizeText,
    searchEntries,
    shortestSubsequenceSpan,
    tokenizeQuery,
} from '../src/components/palette/palette-search.ts'
import { entry } from './palette-fixtures.mjs'

const titles = (hits) => hits.map(({ entry: hit }) => hit.title)
const rank = (entries, query, limit) => titles(searchEntries(createSearchIndex(entries), query, limit))

test('text is compared without case, diacritics or separators', () => {
    assert.equal(normalizeText('  Árvíztűrő   TÜKÖRFÚRÓGÉP '), 'arvizturo tukorfurogep')
    assert.deepEqual(tokenizeQuery('Restart  web-1/nginx'), ['restart', 'web', '1', 'nginx'])
    assert.deepEqual(tokenizeQuery('   '), [])
})

test('exact titles rank first, then title prefixes, inner words, substrings and fuzzy matches', () => {
    const entries = ['ngi-nx', 'mynginx', 'nginxd', 'my-nginx', 'nginx-proxy', 'nginx'].map((title) =>
        entry(title, title),
    )
    assert.deepEqual(rank(entries, 'nginx'), ['nginx', 'nginx-proxy', 'nginxd', 'my-nginx', 'mynginx', 'ngi-nx'])
})

test('every token of a verb and object query has to match', () => {
    const entries = [
        entry('1', 'Stop nginx', { keywords: ['halt'] }),
        entry('2', 'Restart nginx-proxy', { keywords: ['reboot'] }),
        entry('3', 'Restart nginx', { keywords: ['reboot'] }),
        entry('4', 'Restart api', { keywords: ['reboot'] }),
        entry('5', 'Get logs for api', { keywords: ['logs', 'tail'] }),
    ]
    assert.deepEqual(rank(entries, 'restart nginx'), ['Restart nginx', 'Restart nginx-proxy'])
    assert.deepEqual(rank(entries, 'logs api'), ['Get logs for api'])
    assert.deepEqual(rank(entries, 'reboot api'), ['Restart api'])
})

test('keywords and subtitles are searched with a lower weight than the title', () => {
    const entries = [
        entry('1', 'Database', { subtitle: 'web-1 · Docker' }),
        entry('2', 'web-1', { subtitle: 'Production' }),
        entry('3', 'Cache', { keywords: ['web'] }),
    ]
    assert.deepEqual(rank(entries, 'web'), ['web-1', 'Cache', 'Database'])
})

test('equal scores keep the catalog order', () => {
    const entries = ['alpha', 'beta', 'gamma', 'delta'].map((name) => entry(name, 'nginx', { subtitle: name }))
    assert.deepEqual(
        searchEntries(createSearchIndex(entries), 'nginx').map(({ entry: hit }) => hit.id),
        ['alpha', 'beta', 'gamma', 'delta'],
    )
    assert.deepEqual(
        searchEntries(createSearchIndex([...entries].reverse()), 'nginx').map(({ entry: hit }) => hit.id),
        ['delta', 'gamma', 'beta', 'alpha'],
    )
})

test('queries ignore case and accents', () => {
    const entries = [entry('1', 'Árvíztűrő tükörfúrógép'), entry('2', 'Other')]
    assert.deepEqual(rank(entries, 'ARVIZ'), ['Árvíztűrő tükörfúrógép'])
    assert.deepEqual(rank(entries, 'tükör'), ['Árvíztűrő tükörfúrógép'])
})

test('an empty query matches nothing and the result list is bounded', () => {
    const entries = Array.from({ length: DEFAULT_RESULT_LIMIT + 20 }, (_, i) => entry(String(i), 'item ' + i))
    const index = createSearchIndex(entries)
    assert.deepEqual(searchEntries(index, '   '), [])
    assert.equal(searchEntries(index, 'item').length, DEFAULT_RESULT_LIMIT)
    assert.equal(searchEntries(index, 'item', 3).length, 3)
})

test('fuzzy matching needs ordered characters in a tight window and ignores single letters', () => {
    assert.equal(shortestSubsequenceSpan('rstrt', 'restart'), 7)
    assert.equal(shortestSubsequenceSpan('tsr', 'restart'), null)
    assert.equal(shortestSubsequenceSpan('ab', 'aab'), 2)
    const entries = [entry('1', 'Restart nginx'), entry('2', 'Get logs')]
    assert.deepEqual(rank(entries, 'rstrt'), ['Restart nginx'])
    assert.deepEqual(rank(entries, 'z'), [])
    assert.deepEqual(rank([entry('3', 'axxxxxxxxxxxxxxxxxxxb')], 'ab'), [])
})

test('fuzzy matches begin at a word start, so characters scattered over unrelated words do not match', () => {
    const wordStarts = new Set([0, 9])
    assert.equal(shortestSubsequenceSpan('nginx', 'ungroupedlinux'), 13)
    assert.equal(shortestSubsequenceSpan('nginx', 'ungroupedlinux', wordStarts), null)
    assert.equal(shortestSubsequenceSpan('lnx', 'ungroupedlinux', wordStarts), 5)
    assert.deepEqual(rank([entry('1', 'Ungrouped linux')], 'nginx'), [])
    assert.deepEqual(rank([entry('1', 'Docker Compose project')], 'dkr'), ['Docker Compose project'])
})

test('the empty query lists recent entries first and never repeats an entry', () => {
    const views = ['Workspace', 'Prometheus'].map((title) => entry('view:' + title, title, { kind: 'view' }))
    const nodes = Array.from({ length: DEFAULT_NODE_LIMIT + 4 }, (_, i) =>
        entry('node:' + i, 'node ' + i, { kind: 'node' }),
    )
    const workloads = [entry('workload:1', 'nginx', { kind: 'workload' })]
    const entries = [...views, ...nodes, ...workloads]
    const sections = defaultSections(entries, ['node:3', 'gone', 'workload:1', 'node:3', 'view:Workspace'])
    assert.deepEqual(
        sections.map(({ id }) => id),
        ['recent', 'nodes', 'views'],
    )
    assert.deepEqual(
        sections[0].entries.map(({ id }) => id),
        ['node:3', 'workload:1', 'view:Workspace'],
    )
    assert.equal(sections[1].entries.length, DEFAULT_NODE_LIMIT)
    assert.ok(!sections[1].entries.some(({ id }) => id === 'node:3'))
    assert.deepEqual(
        sections[2].entries.map(({ id }) => id),
        ['view:Prometheus'],
    )
    const manyViews = Array.from({ length: DEFAULT_VIEW_LIMIT + 3 }, (_, i) =>
        entry('v' + i, 'v' + i, { kind: 'view' }),
    )
    assert.equal(defaultSections(manyViews, [])[0].entries.length, DEFAULT_VIEW_LIMIT)
})

test('recent entries are capped and an empty catalog has no sections', () => {
    const entries = Array.from({ length: RECENT_LIMIT + 3 }, (_, i) => entry('n' + i, 'n' + i, { kind: 'node' }))
    const sections = defaultSections(
        entries,
        entries.map(({ id }) => id),
    )
    assert.equal(sections[0].entries.length, RECENT_LIMIT)
    assert.deepEqual(defaultSections([], ['x']), [])
})
