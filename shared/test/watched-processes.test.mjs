import assert from 'node:assert/strict'
import test from 'node:test'
import {
    MonitorIngestResultSchema,
    MonitorSampleSchema,
    SAMPLE_SECTION_SCHEMAS,
    WATCHED_PROCESSES_LIMIT,
    WATCHED_PROCESS_NAME_MAX_LEN,
    WATCHED_PROCESSES_SECTION,
    WatchedProcessEntrySchema,
    WatchedProcessesPayloadSchema,
    WatchedProcessesSectionSchema,
} from '../dist/index.js'

test('watchedProcesses constants and section registration match the contract', () => {
    assert.equal(WATCHED_PROCESSES_SECTION, 'watchedProcesses')
    assert.equal(WATCHED_PROCESSES_LIMIT, 20)
    assert.equal(WATCHED_PROCESS_NAME_MAX_LEN, 120)
    assert.equal(Object.hasOwn(SAMPLE_SECTION_SCHEMAS, 'watchedProcesses'), true)
})

test('MonitorIngestResultSchema accepts optional processWatches capped at 20', () => {
    assert.deepEqual(MonitorIngestResultSchema.parse({ ok: true }), { ok: true })
    assert.deepEqual(MonitorIngestResultSchema.parse({ ok: true, processWatches: ['postgres', 'node'] }), {
        ok: true,
        processWatches: ['postgres', 'node'],
    })
    assert.equal(MonitorIngestResultSchema.safeParse({ ok: true, processWatches: [''] }).success, false)
    assert.equal(MonitorIngestResultSchema.safeParse({ ok: true, processWatches: ['x'.repeat(121)] }).success, false)
    assert.equal(
        MonitorIngestResultSchema.safeParse({
            ok: true,
            processWatches: Array.from({ length: 21 }, (_, i) => `svc-${i}`),
        }).success,
        false,
    )
})

test('WatchedProcesses schemas validate valid payloads and reject malformed entries', () => {
    const entry = WatchedProcessEntrySchema.parse({
        name: 'postgres',
        instances: 2,
        cpu: 15.5,
        memory: 1024 * 1024,
        oldestStarted: '100',
        newestStarted: '2500',
        starts: 1,
    })
    assert.equal(entry.instances, 2)

    const absent = WatchedProcessEntrySchema.parse({
        name: 'redis',
        instances: 0,
        cpu: 0,
        memory: 0,
        starts: 0,
    })
    assert.equal(absent.oldestStarted, undefined)
    assert.equal(absent.newestStarted, undefined)

    const payload = WatchedProcessesPayloadSchema.parse({
        complete: true,
        processes: [entry, absent],
    })
    assert.equal(payload.processes.length, 2)

    const section = WatchedProcessesSectionSchema.parse({
        ...payload,
        tier: 'medium',
        status: 'ok',
        collectedAt: '2026-12-24T12:00:00Z',
        partial: false,
        intervalMs: 10_000,
    })
    assert.equal(section.status, 'ok')

    assert.equal(WatchedProcessEntrySchema.safeParse({ ...entry, oldestStarted: 'abc' }).success, false)
    assert.equal(WatchedProcessEntrySchema.safeParse({ ...entry, instances: -1 }).success, false)
    assert.equal(WatchedProcessEntrySchema.safeParse({ ...entry, starts: -1 }).success, false)
    assert.equal(
        WatchedProcessesPayloadSchema.safeParse({
            complete: true,
            processes: Array.from({ length: 21 }, (_, i) => ({
                name: `svc-${i}`,
                instances: 0,
                cpu: 0,
                memory: 0,
                starts: 0,
            })),
        }).success,
        false,
    )
})

test('MonitorSampleSchema parses watchedProcesses tolerantly without rejecting the sample', () => {
    const base = {
        at: '2026-12-24T12:00:00Z',
        metrics: [{ key: 'cpu.usage', label: 'CPU', unit: '%', value: 12, group: 'cpu' }],
    }
    const valid = MonitorSampleSchema.parse({
        ...base,
        watchedProcesses: {
            tier: 'medium',
            status: 'ok',
            collectedAt: '2026-12-24T12:00:00Z',
            intervalMs: 10_000,
            complete: false,
            processes: [
                {
                    name: 'postgres',
                    instances: 1,
                    cpu: 0.5,
                    memory: 4096,
                    oldestStarted: '42',
                    newestStarted: '42',
                    starts: 0,
                },
            ],
        },
    })
    assert.equal(valid.watchedProcesses?.status, 'ok')
    assert.equal(valid.watchedProcesses?.complete, false)

    const denied = MonitorSampleSchema.parse({
        ...base,
        watchedProcesses: { tier: 'medium', status: 'denied', collectedAt: '2026-12-24T12:00:00Z' },
    })
    assert.equal(denied.watchedProcesses?.status, 'denied')

    const malformed = MonitorSampleSchema.parse({
        ...base,
        watchedProcesses: { complete: 'yes', processes: 'nope' },
    })
    assert.equal(malformed.watchedProcesses, undefined)
})
