import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as panel from '@fullstack-starter/shared/workspace-panel'

function inbox() {
    const exports = {}
    const storage = new Map()
    const source = readFileSync(new URL('../src/components/desktop/alert-inbox.ts', import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    vm.runInNewContext(outputText, {
        exports,
        require: (id) => (id === 'react' ? {} : panel),
        Event,
        window: new EventTarget(),
        navigator: { locks: { request: (_key, apply) => apply() } },
        localStorage: { getItem: (key) => storage.get(key), setItem: (key, raw) => storage.set(key, raw) },
    })
    return { api: exports, storage }
}
const prefs = panel.normalizeAlertPreferences({ cooldownMinutes: 2, recovery: true })
const event = (at, status = 'firing') => ({
    at,
    status,
    id: 'node',
    rule: 'disk',
    title: 'Disk',
    name: 'Node',
    body: 'Disk used',
})
test('deduplicates duplicate observations, retains muted incidents and honors cooldown over multiple recoveries', () => {
    const records = []
    const { api } = inbox()
    const apply = (at, status) => api.applyTransitions(records, [event(at, status)], prefs)
    assert.equal(apply(1000).notifications.length, 1)
    assert.equal(apply(1010).updated, false)
    assert.equal(apply(2000, 'resolved').notifications.length, 1)
    assert.equal(apply(3000).notifications.length, 0)
    assert.equal(apply(4000, 'resolved').notifications.length, 0)
    assert.equal(apply(5000).notifications.length, 0)
    apply(6000, 'resolved')
    assert.equal(apply(121000).notifications.length, 1)
    assert.equal(records.length, 4)
})
test('quiet hours crossing midnight and scheduled maintenance mute notifications while preserving records', () => {
    const { api } = inbox()
    const records = []
    const date = new Date(2026, 1, 1, 23, 30)
    assert.equal(panel.alertMuted({ ...prefs, quietStart: '22:00', quietEnd: '06:00' }, date.getTime()), true)
    const rules = {
        ...prefs,
        maintenanceStart: new Date(+date - 1000).toISOString(),
        maintenanceEnd: new Date(+date + 1000).toISOString(),
    }
    assert.equal(api.applyTransitions(records, [event(+date)], rules).notifications.length, 0)
    assert.equal(records[0].status, 'firing')
    assert.equal(panel.alertMuted(rules, +date + 1000), false)
})
test('acknowledgment and active rule restoration stay within account or local scope', async () => {
    const { api, storage } = inbox()
    await api.recordAlerts('a', [event(1000)], prefs)
    assert.equal(api.firingRules('a', 'node').has('disk'), true)
    assert.equal(api.firingRules(undefined, 'node').size, 0)
    assert.equal(api.firingRules('b', 'node').size, 0)
    await api.acknowledge('a', { ...event(1000), opened: 1000 })
    assert.ok(JSON.parse([...storage.values()][0])[0].acknowledged)
    await api.recordAlerts('a', [event(3000, 'resolved')], prefs)
    assert.equal(api.firingRules('a', 'node').size, 0)
})
test('preview replays only the host and scope observed, and interruptions reset duration', () => {
    const { api } = inbox()
    const capture = (t, failed = false) =>
        api.observeForPreview(
            'a',
            [{ id: 'node', name: 'Node', status: 'Live', values: { cpu: 95 }, sampleAt: new Date(t).toISOString() }],
            t,
            failed,
        )
    capture(1000)
    capture(15000)
    capture(20000, true)
    capture(30000)
    capture(45000)
    assert.equal(api.previewRules('a', prefs, 'node').events.length, 0)
    capture(60000)
    assert.equal(api.previewRules('a', prefs, 'node').events[0].rule, 'cpu')
    assert.equal(api.previewRules('b', prefs, 'node').count, 0)
})
