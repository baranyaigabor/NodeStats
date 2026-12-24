import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MonitorSampleSchema, alertDeliverySource, alertRuleFamily } from '@fullstack-starter/shared'
import { formatAlertEvent } from '../dist/monitor/alerts/alert-message.js'
import {
    bucketStart,
    memoryHistoryPolicyFromEnvironment,
    retentionCoversWindow,
} from '../dist/monitor/anomaly/memory-history-policy.js'
import {
    processMemoryReadings,
    processSubjectId,
    sampleProcessMemoryReadings,
    sampleProcesses,
    watchedProcessMemoryReadings,
    workloadMemoryReadings,
} from '../dist/monitor/anomaly/memory-readings.js'

const MIB = 1024 ** 2
const container = 'workload.docker.0123456789ab'

function metric(key, value, unit = 'B', extra = {}) {
    return { key, label: extra.label ?? key, unit, value, group: 'memory', ...extra }
}

const metrics = [
    metric(container + '.present', 1, '', { label: 'api', group: 'system' }),
    metric(container + '.memory.used', 400 * MIB),
    metric(container + '.memory.limit', 1024 * MIB),
    metric(container + '.storage.coverage.expected', 3, 'count', { group: 'storage' }),
    metric('workload.docker.aaaaaaaaaaaa.memory.used', null, 'B', { reason: 'unavailable' }),
    metric('workload.docker.bbbbbbbbbbbb.memory.used', 12 * MIB),
    metric('workload.vm.cccccccccccc.memory.used', 99 * MIB),
    metric('workload.docker.dddddddddddd.memory.used', 5, '%'),
    metric('workload.docker.eeeeeeeeeeee.memory.used', -4),
    metric('memory.used', 8000 * MIB),
]

test('workload memory comes from known byte readings only', () => {
    const readings = workloadMemoryReadings(metrics, 64)
    assert.deepEqual(
        readings.map(({ subject }) => subject.id),
        [container, 'workload.docker.bbbbbbbbbbbb'],
    )
    assert.deepEqual(readings[0], {
        subject: { kind: 'workload', id: container, name: 'api' },
        bytes: 400 * MIB,
        epoch: '',
        limitBytes: 1024 * MIB,
        replicas: 3,
    })
    assert.equal(readings[1].limitBytes, null)
    assert.equal(readings[1].replicas, null)
    assert.equal(readings[1].subject.name, 'workload.docker.bbbbbbbbbbbb')
})

test('the largest workloads are kept when a node reports more than the cap', () => {
    const readings = workloadMemoryReadings(metrics, 1)
    assert.deepEqual(
        readings.map(({ subject }) => subject.id),
        [container],
    )
})

const processes = [
    { pid: 40, started: '1700000000', name: 'java', memory: 900 * MIB },
    { pid: 12, started: '1700000500', name: 'java', memory: 900 * MIB },
    { pid: 7, started: '1700000900', name: 'java', memory: 200 * MIB },
    { pid: 99, started: '1700001000', name: 'nginx', memory: 50 * MIB },
]

test('a watched process is followed by its largest instance and keyed by its start identifier', () => {
    const readings = processMemoryReadings(processes, new Set(['java']))
    assert.equal(readings.length, 1)
    assert.deepEqual(readings[0].subject, { kind: 'process', id: processSubjectId('java'), name: 'java' })
    assert.equal(readings[0].epoch, '1700000500')
    assert.equal(readings[0].bytes, 900 * MIB)
})

test('a watched process that is missing from a partial snapshot yields no reading instead of a zero', () => {
    assert.deepEqual(processMemoryReadings(processes, new Set(['redis'])), [])
    assert.deepEqual(processMemoryReadings([], new Set(['java'])), [])
})

test('process subject ids are stable, bounded and distinct for similar names', () => {
    assert.equal(processSubjectId('java'), processSubjectId('java'))
    assert.notEqual(processSubjectId('my app'), processSubjectId('my_app'))
    assert.ok(processSubjectId('x'.repeat(500)).length <= 192)
    assert.match(processSubjectId('Chrome Helper (GPU).exe'), /^process\.[a-z0-9._-]+\.[0-9a-f]{8}$/)
})

test('the fresh process snapshot of the agent section wins over the task manager list', () => {
    const base = {
        at: '2026-01-01T00:00:00Z',
        metrics: [metric('cpu.usage', 5, '%', { group: 'cpu' })],
    }
    const entry = (pid, name, memory) => ({ pid, started: String(pid), name, cpu: 0, memory, canQuit: false })
    const section = { partial: true, processes: [entry(1, 'a', 1)] }
    const tasks = { processes: [entry(2, 'b', 2)] }
    assert.equal(sampleProcesses(MonitorSampleSchema.parse({ ...base, processSample: section, tasks }))[0].name, 'a')
    assert.equal(sampleProcesses(MonitorSampleSchema.parse({ ...base, tasks }))[0].name, 'b')
    assert.deepEqual(sampleProcesses(MonitorSampleSchema.parse(base)), [])
})

test('a stale or denied process section is never replayed as a new reading', () => {
    const base = {
        at: '2026-01-01T00:00:00Z',
        metrics: [metric('cpu.usage', 5, '%', { group: 'cpu' })],
    }
    const entry = { pid: 1, started: '1', name: 'a', cpu: 0, memory: 1, canQuit: false }
    for (const status of ['stale', 'denied', 'unsupported', 'unknown']) {
        const sample = MonitorSampleSchema.parse({ ...base, processSample: { status, processes: [entry] } })
        assert.deepEqual(sampleProcesses(sample), [], status)
    }
    const current = MonitorSampleSchema.parse({ ...base, processSample: { status: 'ok', processes: [entry] } })
    assert.equal(sampleProcesses(current).length, 1)
})

test('a malformed process section is ignored and never rejects the sample', () => {
    const parsed = MonitorSampleSchema.parse({
        at: '2026-01-01T00:00:00Z',
        metrics: [metric('cpu.usage', 5, '%', { group: 'cpu' })],
        processSample: { processes: 'not a list' },
    })
    assert.equal(parsed.processSample, undefined)
})

test('the policy has safe defaults and names the offending variable', () => {
    const policy = memoryHistoryPolicyFromEnvironment({})
    assert.deepEqual(policy, {
        retentionMs: 24 * 3_600_000,
        sampleIntervalMs: 60_000,
        maxPointsPerSubject: 2000,
        maxSubjectsPerNode: 64,
    })
    assert.throws(
        () => memoryHistoryPolicyFromEnvironment({ NODESTATS_ANOMALY_RETENTION_HOURS: '2' }),
        /NODESTATS_ANOMALY_RETENTION_HOURS/,
    )
    assert.throws(
        () =>
            memoryHistoryPolicyFromEnvironment({
                NODESTATS_ANOMALY_RETENTION_HOURS: '168',
                NODESTATS_ANOMALY_SAMPLE_SECONDS: '30',
            }),
        /NODESTATS_ANOMALY_MAX_POINTS/,
    )
    assert.equal(memoryHistoryPolicyFromEnvironment({ NODESTATS_ANOMALY_MAX_POINTS: '' }).maxPointsPerSubject, 2000)
})

test('the retention must cover the window and buckets are aligned to the sample spacing', () => {
    const policy = memoryHistoryPolicyFromEnvironment({})
    assert.equal(retentionCoversWindow(policy, 24), true)
    assert.equal(retentionCoversWindow(policy, 25), false)
    assert.equal(bucketStart(120_000 + 59_999, policy), 120_000)
})

test('memory growth is a server only rule family with its own label', () => {
    const rule = 'memory_growth:' + container
    assert.equal(alertRuleFamily(rule), 'memory_growth')
    assert.equal(alertDeliverySource({ account: 'user', serverEvaluation: false, rule }), 'server')
    assert.equal(alertDeliverySource({ account: null, serverEvaluation: true, rule }), 'local')
    assert.equal(alertDeliverySource({ account: 'user', serverEvaluation: false, rule: 'cpu' }), 'local')
    const message = formatAlertEvent({
        rule,
        transition: 'firing',
        cause: 'condition',
        nodeName: 'web-1',
        detail: 'api memory grows 120.0 MiB/h over 6 h (R² 1.00, 361 samples, 100% coverage).',
    })
    assert.equal(message.title, 'Sustained memory growth alert')
    assert.match(message.body, /^web-1 · api memory grows/)
})

test('watchedProcesses is preferred for memory readings and falls back cleanly to processSample', () => {
    const base = {
        at: '2026-12-24T12:00:00Z',
        metrics: [metric('cpu.usage', 5, '%', { group: 'cpu' })],
    }
    const entry = (pid, name, memory) => ({ pid, started: String(pid), name, cpu: 0, memory, canQuit: false })
    const sample = MonitorSampleSchema.parse({
        ...base,
        processSample: { status: 'ok', processes: [entry(1, 'postgres', 100 * MIB), entry(2, 'redis', 50 * MIB)] },
        watchedProcesses: {
            status: 'ok',
            complete: true,
            processes: [
                {
                    name: 'postgres',
                    instances: 2,
                    cpu: 1.5,
                    memory: 350 * MIB,
                    oldestStarted: '10',
                    newestStarted: '42',
                    starts: 0,
                },
                {
                    name: 'stopped',
                    instances: 0,
                    cpu: 0,
                    memory: 0,
                    starts: 0,
                },
            ],
        },
    })

    const { readings, covered } = watchedProcessMemoryReadings(
        sample.watchedProcesses.processes,
        new Set(['postgres', 'stopped']),
    )
    assert.deepEqual([...covered].sort(), ['postgres', 'stopped'])
    assert.equal(readings.length, 1)
    assert.equal(readings[0].bytes, 350 * MIB)
    assert.equal(readings[0].epoch, '42')

    // postgres comes from watchedProcesses, redis falls back to processSample, stopped stays empty.
    const combined = sampleProcessMemoryReadings(sample, new Set(['postgres', 'redis', 'stopped']))
    const byName = new Map(combined.map((item) => [item.subject.name, item]))
    assert.equal(byName.get('postgres')?.bytes, 350 * MIB)
    assert.equal(byName.get('postgres')?.epoch, '42')
    assert.equal(byName.get('redis')?.bytes, 50 * MIB)
    assert.equal(byName.has('stopped'), false)

    // Stopped process reported by watchedProcesses must not fall back to a stale processSample row.
    const stoppedSample = MonitorSampleSchema.parse({
        ...base,
        processSample: { status: 'ok', processes: [entry(9, 'postgres', 80 * MIB)] },
        watchedProcesses: {
            status: 'ok',
            complete: true,
            processes: [{ name: 'postgres', instances: 0, cpu: 0, memory: 0, starts: 0 }],
        },
    })
    assert.deepEqual(sampleProcessMemoryReadings(stoppedSample, new Set(['postgres'])), [])

    // Denied or stale watchedProcesses falls back to processSample for older/partial behavior.
    const deniedSample = MonitorSampleSchema.parse({
        ...base,
        processSample: { status: 'ok', processes: [entry(9, 'postgres', 80 * MIB)] },
        watchedProcesses: { status: 'denied' },
    })
    assert.equal(sampleProcessMemoryReadings(deniedSample, new Set(['postgres']))[0]?.bytes, 80 * MIB)
})
