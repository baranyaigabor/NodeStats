import assert from 'node:assert/strict'
import test from 'node:test'
import { UnauthorizedException } from '@nestjs/common'
import {
    MONITOR_BACKFILL_MAX_AGE_MS,
    MONITOR_BACKFILL_MAX_FUTURE_MS,
    MonitorBackfillRequestSchema,
    MonitorSampleSchema,
} from '@fullstack-starter/shared'
import { filterSampleReadings, MonitorService } from '../dist/monitor/monitor.service.js'
import {
    BACKFILL_RECEIPT_RETENTION_HOURS,
    expireBackfillReceipts,
    rollupSteps,
} from '../dist/monitor/rollup/rollup-steps.js'
import { RateLimitGuard } from '../dist/rate-limit/rate-limit.guard.js'

const AUTH_HEADER = 'Bearer ns_' + 'b'.repeat(64)

function createBackfillHarness({ refreshIntervalMs = null } = {}) {
    const receipts = new Map()
    const rawSamples = new Map()
    const nodeState = {
        id: '11111111-1111-4111-8111-111111111111',
        platform: 'linux',
        workload: null,
        task_state: { at: 1234, processes: [{ pid: 1 }] },
        sample_at: '2026-12-24T12:00:00.000Z',
        last_seen: '2026-12-24T12:00:00.000Z',
        refresh_interval_ms: refreshIntervalMs,
        metrics: [{ key: 'cpu.usage', value: 10 }],
    }
    const sideEffects = {
        nodeUpdates: 0,
        memoryHistoryCalls: 0,
        sectionIngestCalls: 0,
        controlHandleCalls: 0,
        sampleInserts: 0,
    }
    const transactions = []
    let txOpen = false

    const client = {
        async query(sql, params = []) {
            const q = sql.replace(/\s+/g, ' ').trim()
            if (q === 'BEGIN') {
                txOpen = true
                transactions.push('BEGIN')
                return { rowCount: 0, rows: [] }
            }
            if (q === 'COMMIT') {
                txOpen = false
                transactions.push('COMMIT')
                return { rowCount: 0, rows: [] }
            }
            if (q === 'ROLLBACK') {
                txOpen = false
                transactions.push('ROLLBACK')
                return { rowCount: 0, rows: [] }
            }
            if (q.startsWith('SELECT id,refresh_interval_ms FROM monitor_node WHERE token_hash=$1')) {
                return {
                    rowCount: 1,
                    rows: [{ id: nodeState.id, refresh_interval_ms: nodeState.refresh_interval_ms }],
                }
            }
            if (q.startsWith('SELECT id,platform,workload,task_state,sample_at,refresh_interval_ms,')) {
                return { rowCount: 1, rows: [{ ...nodeState }] }
            }
            if (q.startsWith('INSERT INTO monitor_backfill_receipt')) {
                assert.equal(txOpen, true, 'receipt insert must run inside transaction')
                const key = `${params[0]}:${params[1]}`
                if (receipts.has(key)) return { rowCount: 0, rows: [] }
                receipts.set(key, {
                    nodeId: params[0],
                    segmentId: params[1],
                    earliestAt: null,
                    latestAt: null,
                    storedCount: null,
                })
                return { rowCount: 1, rows: [] }
            }
            if (q.startsWith('UPDATE monitor_backfill_receipt')) {
                assert.equal(txOpen, true, 'receipt window update must run inside transaction')
                const key = `${params[0]}:${params[1]}`
                const existing = receipts.get(key)
                if (!existing) return { rowCount: 0, rows: [] }
                existing.earliestAt = params[2]
                existing.latestAt = params[3]
                existing.storedCount = params[4]
                return { rowCount: 1, rows: [] }
            }
            if (q.startsWith('SELECT earliest_at AS "from", latest_at AS "to", stored_count AS samples')) {
                const [nodeId, start, end] = params
                const rows = [...receipts.values()]
                    .filter(
                        (r) =>
                            r.nodeId === nodeId &&
                            r.storedCount > 0 &&
                            r.earliestAt &&
                            r.latestAt &&
                            r.latestAt >= start &&
                            r.earliestAt <= end,
                    )
                    .sort((a, b) => a.earliestAt.getTime() - b.earliestAt.getTime())
                    .map((r) => ({ from: r.earliestAt, to: r.latestAt, samples: r.storedCount }))
                return { rowCount: rows.length, rows }
            }
            if (q.startsWith('SELECT id,refresh_interval_ms FROM monitor_node WHERE id=$1 AND user_id=$2')) {
                return {
                    rowCount: 1,
                    rows: [{ id: nodeState.id, refresh_interval_ms: nodeState.refresh_interval_ms }],
                }
            }
            if (q.startsWith('SELECT sample_at AS at,metrics,refresh_interval_ms AS "refreshIntervalMs"')) {
                return {
                    rowCount: 1,
                    rows: [
                        {
                            at: nodeState.sample_at,
                            metrics: nodeState.metrics,
                            refreshIntervalMs: nodeState.refresh_interval_ms,
                        },
                    ],
                }
            }
            if (q.startsWith('SELECT (SELECT COALESCE(json_agg(n')) {
                return {
                    rowCount: 1,
                    rows: [
                        {
                            nodes: [
                                {
                                    id: nodeState.id,
                                    name: 'web-1',
                                    platform: nodeState.platform,
                                    workload: null,
                                    hostname: 'web-1',
                                    arch: 'x86_64',
                                    osVersion: null,
                                    folderId: null,
                                    position: 0,
                                    refreshIntervalMs: nodeState.refresh_interval_ms,
                                    lastSeen: nodeState.last_seen,
                                    capabilityReport: null,
                                    capabilitiesSeenAt: null,
                                    controlSeenAt: null,
                                    desktopApp: false,
                                },
                            ],
                            folders: [],
                        },
                    ],
                }
            }
            if (q.startsWith('SELECT pg_advisory_xact_lock')) {
                return { rowCount: 1, rows: [] }
            }
            if (q.startsWith('DELETE FROM monitor_node')) {
                return { rowCount: 1, rows: [{ token_hash: 'hash-1' }] }
            }
            if (
                q.includes('FROM monitor_sample') ||
                q.includes('FROM monitor_rollup_') ||
                q.includes('FROM monitor_minute')
            ) {
                return { rowCount: 0, rows: [] }
            }
            if (q.startsWith('INSERT INTO monitor_sample')) {
                sideEffects.sampleInserts++
                const key = `${params[0]}:${params[1].toISOString()}`
                if (rawSamples.has(key)) return { rowCount: 0, rows: [] }
                rawSamples.set(key, params[2])
                return { rowCount: 1, rows: [] }
            }
            if (q.startsWith('SELECT process_name FROM monitor_anomaly_watch')) {
                return { rowCount: 0, rows: [] }
            }
            if (q.startsWith('UPDATE monitor_node')) {
                sideEffects.nodeUpdates++
                nodeState.sample_at = params[1].toISOString()
                nodeState.last_seen = params[1].toISOString()
                nodeState.metrics = JSON.parse(params[2])
                nodeState.task_state = params[3]
                return { rowCount: 1, rows: [] }
            }
            throw new Error(`Unexpected SQL: ${q}`)
        },
        release() {},
    }

    const pool = {
        connect: async () => client,
        query: (sql, params) => client.query(sql, params),
    }
    const quota = {
        remember() {},
        setInterval() {},
        forget() {},
    }
    const control = {
        async handleSample() {
            sideEffects.controlHandleCalls++
            return { task: { id: 'cmd-1' } }
        },
    }
    const sections = {
        async ingest() {
            sideEffects.sectionIngestCalls++
        },
    }
    const memoryHistory = {
        async track() {
            sideEffects.memoryHistoryCalls++
        },
    }

    const service = new MonitorService({ pool }, quota, control, sections, memoryHistory)
    return { service, nodeState, receipts, rawSamples, sideEffects, transactions }
}

const cpuMetric = (value = 25) => ({ key: 'cpu.usage', label: 'CPU', unit: '%', value, group: 'cpu' })

test('filterSampleReadings drops null values and gates workload metrics with includeWorkloads', () => {
    const metrics = [
        cpuMetric(55),
        { key: 'gpu.usage', label: 'GPU', unit: '%', value: null, group: 'gpu' },
        {
            key: 'workload.docker.abc.cpu.used',
            label: 'api',
            unit: '%',
            value: 12,
            group: 'cpu',
            scope: 'Docker service',
        },
        {
            key: 'workload.docker.abc.memory.allocated',
            label: 'api',
            unit: 'B',
            value: 1024,
            group: 'memory',
        },
        {
            key: 'workload.docker.abc.cpu.used',
            label: 'unscoped',
            unit: '%',
            value: 9,
            group: 'cpu',
            scope: 'unknown',
        },
        {
            key: 'workload.docker.abc.storage.used',
            label: 'api',
            unit: 'B',
            value: 4096,
            group: 'storage',
        },
        {
            key: 'workload.docker.abc.present',
            label: 'api',
            unit: '',
            value: 1,
            group: 'system',
        },
    ]

    assert.deepEqual(filterSampleReadings(metrics, false), { 'cpu.usage': 55 })
    assert.deepEqual(filterSampleReadings(metrics, true), {
        'cpu.usage': 55,
        'workload.docker.abc.cpu.used': 12,
        'workload.docker.abc.memory.allocated': 1024,
        'workload.docker.abc.storage.used': 4096,
    })
})

test('backfill rejects missing or invalid credentials', async () => {
    const { service } = createBackfillHarness()
    const payload = MonitorBackfillRequestSchema.parse({
        segmentId: 'seg-auth',
        samples: [{ at: new Date().toISOString(), metrics: [cpuMetric()] }],
    })
    await assert.rejects(() => service.backfill(undefined, payload), UnauthorizedException)
    await assert.rejects(() => service.backfill('Bearer invalid', payload), UnauthorizedException)
})

test('backfill blocks duplicate segment replay even after raw monitor_sample rows are rolled up', async () => {
    const { service, rawSamples, receipts, sideEffects } = createBackfillHarness()
    const base = Date.now() - 2 * 3_600_000
    const payload = MonitorBackfillRequestSchema.parse({
        segmentId: 'seg-replay-1',
        samples: [
            { at: new Date(base).toISOString(), metrics: [cpuMetric(30)] },
            { at: new Date(base + 10_000).toISOString(), metrics: [cpuMetric(40)] },
        ],
    })

    const first = await service.backfill(AUTH_HEADER, payload)
    assert.deepEqual(first, { status: 'accepted', stored: 2, duplicate: 0, rejected: 0 })
    assert.equal(rawSamples.size, 2)
    assert.equal(receipts.size, 1)
    assert.equal(sideEffects.sampleInserts, 2)

    // Replay while raw rows still exist
    const second = await service.backfill(AUTH_HEADER, payload)
    assert.deepEqual(second, { status: 'duplicate', stored: 0, duplicate: 2, rejected: 0 })
    assert.equal(sideEffects.sampleInserts, 2)

    // Simulate rollup deleting raw monitor_sample rows while receipt remains (48h retention > 24h max age)
    rawSamples.clear()
    const third = await service.backfill(AUTH_HEADER, payload)
    assert.deepEqual(third, { status: 'duplicate', stored: 0, duplicate: 2, rejected: 0 })
    assert.equal(rawSamples.size, 0)
    assert.equal(sideEffects.sampleInserts, 2)
})

test('backfill rejects out-of-window samples individually without failing valid siblings', async () => {
    const { service, rawSamples } = createBackfillHarness()
    const now = Date.now()
    const tooOld = new Date(now - MONITOR_BACKFILL_MAX_AGE_MS - 10_000).toISOString()
    const tooFuture = new Date(now + MONITOR_BACKFILL_MAX_FUTURE_MS + 10_000).toISOString()
    const validOne = new Date(now - 60_000).toISOString()
    const validConflict = new Date(now - 30_000).toISOString()

    // Pre-seed one raw row to exercise ON CONFLICT DO NOTHING duplicate counting within a fresh segment.
    rawSamples.set(`11111111-1111-4111-8111-111111111111:${validConflict}`, { 'cpu.usage': 99 })

    const payload = MonitorBackfillRequestSchema.parse({
        segmentId: 'seg-mixed',
        samples: [
            { at: tooOld, metrics: [cpuMetric(1)] },
            { at: validOne, metrics: [cpuMetric(2)] },
            { at: validConflict, metrics: [cpuMetric(3)] },
            { at: tooFuture, metrics: [cpuMetric(4)] },
        ],
    })

    const result = await service.backfill(AUTH_HEADER, payload)
    assert.deepEqual(result, { status: 'accepted', stored: 1, duplicate: 1, rejected: 2 })
    assert.equal(rawSamples.size, 2)
})

test('backfill applies workload metric gating per 10s bucket via shared filterSampleReadings', async () => {
    const { service, rawSamples } = createBackfillHarness()
    const base = Math.floor((Date.now() - 120_000) / 10_000) * 10_000
    const workloadMetric = {
        key: 'workload.docker.abc.cpu.used',
        label: 'api',
        unit: '%',
        value: 15,
        group: 'cpu',
        scope: 'Docker service',
    }
    const payload = MonitorBackfillRequestSchema.parse({
        segmentId: 'seg-workload-gate',
        samples: [
            { at: new Date(base + 1_000).toISOString(), metrics: [cpuMetric(10), workloadMetric] },
            { at: new Date(base + 5_000).toISOString(), metrics: [cpuMetric(20), workloadMetric] },
            { at: new Date(base + 11_000).toISOString(), metrics: [cpuMetric(30), workloadMetric] },
        ],
    })

    const result = await service.backfill(AUTH_HEADER, payload)
    assert.deepEqual(result, { status: 'accepted', stored: 3, duplicate: 0, rejected: 0 })
    const values = [...rawSamples.values()]
    assert.deepEqual(values[0], { 'cpu.usage': 10, 'workload.docker.abc.cpu.used': 15 })
    assert.deepEqual(values[1], { 'cpu.usage': 20 })
    assert.deepEqual(values[2], { 'cpu.usage': 30, 'workload.docker.abc.cpu.used': 15 })
})

test('backfill has zero side effects on last_seen, alerts, commands, sections, memoryHistory, or lastHistoryWrite', async () => {
    const { service, nodeState, sideEffects } = createBackfillHarness({ refreshIntervalMs: 100 })
    const initialLastSeen = nodeState.last_seen
    const initialSampleAt = nodeState.sample_at
    const initialMetrics = structuredClone(nodeState.metrics)
    const initialTaskState = structuredClone(nodeState.task_state)

    // First send a live sample on a fast node to populate lastHistoryWrite.
    const liveAt = Date.now()
    await service.ingest(
        AUTH_HEADER,
        MonitorSampleSchema.parse({
            at: new Date(liveAt).toISOString(),
            metrics: [cpuMetric(50)],
        }),
    )
    const afterLive = {
        lastSeen: nodeState.last_seen,
        sampleAt: nodeState.sample_at,
        metrics: structuredClone(nodeState.metrics),
        taskState: structuredClone(nodeState.task_state),
        nodeUpdates: sideEffects.nodeUpdates,
        memoryHistoryCalls: sideEffects.memoryHistoryCalls,
        sectionIngestCalls: sideEffects.sectionIngestCalls,
        controlHandleCalls: sideEffects.controlHandleCalls,
        sampleInserts: sideEffects.sampleInserts,
    }
    assert.notEqual(afterLive.sampleAt, initialSampleAt)
    assert.notEqual(afterLive.lastSeen, initialLastSeen)
    assert.deepEqual(initialMetrics, [{ key: 'cpu.usage', value: 10 }])
    assert.deepEqual(initialTaskState, { at: 1234, processes: [{ pid: 1 }] })
    assert.equal(afterLive.nodeUpdates, 1)
    assert.equal(afterLive.memoryHistoryCalls, 1)
    assert.equal(afterLive.sectionIngestCalls, 1)
    assert.equal(afterLive.controlHandleCalls, 1)

    // Backfill older samples inside the same outage window must be stored and trigger zero side effects.
    const backfillResult = await service.backfill(
        AUTH_HEADER,
        MonitorBackfillRequestSchema.parse({
            segmentId: 'seg-no-side-effects',
            samples: [
                { at: new Date(liveAt - 60_000).toISOString(), metrics: [cpuMetric(80)] },
                { at: new Date(liveAt - 59_500).toISOString(), metrics: [cpuMetric(85)] },
            ],
        }),
    )
    assert.deepEqual(backfillResult, { status: 'accepted', stored: 2, duplicate: 0, rejected: 0 })
    assert.equal(nodeState.last_seen, afterLive.lastSeen)
    assert.equal(nodeState.sample_at, afterLive.sampleAt)
    assert.deepEqual(nodeState.metrics, afterLive.metrics)
    assert.deepEqual(nodeState.task_state, afterLive.taskState)
    assert.equal(sideEffects.nodeUpdates, afterLive.nodeUpdates)
    assert.equal(sideEffects.memoryHistoryCalls, afterLive.memoryHistoryCalls)
    assert.equal(sideEffects.sectionIngestCalls, afterLive.sectionIngestCalls)
    assert.equal(sideEffects.controlHandleCalls, afterLive.controlHandleCalls)
    assert.equal(sideEffects.sampleInserts, afterLive.sampleInserts + 2)

    // Live fast-refresh throttling via lastHistoryWrite must remain untouched by backfill.
    await service.ingest(
        AUTH_HEADER,
        MonitorSampleSchema.parse({
            at: new Date(liveAt + 200).toISOString(),
            metrics: [cpuMetric(52)],
        }),
    )
    assert.equal(sideEffects.sampleInserts, afterLive.sampleInserts + 2)
})

test('expireBackfillReceipts is registered in rollupSteps and deletes receipts older than 48 hours', async () => {
    assert.ok(rollupSteps.includes(expireBackfillReceipts))
    assert.equal(BACKFILL_RECEIPT_RETENTION_HOURS, 48)
    const calls = []
    const client = {
        async query(sql, params) {
            calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params })
            return { rowCount: 3, rows: [] }
        },
    }
    const deleted = await expireBackfillReceipts(client, {})
    assert.equal(deleted, 3)
    assert.equal(calls.length, 1)
    assert.match(calls[0].sql, /DELETE FROM monitor_backfill_receipt/i)
    assert.match(calls[0].sql, /received_at < now\(\) - make_interval\(hours => \$1\)/i)
    assert.equal(calls[0].params[0], 48)
})

test('RateLimitGuard isolates POST /api/monitor/samples/backfill into its own unscaled per-node bucket', async () => {
    const consumed = []
    const nodeId = '11111111-1111-4111-8111-111111111111'
    const guard = new RateLimitGuard(
        {
            async consume(key, limitOverride) {
                consumed.push({ key, limitOverride })
                return { allowed: true, count: 1, resetSeconds: 60, limit: limitOverride ?? 120 }
            },
        },
        {
            principal: (digest) => (digest ? nodeId : undefined),
            intervalForNode: () => 50,
        },
    )

    const runRequest = async (path) =>
        guard.canActivate({
            getType: () => 'http',
            switchToHttp: () => ({
                getRequest: () => ({
                    method: 'POST',
                    path,
                    url: path,
                    ip: '127.0.0.1',
                    headers: { authorization: AUTH_HEADER },
                    socket: { remoteAddress: '127.0.0.1' },
                }),
                getResponse: () => ({ setHeader() {} }),
            }),
        })

    await runRequest('/api/monitor/samples')
    await runRequest('/api/monitor/samples/backfill')

    assert.equal(consumed.length, 2)
    assert.notEqual(consumed[0].key, consumed[1].key)
    assert.ok(consumed[0].key.includes(`node-${nodeId}`))
    assert.ok(consumed[1].key.includes(`node-backfill-${nodeId}`))
    assert.equal(consumed[0].limitOverride, 2400)
    assert.equal(consumed[1].limitOverride, undefined)
})

test('backfill records receipt windows and series/history merge contiguous delivered ranges', async () => {
    const { service, receipts, nodeState } = createBackfillHarness()
    const base = Date.now() - 2 * 3600_000
    const at = (minOffset) => new Date(base + minOffset * 60_000).toISOString()

    await service.backfill(
        AUTH_HEADER,
        MonitorBackfillRequestSchema.parse({
            segmentId: 'seg-a',
            samples: [
                { at: at(0), metrics: [cpuMetric(10)] },
                { at: at(4), metrics: [cpuMetric(20)] },
            ],
        }),
    )
    await service.backfill(
        AUTH_HEADER,
        MonitorBackfillRequestSchema.parse({
            segmentId: 'seg-b',
            samples: [
                { at: at(6), metrics: [cpuMetric(30)] },
                { at: at(12), metrics: [cpuMetric(40)] },
            ],
        }),
    )
    // All-rejected segment records stored_count = 0 with null window timestamps.
    await service.backfill(
        AUTH_HEADER,
        MonitorBackfillRequestSchema.parse({
            segmentId: 'seg-empty',
            samples: [{ at: new Date(Date.now() - 25 * 3600_000).toISOString(), metrics: [cpuMetric(50)] }],
        }),
    )

    const receiptA = receipts.get(`${nodeState.id}:seg-a`)
    assert.equal(receiptA.storedCount, 2)
    assert.equal(receiptA.earliestAt.toISOString(), at(0))
    assert.equal(receiptA.latestAt.toISOString(), at(4))
    const receiptEmpty = receipts.get(`${nodeState.id}:seg-empty`)
    assert.equal(receiptEmpty.storedCount, 0)
    assert.equal(receiptEmpty.earliestAt, null)
    assert.equal(receiptEmpty.latestAt, null)

    const series = await service.series('user-1', nodeState.id, { from: at(-5), to: at(30) }, ['cpu.usage'])
    assert.deepEqual(series.backfilled, [{ from: at(0), to: at(12), samples: 4 }])

    const single = await service.history('user-1', nodeState.id, { from: at(-5), to: at(30) }, 'cpu.usage')
    assert.deepEqual(single.backfilled, [{ from: at(0), to: at(12), samples: 4 }])

    // Window outside any receipt omits `backfilled`.
    const outside = await service.series('user-1', nodeState.id, { from: at(30), to: at(60) }, ['cpu.usage'])
    assert.equal(outside.backfilled, undefined)
})

test('live backlog status is exposed on tree/live and cleared on empty/absent backlog or node removal', async () => {
    const { service, nodeState } = createBackfillHarness()
    const base = Date.now()
    const makeSample = (offsetMs, backlog) =>
        MonitorSampleSchema.parse({
            at: new Date(base + offsetMs).toISOString(),
            metrics: [cpuMetric(42)],
            ...(backlog !== undefined ? { backlog } : {}),
        })

    const activeBacklog = {
        pendingSegments: 3,
        pendingSamples: 90,
        oldestAt: new Date(base - 3 * 3600_000).toISOString(),
        uploading: true,
    }
    await service.ingest(AUTH_HEADER, makeSample(1000, activeBacklog))
    assert.deepEqual((await service.live('user-1', nodeState.id)).backlog, activeBacklog)
    assert.deepEqual((await service.tree('user-1')).nodes[0].backlog, activeBacklog)

    // Zero pending samples clears backlog status.
    await service.ingest(AUTH_HEADER, makeSample(2000, { pendingSegments: 0, pendingSamples: 0 }))
    assert.equal((await service.live('user-1', nodeState.id)).backlog, undefined)
    assert.equal((await service.tree('user-1')).nodes[0].backlog, undefined)

    // Set again, then clear by omitting backlog field.
    await service.ingest(AUTH_HEADER, makeSample(3000, activeBacklog))
    assert.deepEqual((await service.live('user-1', nodeState.id)).backlog, activeBacklog)
    await service.ingest(AUTH_HEADER, makeSample(4000))
    assert.equal((await service.live('user-1', nodeState.id)).backlog, undefined)

    // Set again, then clear on node delete.
    await service.ingest(AUTH_HEADER, makeSample(5000, activeBacklog))
    await service.remove('user-1', nodeState.id, 'monitor_node')
    assert.equal((await service.live('user-1', nodeState.id)).backlog, undefined)
})
