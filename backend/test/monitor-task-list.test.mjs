import assert from 'node:assert/strict'
import test from 'node:test'
import {
    MONITOR_TASK_LIST_MAX_AGE_MS,
    MONITOR_TASK_LIST_MAX_BYTES,
    MONITOR_TASK_VIEWER_LEASE_SECONDS,
    MonitorSampleSchema,
} from '@fullstack-starter/shared'
import { admitCommand } from '../dist/monitor/control/command-gate.js'
import { CommandService } from '../dist/monitor/control/command-service.js'
import { MonitorService, TASK_LIST_LEASE_KEY_PREFIX } from '../dist/monitor/monitor.service.js'
import {
    expireTaskLists,
    rollupSteps,
    TASK_LIST_PRUNE_BATCH,
    TASK_LIST_RETENTION_SECONDS,
} from '../dist/monitor/rollup/rollup-steps.js'

const NODE_ID = '22222222-2222-4222-8222-222222222222'
const AUTH = 'Bearer ns_' + 'b'.repeat(64)

function proc(pid, overrides = {}) {
    return {
        pid,
        started: String(1000 + pid),
        name: `proc-${pid}`,
        cpu: pid <= 200 ? 1 : 0,
        memory: 1024,
        canQuit: true,
        ...overrides,
    }
}

function makeTotals(count) {
    return { count, running: 2, sleeping: Math.max(0, count - 2), cpu: 20, memory: count * 1024 }
}

function createHarness({ cache, now = Date.now(), initialTaskList = null, initialTaskState = null } = {}) {
    let sampleAt = null
    let taskState = initialTaskState
    let taskListRow = initialTaskList
    let nodeUpdatePayload = null
    const upserts = []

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
                            platform: 'linux',
                            workload: null,
                            task_state: taskState,
                            sample_at: sampleAt,
                            refresh_interval_ms: null,
                        },
                    ],
                }
            }
            if (q.startsWith('SELECT platform,workload,task_state,refresh_interval_ms,')) {
                if (params[1] !== 'user-1' || params[0] !== NODE_ID) {
                    return { rowCount: 0, rows: [] }
                }
                return {
                    rowCount: 1,
                    rows: [
                        {
                            platform: 'linux',
                            workload: null,
                            task_state: taskState,
                            refresh_interval_ms: null,
                        },
                    ],
                }
            }
            if (q.startsWith('SELECT collected_at, payload FROM monitor_node_task_list')) {
                if (!taskListRow) return { rowCount: 0, rows: [] }
                const cutoff = params[1] ? new Date(params[1]).getTime() : 0
                if (new Date(taskListRow.collected_at).getTime() < cutoff) {
                    return { rowCount: 0, rows: [] }
                }
                return { rowCount: 1, rows: [taskListRow] }
            }
            if (q.startsWith('INSERT INTO monitor_sample')) {
                return { rowCount: 1, rows: [] }
            }
            if (q.startsWith('UPDATE monitor_node SET last_seen=now(), sample_at=$2')) {
                sampleAt = params[1].toISOString()
                taskState = params[3]
                nodeUpdatePayload = { metrics: params[2], taskState: params[3] }
                return { rowCount: 1, rows: [] }
            }
            if (q.startsWith('INSERT INTO monitor_node_task_list')) {
                upserts.push({ nodeId: params[0], collectedAt: params[1], payload: params[2] })
                taskListRow = { collected_at: params[1], payload: JSON.parse(params[2]) }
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
    const control = {
        handleSample: async () => ({}),
        capabilityView: () => undefined,
        taskJob: async () => null,
        supportsProcessAction: () => false,
        supportsProcessDetails: () => false,
    }
    const sections = { ingest: async () => {} }
    const service = new MonitorService({ pool }, quota, control, sections, undefined, cache)
    const makeSample = (offsetMs, extra = {}) =>
        MonitorSampleSchema.parse({
            at: new Date(now + offsetMs).toISOString(),
            desktopApp: true,
            metrics: [{ key: 'cpu.usage', label: 'CPU', unit: '%', value: 25, group: 'cpu' }],
            ...extra,
        })

    return {
        service,
        makeSample,
        upserts,
        getNodeUpdatePayload: () => nodeUpdatePayload,
        setTaskListRow: (row) => {
            taskListRow = row
        },
        setTaskState: (state) => {
            taskState = state
        },
    }
}

test('Redis viewer lease negotiates taskList: full while active and stops when expired', async () => {
    const store = new Map()
    const calls = []
    const cache = {
        async set(key, value, ttl) {
            calls.push({ op: 'set', key, value, ttl })
            store.set(key, { value, ttl })
        },
        async get(key) {
            calls.push({ op: 'get', key })
            return store.get(key)?.value ?? null
        },
    }
    const h = createHarness({ cache })
    const key = `${TASK_LIST_LEASE_KEY_PREFIX}${NODE_ID}`

    // No viewer yet -> no taskList negotiation.
    assert.deepEqual(await h.service.ingest(AUTH, h.makeSample(0)), { ok: true })
    assert.equal(store.size, 0)

    // Viewing tasks for another user or missing node returns 404 without setting a lease.
    await assert.rejects(() => h.service.tasks('other-user', NODE_ID))
    assert.equal(store.size, 0)

    // Viewing tasks renews the 15s Redis lease.
    await h.service.tasks('user-1', NODE_ID)
    assert.deepEqual(
        calls.find((c) => c.op === 'set'),
        {
            op: 'set',
            key,
            value: '1',
            ttl: MONITOR_TASK_VIEWER_LEASE_SECONDS,
        },
    )

    // While lease is active, ingest returns taskList: "full" (including duplicate retry).
    const res1 = await h.service.ingest(AUTH, h.makeSample(1000))
    assert.deepEqual(res1, { ok: true, taskList: 'full' })
    const dup = await h.service.ingest(AUTH, h.makeSample(1000))
    assert.deepEqual(dup, { ok: true, taskList: 'full' })

    // Once Redis key expires, ingest stops negotiating taskList: "full".
    store.delete(key)
    const res2 = await h.service.ingest(AUTH, h.makeSample(2000))
    assert.deepEqual(res2, { ok: true })
})

test('viewer lease degrades safely to in-memory fallback when Redis throws', async () => {
    const brokenCache = {
        async set() {
            throw new Error('redis down')
        },
        async get() {
            throw new Error('redis down')
        },
    }
    const h = createHarness({ cache: brokenCache })

    assert.equal(await h.service.isTaskListLeaseActive(NODE_ID), false)
    await h.service.tasks('user-1', NODE_ID)
    assert.equal(await h.service.isTaskListLeaseActive(NODE_ID), true)
    assert.equal(await h.service.isTaskListLeaseActive(NODE_ID, Date.now() + 16_000), false)
})

test('ingest stores lean taskList in monitor_node_task_list, skips >1 MB payloads, and serves/falls back properly', async () => {
    const now = Date.now()
    const legacy = [proc(1), proc(2)]
    const full = Array.from({ length: 260 }, (_, idx) =>
        proc(idx + 1, { exe: '/bin/ignored', command: 'ignored', virtualMemory: 99999 }),
    )
    const h = createHarness({ now })

    const res = await h.service.ingest(
        AUTH,
        h.makeSample(0, {
            tasks: { processes: legacy },
            taskList: { processes: full, totals: makeTotals(260), truncated: false },
        }),
    )
    assert.deepEqual(res, { ok: true })
    assert.equal(h.upserts.length, 1)
    assert.equal(h.upserts[0].nodeId, NODE_ID)

    const storedPayload = JSON.parse(h.upserts[0].payload)
    assert.equal(storedPayload.processes.length, 260)
    assert.equal('exe' in storedPayload.processes[0], false)
    assert.equal('command' in storedPayload.processes[0], false)
    assert.equal('virtualMemory' in storedPayload.processes[0], false)
    // monitor_node.task_state only keeps the legacy 200-row slice.
    assert.equal(h.getNodeUpdatePayload().taskState.processes.length, 2)

    // Fresh taskList row (<= 60s) is served with complete/lean/totals/truncated.
    const view = await h.service.tasks('user-1', NODE_ID)
    assert.equal(view.available, true)
    assert.equal(view.complete, true)
    assert.equal(view.lean, true)
    assert.equal(view.truncated, false)
    assert.equal(view.totals?.count, 260)
    assert.equal(view.processes.length, 260)

    // Rows older than 60s count as unavailable and fall back to fresh monitor_node.task_state.
    h.setTaskListRow({
        collected_at: new Date(Date.now() - (MONITOR_TASK_LIST_MAX_AGE_MS + 1000)),
        payload: storedPayload,
    })
    const fallback = await h.service.tasks('user-1', NODE_ID)
    assert.equal(fallback.available, true)
    assert.equal(fallback.complete, undefined)
    assert.equal(fallback.lean, undefined)
    assert.equal(fallback.processes.length, 2)

    // When task_state is also stale, returns unavailable with empty list.
    h.setTaskState({ at: Date.now() - 60_000, processes: legacy })
    const unavailable = await h.service.tasks('user-1', NODE_ID)
    assert.equal(unavailable.available, false)
    assert.deepEqual(unavailable.processes, [])

    // Oversized (> 1 MB) taskList is ignored without rejecting the sample.
    const bigProcesses = Array.from({ length: 4000 }, (_, i) =>
        proc(i + 1, {
            name: 'x'.repeat(120),
            appName: 'y'.repeat(120),
            user: 'u'.repeat(64),
            status: 'Sleeping',
        }),
    )
    const oversized = { processes: bigProcesses, totals: makeTotals(4000), truncated: false }
    assert.ok(Buffer.byteLength(JSON.stringify(oversized)) > MONITOR_TASK_LIST_MAX_BYTES)
    const upsertCountBefore = h.upserts.length
    const bigRes = await h.service.ingest(AUTH, h.makeSample(1000, { taskList: oversized }))
    assert.equal(bigRes.ok, true)
    assert.equal(h.upserts.length, upsertCountBefore)
})

test('expireTaskLists is registered in rollupSteps and prunes rows older than 60 seconds', async () => {
    assert.ok(rollupSteps.includes(expireTaskLists))
    assert.equal(TASK_LIST_RETENTION_SECONDS, 60)
    const queries = []
    const client = {
        async query(sql, params) {
            queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params })
            return { rowCount: 3 }
        },
    }
    const deleted = await expireTaskLists(client, {})
    assert.equal(deleted, 3)
    assert.equal(queries.length, 1)
    assert.match(queries[0].sql, /^DELETE FROM monitor_node_task_list/)
    assert.match(queries[0].sql, /make_interval\(secs => \$1\)/)
    assert.deepEqual(queries[0].params, [60, TASK_LIST_PRUNE_BATCH])
})

test('labelOf checks monitor_node_task_list so force quit works on pids outside the top 200', async () => {
    const now = Date.parse('2026-12-24T12:00:00.000Z')
    const legacy = Array.from({ length: 200 }, (_, i) => proc(i + 1))
    const idlePid = 350
    const idleTarget = proc(idlePid, { name: 'idle-helper', canQuit: true })
    const protectedTarget = proc(351, { name: 'system-daemon', canQuit: false })
    const taskList = {
        processes: [...legacy, idleTarget, protectedTarget],
        totals: makeTotals(202),
        truncated: false,
    }
    const nodeRow = {
        id: NODE_ID,
        user_id: 'user-1',
        platform: 'linux',
        workload: null,
        task_state: { at: now - 500, processes: legacy },
        metrics: [],
        refresh_interval_ms: 2000,
        last_seen: new Date(now - 500),
        capabilities: null,
        capabilities_seen_at: null,
        control_seen_at: null,
    }

    // Outside top 200 fails when only legacy task_state is provided.
    assert.throws(
        () =>
            admitCommand(
                nodeRow,
                { kind: 'processForceQuit', args: { pid: idlePid, started: idleTarget.started } },
                now,
                null,
            ),
        /no longer available/,
    )

    // Succeeds when fresh taskList includes the pid with canQuit: true.
    assert.equal(
        admitCommand(
            nodeRow,
            { kind: 'processForceQuit', args: { pid: idlePid, started: idleTarget.started } },
            now,
            taskList,
        ),
        'idle-helper',
    )

    // Refuses protected (canQuit: false) or mismatched started identity even in taskList.
    assert.throws(
        () =>
            admitCommand(
                nodeRow,
                { kind: 'processForceQuit', args: { pid: 351, started: protectedTarget.started } },
                now,
                taskList,
            ),
        /no longer available/,
    )
    assert.throws(
        () =>
            admitCommand(
                nodeRow,
                { kind: 'processForceQuit', args: { pid: idlePid, started: '999999' } },
                now,
                taskList,
            ),
        /no longer available/,
    )

    // Works via CommandService.forceQuit reading monitor_node_task_list inside enqueue transaction.
    let insertedLabel = null
    const freshRow = {
        ...nodeRow,
        last_seen: new Date(),
        task_state: { at: Date.now() - 500, processes: legacy },
    }
    const fakeClient = {
        async query(sql) {
            if (sql.includes('monitor_node_task_list')) {
                return { rowCount: 1, rows: [{ collected_at: new Date(), payload: taskList }] }
            }
            return { rowCount: 0, rows: [] }
        },
    }
    const store = {
        reader: fakeClient,
        transaction: (work) => work(fakeClient),
        findByRequestKey: async () => undefined,
        sweepDue: async () => {},
        hasActive: async () => false,
        activeCount: async () => 0,
        insert: async (_client, input) => {
            insertedLabel = input.label
            return {
                created: true,
                record: {
                    id: input.id,
                    nodeId: input.nodeId,
                    kind: input.request.kind,
                    state: 'queued',
                    createdAt: input.createdAt,
                    expiresAt: input.expiresAt,
                },
            }
        },
    }
    const nodes = { loadForUser: async () => freshRow }
    const dispatcher = { kick() {} }
    const commands = new CommandService(store, nodes, dispatcher, {})
    const status = await commands.forceQuit('user-1', NODE_ID, { pid: idlePid, started: idleTarget.started })
    assert.equal(status.state, 'queued')
    assert.equal(insertedLabel, 'idle-helper')
})
