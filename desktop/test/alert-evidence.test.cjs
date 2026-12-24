/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { attachLocalAlertEvidence } = require('../src/alert-monitor.cjs')
const { openLocalHistory } = require('../src/local-history.cjs')

const minute = 60_000
const at0 = Date.parse('2026-12-24T10:00:00.000Z')
/** Alert time, 30 seconds into the minute bucket that starts at `at0`. */
const alertAt = at0 + 30_000
const now = alertAt + 1_000

const proc = (name, cpu, extra = {}) => ({
    name,
    cpu,
    memory: 0,
    diskRead: 0,
    diskWritten: 0,
    networkReceivedPerSec: 0,
    networkSentPerSec: 0,
    ...extra,
})

function transition(rule, overrides = {}) {
    return {
        id: 'this-machine',
        name: 'This machine',
        rule,
        title: 'Alert',
        body: 'This machine · 97%.',
        at: alertAt,
        status: 'firing',
        ...overrides,
    }
}

/** Opens a real local history database in a fresh directory. */
function openStore(t) {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-alert-evidence-'))
    const history = openLocalHistory(join(dir, 'local-history.sqlite'))
    t.after(() => {
        history.close()
        rmSync(dir, { recursive: true, force: true })
    })
    return history
}

test('a firing CPU alert attaches the top three processes of the window under data.evidence', (t) => {
    const history = openStore(t)
    history.recordProcessSample(
        [proc('ffmpeg', 600), proc('postgres', 88), proc('node', 41), proc('idle', 0.5)],
        at0 + 10_000,
    )
    history.recordProcessSample(
        [proc('ffmpeg', 610), proc('postgres', 80), proc('node', 45), proc('idle', 0.4)],
        at0 + 20_000,
    )

    const original = transition('cpu', { data: { memoryGrowth: { family: 'memory' } } })
    const [out] = attachLocalAlertEvidence([original], { store: history, now })

    assert.notEqual(out, original)
    assert.equal(original.data.evidence, undefined, 'the input transition is not mutated')
    assert.deepEqual(out.data.memoryGrowth, { family: 'memory' }, 'existing data keys are kept')
    const evidence = out.data.evidence
    assert.deepEqual(Object.keys(evidence).sort(), ['collectedAt', 'kind', 'recentChanges', 'resource', 'topProcesses'])
    assert.equal(evidence.kind, 'evidence')
    assert.equal(evidence.resource, 'cpu')
    assert.equal(evidence.collectedAt, new Date(now).toISOString())
    assert.deepEqual(evidence.recentChanges, [])
    assert.deepEqual(
        evidence.topProcesses.map(({ name }) => name),
        ['ffmpeg', 'postgres', 'node'],
    )
    assert.equal(evidence.topProcesses[0].cpuPercent, 610, 'the peak CPU of the minute is kept')
})

test('memory alerts rank by memory, not by CPU', (t) => {
    const history = openStore(t)
    history.recordProcessSample(
        [
            proc('ffmpeg', 600, { memory: 1_000_000 }),
            proc('java', 1, { memory: 4_000_000_000 }),
            proc('postgres', 5, { memory: 2_000_000_000 }),
            proc('node', 90, { memory: 1_000_000_000 }),
            proc('idle', 0, { memory: 10 }),
        ],
        at0 + 10_000,
    )
    const [out] = attachLocalAlertEvidence([transition('memory')], { store: history, now })
    assert.equal(out.data.evidence.resource, 'memory')
    assert.deepEqual(
        out.data.evidence.topProcesses.map(({ name }) => name),
        ['java', 'postgres', 'node'],
    )
})

test('disk and network alerts rank by bytes moved in the window', (t) => {
    const history = openStore(t)
    history.recordProcessSample(
        [
            proc('backup', 1, { diskRead: 1_000_000, diskWritten: 5_000_000 }),
            proc('db', 2, { diskWritten: 3_000_000 }),
            proc('logs', 0.1, { diskRead: 100 }),
            proc('torrent', 0, { networkSentPerSec: 900 }),
            proc('browser', 0, { networkReceivedPerSec: 300 }),
            proc('sync', 0, { networkReceivedPerSec: 100, networkSentPerSec: 50 }),
        ],
        at0 + 10_000,
    )
    history.recordProcessSample(
        [
            proc('backup', 1, { diskRead: 1_000_000, diskWritten: 5_000_000 }),
            proc('db', 2, { diskWritten: 3_000_000 }),
            proc('logs', 0.1, { diskRead: 100 }),
            proc('torrent', 0, { networkSentPerSec: 900 }),
            proc('browser', 0, { networkReceivedPerSec: 300 }),
            proc('sync', 0, { networkReceivedPerSec: 100, networkSentPerSec: 50 }),
        ],
        at0 + 20_000,
    )

    const [disk] = attachLocalAlertEvidence([transition('disk')], { store: history, now })
    assert.equal(disk.data.evidence.resource, 'disk')
    assert.deepEqual(
        disk.data.evidence.topProcesses.map(({ name }) => name),
        ['backup', 'db', 'logs'],
    )

    for (const rule of ['upload', 'download']) {
        const [net] = attachLocalAlertEvidence([transition(rule)], { store: history, now })
        assert.equal(net.data.evidence.resource, 'network', rule)
        assert.deepEqual(
            net.data.evidence.topProcesses.map(({ name }) => name),
            ['torrent', 'browser', 'sync'],
            rule,
        )
    }
})

test('host rules map to the resource the server uses, and gpu counts as cpu', (t) => {
    const history = openStore(t)
    history.recordProcessSample([proc('ffmpeg', 600, { memory: 5 })], at0 + 10_000)
    for (const [rule, resource] of [
        ['cpu', 'cpu'],
        ['gpu', 'cpu'],
        ['memory', 'memory'],
    ]) {
        const [out] = attachLocalAlertEvidence([transition(rule)], { store: history, now })
        assert.equal(out.data.evidence.resource, resource, rule)
    }
})

test('a live alert ignores minutes that start more than 60 seconds before it', (t) => {
    const history = openStore(t)
    // Samples at 09:59:10 are stored in the 09:59 bucket, which starts 90 s before the alert at 10:00:30.
    history.recordProcessSample([proc('stale', 900)], at0 - 50_000)
    const original = transition('cpu')
    const [out] = attachLocalAlertEvidence([original], { store: history, now })
    assert.equal(out, original)
    assert.equal(out.data, undefined)
})

test('an offline alert uses the latest known minute and reports its age', (t) => {
    const history = openStore(t)
    history.recordProcessSample([proc('postgres', 12), proc('node', 3)], at0 - 5 * minute + 10_000)
    const [out] = attachLocalAlertEvidence([transition('offline', { at: at0 })], { store: history, now })
    const evidence = out.data.evidence
    assert.equal(evidence.staleAgeSeconds, 300)
    assert.equal(evidence.resource, 'cpu')
    assert.deepEqual(
        evidence.topProcesses.map(({ name }) => name),
        ['postgres', 'node'],
    )
})

test('the store fails open: missing, throwing, or malformed history returns the alerts unchanged', () => {
    const original = transition('cpu')
    const garbage = { processBuckets: () => null }
    const unreadable = { processBuckets: () => undefined }
    const broken = {
        processBuckets() {
            throw new Error('database is locked')
        },
    }
    for (const store of [undefined, null, {}, garbage, unreadable, broken]) {
        const [out] = attachLocalAlertEvidence([original], { store, now })
        assert.equal(out, original)
        assert.equal(out.data, undefined)
    }
})

test('empty history returns the alerts unchanged', (t) => {
    const history = openStore(t)
    const original = transition('cpu')
    const [out] = attachLocalAlertEvidence([original], { store: history, now })
    assert.equal(out, original)
})

test('only firing alerts of this machine with a host rule get evidence', (t) => {
    const history = openStore(t)
    history.recordProcessSample([proc('ffmpeg', 600, { memory: 5 })], at0 + 10_000)
    const cases = [
        transition('cpu', { status: 'resolved' }),
        transition('cpu', { id: 'other-node' }),
        transition('memory_growth:abc'),
        transition('restarts'),
        transition('cpu', { data: { evidence: { kind: 'evidence' } } }),
    ]
    const out = attachLocalAlertEvidence(cases, { store: history, now })
    out.forEach((alert, index) => assert.equal(alert, cases[index]))
})

test('a result is returned for every transition, in order', (t) => {
    const history = openStore(t)
    history.recordProcessSample([proc('ffmpeg', 600, { memory: 5 })], at0 + 10_000)
    const cases = [transition('cpu'), transition('restarts'), transition('memory')]
    const out = attachLocalAlertEvidence(cases, { store: history, now })
    assert.equal(out.length, 3)
    assert.equal(out[0].data.evidence.resource, 'cpu')
    assert.equal(out[1], cases[1])
    assert.equal(out[2].data.evidence.resource, 'memory')
})
