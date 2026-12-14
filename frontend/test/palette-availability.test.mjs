import test from 'node:test'
import assert from 'node:assert/strict'
import { createNodeActionPolicy, readNodeCapabilities } from '../src/components/palette/palette-availability.ts'

const policy = (overrides = {}) =>
    createNodeActionPolicy({
        signedIn: true,
        local: false,
        localWorkloadControl: false,
        localTaskControl: false,
        capabilities: null,
        isOnline: () => true,
        ...overrides,
    })

const codeOf = (availability) => (availability.enabled ? 'enabled' : availability.code)
const WRITE_OPERATIONS = ['start', 'stop', 'restart']

test('a node without reported capabilities is never blocked by them', () => {
    const rules = policy()
    for (const operation of [...WRITE_OPERATIONS, 'logs']) {
        assert.equal(codeOf(rules.workloadAction('docker', operation)), 'enabled')
        assert.equal(codeOf(rules.workloadAction('kubernetes', operation)), 'enabled')
    }
    assert.equal(codeOf(rules.forceQuit()), 'enabled')
})

test('capabilities are parsed defensively and malformed data counts as unknown', () => {
    assert.equal(readNodeCapabilities({ id: 'n' }), null)
    assert.equal(readNodeCapabilities(null), null)
    assert.equal(readNodeCapabilities('text'), null)
    assert.equal(readNodeCapabilities({ capabilities: 'yes' }), null)
    assert.equal(readNodeCapabilities({ capabilities: { readOnly: 'true' } }), null)
    assert.deepEqual(
        readNodeCapabilities({
            capabilities: { version: 1, readOnly: true, effective: { dockerControl: false, extra: 1 }, policy: {} },
        }),
        { readOnly: true, effective: { dockerControl: false } },
    )
})

test('a read-only node disables every write action with the reason but keeps log access', () => {
    const rules = policy({
        capabilities: readNodeCapabilities({
            capabilities: {
                readOnly: true,
                effective: { dockerControl: false, kubernetesControl: false, processKill: false, logRead: true },
            },
        }),
    })
    for (const operation of WRITE_OPERATIONS) {
        const verdict = rules.workloadAction('docker', operation)
        assert.equal(codeOf(verdict), 'read-only')
        assert.match(verdict.reason, /read-only/)
    }
    assert.equal(codeOf(rules.workloadAction('docker', 'logs')), 'enabled')
    assert.equal(codeOf(rules.workloadAction('kubernetes', 'logs')), 'enabled')
    assert.equal(codeOf(rules.forceQuit()), 'read-only')
})

test('an explicit false capability disables only the matching actions', () => {
    const rules = policy({
        capabilities: { effective: { dockerControl: false, logRead: false, processKill: false } },
    })
    const docker = rules.workloadAction('docker', 'restart')
    assert.equal(codeOf(docker), 'capability-missing')
    assert.match(docker.reason, /Docker control/)
    assert.equal(codeOf(rules.workloadAction('kubernetes', 'restart')), 'enabled')
    assert.match(rules.workloadAction('docker', 'logs').reason, /reading logs/)
    assert.match(rules.forceQuit().reason, /force quitting/)
    assert.equal(
        codeOf(
            policy({ capabilities: { effective: { kubernetesControl: false } } }).workloadAction('kubernetes', 'stop'),
        ),
        'capability-missing',
    )
})

test('a stale or offline node disables actions before capabilities are considered', () => {
    const rules = policy({ isOnline: () => false, capabilities: { readOnly: true } })
    assert.equal(codeOf(rules.workloadAction('docker', 'logs')), 'offline')
    assert.equal(codeOf(rules.workloadAction('docker', 'restart')), 'offline')
    assert.equal(codeOf(rules.forceQuit()), 'offline')
})

test('freshness is evaluated on every call so a node that went stale is caught', () => {
    let online = true
    const rules = policy({ isOnline: () => online })
    assert.equal(codeOf(rules.workloadAction('docker', 'restart')), 'enabled')
    online = false
    assert.equal(codeOf(rules.workloadAction('docker', 'restart')), 'offline')
})

test('actions need a signed-in account; the local machine also needs its desktop opt-in', () => {
    assert.equal(codeOf(policy({ signedIn: false }).workloadAction('docker', 'logs')), 'signed-out')
    assert.equal(codeOf(policy({ signedIn: false }).forceQuit()), 'signed-out')
    const local = (overrides) => policy({ local: true, ...overrides })
    assert.equal(codeOf(local({}).workloadAction('docker', 'restart')), 'local-disabled')
    assert.match(local({}).workloadAction('docker', 'restart').reason, /workload controls/)
    assert.equal(codeOf(local({ localWorkloadControl: true }).workloadAction('docker', 'restart')), 'enabled')
    assert.equal(codeOf(local({}).forceQuit()), 'local-disabled')
    assert.match(local({}).forceQuit().reason, /task management/)
    assert.equal(codeOf(local({ localTaskControl: true, signedIn: false }).forceQuit()), 'enabled')
    assert.equal(codeOf(local({ signedIn: false }).workloadAction('docker', 'logs')), 'signed-out')
})

test('virtual machines cannot be controlled', () => {
    assert.equal(codeOf(policy().workloadAction('vm', 'restart')), 'unsupported')
})
