/* eslint-disable @typescript-eslint/no-require-imports -- Node desktop test suite uses CommonJS. */
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { PassThrough } = require('node:stream')
const test = require('node:test')
const { openLocalHistory } = require('../src/local-history.cjs')
const { createLocalCollector } = require('../src/local-collector.cjs')

const MINUTE = 60_000
const DAY = 86_400_000

test('local-history stores process_minutes, strips secrets, marks missing minutes null, and prunes past 7 days', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-proc-history-'))
    const store = openLocalHistory(join(dir, 'local-history.sqlite'))
    try {
        const base = Date.UTC(2026, 11, 24, 14, 30, 0)
        // Old bucket (> 7 days before base) gets pruned when a newer sample arrives.
        store.recordProcessSample([{ name: 'old-app', cpu: 50, memory: 1024 }], base - 8 * DAY)

        store.recordProcessSample(
            [
                {
                    name: 'Worker',
                    appName: 'Builder',
                    cpu: 40,
                    memory: 4096,
                    diskRead: 512,
                    diskWritten: 256,
                    networkReceivedPerSec: 128,
                    networkSentPerSec: 64,
                    command: 'builder --token=never-store',
                    exe: '/bin/builder',
                    user: 'alice',
                },
            ],
            base + 5_000,
        )
        store.recordProcessSample(
            [
                {
                    name: 'Worker',
                    appName: 'Builder',
                    cpu: 60,
                    memory: 8192,
                    diskRead: 100,
                },
            ],
            base + 20_000,
        )
        // Next minute: Builder is absent.
        store.recordProcessSample([{ name: 'Other', cpu: 5, memory: 1024 }], base + MINUTE + 5_000)

        const summary = store.processHistory(base, base + 2 * MINUTE - 1, { name: 'Builder' })
        assert.equal(summary.bucketCount, 2)
        assert.equal(summary.totalSamples, 3)
        assert.equal(summary.selectedEntry.cpuAvg, 50)
        assert.equal(summary.selectedEntry.cpuPeak, 60)
        assert.equal(summary.selectedEntry.memoryPeak, 8192)
        assert.equal(summary.selectedEntry.seenSamples, 2)
        assert.equal(summary.selectedEntry.totalSamples, 3)

        assert.equal(summary.series.length, 2)
        assert.equal(summary.series[0].present, true)
        assert.equal(summary.series[1].present, false)
        assert.equal(summary.series[1].cpuAvg, null)

        // Ensure secret fields were never persisted.
        const serialized = JSON.stringify(summary)
        assert.equal(serialized.includes('never-store'), false)
        assert.equal(serialized.includes('/bin/builder'), false)
        assert.equal(serialized.includes('alice'), false)

        // Old bucket was pruned by the 7-day retention rule.
        const old = store.processHistory(base - 9 * DAY, base - 7 * DAY - MINUTE)
        assert.equal(old.bucketCount, 0)
    } finally {
        store.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

test('local-collector feeds fresh processSample events into process_minutes and ignores denied ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'nodestats-proc-collector-'))
    const stdout = new PassThrough()
    const stdin = new PassThrough()
    const child = Object.assign(new EventEmitter(), { stdout, stdin, killed: false, kill: () => true })
    const collector = createLocalCollector({
        executable: 'nodestats',
        stateDirectory: () => dir,
        forward: () => undefined,
        spawnProcess: () => child,
    })

    try {
        collector.setEnabled(true)
        const t0 = Date.UTC(2026, 11, 24, 15, 0, 10)
        stdout.write(
            JSON.stringify({
                sample: { at: new Date(t0).toISOString(), metrics: [] },
                processSample: {
                    status: 'ok',
                    collectedAt: new Date(t0).toISOString(),
                    processes: [{ name: 'ephemeral-task', cpu: 72, memory: 2048 }],
                },
            }) + '\n',
        )
        stdout.write(
            JSON.stringify({
                sample: { at: new Date(t0 + 10_000).toISOString(), metrics: [] },
                processSample: {
                    status: 'denied',
                    collectedAt: new Date(t0 + 10_000).toISOString(),
                    processes: [{ name: 'denied-task', cpu: 99, memory: 4096 }],
                },
            }) + '\n',
        )
        await new Promise((resolve) => setTimeout(resolve, 40))

        const history = collector.processHistory(t0 - MINUTE, t0 + MINUTE)
        assert.equal(history.totalSamples, 1)
        assert.equal(history.entries.length, 1)
        assert.equal(history.entries[0].name, 'ephemeral-task')
    } finally {
        collector.close()
        rmSync(dir, { recursive: true, force: true })
    }
})
