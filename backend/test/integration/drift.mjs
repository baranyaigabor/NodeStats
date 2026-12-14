import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { NotFoundException } from '@nestjs/common'
import { Pool } from 'pg'
import { DriftEventSchema, NodeDriftSchema } from '@fullstack-starter/shared'
import { DriftReadService } from '../../dist/monitor/drift/drift-read.service.js'
import { DriftRecorder } from '../../dist/monitor/drift/drift-recorder.js'
import { InventorySink, WorkloadInventorySink } from '../../dist/monitor/drift/drift-sinks.js'
import {
    DAY,
    assertNoSinkFailures,
    count,
    createNode,
    createRegistry,
    createUser,
    ingest,
    openDatabase,
} from './events-harness.mjs'

const { pool, warnings } = await openDatabase()
const suffix = randomUUID().slice(0, 8)
const owner = 'drift_owner_' + suffix
const stranger = 'drift_stranger_' + suffix

const registryOf = () => {
    const recorder = new DriftRecorder()
    return createRegistry(new InventorySink(recorder), new WorkloadInventorySink(recorder))
}
const inventory = (overrides = {}) => ({
    complete: true,
    os: { name: 'Debian', version: '12' },
    kernel: { version: '6.1.0-18' },
    cpu: { model: 'AMD EPYC 7302', logicalCount: 32 },
    memory: { physicalBytes: 68_719_476_736 },
    disks: [{ id: 'S1', model: 'Samsung SSD 980', sizeBytes: 500_107_862_016 }, { id: 'S2' }],
    engines: [{ name: 'docker', version: '26.1.0' }],
    status: 'ok',
    ...overrides,
})
const events = async (node) =>
    (
        await pool.query(
            'SELECT scope, category, subject, attribute, change, old_value, new_value, detected_at FROM monitor_drift_event WHERE node_id=$1 ORDER BY id',
            [node],
        )
    ).rows

try {
    await createUser(pool, owner)
    await createUser(pool, stranger)
    const node = await createNode(pool, owner, 'drift-node')
    const registry = registryOf()
    const t0 = new Date(Date.now() - 3 * DAY)
    const at = (days) => new Date(t0.getTime() + days * DAY)

    await ingest(pool, registry, node, { inventory: inventory() }, at(0))
    assert.equal((await events(node)).length, 0)
    const {
        rows: [state],
    } = await pool.query(
        'SELECT baseline_complete, complete_at FROM monitor_drift_state WHERE node_id=$1 AND scope=$2',
        [node, 'host'],
    )
    assert.equal(state.baseline_complete, true)
    console.log('PASS the first inventory is the baseline and records no drift')

    await ingest(
        pool,
        registry,
        node,
        {
            inventory: inventory({
                disks: [{ id: 'S2' }, { id: 'S1', model: 'Samsung SSD 980', sizeBytes: 500_107_862_016 }, { id: 'S2' }],
            }),
        },
        at(0.1),
    )
    await ingest(pool, registry, node, { inventory: inventory() }, at(0.2))
    assert.equal((await events(node)).length, 0)
    console.log('PASS a reordered and a duplicated snapshot records nothing')

    await ingest(pool, registry, node, { inventory: inventory({ kernel: { version: '6.1.0-21' } }) }, at(1))
    let rows = await events(node)
    assert.equal(rows.length, 1)
    assert.deepEqual(
        [rows[0].scope, rows[0].category, rows[0].attribute, rows[0].change, rows[0].old_value, rows[0].new_value],
        ['host', 'kernel', 'version', 'changed', '6.1.0-18', '6.1.0-21'],
    )
    assert.equal(rows[0].detected_at.getTime(), at(1).getTime())
    console.log('PASS a changed kernel is recorded with the old and the new value at the receive time')

    await ingest(
        pool,
        registry,
        node,
        {
            inventory: inventory({
                kernel: { version: '6.1.0-21' },
                complete: false,
                unavailable: ['disks'],
                disks: [{ id: 'S2' }],
            }),
        },
        at(1.1),
    )
    await ingest(
        pool,
        registry,
        node,
        {
            inventory: inventory({
                kernel: { version: '6.1.0-21' },
                complete: false,
                disks: undefined,
                engines: undefined,
            }),
        },
        at(1.2),
    )
    assert.equal((await events(node)).length, 1)
    const {
        rows: [kept],
    } = await pool.query("SELECT facts FROM monitor_drift_state WHERE node_id=$1 AND scope='host'", [node])
    assert.ok(
        Object.keys(kept.facts).some((key) => key.startsWith('disk/S1')),
        'a partial sample must not delete S1',
    )
    console.log('PASS a partial sample marks no deletion')

    await ingest(
        pool,
        registry,
        node,
        { inventory: inventory({ kernel: { version: '6.6.0' }, status: 'denied' }) },
        at(1.3),
    )
    await ingest(
        pool,
        registry,
        node,
        { inventory: inventory({ kernel: { version: '6.6.0' }, status: 'stale' }) },
        at(1.4),
    )
    assert.equal((await events(node)).length, 1)
    console.log('PASS a denied or stale section changes nothing')

    const restartedPool = new Pool({ connectionString: process.env.DATABASE_URL, options: '-c search_path=public' })
    const restarted = registryOf()
    await ingest(restartedPool, restarted, node, { inventory: inventory({ kernel: { version: '6.1.0-21' } }) }, at(1.5))
    assert.equal((await events(node)).length, 1)
    await ingest(
        restartedPool,
        restarted,
        node,
        { inventory: inventory({ kernel: { version: '6.1.0-21' }, disks: [{ id: 'S2' }, { id: 'S3' }] }) },
        at(2),
    )
    await restartedPool.end()
    rows = await events(node)
    assert.deepEqual(
        rows.slice(1).map((row) => `${row.change}:${row.subject}`),
        ['removed:S1', 'added:S3'],
    )
    console.log('PASS the baseline and the history survive a restart and a removal needs a complete snapshot')

    const workload = (tag, digest) => ({
        complete: true,
        deployments: [
            {
                cluster: 'prod',
                namespace: 'shop',
                name: 'api',
                containers: [{ name: 'api', image: 'registry.example/api', tag, digest }],
            },
        ],
        status: 'ok',
    })
    await ingest(pool, registry, node, { workloadInventory: workload('1.4.0', 'sha256:aaaa') }, at(2.1))
    await ingest(pool, registry, node, { workloadInventory: workload('1.5.0', 'sha256:bbbb') }, at(2.2))
    rows = (await events(node)).filter((row) => row.scope === 'workloads')
    assert.deepEqual(
        rows.map((row) => [row.category, row.subject, row.attribute, row.old_value, row.new_value]),
        [
            ['kubernetes', 'prod/shop/api/api', 'digest', 'sha256:aaaa', 'sha256:bbbb'],
            ['kubernetes', 'prod/shop/api/api', 'image', 'registry.example/api:1.4.0', 'registry.example/api:1.5.0'],
        ],
    )
    console.log('PASS the workload scope has its own baseline and records image tag and digest changes')

    await pool.query(
        "INSERT INTO monitor_drift_event(node_id,scope,category,attribute,change,detected_at) VALUES ($1,'host','os','name','changed',now() - interval '500 days')",
        [node],
    )
    await ingest(
        pool,
        registry,
        node,
        { inventory: inventory({ kernel: { version: '6.1.0-30' }, disks: [{ id: 'S2' }, { id: 'S3' }] }) },
        at(2.3),
    )
    assert.equal(
        await count(
            pool,
            "SELECT count(*) FROM monitor_drift_event WHERE node_id=$1 AND detected_at < now() - interval '400 days'",
            [node],
        ),
        0,
    )
    console.log('PASS events older than the retention are pruned')

    const racing = registryOf()
    await Promise.all(
        [at(2.4), at(2.5)].map((time) =>
            ingest(
                pool,
                racing,
                node,
                { inventory: inventory({ kernel: { version: '7.0.0' }, disks: [{ id: 'S2' }, { id: 'S3' }] }) },
                time,
            ),
        ),
    )
    assert.equal(
        await count(pool, "SELECT count(*) FROM monitor_drift_event WHERE node_id=$1 AND new_value='7.0.0'", [node]),
        1,
    )
    console.log('PASS two concurrent deliveries of the same change record one event')

    const reader = new DriftReadService({ pool })
    const now = new Date()
    const listed = NodeDriftSchema.parse(await reader.nodeDrift(owner, node, { limit: 200 }, now))
    assert.deepEqual(
        listed.baselines.map((baseline) => [baseline.scope, baseline.complete]),
        [
            ['host', true],
            ['workloads', true],
        ],
    )
    const times = listed.events.map((event) => Date.parse(event.detectedAt))
    assert.deepEqual(
        times,
        [...times].sort((left, right) => right - left),
    )
    listed.events.forEach((event) => DriftEventSchema.parse(event))
    const limited = await reader.nodeDrift(owner, node, { limit: 2 }, now)
    assert.equal(limited.events.length, 2)
    assert.equal(limited.truncated, true)
    const onlyWorkloads = await reader.nodeDrift(owner, node, { limit: 50, scope: 'workloads' }, now)
    assert.ok(onlyWorkloads.events.every((event) => event.scope === 'workloads'))
    const narrow = await reader.nodeDrift(
        owner,
        node,
        { limit: 50, from: at(1).toISOString(), to: at(1.05).toISOString() },
        now,
    )
    assert.deepEqual(
        narrow.events.map((event) => event.newValue),
        ['6.1.0-21'],
    )
    console.log('PASS the node list is ordered, bounded, filtered by scope and by window')

    await assert.rejects(() => reader.nodeDrift(stranger, node, { limit: 10 }, now), NotFoundException)
    const strangerNode = await createNode(pool, stranger, 'other-node')
    await ingest(pool, registry, strangerNode, { inventory: inventory() }, at(0))
    await ingest(pool, registry, strangerNode, { inventory: inventory({ kernel: { version: '5.15.0' } }) }, at(1))
    const account = await reader.accountDrift(owner, { limit: 500 }, now)
    assert.ok(account.events.length > 0 && account.events.every((event) => event.nodeId === node))
    const theirs = await reader.accountDrift(stranger, { limit: 500 }, now)
    assert.deepEqual(
        theirs.events.map((event) => event.nodeId),
        [strangerNode],
    )
    await assert.rejects(() =>
        reader.nodeDrift(owner, node, { limit: 10, from: at(2).toISOString(), to: at(1).toISOString() }, now),
    )
    console.log('PASS account isolation and window validation')

    assertNoSinkFailures(warnings)
    console.log('PASS no section sink failed')
} finally {
    await pool.end()
}
