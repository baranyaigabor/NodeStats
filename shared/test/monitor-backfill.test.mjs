import assert from 'node:assert/strict'
import test from 'node:test'
import {
    MONITOR_BACKFILL_MAX_SAMPLES,
    MonitorBackfillRequestSchema,
    MonitorBackfillResultSchema,
    MonitorBackfillSampleSchema,
    MonitorBacklogStatusSchema,
    MonitorSampleSchema,
} from '../dist/monitor.js'

const metric = (key = 'cpu.usage', value = 42) => ({
    key,
    label: key,
    unit: '%',
    value,
    group: 'cpu',
})

const sample = (offsetSeconds = 0, overrides = {}) => ({
    at: new Date(Date.parse('2026-12-24T12:00:00Z') + offsetSeconds * 1000).toISOString(),
    metrics: [metric()],
    ...overrides,
})

test('MonitorBackfillSampleSchema accepts at + metrics only and enforces unique metric keys', () => {
    const parsed = MonitorBackfillSampleSchema.parse(sample())
    assert.equal(parsed.metrics.length, 1)

    assert.equal(MonitorBackfillSampleSchema.safeParse(sample(0, { tasks: { processes: [] } })).success, false)
    assert.equal(MonitorBackfillSampleSchema.safeParse(sample(0, { workloadControl: {} })).success, false)
    assert.equal(MonitorBackfillSampleSchema.safeParse(sample(0, { sections: {} })).success, false)
    assert.equal(MonitorBackfillSampleSchema.safeParse(sample(0, { desktopApp: true })).success, false)
    assert.equal(
        MonitorBackfillSampleSchema.safeParse(sample(0, { metrics: [metric('cpu.usage', 1), metric('cpu.usage', 2)] }))
            .success,
        false,
    )
})

test('MonitorBackfillRequestSchema enforces segmentId format, max 60 samples, and strict fields', () => {
    const valid = MonitorBackfillRequestSchema.parse({
        segmentId: 'seg_2026-abc123',
        samples: Array.from({ length: MONITOR_BACKFILL_MAX_SAMPLES }, (_, i) => sample(i * 10)),
    })
    assert.equal(valid.samples.length, 60)

    assert.equal(MonitorBackfillRequestSchema.safeParse({ segmentId: '', samples: [sample()] }).success, false)
    assert.equal(MonitorBackfillRequestSchema.safeParse({ segmentId: '../escape', samples: [sample()] }).success, false)
    assert.equal(MonitorBackfillRequestSchema.safeParse({ segmentId: 'seg-1', samples: [] }).success, false)
    assert.equal(
        MonitorBackfillRequestSchema.safeParse({
            segmentId: 'seg-1',
            samples: Array.from({ length: MONITOR_BACKFILL_MAX_SAMPLES + 1 }, (_, i) => sample(i * 10)),
        }).success,
        false,
    )
    assert.equal(
        MonitorBackfillRequestSchema.safeParse({ segmentId: 'seg-1', samples: [sample()], extra: true }).success,
        false,
    )
})

test('MonitorBackfillResultSchema validates accepted and duplicate responses', () => {
    assert.deepEqual(MonitorBackfillResultSchema.parse({ status: 'accepted', stored: 3, duplicate: 1, rejected: 2 }), {
        status: 'accepted',
        stored: 3,
        duplicate: 1,
        rejected: 2,
    })
    assert.deepEqual(MonitorBackfillResultSchema.parse({ status: 'duplicate', stored: 0, duplicate: 5, rejected: 0 }), {
        status: 'duplicate',
        stored: 0,
        duplicate: 5,
        rejected: 0,
    })
    assert.equal(
        MonitorBackfillResultSchema.safeParse({ status: 'partial', stored: 1, duplicate: 0, rejected: 0 }).success,
        false,
    )
})

test('MonitorBacklogStatusSchema is optional and validated on MonitorSampleSchema', () => {
    const baseSample = {
        at: '2026-12-24T12:00:00Z',
        metrics: [metric()],
        sections: {},
    }
    assert.equal(MonitorSampleSchema.safeParse(baseSample).success, true)

    const withStatus = MonitorSampleSchema.parse({
        ...baseSample,
        backlog: {
            pendingSegments: 3,
            pendingSamples: 120,
            oldestAt: '2026-12-24T09:00:00Z',
            uploading: true,
        },
    })
    assert.deepEqual(withStatus.backlog, {
        pendingSegments: 3,
        pendingSamples: 120,
        oldestAt: '2026-12-24T09:00:00Z',
        uploading: true,
    })

    assert.equal(
        MonitorBacklogStatusSchema.safeParse({
            pendingSegments: -1,
            pendingSamples: 0,
        }).success,
        false,
    )
    assert.equal(
        MonitorSampleSchema.safeParse({
            ...baseSample,
            backlog: { pendingSegments: 1, pendingSamples: 5, oldestAt: 'not-a-date' },
        }).success,
        false,
    )
})
