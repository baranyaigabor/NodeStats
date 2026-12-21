import test from 'node:test'
import assert from 'node:assert/strict'
import { WORKLOAD_NETWORK_DIRECTIONS, WORKLOAD_NETWORK_UNIT, workloadNetworkKeys } from '../dist/index.js'

test('the network keys of a workload extend its metric prefix', () => {
    assert.deepEqual(workloadNetworkKeys('workload.docker.4be1c0ffee00'), {
        rx: 'workload.docker.4be1c0ffee00.network.rx',
        tx: 'workload.docker.4be1c0ffee00.network.tx',
        coverageRepresented: 'workload.docker.4be1c0ffee00.network.coverage.represented',
        coverageExpected: 'workload.docker.4be1c0ffee00.network.coverage.expected',
    })
})

test('a network rate has two directions and a per second unit', () => {
    assert.deepEqual([...WORKLOAD_NETWORK_DIRECTIONS], ['rx', 'tx'])
    assert.equal(WORKLOAD_NETWORK_UNIT, 'B/s')
})
