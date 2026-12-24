import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTsModule } from './ts-graph.mjs'

const { withLocalAlertEvidence, LOCAL_EVIDENCE_TIMEOUT_MS } = loadTsModule(
    new URL('../src/components/desktop/local-alert-evidence.ts', import.meta.url),
)

const alert = {
    id: 'this-machine',
    name: 'This machine',
    rule: 'cpu',
    title: 'CPU usage alert',
    body: 'This machine · CPU 97%.',
    at: Date.parse('2026-12-24T10:00:00.000Z'),
    status: 'firing',
}
const evidence = {
    kind: 'evidence',
    collectedAt: '2026-12-24T10:00:01.000Z',
    resource: 'cpu',
    topProcesses: [{ name: 'ffmpeg', cpuPercent: 612, memoryBytes: 0, diskBytes: 0, networkBytes: 0 }],
    recentChanges: [],
}

test('the alerts the desktop returns with evidence are used', async () => {
    const out = await withLocalAlertEvidence([alert], async (alerts) =>
        alerts.map((item) => ({ ...item, data: { evidence } })),
    )
    assert.equal(out.length, 1)
    assert.equal(out[0].data.evidence.topProcesses[0].name, 'ffmpeg')
})

test('without a bridge the alerts are recorded as they are', async () => {
    const out = await withLocalAlertEvidence([alert], undefined)
    assert.deepEqual(out, [alert])
})

test('a failing bridge leaves the alerts unchanged', async () => {
    const rejected = await withLocalAlertEvidence([alert], async () => {
        throw new Error('ipc unavailable')
    })
    assert.deepEqual(rejected, [alert])
    const thrown = await withLocalAlertEvidence([alert], () => {
        throw new Error('synchronous failure')
    })
    assert.deepEqual(thrown, [alert])
})

test('a bridge that never answers does not hold the alert back', async () => {
    const started = Date.now()
    const out = await withLocalAlertEvidence([alert], () => new Promise(() => {}), 20)
    assert.deepEqual(out, [alert])
    assert.ok(Date.now() - started < 1000)
    assert.equal(LOCAL_EVIDENCE_TIMEOUT_MS, 500)
})

test('an answer that does not match the alerts is ignored', async () => {
    const other = { ...alert, id: 'another-node' }
    const out = await withLocalAlertEvidence([alert], async () => [{ ...other, data: { evidence } }])
    assert.deepEqual(out, [alert])
    const shorter = await withLocalAlertEvidence([alert, { ...alert, rule: 'memory' }], async () => [
        { ...alert, data: { evidence } },
    ])
    assert.equal(shorter.length, 2)
    assert.equal(shorter[0].data, undefined)
})

test('no alerts means no call to the bridge', async () => {
    let calls = 0
    const out = await withLocalAlertEvidence([], async (alerts) => {
        calls += 1
        return alerts
    })
    assert.deepEqual(out, [])
    assert.equal(calls, 0)
})
