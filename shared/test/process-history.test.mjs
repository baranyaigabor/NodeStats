import assert from 'node:assert/strict'
import test from 'node:test'
import {
    PROCESS_HISTORY_MAX_ENTRIES,
    PROCESS_SAMPLE_SELECTION,
    ProcessHistoryQuerySchema,
    ProcessHistoryResponseSchema,
    ProcessSampleSchema,
    mergeProcessSampleIntoBucket,
    processHistoryBucketStartMs,
    summarizeProcessHistoryBuckets,
} from '../dist/index.js'

const MINUTE = 60_000
const T0 = Date.UTC(2026, 11, 24, 14, 32, 15)

test('ProcessSampleSchema accepts both legacy (no selection) and new (with selection) payloads', () => {
    const baseProcess = {
        pid: 123,
        started: '987654',
        name: 'worker',
        cpu: 12.5,
        memory: 1024,
        canQuit: true,
    }
    const legacy = ProcessSampleSchema.parse({ limit: 25, processes: [baseProcess] })
    assert.equal(legacy.selection, undefined)
    assert.equal(legacy.limit, 25)

    const current = ProcessSampleSchema.parse({
        limit: 60,
        selection: PROCESS_SAMPLE_SELECTION,
        processes: [baseProcess],
    })
    assert.deepEqual(current.selection, { cpu: 25, memory: 15, disk: 10, network: 10 })
})

test('mergeProcessSampleIntoBucket groups by appName || name, strips sensitive fields, and averages over seenSamples', () => {
    const bucketStart = processHistoryBucketStartMs(T0)
    const sample1 = [
        {
            pid: 1,
            started: '10',
            name: 'Chrome Helper',
            appName: 'Google Chrome',
            cpu: 20,
            memory: 500,
            diskRead: 100,
            diskWritten: 50,
            networkReceivedPerSec: 10,
            networkSentPerSec: 20,
            exe: '/Applications/Google Chrome.app/Contents/MacOS/Chrome',
            command: 'Chrome --token=super-secret',
            user: 'alice',
        },
        {
            pid: 2,
            started: '11',
            name: 'Chrome Renderer',
            appName: 'Google Chrome',
            cpu: 10,
            memory: 300,
            diskRead: 0,
            diskWritten: 50,
            networkReceivedPerSec: 5,
            networkSentPerSec: 5,
            command: '--api-key=secret',
            user: 'alice',
        },
        {
            pid: 3,
            started: '12',
            name: 'compiler',
            cpu: 40,
            memory: 200,
            diskRead: 1000,
            diskWritten: 500,
            user: 'bob',
        },
    ]

    const bucket1 = mergeProcessSampleIntoBucket(T0, null, sample1)
    assert.equal(bucket1.bucketStartMs, bucketStart)
    assert.equal(bucket1.sampleCount, 1)
    assert.equal(bucket1.rows.length, 2)

    // Privacy invariant (Decision D4): only the 8 aggregate fields are retained.
    for (const row of bucket1.rows) {
        assert.deepEqual(Object.keys(row).sort(), [
            'cpuAvg',
            'cpuPeak',
            'diskBytes',
            'maxProcesses',
            'memoryPeak',
            'name',
            'networkBytes',
            'seenSamples',
        ])
    }

    const chrome1 = bucket1.rows.find((row) => row.name === 'Google Chrome')
    assert.deepEqual(chrome1, {
        name: 'Google Chrome',
        cpuAvg: 30,
        cpuPeak: 30,
        memoryPeak: 800,
        diskBytes: 200,
        networkBytes: 40,
        maxProcesses: 2,
        seenSamples: 1,
    })

    // Second sample: only Google Chrome appears (compiler is absent).
    const bucket2 = mergeProcessSampleIntoBucket(T0 + 10_000, bucket1, [
        {
            pid: 1,
            started: '10',
            name: 'Chrome Helper',
            appName: 'Google Chrome',
            cpu: 50,
            memory: 900,
            diskRead: 100,
            diskWritten: 0,
            networkReceivedPerSec: 30,
            networkSentPerSec: 0,
        },
    ])
    assert.equal(bucket2.sampleCount, 2)

    const chrome2 = bucket2.rows.find((row) => row.name === 'Google Chrome')
    assert.deepEqual(chrome2, {
        name: 'Google Chrome',
        cpuAvg: 40, // (30 + 50) / 2
        cpuPeak: 50,
        memoryPeak: 900,
        diskBytes: 300,
        networkBytes: 70,
        maxProcesses: 2,
        seenSamples: 2,
    })

    // compiler's average is over its own seenSamples (1), NOT diluted by sampleCount (2).
    const compiler2 = bucket2.rows.find((row) => row.name === 'compiler')
    assert.equal(compiler2.seenSamples, 1)
    assert.equal(compiler2.cpuAvg, 40)
})

test('mergeProcessSampleIntoBucket caps rows at 40 while preserving top memory, disk, and network consumers', () => {
    const processes = []
    for (let i = 1; i <= 50; i++) {
        processes.push({ name: `cpu-${i}`, cpu: i, memory: 100, diskRead: 0, networkReceivedPerSec: 0 })
    }
    processes.push({ name: 'mem-hog', cpu: 0, memory: 999_999_999, diskRead: 0, networkReceivedPerSec: 0 })
    processes.push({ name: 'disk-hog', cpu: 0, memory: 100, diskRead: 888_888_888, networkReceivedPerSec: 0 })
    processes.push({ name: 'net-hog', cpu: 0, memory: 100, diskRead: 0, networkReceivedPerSec: 777_777_777 })

    const bucket = mergeProcessSampleIntoBucket(T0, null, processes)
    assert.equal(bucket.rows.length, PROCESS_HISTORY_MAX_ENTRIES)
    const names = new Set(bucket.rows.map((row) => row.name))
    assert.ok(names.has('cpu-50'))
    assert.ok(names.has('mem-hog'))
    assert.ok(names.has('disk-hog'))
    assert.ok(names.has('net-hog'))
})

test('summarizeProcessHistoryBuckets computes weighted averages and marks missing minutes as present: false (never zero)', () => {
    const m0 = processHistoryBucketStartMs(T0)
    const m1 = m0 + MINUTE
    const m2 = m1 + MINUTE

    const buckets = [
        {
            bucketStartMs: m0,
            sampleCount: 6,
            rows: [
                {
                    name: 'short-job',
                    cpuAvg: 80,
                    cpuPeak: 95,
                    memoryPeak: 1024,
                    diskBytes: 500,
                    networkBytes: 0,
                    maxProcesses: 1,
                    seenSamples: 2,
                },
            ],
        },
        {
            bucketStartMs: m1,
            sampleCount: 6,
            rows: [
                {
                    name: 'steady',
                    cpuAvg: 15,
                    cpuPeak: 20,
                    memoryPeak: 2048,
                    diskBytes: 0,
                    networkBytes: 100,
                    maxProcesses: 2,
                    seenSamples: 6,
                },
            ],
        },
        {
            bucketStartMs: m2,
            sampleCount: 6,
            rows: [
                {
                    name: 'short-job',
                    cpuAvg: 20,
                    cpuPeak: 30,
                    memoryPeak: 4096,
                    diskBytes: 250,
                    networkBytes: 0,
                    maxProcesses: 3,
                    seenSamples: 1,
                },
            ],
        },
    ]

    const summary = summarizeProcessHistoryBuckets(buckets, {
        fromMs: m0,
        toMs: m2 + MINUTE - 1,
        name: 'short-job',
    })
    assert.equal(summary.totalSamples, 18)
    assert.equal(summary.bucketCount, 3)
    assert.equal(summary.selectedName, 'short-job')
    // Weighted average: (80*2 + 20*1) / 3 = 60
    assert.equal(summary.selectedEntry.cpuAvg, 60)
    assert.equal(summary.selectedEntry.cpuPeak, 95)
    assert.equal(summary.selectedEntry.memoryPeak, 4096)
    assert.equal(summary.selectedEntry.seenSamples, 3)
    assert.equal(summary.selectedEntry.totalSamples, 18)
    assert.equal(summary.selectedEntry.minutesSeen, 2)

    assert.equal(summary.series.length, 3)
    assert.equal(summary.series[0].present, true)
    assert.equal(summary.series[1].present, false)
    assert.equal(summary.series[1].cpuAvg, null)
    assert.equal(summary.series[1].memoryPeak, null)
    assert.equal(summary.series[1].diskBytes, null)
    assert.equal(summary.series[1].networkBytes, null)
    assert.equal(summary.series[2].present, true)

    // Validates against the exported response schema.
    const parsed = ProcessHistoryResponseSchema.parse(summary)
    assert.equal(parsed.entries.length, 2)

    // Query schema accepts ISO strings and validates bounds.
    const q = ProcessHistoryQuerySchema.parse({
        from: new Date(m0).toISOString(),
        to: new Date(m2).toISOString(),
        name: 'short-job',
    })
    assert.equal(q.name, 'short-job')
})
