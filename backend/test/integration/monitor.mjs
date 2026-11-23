import assert from 'node:assert/strict'
import { MonitorService } from '../../dist/monitor/monitor.service.js'
import { NodeQuota } from '../../dist/monitor/node-quota.js'
import { RetentionService } from '../../dist/monitor/retention.service.js'

export async function checkMonitoring(pool, user, otherUser) {
    const monitor = new MonitorService({ pool }, new NodeQuota({ pool }))
    const pairing = await monitor.start({ name: 'test node', platform: 'linux' })
    assert.equal((await monitor.poll(pairing.secret)).status, 'pending')
    const approvals = await Promise.allSettled([
        monitor.approve(user, pairing.code),
        monitor.approve(user, pairing.code),
    ])
    assert.equal(approvals.filter((result) => result.status === 'fulfilled').length, 1)
    const { token, nodeId } = await monitor.poll(pairing.secret)
    assert.equal((await monitor.poll(pairing.secret)).token, token)

    const sample = {
        at: new Date().toISOString(),
        metrics: [{ key: 'cpu.usage', group: 'cpu', label: 'CPU', unit: '%', value: 30 }],
    }
    await Promise.all([monitor.ingest('Bearer ' + token, sample), monitor.ingest('Bearer ' + token, sample)])
    await assert.rejects(() => monitor.ingest('Bearer bogus', sample), /Invalid node credential/)
    const supplied = await monitor.live(user, nodeId)
    assert.deepEqual(supplied.metrics, sample.metrics)
    await assert.rejects(() => monitor.live(otherUser, nodeId), /Node not found/)
    await assert.rejects(() => monitor.history(otherUser, nodeId, '15m', 'cpu.usage'), /Node not found/)
    assert.equal((await monitor.history(user, nodeId, '15m', 'cpu.usage')).points.length, 1)
    const batch = await monitor.series(user, nodeId, '15m', ['cpu.usage', 'gpu.absent'])
    assert.equal(batch.series['cpu.usage'][0].value, 30)
    assert.deepEqual(batch.series['gpu.absent'], [])
    assert.equal(
        (await pool.query('SELECT count(*)::int n FROM monitor_sample WHERE node_id=$1', [nodeId])).rows[0].n,
        1,
    )

    const ownFolder = await monitor.createFolder(user, 'Lab')
    const foreignFolder = await monitor.createFolder(otherUser, 'Other')
    await assert.rejects(() => monitor.updateNode(user, nodeId, { folderId: foreignFolder.id }), /Folder not found/)
    await monitor.updateNode(user, nodeId, { folderId: ownFolder.id, name: 'renamed' })
    assert.equal((await monitor.tree(user)).nodes.find((n) => n.id === nodeId).folderId, ownFolder.id)
    const sibling = await monitor.start({ name: 'sibling', platform: 'linux' })
    const { nodeId: siblingId } = await monitor.approve(user, sibling.code)
    await monitor.updateNode(user, siblingId, { folderId: ownFolder.id, position: 0 })
    const ordered = (await monitor.tree(user)).nodes.filter((n) => n.folderId === ownFolder.id)
    assert.deepEqual(
        ordered.map((n) => n.id),
        [siblingId, nodeId],
    )
    await monitor.remove(user, siblingId, 'monitor_node')
    await monitor.remove(user, ownFolder.id, 'monitor_folder')
    assert.equal((await monitor.tree(user)).nodes.find((n) => n.id === nodeId).folderId, null)
    await monitor.remove(otherUser, foreignFolder.id, 'monitor_folder')

    await pool.query(
        `INSERT INTO monitor_sample(node_id,at,readings)
        SELECT $1, date_trunc('hour', now())-interval '2 days'+i*interval '2 seconds',jsonb_build_object('cpu.usage',i*5)
        FROM generate_series(1,3) t(i)`,
        [nodeId],
    )
    await new RetentionService({ pool }).compact()
    const historical = (await monitor.history(user, nodeId, '7d', 'cpu.usage')).points[0]
    assert.equal(historical.value, 10)
    assert.equal(historical.min, 5)
    assert.equal(historical.max, 15)

    await monitor.remove(user, nodeId, 'monitor_node')
    await assert.rejects(() => monitor.ingest('Bearer ' + token, sample), /Invalid node credential/)
    console.log(
        'PASS isolated monitoring, single-use approvals, retry-safe ingest, ordering, deletion and peak-preserving retention',
    )
}
