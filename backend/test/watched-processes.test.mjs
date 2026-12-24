import assert from 'node:assert/strict'
import test from 'node:test'
import { MonitorSampleSchema, WATCHED_PROCESSES_LIMIT } from '@fullstack-starter/shared'
import { MemoryHistory } from '../dist/monitor/anomaly/memory-history.js'
import { MonitorService, normalizeProcessWatches } from '../dist/monitor/monitor.service.js'

const NODE_ID = '33333333-3333-4333-8333-333333333333'
const AUTH = 'Bearer ns_' + 'c'.repeat(64)

function createHarness({ platform = 'linux', workload = null, anomalyWatches = [] } = {}) {
    let sampleAt = null
    const recorded = []

    const client = {
        async query(sql, params = []) {
            const q = sql.replace(/\s+/g, ' ').trim()
            if (q.startsWith('SELECT id,platform,workload,task_state,sample_at,refresh_interval_ms,')) {
                return {
                    rowCount: 1,
                    rows: [
                        {
                            id: NODE_ID,
                            user_id: 'user-1',
                            platform,
                            workload,
                            task_state: null,
                            sample_at: sampleAt,
                            refresh_interval_ms: null,
                        },
                    ],
                }
            }
            if (q.startsWith('SELECT process_name FROM monitor_anomaly_watch')) {
                const limit = params[1] ?? anomalyWatches.length
                return {
                    rowCount: Math.min(anomalyWatches.length, limit),
                    rows: anomalyWatches.slice(0, limit).map((process_name) => ({ process_name })),
                }
            }
            if (q.startsWith('INSERT INTO monitor_sample')) {
                return { rowCount: 1, rows: [] }
            }
            if (q.startsWith('UPDATE monitor_node SET last_seen=now(), sample_at=$2')) {
                sampleAt = params[1].toISOString()
                return { rowCount: 1, rows: [] }
            }
            return { rowCount: 1, rows: [] }
        },
        release() {},
    }

    const pool = {
        connect: async () => client,
        query: (sql, params) => client.query(sql, params),
    }
    const quota = { remember() {}, forget() {}, setInterval() {} }
    const control = { handleSample: async () => ({}), capabilityView: () => undefined, taskJob: async () => null }
    const sections = { ingest: async () => {} }
    const store = {
        watchedProcesses: async () => new Set(anomalyWatches),
        record: async (nodeId, at, readings) => {
            recorded.push({ nodeId, at, readings })
        },
    }
    const memoryHistory = new MemoryHistory(store)
    const service = new MonitorService({ pool }, quota, control, sections, memoryHistory)
    const makeSample = (offsetMs, extra = {}) =>
        MonitorSampleSchema.parse({
            at: new Date(Date.now() + offsetMs).toISOString(),
            metrics: [{ key: 'cpu.usage', label: 'CPU', unit: '%', value: 10, group: 'cpu' }],
            ...extra,
        })

    return { service, makeSample, recorded }
}

test('normalizeProcessWatches deduplicates, drops invalid names, preserves order, and caps at 20', () => {
    const input = [
        '',
        '   ',
        'postgres',
        'node',
        'postgres',
        'x'.repeat(121),
        ...Array.from({ length: 25 }, (_, i) => `svc-${i}`),
    ]
    const result = normalizeProcessWatches(input)
    assert.equal(result.length, WATCHED_PROCESSES_LIMIT)
    assert.equal(result[0], 'postgres')
    assert.equal(result[1], 'node')
    assert.equal(result[2], 'svc-0')
    assert.equal(result[19], 'svc-17')
})

test('ingest omits processWatches when empty and returns capped deduplicated names including extra providers', async () => {
    const empty = createHarness()
    assert.deepEqual(await empty.service.ingest(AUTH, empty.makeSample(0)), { ok: true })

    const populated = createHarness({ anomalyWatches: ['postgres', 'postgres', 'redis'] })
    populated.service.registerProcessWatchProvider(async () => [
        'redis',
        'worker',
        ...Array.from({ length: 25 }, (_, i) => `rule-${i}`),
    ])
    const res = await populated.service.ingest(AUTH, populated.makeSample(0))
    assert.equal(res.ok, true)
    assert.equal(res.processWatches.length, WATCHED_PROCESSES_LIMIT)
    assert.deepEqual(res.processWatches.slice(0, 4), ['postgres', 'redis', 'worker', 'rule-0'])

    // Duplicate timestamp reply still delivers the watch list.
    const dup = await populated.service.ingest(AUTH, populated.makeSample(0))
    assert.equal(dup.processWatches?.length, WATCHED_PROCESSES_LIMIT)

    // Non-host workload nodes omit processWatches.
    const container = createHarness({ platform: 'docker', workload: 'app/web', anomalyWatches: ['postgres'] })
    assert.deepEqual(await container.service.ingest(AUTH, container.makeSample(0)), { ok: true })
})

test('MemoryHistory records quiet watched process from watchedProcesses even without processSample or tasks', async () => {
    const h = createHarness({ anomalyWatches: ['postgres'] })
    const sample = h.makeSample(0, {
        watchedProcesses: {
            tier: 'medium',
            status: 'ok',
            collectedAt: new Date().toISOString(),
            intervalMs: 10_000,
            complete: true,
            processes: [
                {
                    name: 'postgres',
                    instances: 2,
                    cpu: 0.4,
                    memory: 512 * 1024 * 1024,
                    oldestStarted: '100',
                    newestStarted: '250',
                    starts: 0,
                },
            ],
        },
    })
    await h.service.ingest(AUTH, sample)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(h.recorded.length, 1)
    assert.equal(h.recorded[0].readings.length, 1)
    assert.equal(h.recorded[0].readings[0].subject.name, 'postgres')
    assert.equal(h.recorded[0].readings[0].bytes, 512 * 1024 * 1024)
    assert.equal(h.recorded[0].readings[0].epoch, '250')
})
