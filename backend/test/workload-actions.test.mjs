import assert from 'node:assert/strict'
import test from 'node:test'
import { eligibleWorkload, exchangeWorkloadAction } from '../dist/monitor/workload-actions.js'

test('workload controls honor the reported target type and collector capabilities', () => {
    const operations = ['start', 'stop', 'restart', 'logs']
    const check = (kind, scope, fields, capability, allowed) => {
        const target = 'workload.' + kind + '.012345abcdef'
        const metrics = [{ key: target + '.present', scope, value: 0, ...fields }]
        if (capability) metrics.push({ key: target + '.control', value: 1 })
        assert.deepEqual(
            operations.filter((operation) => eligibleWorkload(metrics, { target, operation })),
            allowed,
        )
    }
    check('docker', 'Workload inventory', {}, false, operations)
    check('docker', 'Docker runtime', {}, true, operations.slice(0, 3))
    check('docker', 'Docker runtime', {}, false, [])
    check('docker', 'Docker Compose project', { composeProject: 'app' }, true, operations)
    check('docker', 'Docker service', { composeProject: 'app', composeService: 'web' }, true, operations)
    check('docker', 'Docker service', { composeProject: 'app' }, true, [])
    check('kubernetes', 'Kubernetes cluster', {}, true, operations.slice(0, 3))
    check('kubernetes', 'Kubernetes deployment', {}, false, operations)
    check('kubernetes', 'Workload inventory', {}, true, ['restart', 'logs'])
    check('kubernetes', 'Workload inventory', {}, false, ['logs'])
    check('kubernetes', 'Kubernetes container', {}, true, [])
})

test('queued engine Start can be delivered while the service is stopped', () => {
    const target = 'workload.docker.012345abcdef'
    const metrics = [
        { key: target + '.present', scope: 'Docker runtime', value: 0 },
        { key: target + '.control', value: 1 },
    ]
    const job = { target, id: 'command', operation: 'start', status: 'queued', deadline: 1000 }
    const delivered = exchangeWorkloadAction({ at: 10, job }, {}, metrics, 20)
    assert.equal(delivered.command.operation, 'start')
    assert.equal(delivered.state.job.status, 'sent')
    assert.equal(exchangeWorkloadAction({ at: 10, job }, {}, metrics.slice(0, 1), 20).state.job.status, 'unavailable')
})
