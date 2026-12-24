import assert from 'node:assert/strict'
import test from 'node:test'
import {
    MONITOR_TASK_LIST_MAX_BYTES,
    MONITOR_TASK_LIST_MAX_AGE_MS,
    MONITOR_TASK_LIST_MAX_PROCESSES,
    MONITOR_TASK_VIEWER_LEASE_SECONDS,
    MonitorIngestResultSchema,
    MonitorSampleSchema,
    MonitorTaskListProcessSchema,
    MonitorTaskListSchema,
    MonitorTasksSchema,
    RESERVED_SECTION_NAMES,
} from '../dist/index.js'

const sampleProcess = {
    pid: 42,
    started: '123456',
    name: 'worker',
    cpu: 12.5,
    memory: 4096,
    canQuit: true,
    status: 'Running',
    user: 'alice',
    parentPid: 1,
    virtualMemory: 65536,
    exe: '/usr/bin/worker',
    command: '/usr/bin/worker --flag',
}

const sampleTotals = {
    count: 350,
    running: 4,
    sleeping: 340,
    cpu: 42.5,
    memory: 1_048_576,
}

test('taskList constants and reserved section name match contract', () => {
    assert.equal(MONITOR_TASK_LIST_MAX_BYTES, 1_048_576)
    assert.equal(MONITOR_TASK_LIST_MAX_PROCESSES, 4096)
    assert.equal(MONITOR_TASK_LIST_MAX_AGE_MS, 60_000)
    assert.equal(MONITOR_TASK_VIEWER_LEASE_SECONDS, 15)
    assert.ok(RESERVED_SECTION_NAMES.includes('taskList'))
})

test('lean taskList process schema strips exe, command, and virtualMemory', () => {
    const parsed = MonitorTaskListProcessSchema.parse(sampleProcess)
    assert.equal(parsed.pid, 42)
    assert.equal(parsed.name, 'worker')
    assert.equal('exe' in parsed, false)
    assert.equal('command' in parsed, false)
    assert.equal('virtualMemory' in parsed, false)
})

test('MonitorTaskListSchema enforces max 4096 rows and MonitorSampleSchema parses taskList tolerantly', () => {
    const valid = MonitorTaskListSchema.parse({
        processes: [sampleProcess],
        totals: sampleTotals,
        truncated: false,
    })
    assert.equal(valid.processes.length, 1)
    assert.equal(valid.totals.count, 350)
    assert.equal('exe' in valid.processes[0], false)

    const tooMany = Array.from({ length: MONITOR_TASK_LIST_MAX_PROCESSES + 1 }, (_, i) => ({
        ...sampleProcess,
        pid: i + 1,
    }))
    assert.equal(
        MonitorTaskListSchema.safeParse({ processes: tooMany, totals: sampleTotals, truncated: true }).success,
        false,
    )

    const baseSample = {
        at: new Date().toISOString(),
        metrics: [{ key: 'cpu.usage', label: 'CPU', unit: '%', value: 10, group: 'cpu' }],
    }
    const withTaskList = MonitorSampleSchema.parse({
        ...baseSample,
        taskList: { processes: [sampleProcess], totals: sampleTotals, truncated: false },
    })
    assert.equal(withTaskList.taskList?.processes.length, 1)

    // Malformed taskList must be dropped rather than rejecting the whole telemetry sample.
    const withBadTaskList = MonitorSampleSchema.parse({
        ...baseSample,
        taskList: { processes: 'invalid' },
    })
    assert.equal(withBadTaskList.taskList, undefined)
})

test('MonitorIngestResultSchema and MonitorTasksSchema keep bidirectional compatibility', () => {
    assert.deepEqual(MonitorIngestResultSchema.parse({ ok: true }), { ok: true })
    assert.deepEqual(MonitorIngestResultSchema.parse({ ok: true, taskList: 'full' }), { ok: true, taskList: 'full' })
    assert.equal(MonitorIngestResultSchema.safeParse({ ok: true, taskList: 'partial' }).success, false)

    const legacy = MonitorTasksSchema.parse({ available: true, processes: [sampleProcess], job: null })
    assert.equal(legacy.complete, undefined)
    assert.equal(legacy.lean, undefined)
    assert.equal(legacy.totals, undefined)

    const full = MonitorTasksSchema.parse({
        available: true,
        processes: [sampleProcess],
        totals: sampleTotals,
        truncated: true,
        complete: true,
        lean: true,
        job: null,
    })
    assert.equal(full.complete, true)
    assert.equal(full.lean, true)
    assert.equal(full.truncated, true)
    assert.equal(full.totals?.count, 350)
})
