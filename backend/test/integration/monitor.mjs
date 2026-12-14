import assert from 'node:assert/strict'
import { MonitorHistoryQuerySchema, MonitorSampleSchema } from '@fullstack-starter/shared'
import { MetricsExportController } from '../../dist/monitor/metrics-export.controller.js'
import { MonitorService } from '../../dist/monitor/monitor.service.js'
import { NodeQuota } from '../../dist/monitor/node-quota.js'
import { RetentionService } from '../../dist/monitor/retention.service.js'
import { createControlStack } from '../support/control-stack.mjs'

export async function checkMonitoring(pool, user, otherUser) {
    const stack = createControlStack(pool)
    const monitor = new MonitorService({ pool }, new NodeQuota({ pool }), stack.commands, stack.sections)
    const pairing = await monitor.start({ name: 'test node', platform: 'linux' })
    assert.equal((await monitor.poll(pairing.secret)).status, 'pending')
    const approvals = await Promise.allSettled([
        monitor.approve(user, pairing.code),
        monitor.approve(user, pairing.code),
    ])
    assert.equal(approvals.filter((result) => result.status === 'fulfilled').length, 1)
    const { token, nodeId } = await monitor.poll(pairing.secret)
    assert.equal((await monitor.poll(pairing.secret)).token, token)

    const workload = {
        id: 'workload.docker.012345abcdef',
        name: 'Example container',
        kind: 'docker',
        running: true,
        composeProject: 'fixture-project',
        composeService: 'api-worker',
    }
    const runtime = {
        id: 'workload.docker.1234abcd5678',
        kind: 'docker',
        name: 'Docker',
        running: true,
        level: 'Docker runtime',
        control: true,
    }
    const service = {
        id: 'workload.kubernetes.9876abcd',
        kind: 'kubernetes',
        name: 'apps/web',
        running: true,
        level: 'Kubernetes service',
    }
    const inventory = [
        { ...workload, storageUsedBytes: 0 },
        { ...runtime, storageUsedBytes: 360, storageCapacityBytes: 1024 },
        service,
    ].map((item) => ({ ...item, stateKnown: true }))
    const sample = {
        at: new Date().toISOString(),
        metrics: [
            { key: runtime.id + '.control', label: 'Workload controls', group: 'system', unit: '', value: 1 },
            ...[runtime, service].flatMap((item) => [
                { key: item.id + '.present', label: item.name, group: 'system', unit: '', value: 1, scope: item.level },
                {
                    key: item.id + '.cpu.used',
                    label: 'CPU in use',
                    group: 'cpu',
                    unit: 'cores',
                    value: 1.25,
                    scope: item.level,
                },
            ]),
            {
                key: workload.id + '.present',
                label: workload.name,
                group: 'system',
                unit: '',
                value: 1,
                composeProject: workload.composeProject,
                composeService: workload.composeService,
            },
            { key: workload.id + '.storage.used', label: 'Storage used', group: 'storage', unit: 'B', value: 0 },
            { key: runtime.id + '.storage.used', label: 'Storage used', group: 'storage', unit: 'B', value: 360 },
            {
                key: runtime.id + '.storage.capacity',
                label: 'Storage capacity',
                group: 'storage',
                unit: 'B',
                value: 1024,
            },
            { key: service.id + '.storage.used', label: 'Storage used', group: 'storage', unit: 'B', value: null },
            { key: workload.id + '.cpu.allocated', label: 'CPU utilization', group: 'cpu', unit: '%', value: 50 },
            { key: workload.id + '.cpu.host', label: 'CPU share of host', group: 'cpu', unit: '%', value: 6.25 },
            { key: 'cpu.usage', group: 'cpu', label: 'CPU', unit: '%', value: 30 },
            { key: 'gpu.usage', group: 'gpu', label: 'GPU', unit: '%', value: null },
            { key: 'gpu.0.renderer', group: 'gpu', label: 'Renderer engine', unit: '%', value: 20 },
            { key: 'gpu.0.usage', group: 'gpu', label: 'GPU utilization', unit: '%', value: 25 },
            { key: 'power.cpu', group: 'power', label: 'CPU power', unit: 'W', value: 12 },
            { key: 'power.system.load', group: 'power', label: 'System load power', unit: 'W', value: 27.5 },
            { key: 'temperature.cpu', group: 'temperature', label: 'CPU temperature', unit: '°C', value: null },
            { key: 'temperature.board', group: 'temperature', label: 'Board temperature', unit: '°C', value: 48 },
            { key: 'storage.root.used', group: 'storage', label: 'Root volume used', unit: 'B', value: 100 },
            { key: 'storage.root.usage', group: 'storage', label: 'Root volume usage', unit: '%', value: 64 },
            { key: 'network.eth0.tx', group: 'network', label: 'eth0 tx', unit: 'B/s', value: 512 },
            { key: 'network.upload', group: 'network', label: 'Upload', unit: 'B/s', value: 4096 },
            { key: 'network.download', group: 'network', label: 'Download', unit: 'B/s', value: 8192 },
            { key: 'network.eth0.rx', group: 'network', label: 'eth0 rx', unit: 'B/s', value: 2048 },
            { key: 'system.battery', group: 'system', label: 'Battery charge', unit: '%', value: 100 },
            { key: 'system.uptime', group: 'system', label: 'System uptime', unit: 's', value: 3600 },
        ],
    }
    const validSample = MonitorSampleSchema.parse(sample)
    await Promise.all([monitor.ingest('Bearer ' + token, validSample), monitor.ingest('Bearer ' + token, validSample)])
    await assert.rejects(() => monitor.ingest('Bearer bogus', sample), /Invalid node credential/)
    const exporter = new MetricsExportController({ pool })
    const owner = { user: { id: user } },
        stranger = { user: { id: otherUser } }
    await assert.rejects(() => exporter.issue(stranger, nodeId), /Node not found/)
    const readToken = (await exporter.issue(owner, nodeId)).token
    const scrape = () => exporter.scrape('Bearer ' + readToken)
    assert.match(await scrape(), /nodestats_cpu_utilization_percent 30 /)
    assert.doesNotMatch(await scrape(), /Example container|fixture-project|apps\/web|test node/)
    await assert.rejects(() => exporter.scrape('Bearer ' + token), /Unauthorized/)
    await assert.rejects(() => exporter.scrape(), /Unauthorized/)
    await assert.rejects(() => monitor.ingest('Bearer ' + readToken, sample), /Invalid node credential/)
    await assert.rejects(() => exporter.revoke(stranger, nodeId), /Node not found/)
    const replacement = (await exporter.issue(owner, nodeId)).token
    await assert.rejects(scrape, /Unauthorized/)
    assert.match(await exporter.scrape('Bearer ' + replacement), /nodestats_cpu_utilization_percent/)
    await exporter.revoke(owner, nodeId)
    await assert.rejects(() => exporter.scrape('Bearer ' + replacement), /Unauthorized/)
    const supplied = await monitor.live(user, nodeId)
    assert.deepEqual(supplied.metrics, sample.metrics)
    const aggregateHistory = await monitor.series(user, nodeId, '15m', [
        runtime.id + '.cpu.used',
        service.id + '.cpu.used',
        runtime.id + '.storage.used',
        runtime.id + '.storage.capacity',
        workload.id + '.storage.used',
    ])
    assert.equal(aggregateHistory.series[runtime.id + '.cpu.used'][0].value, 1.25)
    assert.equal(aggregateHistory.series[service.id + '.cpu.used'][0].value, 1.25)
    assert.equal(aggregateHistory.series[runtime.id + '.storage.used'][0].value, 360)
    assert.equal(aggregateHistory.series[workload.id + '.storage.used'][0].value, 0)
    assert.deepEqual(aggregateHistory.series[runtime.id + '.storage.capacity'], [])

    const summary = (await monitor.tree(user, true)).nodes.find((node) => node.id === nodeId)
    assert.equal(Date.parse(summary.sampleAt), Date.parse(sample.at))
    assert.deepEqual(
        summary.workloads.toSorted((a, b) => a.id.localeCompare(b.id)),
        inventory,
    )
    assert.deepEqual(
        (await monitor.tree(user)).nodes
            .find((node) => node.id === nodeId)
            .workloads.toSorted((a, b) => a.id.localeCompare(b.id)),
        inventory,
    )
    const workloadHistory = await monitor.series(user, nodeId, '15m', [
        workload.id + '.cpu.allocated',
        workload.id + '.cpu.host',
        workload.id + '.present',
    ])
    assert.equal(workloadHistory.resolutionSeconds, 10)
    assert.equal(workloadHistory.series[workload.id + '.cpu.allocated'][0].value, 50)
    assert.equal(workloadHistory.series[workload.id + '.cpu.host'][0].value, 6.25)
    assert.deepEqual(workloadHistory.series[workload.id + '.present'], [])
    assert.deepEqual(summary.utilization, { cpu: 30, gpu: 25, memory: null })
    assert.deepEqual(summary.readings, {
        power: { value: 27.5, unit: 'W' },
        temperature: { value: 48, unit: '°C' },
        storage: { value: 64, unit: '%' },
        network: { value: 2048, unit: 'B/s' },
        upload: { value: 4096, unit: 'B/s' },
        download: { value: 8192, unit: 'B/s' },
        system: { value: 3600, unit: 's' },
    })
    assert.ok(!(await monitor.tree(otherUser, true)).nodes.some((node) => node.id === nodeId))
    const regular = (await monitor.tree(user)).nodes.find((node) => node.id === nodeId)
    assert.equal(regular.utilization, undefined)
    assert.equal(regular.readings, undefined)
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

    const anchor = Date.parse(sample.at) - 60_000
    const at = (offset) => new Date(anchor + offset).toISOString()
    const bounds = { from: at(1050), to: at(6050) }
    await pool.query(
        `INSERT INTO monitor_sample(node_id,at,readings)
         SELECT $1,t.at,jsonb_build_object('network.window',t.value)
         FROM unnest($2::timestamptz[], $3::int[]) AS t(at,value)`,
        [nodeId, [at(1000), at(1050), at(6050), at(6100)], [90, 10, 20, 95]],
    )
    const fixed = await monitor.history(user, nodeId, MonitorHistoryQuerySchema.parse(bounds), 'network.window')
    assert.equal(fixed.from.toISOString(), bounds.from)
    assert.equal(fixed.to.toISOString(), bounds.to)
    assert.deepEqual(
        fixed.points.map((point) => point.value),
        [10, 20],
    )
    assert.ok(fixed.points.every((point) => point.at >= fixed.from && point.at <= fixed.to))
    const custom = await monitor.series(user, nodeId, MonitorHistoryQuerySchema.parse({ range: '45m' }), [
        'network.window',
    ])
    assert.equal(custom.to - custom.from, 45 * 60_000)
    assert.equal(MonitorHistoryQuerySchema.safeParse({ from: bounds.from }).success, false)
    assert.equal(MonitorHistoryQuerySchema.safeParse({ from: bounds.to, to: bounds.from }).success, false)
    assert.equal(MonitorHistoryQuerySchema.safeParse({ range: '45m', ...bounds }).success, false)
    assert.equal(MonitorHistoryQuerySchema.safeParse({ range: '91d' }).success, false)

    const target = { pid: 42, started: '12345' }
    const process = { ...target, name: 'Test app', cpu: 10, memory: 1024, canQuit: true }
    const report = (offset, tasks) => ({
        ...sample,
        at: new Date(Date.parse(sample.at) + offset).toISOString(),
        desktopApp: true,
        tasks,
    })
    const credential = 'Bearer ' + token
    await monitor.ingest(credential, { ...report(5), desktopApp: undefined })
    assert.deepEqual(await monitor.tasks(user, nodeId), { available: false, processes: [], job: null })
    assert.equal((await monitor.tree(user)).nodes.find((node) => node.id === nodeId).desktopApp, false)
    await monitor.ingest(credential, report(8))
    assert.deepEqual(await monitor.tasks(user, nodeId), { available: false, processes: [], job: null })
    assert.equal((await monitor.tree(user)).nodes.find((node) => node.id === nodeId).desktopApp, true)
    await monitor.ingest(credential, report(10, { processes: [process] }))
    await assert.rejects(() => monitor.forceQuit(otherUser, nodeId, target), /unavailable/)
    await assert.rejects(() => monitor.forceQuit(user, nodeId, { ...target, started: '12346' }), /no longer/)
    assert.deepEqual((await monitor.tasks(user, nodeId)).processes, [process])
    await monitor.forceQuit(user, nodeId, target)
    await assert.rejects(() => monitor.forceQuit(user, nodeId, target), /already in progress/)
    const dispatch = report(20, { processes: [process] })
    const first = await monitor.ingest(credential, dispatch)
    assert.deepEqual(first.task, { ...target, id: (await monitor.tasks(user, nodeId)).job.id })
    assert.deepEqual(await monitor.ingest(credential, dispatch), { ok: true })
    assert.deepEqual(await monitor.ingest(credential, report(30, { processes: [process] })), { ok: true })
    await monitor.ingest(credential, report(40, { processes: [], result: { id: first.task.id, status: 'stopped' } }))
    assert.equal((await monitor.tasks(user, nodeId)).job.status, 'stopped')
    await monitor.ingest(credential, report(50))
    assert.equal((await monitor.tasks(user, nodeId)).available, false)
    await assert.rejects(() => monitor.forceQuit(user, nodeId, target), /offline or disabled/)

    const ownFolder = await monitor.createFolder(user, 'Lab')
    const foreignFolder = await monitor.createFolder(otherUser, 'Other')
    await assert.rejects(() => monitor.updateNode(user, nodeId, { folderId: foreignFolder.id }), /Folder not found/)
    await monitor.updateNode(user, nodeId, { folderId: ownFolder.id, name: 'renamed' })
    assert.equal((await monitor.tree(user)).nodes.find((n) => n.id === nodeId).folderId, ownFolder.id)
    const sibling = await monitor.start({ name: 'sibling', platform: 'docker' })
    const { nodeId: siblingId } = await monitor.approve(user, sibling.code)
    const siblingToken = (await monitor.poll(sibling.secret)).token
    assert.deepEqual(await monitor.ingest('Bearer ' + siblingToken, report(60, { processes: [process] })), { ok: true })
    await assert.rejects(() => monitor.tasks(user, siblingId), /unavailable/)
    await assert.rejects(() => monitor.forceQuit(user, siblingId, target), /unavailable/)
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

    const engineReport = (offset, workloadControl) => ({
        ...report(offset),
        workloadControl,
        metrics: sample.metrics.map((metric) =>
            metric.key === runtime.id + '.present' ? { ...metric, value: 0 } : metric,
        ),
    })
    await monitor.ingest(credential, engineReport(70, {}))
    assert.equal(
        (await monitor.tree(user)).nodes.find(({ id }) => id === nodeId).workloads.find(({ id }) => id === runtime.id)
            .running,
        false,
    )
    assert.equal((await monitor.workloadActions(user, nodeId, runtime.id)).available, true)
    await assert.rejects(
        () => monitor.requestWorkloadAction(user, nodeId, { target: runtime.id, operation: 'logs' }),
        /unavailable/,
    )
    await monitor.requestWorkloadAction(user, nodeId, { target: runtime.id, operation: 'start' })
    const { workloadCommand } = await monitor.ingest(credential, engineReport(80, {}))
    assert.equal(workloadCommand.operation, 'start')
    assert.equal(workloadCommand.target, runtime.id)
    await monitor.ingest(credential, engineReport(90, { result: { id: workloadCommand.id, status: 'done' } }))
    assert.equal((await monitor.workloadActions(user, nodeId, runtime.id)).job.status, 'done')

    await monitor.remove(user, nodeId, 'monitor_node')
    await assert.rejects(() => monitor.ingest('Bearer ' + token, sample), /Invalid node credential/)
    console.log(
        'PASS isolated monitoring, single-use approvals, retry-safe ingest, ordering, deletion and peak-preserving retention',
    )
}
