import assert from 'node:assert/strict'
import test from 'node:test'
import {
    formatRefreshInterval,
    MonitorNodePatchSchema,
    MonitorRefreshIntervalSchema,
    MonitorSampleSchema,
    nodeOnlineTimeoutMs,
} from '@fullstack-starter/shared'
import { MonitorService } from '../dist/monitor/monitor.service.js'
import { RateLimitGuard } from '../dist/rate-limit/rate-limit.guard.js'

test('shared refresh interval schemas and helpers enforce 0.01s to 60s bounds', () => {
    assert.equal(MonitorRefreshIntervalSchema.safeParse(9).success, false)
    assert.equal(MonitorRefreshIntervalSchema.safeParse(60_001).success, false)
    assert.equal(MonitorRefreshIntervalSchema.safeParse(10.5).success, false)
    assert.equal(MonitorRefreshIntervalSchema.parse(10), 10)
    assert.equal(MonitorRefreshIntervalSchema.parse(60_000), 60_000)

    assert.equal(MonitorNodePatchSchema.parse({ refreshIntervalMs: 250 }).refreshIntervalMs, 250)
    assert.equal(MonitorNodePatchSchema.parse({ refreshIntervalMs: null }).refreshIntervalMs, null)

    assert.equal(formatRefreshInterval(10), '0.01s')
    assert.equal(formatRefreshInterval(200), '0.2s')
    assert.equal(formatRefreshInterval(60_000), '60s')

    assert.equal(nodeOnlineTimeoutMs(null), 16_000)
    assert.equal(nodeOnlineTimeoutMs(10), 16_000)
    assert.equal(nodeOnlineTimeoutMs(60_000), 186_000)
})

test('MonitorService persists per-node refresh intervals, returns them on ingest, and throttles <1s history writes', async () => {
    let storedRefresh = null
    let storedSampleAt = null
    let taskState = null
    const historyInserts = []
    const updates = []
    const quotaIntervals = new Map()

    const client = {
        async query(sql, params = []) {
            const q = sql.replace(/\s+/g, ' ').trim()
            if (q.startsWith('SELECT id,refresh_interval_ms FROM monitor_node WHERE id=$1 AND user_id=$2')) {
                return { rowCount: 1, rows: [{ id: 'node-1', refresh_interval_ms: storedRefresh }] }
            }
            if (q.startsWith('SELECT platform,workload,task_state,refresh_interval_ms,')) {
                return {
                    rowCount: 1,
                    rows: [
                        {
                            platform: 'linux',
                            workload: null,
                            task_state: taskState,
                            refresh_interval_ms: storedRefresh,
                        },
                    ],
                }
            }
            if (q.startsWith('SELECT folder_id,refresh_interval_ms FROM monitor_node')) {
                return { rowCount: 1, rows: [{ folder_id: null, refresh_interval_ms: storedRefresh }] }
            }
            if (q.startsWith('UPDATE monitor_node SET name=COALESCE($2,name), folder_id=$3, refresh_interval_ms=$4')) {
                storedRefresh = params[3]
                updates.push(params)
                return { rowCount: 1, rows: [] }
            }
            if (q.startsWith('SELECT id,platform,workload,task_state,sample_at,refresh_interval_ms,')) {
                return {
                    rowCount: 1,
                    rows: [
                        {
                            id: 'node-1',
                            platform: 'linux',
                            workload: null,
                            task_state: taskState,
                            sample_at: storedSampleAt,
                            refresh_interval_ms: storedRefresh,
                        },
                    ],
                }
            }
            if (q.startsWith('INSERT INTO monitor_sample')) {
                historyInserts.push(params[1].toISOString())
                return { rowCount: 1, rows: [] }
            }
            if (q.startsWith('UPDATE monitor_node SET last_seen=now(), sample_at=$2')) {
                storedSampleAt = params[1].toISOString()
                taskState = params[3]
                return { rowCount: 1, rows: [] }
            }
            if (q.startsWith('SELECT sample_at AS at,metrics,refresh_interval_ms AS "refreshIntervalMs"')) {
                return { rowCount: 1, rows: [{ at: storedSampleAt, metrics: [], refreshIntervalMs: storedRefresh }] }
            }
            return { rowCount: 1, rows: [] }
        },
        release() {},
    }

    const pool = {
        connect: async () => client,
        query: (sql, params) => client.query(sql, params),
    }
    const quota = {
        remember(_hash, nodeId, ms) {
            quotaIntervals.set(nodeId, ms ?? null)
        },
        setInterval(nodeId, ms) {
            quotaIntervals.set(nodeId, ms ?? null)
        },
        forget() {},
    }

    const control = {
        handleSample: async () => ({}),
        capabilityView: () => undefined,
        taskJob: async () => null,
        supportsProcessAction: () => false,
        supportsProcessDetails: () => false,
    }
    const sections = { ingest: async () => {} }
    const service = new MonitorService({ pool }, quota, control, sections)
    const authHeader = 'Bearer ns_' + 'a'.repeat(64)
    const now = Date.now()
    const makeSample = (offsetMs) =>
        MonitorSampleSchema.parse({
            at: new Date(now + offsetMs).toISOString(),
            desktopApp: true,
            metrics: [{ key: 'cpu.usage', label: 'CPU', unit: '%', value: 42, group: 'cpu' }],
        })

    assert.deepEqual(await service.ingest(authHeader, makeSample(0)), { ok: true })
    assert.equal(historyInserts.length, 1)

    await service.updateNode('user-1', 'node-1', { refreshIntervalMs: 100 })
    assert.equal(storedRefresh, 100)
    assert.equal(quotaIntervals.get('node-1'), 100)
    assert.equal((await service.live('user-1', 'node-1')).refreshIntervalMs, 100)
    const tasksState = await service.tasks('user-1', 'node-1')
    assert.equal(tasksState.refreshIntervalMs, 100)
    const fastSeries = await service.series('user-1', 'node-1', '15m', ['cpu.usage'])
    assert.equal(fastSeries.resolutionSeconds, 1)
    const fastWorkloadSeries = await service.series('user-1', 'node-1', '15m', ['workload.docker.abc.cpu.used'])
    assert.equal(fastWorkloadSeries.resolutionSeconds, 10)

    assert.deepEqual(await service.ingest(authHeader, makeSample(100)), {
        ok: true,
        refreshIntervalMs: 100,
        taskList: 'full',
    })
    assert.deepEqual(await service.ingest(authHeader, makeSample(200)), {
        ok: true,
        refreshIntervalMs: 100,
        taskList: 'full',
    })
    assert.deepEqual(await service.ingest(authHeader, makeSample(200)), {
        ok: true,
        refreshIntervalMs: 100,
        taskList: 'full',
    })
    assert.deepEqual(await service.ingest(authHeader, makeSample(1150)), {
        ok: true,
        refreshIntervalMs: 100,
        taskList: 'full',
    })

    // Initial 100ms sample + >=1000ms sample written; intermediate 200ms and duplicate retry skipped history insert.
    assert.equal(historyInserts.length, 3)

    await service.updateNode('user-1', 'node-1', { refreshIntervalMs: null })
    assert.equal(storedRefresh, null)
    assert.equal(quotaIntervals.get('node-1'), null)
    assert.equal((await service.series('user-1', 'node-1', '15m', ['cpu.usage'])).resolutionSeconds, 2)
    assert.deepEqual(await service.ingest(authHeader, makeSample(2200)), { ok: true, taskList: 'full' })
})

test('RateLimitGuard scales ingest, live, tasks, workload-actions, and history limits for fast-refresh nodes and leaves the monitor tree to its own guard', async () => {
    const consumed = []
    const intervals = new Map([
        ['11111111-1111-4111-8111-111111111111', 10],
        ['22222222-2222-4222-8222-222222222222', 500],
        ['33333333-3333-4333-8333-333333333333', 5000],
    ])
    const guard = new RateLimitGuard(
        {
            async consume(key, limitOverride) {
                consumed.push({ key, limitOverride })
                return { allowed: true, count: 1, resetSeconds: 60, limit: limitOverride ?? 120 }
            },
        },
        {
            principal: (digest) => (digest ? '11111111-1111-4111-8111-111111111111' : undefined),
            intervalForNode: (nodeId) => intervals.get(nodeId) ?? null,
        },
    )

    const runRequest = async (method, path, authorization) => {
        const headers = {}
        return guard.canActivate({
            getType: () => 'http',
            switchToHttp: () => ({
                getRequest: () => ({
                    method,
                    path,
                    url: path,
                    ip: '127.0.0.1',
                    headers: authorization ? { authorization } : {},
                    socket: { remoteAddress: '127.0.0.1' },
                }),
                getResponse: () => ({
                    setHeader(name, value) {
                        headers[name] = value
                    },
                }),
            }),
        })
    }

    await runRequest('POST', '/api/monitor/samples', 'Bearer ns_' + 'f'.repeat(64))
    await runRequest('GET', '/api/monitor/nodes/22222222-2222-4222-8222-222222222222/live')
    await runRequest('GET', '/api/monitor/nodes/22222222-2222-4222-8222-222222222222/tasks')
    await runRequest('GET', '/api/monitor/nodes/22222222-2222-4222-8222-222222222222/workload-actions')
    await runRequest('GET', '/api/monitor/nodes/22222222-2222-4222-8222-222222222222/history/batch')
    await runRequest('GET', '/api/monitor/tree')
    await runRequest('GET', '/api/monitor/nodes/33333333-3333-4333-8333-333333333333/live')
    await runRequest('POST', '/api/auth/sign-in/email')

    assert.equal(consumed[0].limitOverride, 12_000)
    assert.equal(consumed[1].limitOverride, 240)
    assert.equal(consumed[2].limitOverride, 240)
    assert.equal(consumed[3].limitOverride, 240)
    assert.equal(consumed[4].limitOverride, 240)
    assert.equal(consumed[5].limitOverride, undefined)
    assert.equal(consumed[6].limitOverride, undefined)
    assert.equal(consumed.length, 7)
    assert.equal(
        consumed.some(({ key }) => key.includes('/api/monitor/tree')),
        false,
    )
})
