import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as panel from '@fullstack-starter/shared/workspace-panel'

function inbox() {
    const exports = {}
    const storage = new Map()
    const window = new EventTarget()
    const source = readFileSync(new URL('../src/components/desktop/alert-inbox.ts', import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    vm.runInNewContext(outputText, {
        exports,
        require: (id) => (id === 'react' ? {} : panel),
        Event,
        window,
        navigator: { locks: { request: (_key, apply) => apply() } },
        localStorage: { getItem: (key) => storage.get(key), setItem: (key, raw) => storage.set(key, raw) },
    })
    return { api: exports, storage, window }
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
test('the notification list counts delivered incidents and dismisses without clearing active rules', async () => {
    const { api, storage } = inbox()
    await api.recordAlerts('a', [event(1000)], prefs)
    await api.recordAlerts('a', [{ ...event(1500), rule: 'muted' }], {
        ...prefs,
        maintenanceStart: new Date(1200).toISOString(),
        maintenanceEnd: new Date(2000).toISOString(),
    })
    const visible = () => api.visibleNotifications(JSON.parse([...storage.values()][0]))
    assert.equal(visible().length, 1)
    await api.acknowledge('a', visible()[0])
    assert.equal(visible().length, 0)
    assert.equal(api.firingRules('a', 'node').has('disk'), true)
})
test('a configured recovery can notify again after the original notification was dismissed', async () => {
    const { api, storage } = inbox()
    await api.recordAlerts('a', [event(1000)], prefs)
    const visible = () => api.visibleNotifications(JSON.parse([...storage.values()][0]))
    await api.acknowledge('a', visible()[0])
    await api.recordAlerts('a', [{ ...event(3000, 'resolved'), title: 'Disk recovered' }], prefs)
    assert.equal(visible().length, 1)
    assert.equal(visible()[0]?.title, 'Disk recovered')
    assert.equal(visible()[0]?.status, 'resolved')
    assert.equal(api.firingRules('a', 'node').size, 0)
})
test('firing and recovery count separately when both were sent and dismiss independently', async () => {
    const { api, storage } = inbox()
    await api.recordAlerts('a', [event(1000), { ...event(3000, 'resolved'), title: 'Disk recovered' }], prefs)
    const visible = () => api.visibleNotifications(JSON.parse([...storage.values()][0]))
    assert.deepEqual(
        Array.from(visible(), ({ title }) => title),
        ['Disk recovered', 'Disk'],
    )
    await api.acknowledge('a', visible()[0])
    assert.deepEqual(
        Array.from(visible(), ({ status }) => status),
        ['firing'],
    )
    assert.equal(JSON.parse([...storage.values()][0])[0].status, 'resolved')
})
test('muted recovery records the resolution without posting a notification or restoring a dismissed one', async () => {
    const { api, storage } = inbox()
    await api.recordAlerts('a', [event(1000)], prefs)
    const records = () => JSON.parse([...storage.values()][0])
    const visible = () => api.visibleNotifications(records())
    const original = visible()[0]
    const rules = {
        ...prefs,
        maintenanceStart: new Date(2000).toISOString(),
        maintenanceEnd: new Date(4000).toISOString(),
    }
    await api.acknowledge('a', original)
    await api.recordAlerts('a', [{ ...event(3000, 'resolved'), title: 'Disk recovered' }], rules)
    assert.equal(records()[0].status, 'resolved')
    assert.equal(visible().length, 0)
})
test('clear all writes once, preserves incident history and keeps notifications added after the snapshot', async () => {
    const { api, storage, window } = inbox()
    const records = (account) => JSON.parse(storage.get('nodestats:alerts:v1:' + JSON.stringify(account)))
    await api.recordAlerts('a', [event(1000), { ...event(1500), rule: 'cpu' }], prefs)
    await api.recordAlerts('b', [event(1000)], prefs)
    const shown = api.visibleNotifications(records('a'))
    await api.recordAlerts('a', [event(2000, 'resolved')], prefs)

    let changes = 0
    window.addEventListener('nodestats:alert-inbox', () => changes++)
    await api.acknowledgeAll('a', shown)
    await api.acknowledgeAll('a', shown)

    assert.equal(changes, 1)
    assert.equal(records('a').length, 2)
    assert.equal(api.firingRules('a', 'node').has('cpu'), true)
    assert.deepEqual(
        Array.from(api.visibleNotifications(records('a')), ({ status, at }) => [status, at]),
        [['resolved', 2000]],
    )
    assert.equal(api.visibleNotifications(records('b')).length, 1)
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
test('local snoozes mute by node, rule family or everything, expire in UTC and keep incidents recorded', () => {
    const { api } = inbox()
    const now = Date.UTC(2026, 0, 1, 12)
    const hour = 60 * 60 * 1000
    const target = { id: 'node', rule: 'disk' }
    const snoozed = (scope, until = now + hour) => panel.snoozeLocalAlerts(prefs, scope, until, now)

    assert.equal(panel.alertMuted(snoozed({ kind: 'node', nodeId: 'NODE' }), now + 1, target), true)
    assert.equal(panel.alertMuted(snoozed({ kind: 'node', nodeId: 'other' }), now + 1, target), false)
    assert.equal(panel.alertMuted(snoozed({ kind: 'rule', rule: 'disk' }), now + 1, target), true)
    assert.equal(panel.alertMuted(snoozed({ kind: 'rule', rule: 'cpu' }), now + 1, target), false)
    assert.equal(
        panel.alertMuted(snoozed({ kind: 'rule', rule: 'restarts' }), now + 1, { id: 'node', rule: 'restart:a' }),
        true,
    )
    assert.equal(panel.alertMuted(snoozed({ kind: 'account' }), now + 1, target), true)
    assert.equal(panel.alertMuted(snoozed({ kind: 'account' }), now + hour, target), false)
    assert.equal(panel.alertMuted(snoozed({ kind: 'account' }), now + 1), false)

    const records = []
    const rules = snoozed({ kind: 'node', nodeId: 'node' })
    assert.equal(api.applyTransitions(records, [event(now + 10)], rules).notifications.length, 0)
    assert.equal(records[0].status, 'firing')
})

test('local snooze helpers cap, extend, clear, prune and bound the stored entries', () => {
    const now = Date.UTC(2026, 0, 1, 12)
    const hour = 60 * 60 * 1000
    const node = { kind: 'node', nodeId: 'node' }
    const capped = panel.snoozeLocalAlerts(prefs, node, now + 90 * 24 * hour, now)
    assert.equal(Date.parse(capped.mutes[0].mutedUntil) - now, 30 * 24 * hour)

    const long = panel.snoozeLocalAlerts(prefs, node, now + 5 * hour, now)
    assert.equal(Date.parse(panel.quickSnoozeLocalAlerts(long, node, now).mutes[0].mutedUntil), now + 5 * hour)
    assert.equal(Date.parse(panel.quickSnoozeLocalAlerts(prefs, node, now).mutes[0].mutedUntil), now + hour)
    assert.equal(Date.parse(panel.snoozeLocalAlerts(long, node, now + hour, now).mutes[0].mutedUntil), now + hour)
    assert.deepEqual(panel.snoozeLocalAlerts(long, node, now, now).mutes, [])
    assert.deepEqual(panel.clearLocalAlertMute(long, node).mutes, [])

    const expired = panel.snoozeLocalAlerts(long, { kind: 'rule', rule: 'cpu' }, now + 6 * hour, now + 5 * hour + 1)
    assert.deepEqual(
        expired.mutes.map(({ scope }) => scope.kind),
        ['rule'],
    )
    assert.deepEqual(panel.activeLocalMutes(long, now + 5 * hour), [])

    let crowded = prefs
    for (let index = 0; index < 80; index++)
        crowded = panel.snoozeLocalAlerts(crowded, { kind: 'node', nodeId: 'n' + index }, now + (index + 1) * hour, now)
    assert.equal(crowded.mutes.length, panel.LOCAL_ALERT_MUTE_LIMIT)
    assert.equal(
        crowded.mutes.some(({ scope }) => scope.nodeId === 'n0'),
        false,
    )
})

test('saved snoozes are normalized and malformed entries are dropped', () => {
    const until = new Date(Date.UTC(2026, 0, 1)).toISOString()
    const saved = panel.normalizeAlertPreferences({
        mutes: [
            { scope: { kind: 'node', nodeId: 'a b' }, mutedUntil: until },
            { scope: { kind: 'rule', rule: 'cpu' }, mutedUntil: 'not a date' },
            { scope: { kind: 'bogus' }, mutedUntil: until },
            { scope: { kind: 'rule', rule: 'cpu' }, mutedUntil: until },
            { scope: { kind: 'rule', rule: 'cpu' }, mutedUntil: '2026-01-02T00:00:00Z' },
            null,
        ],
    })
    assert.deepEqual(saved.mutes, [{ scope: { kind: 'rule', rule: 'cpu' }, mutedUntil: '2026-01-02T00:00:00.000Z' }])
    assert.deepEqual(panel.normalizeAlertPreferences({ mutes: 'x' }).mutes, [])
    assert.deepEqual(panel.normalizeAlertPreferences().mutes, [])
})
