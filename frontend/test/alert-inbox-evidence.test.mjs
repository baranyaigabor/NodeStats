import assert from 'node:assert/strict'
import test from 'node:test'
import * as panel from '@fullstack-starter/shared/workspace-panel'
import { extractAlertEvidence } from '@fullstack-starter/shared'
import { loadTsModule } from './ts-graph.mjs'

const inbox = loadTsModule(new URL('../src/components/desktop/alert-inbox.ts', import.meta.url), {
    '@fullstack-starter/shared/workspace-panel': panel,
})
const rules = panel.normalizeAlertPreferences({ cooldownMinutes: 2, recovery: true })
const at = Date.parse('2026-12-24T10:00:00.000Z')
const evidence = {
    kind: 'evidence',
    collectedAt: '2026-12-24T10:00:01.000Z',
    resource: 'cpu',
    topProcesses: [{ name: 'ffmpeg', cpuPercent: 612, memoryBytes: 0, diskBytes: 0, networkBytes: 0 }],
    recentChanges: [],
}
const alert = {
    id: 'this-machine',
    name: 'This machine',
    rule: 'cpu',
    title: 'CPU usage alert',
    body: 'This machine · CPU 97%.',
    at,
    status: 'firing',
}

test('a firing alert keeps its event data through the inbox, so its evidence can be shown', () => {
    const records = []
    inbox.applyTransitions(records, [{ ...alert, data: { evidence } }], rules)
    const [notification] = inbox.visibleNotifications(records)
    assert.equal(notification.status, 'firing')
    assert.deepEqual(extractAlertEvidence(notification.data), extractAlertEvidence({ evidence }))
})

test('an alert without data gets no data key in the inbox', () => {
    const records = []
    inbox.applyTransitions(records, [alert], rules)
    const [notification] = inbox.visibleNotifications(records)
    assert.equal('data' in notification, false)
})
