import assert from 'node:assert/strict'
import test from 'node:test'
import { BadRequestException, NotFoundException } from '@nestjs/common'
import { validateEnvironment } from '../dist/config/environment.js'
import { processHistoryDaysFromEnvironment } from '../dist/monitor/processes/process-history-policy.js'
import { ProcessHistoryService } from '../dist/monitor/processes/process-history.service.js'
import { ProcessHistoryStore, expireProcessHistory } from '../dist/monitor/processes/process-history.store.js'
import { ProcessSampleSink } from '../dist/monitor/processes/process-sample-sink.js'

const NODE_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_NODE_ID = '22222222-2222-4222-8222-222222222222'
const MINUTE = 60_000
const T0 = Date.UTC(2026, 11, 24, 14, 32, 20)

const baseEnv = {
    NODE_ENV: 'test',
    BETTER_AUTH_SECRET: 'a-very-long-test-secret-string-for-validation-1234',
    DATABASE_URL: 'postgresql://user:password@localhost:5432/nodestats',
    CACHE_URL: 'redis://localhost:6379',
}

function createFakeDb(ownedNodes = new Map([[NODE_ID, 'user-a']])) {
    /** @type {Map<string, { node_id: string, bucket_start: Date, sample_count: number, rows: any[] }>} */
    const table = new Map()
    /** @type {{ text: string, values: any[] }[]} */
    const queries = []
    const key = (nodeId, bucketStart) => `${nodeId}:${bucketStart.getTime()}`

    const client = {
        async query(text, values = []) {
            queries.push({ text, values })
            if (text.includes('FROM monitor_node WHERE id=$1 AND user_id=$2')) {
                const [id, userId] = values
                return ownedNodes.get(id) === userId
                    ? { rows: [{ id, name: 'Test node' }], rowCount: 1 }
                    : { rows: [], rowCount: 0 }
            }
            if (text.includes('SELECT sample_count, rows') && text.includes('FOR UPDATE')) {
                const existing = table.get(key(values[0], values[1]))
                return existing ? { rows: [existing], rowCount: 1 } : { rows: [], rowCount: 0 }
            }
            if (text.includes('INSERT INTO monitor_process_minute')) {
                const [nodeId, bucketStart, sampleCount, rowsJson] = values
                const row = {
                    node_id: nodeId,
                    bucket_start: bucketStart,
                    sample_count: sampleCount,
                    rows: JSON.parse(rowsJson),
                }
                table.set(key(nodeId, bucketStart), row)
                return { rows: [], rowCount: 1 }
            }
            if (text.includes('ORDER BY bucket_start ASC')) {
                const [nodeId, start, end] = values
                const rows = [...table.values()]
                    .filter(
                        (row) =>
                            row.node_id === nodeId &&
                            row.bucket_start.getTime() >= start.getTime() &&
                            row.bucket_start.getTime() <= end.getTime(),
                    )
                    .sort((a, b) => a.bucket_start.getTime() - b.bucket_start.getTime())
                return { rows, rowCount: rows.length }
            }
            if (text.includes('DELETE FROM monitor_process_minute')) {
                return { rows: [], rowCount: 3 }
            }
            throw new Error(`Unexpected query: ${text}`)
        },
    }

    return { pool: client, client, table, queries }
}

test('NODESTATS_PROCESS_HISTORY_DAYS validates 1..30 and defaults to 7', () => {
    assert.equal(processHistoryDaysFromEnvironment({}), 7)
    assert.equal(processHistoryDaysFromEnvironment({ NODESTATS_PROCESS_HISTORY_DAYS: '' }), 7)
    assert.equal(processHistoryDaysFromEnvironment({ NODESTATS_PROCESS_HISTORY_DAYS: '1' }), 1)
    assert.equal(processHistoryDaysFromEnvironment({ NODESTATS_PROCESS_HISTORY_DAYS: '30' }), 30)
    assert.throws(() => processHistoryDaysFromEnvironment({ NODESTATS_PROCESS_HISTORY_DAYS: '0' }))
    assert.throws(() => processHistoryDaysFromEnvironment({ NODESTATS_PROCESS_HISTORY_DAYS: '31' }))
    assert.throws(() => processHistoryDaysFromEnvironment({ NODESTATS_PROCESS_HISTORY_DAYS: 'abc' }))

    assert.doesNotThrow(() => validateEnvironment({ ...baseEnv, NODESTATS_PROCESS_HISTORY_DAYS: '14' }))
    assert.throws(() => validateEnvironment({ ...baseEnv, NODESTATS_PROCESS_HISTORY_DAYS: '31' }))
    assert.throws(() => validateEnvironment({ ...baseEnv, NODESTATS_PROCESS_HISTORY_DAYS: '0' }))
})

test('ProcessSampleSink merges fresh samples, skips non-current metadata, strips secrets, and caps at 40 entries', async () => {
    const db = createFakeDb()
    const store = new ProcessHistoryStore()
    const sink = new ProcessSampleSink(store)

    const node = { id: NODE_ID, user_id: 'user-a' }
    await sink.ingest({
        client: db.client,
        node,
        sample: {},
        receivedAt: new Date(T0),
        meta: { status: 'denied', collectedAt: new Date(T0).toISOString() },
        previousStatus: undefined,
        revoked: new Set(),
        payload: {
            processes: [{ pid: 1, started: '1', name: 'ignored', cpu: 99, memory: 100, canQuit: false }],
        },
    })
    assert.equal(db.table.size, 0)

    await sink.ingest({
        client: db.client,
        node,
        sample: {},
        receivedAt: new Date(T0),
        meta: { status: 'ok', collectedAt: new Date(T0).toISOString() },
        previousStatus: undefined,
        revoked: new Set(),
        payload: {
            processes: [
                {
                    pid: 10,
                    started: '100',
                    name: 'worker',
                    appName: 'MyApp',
                    cpu: 20,
                    memory: 1000,
                    diskRead: 500,
                    diskWritten: 200,
                    networkReceivedPerSec: 100,
                    networkSentPerSec: 50,
                    command: 'worker --secret=hidden',
                    exe: '/usr/bin/worker',
                    user: 'root',
                    canQuit: false,
                },
            ],
        },
    })

    const many = Array.from({ length: 45 }, (_, index) => ({
        pid: index + 100,
        started: '1',
        name: `proc-${index + 1}`,
        cpu: index + 1,
        memory: 100,
        canQuit: false,
    }))
    await sink.ingest({
        client: db.client,
        node,
        sample: {},
        receivedAt: new Date(T0 + 10_000),
        meta: { status: 'ok', collectedAt: new Date(T0 + 10_000).toISOString() },
        previousStatus: 'ok',
        revoked: new Set(),
        payload: {
            processes: [
                {
                    pid: 10,
                    started: '100',
                    name: 'worker',
                    appName: 'MyApp',
                    cpu: 40,
                    memory: 2000,
                    diskRead: 100,
                    diskWritten: 0,
                    canQuit: false,
                },
                ...many,
            ],
        },
    })

    assert.equal(db.table.size, 1)
    const bucket = [...db.table.values()][0]
    assert.equal(bucket.sample_count, 2)
    assert.equal(bucket.rows.length, 40)
    const serialized = JSON.stringify(bucket.rows)
    assert.equal(serialized.includes('secret'), false)
    assert.equal(serialized.includes('/usr/bin/worker'), false)
    assert.equal(serialized.includes('root'), false)

    const myApp = bucket.rows.find((row) => row.name === 'MyApp')
    assert.ok(myApp)
    assert.equal(myApp.cpuAvg, 30)
    assert.equal(myApp.cpuPeak, 40)
    assert.equal(myApp.memoryPeak, 2000)
    assert.equal(myApp.seenSamples, 2)
})

test('ProcessHistoryService enforces account isolation, validates windows, and returns series with null gaps', async () => {
    const db = createFakeDb(
        new Map([
            [NODE_ID, 'user-a'],
            [OTHER_NODE_ID, 'user-b'],
        ]),
    )
    const store = new ProcessHistoryStore()
    const service = new ProcessHistoryService({ pool: db.pool }, store)

    const m0 = Math.floor(T0 / MINUTE) * MINUTE
    const m1 = m0 + MINUTE
    await store.mergeSample(db.client, NODE_ID, new Date(m0), [
        { name: 'build-job', cpu: 90, memory: 4096, diskRead: 1000 },
    ])
    await store.mergeSample(db.client, NODE_ID, new Date(m1), [{ name: 'idle-daemon', cpu: 5, memory: 1024 }])

    await assert.rejects(
        () =>
            service.history('user-a', OTHER_NODE_ID, {
                from: new Date(m0).toISOString(),
                to: new Date(m1 + MINUTE).toISOString(),
            }),
        NotFoundException,
    )

    await assert.rejects(
        () =>
            service.history('user-a', NODE_ID, {
                from: new Date(m1).toISOString(),
                to: new Date(m0).toISOString(),
            }),
        BadRequestException,
    )

    const response = await service.history('user-a', NODE_ID, {
        from: new Date(m0).toISOString(),
        to: new Date(m1 + MINUTE - 1).toISOString(),
        name: 'build-job',
    })
    assert.equal(response.totalSamples, 2)
    assert.equal(response.bucketCount, 2)
    assert.equal(response.selectedEntry.seenSamples, 1)
    assert.equal(response.selectedEntry.cpuAvg, 90)
    assert.equal(response.series.length, 2)
    assert.equal(response.series[0].present, true)
    assert.equal(response.series[1].present, false)
    assert.equal(response.series[1].cpuAvg, null)
})

test('expireProcessHistory prunes monitor_process_minute with NODESTATS_PROCESS_HISTORY_DAYS', async () => {
    const previous = process.env.NODESTATS_PROCESS_HISTORY_DAYS
    process.env.NODESTATS_PROCESS_HISTORY_DAYS = '10'
    try {
        const db = createFakeDb()
        const deleted = await expireProcessHistory(db.client, {})
        assert.equal(deleted, 3)
        const query = db.queries[0]
        assert.match(query.text, /DELETE FROM monitor_process_minute/)
        assert.equal(query.values[0], 10)
    } finally {
        if (previous === undefined) delete process.env.NODESTATS_PROCESS_HISTORY_DAYS
        else process.env.NODESTATS_PROCESS_HISTORY_DAYS = previous
    }
})
