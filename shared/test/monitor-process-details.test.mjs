import assert from 'node:assert/strict'
import test from 'node:test'
import {
    CONTROL_CAPABILITIES,
    ControlCommandRequestSchema,
    PROCESS_DETAILS_FEATURE,
    ProcessDetailsSchema,
    WRITE_CAPABILITIES,
    capabilityDenial,
    capabilityForCommand,
    computeEffectiveCapabilities,
} from '../dist/index.js'

const sampleReport = (overrides = {}) => ({
    version: 1,
    agentVersion: '0.3.0',
    policyRevision: 'a'.repeat(64),
    readOnly: false,
    policy: {
        taskManagement: true,
        workloadManagement: false,
        dockerControl: false,
        kubernetesControl: false,
        processRead: true,
        processKill: true,
        logRead: false,
        benchmark: false,
        stress: false,
        updater: false,
        cleanup: false,
        remoteExec: false,
    },
    engines: {
        docker: 'unknown',
        kubernetes: 'unknown',
        processes: 'denied',
    },
    reportedAt: '2026-12-24T00:00:00.000Z',
    ...overrides,
})

test('processRead is a non-write control capability allowed in read-only mode and on denied process engines', () => {
    assert.ok(CONTROL_CAPABILITIES.includes('processRead'))
    assert.ok(!WRITE_CAPABILITIES.includes('processRead'))

    const report = sampleReport({ readOnly: true })
    assert.equal(capabilityDenial(report, 'processRead'), undefined)
    assert.equal(capabilityDenial(report, 'processKill'), 'readOnly')

    const effective = computeEffectiveCapabilities(report)
    assert.equal(effective.processRead, true)
    assert.equal(effective.processKill, false)
})

test('processDetails command maps to processRead and defines processDetails.v1 feature', () => {
    assert.equal(PROCESS_DETAILS_FEATURE, 'processDetails.v1')
    const request = ControlCommandRequestSchema.parse({
        kind: 'processDetails',
        args: { pid: 123, started: '456789' },
    })
    assert.equal(capabilityForCommand(request), 'processRead')
})

test('ProcessDetailsSchema enforces tagged value-or-reason fields', () => {
    const valid = ProcessDetailsSchema.parse({
        pid: 42,
        started: '100',
        collectedAt: '2026-12-24T12:00:00.000Z',
        threads: { ok: true, value: 8 },
        openFiles: { ok: true, value: { count: 12, paths: ['/etc/hosts'], pathsTruncated: false } },
        ports: { ok: false, reason: 'permission' },
        container: { ok: false, reason: 'unsupported' },
        service: { ok: true, value: { manager: 'systemd', name: 'nginx.service' } },
        exe: { ok: true, value: '/usr/sbin/nginx' },
        command: { ok: true, value: 'nginx -g daemon off;' },
        priority: { ok: false, reason: 'gone' },
    })
    assert.equal(valid.threads.ok, true)
    assert.equal(valid.ports.ok, false)

    assert.throws(() =>
        ProcessDetailsSchema.parse({
            ...valid,
            ports: { ok: false, reason: 'invalidReason' },
        }),
    )
})
