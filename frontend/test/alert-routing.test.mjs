import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as shared from '@fullstack-starter/shared'
import * as panel from '@fullstack-starter/shared/workspace-panel'

function routing() {
    const exports = {}
    const source = readFileSync(new URL('../src/components/desktop/alert-routing.ts', import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    vm.runInNewContext(outputText, {
        exports,
        require: (id) => (id === '@fullstack-starter/shared' ? shared : panel),
    })
    return exports
}

const api = routing()
const plain = (value) => JSON.parse(JSON.stringify(value))
const node = '0b1c0d1e-0405-4607-8809-0a0b0c0d0e01'
const alert = (rule) => ({ id: node, rule, status: 'firing', at: 1 })

test('exactly one source delivers each incident and the switch moves only server evaluated rules', () => {
    const rules = ['offline', 'cpu', 'gpu', 'memory', 'disk', 'upload', 'download', 'restart:docker.abc'].map(alert)
    const prometheus = alert('prometheus:' + node)
    const all = [...rules, prometheus]
    const names = (alerts) => alerts.map(({ rule }) => rule)

    for (const account of [undefined, 'user']) {
        const off = api.splitBySource(account, false, all)
        assert.deepEqual(plain(names(off.local)), names(all))
        assert.deepEqual(plain(off.server), [])
    }
    const anonymous = api.splitBySource(undefined, true, all)
    assert.deepEqual(plain(names(anonymous.local)), names(all))

    const on = api.splitBySource('user', true, all)
    assert.deepEqual(plain(names(on.local)), ['restart:docker.abc'])
    assert.deepEqual(plain(names(on.server)), [...names(rules.slice(0, 7)), 'prometheus:' + node])
    assert.equal(on.local.length + on.server.length, all.length)
    assert.equal(
        on.local.some((item) => on.server.includes(item)),
        false,
    )
})

test('only the preferences the server understands are synchronized', () => {
    const rules = panel.snoozeLocalAlerts(
        panel.normalizeAlertPreferences({ cpu: false, threshold: 80, quietStart: '22:00' }),
        { kind: 'account' },
        Date.now() + 60_000,
        Date.now(),
    )
    const sent = api.serverPreferences(rules)
    assert.equal('mutes' in sent, false)
    assert.deepEqual([sent.cpu, sent.threshold, sent.quietStart], [false, 80, '22:00'])
    assert.equal(
        Object.values(sent).every((value) => ['boolean', 'number', 'string'].includes(typeof value)),
        true,
    )
})

test('local snooze scopes translate to account scopes only when the account can store them', () => {
    assert.deepEqual(plain(api.toServerScope({ kind: 'account' })), { kind: 'account' })
    assert.deepEqual(plain(api.toServerScope({ kind: 'node', nodeId: node.toUpperCase() })), {
        kind: 'node',
        nodeId: node,
    })
    assert.equal(api.toServerScope({ kind: 'node', nodeId: 'this-machine' }), undefined)
    assert.deepEqual(plain(api.toServerScope({ kind: 'rule', rule: 'cpu' })), { kind: 'rule', rule: 'cpu' })
    assert.deepEqual(plain(api.toServerScope({ kind: 'rule', rule: 'restarts' })), {
        kind: 'rule',
        rule: 'restarts',
    })
    assert.equal(api.toServerScope({ kind: 'rule', rule: 'nope' }), undefined)
})

test('snoozes from the device and the account merge by scope and group the identifiers of one machine', () => {
    const now = Date.UTC(2026, 0, 1)
    const at = (minutes) => new Date(now + minutes * 60_000).toISOString()
    const local = [
        { scope: { kind: 'node', nodeId: 'this-machine' }, mutedUntil: at(30) },
        { scope: { kind: 'node', nodeId: node }, mutedUntil: at(20) },
        { scope: { kind: 'rule', rule: 'cpu' }, mutedUntil: at(-5) },
    ]
    const server = [
        { id: 'a', scope: { kind: 'node', nodeId: node }, mutedUntil: at(45), createdAt: at(0) },
        { id: 'b', scope: { kind: 'account' }, mutedUntil: at(10), createdAt: at(0) },
    ]
    const entries = api.mergeSnoozes(local, server, now)
    assert.deepEqual(plain(entries.map(({ key, mutedUntil, serverId }) => [key, mutedUntil - now, serverId ?? null])), [
        ['account', 10 * 60_000, 'b'],
        ['node:this-machine', 30 * 60_000, null],
        ['node:' + node, 45 * 60_000, 'a'],
    ])
    const rows = api.snoozeRows(entries, [{ id: 'this-machine', name: 'My Mac', aliases: [node] }])
    assert.deepEqual(plain(rows.map(({ label, entries: grouped }) => [label, grouped.length])), [
        ['All alerts', 1],
        ['My Mac', 2],
    ])
    assert.equal(rows[1].mutedUntil - now, 45 * 60_000)
    assert.equal(api.snoozeRows([entries[0]], [])[0].label, 'All alerts')
    assert.equal(api.snoozeRows(api.mergeSnoozes([local[0]], [], now), [])[0].label, 'Unknown node')
})
