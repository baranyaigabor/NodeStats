import assert from 'node:assert/strict'
import test from 'node:test'
import * as shared from '@fullstack-starter/shared'
import { loadTs, plain } from './support/load-ts.mjs'

const plainResult = (value) => (value === undefined ? undefined : plain(value))
const unwrapped = (exports) =>
    Object.fromEntries(
        Object.entries(exports).map(([name, value]) => [
            name,
            typeof value === 'function' ? (...args) => plainResult(value(...args)) : value,
        ]),
    )

const { operationGate } = unwrapped(
    loadTs(new URL('../src/components/monitor/operation-gate.ts', import.meta.url), {
        '@fullstack-starter/shared': shared,
    }),
)

const NO_CAPABILITIES = {
    processKill: false,
    dockerControl: false,
    kubernetesControl: false,
    logRead: false,
    benchmark: false,
    updater: false,
    cleanup: false,
}

const status = (overrides = {}) => ({
    state: 'current',
    connected: true,
    effective: { ...NO_CAPABILITIES },
    reasons: {},
    ...overrides,
})

test('a node without a capability view stays disabled and says the host has not reported', () => {
    for (const feature of ['benchmark', 'cleanup']) {
        const gate = operationGate(undefined, feature)
        assert.equal(gate.enabled, false)
        assert.match(gate.reason, /has not reported/)
    }
    assert.equal(operationGate(status({ state: 'unknown' }), 'benchmark').enabled, false)
})

test('a legacy agent is told to update and names the feature', () => {
    const benchmark = operationGate(status({ state: 'legacy' }), 'benchmark')
    const cleanup = operationGate(status({ state: 'legacy' }), 'cleanup')
    assert.equal(benchmark.enabled, false)
    assert.match(benchmark.reason, /does not support benchmarks/)
    assert.match(cleanup.reason, /does not support cleanup/)
})

test('a disconnected agent cannot start anything', () => {
    const gate = operationGate(
        status({ connected: false, effective: { ...NO_CAPABILITIES, benchmark: true } }),
        'benchmark',
    )
    assert.equal(gate.enabled, false)
    assert.match(gate.reason, /not connected/)
})

test('a capability that is switched off disables the control with the host reason', () => {
    const gate = operationGate(status({ reasons: { benchmark: 'capabilityMissing' } }), 'benchmark')
    assert.deepEqual(gate, { enabled: false, reason: 'This host does not allow this action.' })
    const readOnly = operationGate(status({ readOnly: true, reasons: { cleanup: 'readOnly' } }), 'cleanup')
    assert.equal(readOnly.enabled, false)
    assert.match(readOnly.reason, /read-only/)
})

test('only the effective capability of the asked feature enables the control', () => {
    const allowed = status({ effective: { ...NO_CAPABILITIES, benchmark: true } })
    assert.deepEqual(operationGate(allowed, 'benchmark'), { enabled: true, reason: null })
    assert.equal(operationGate(allowed, 'cleanup').enabled, false)
})
