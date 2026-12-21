import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/sections/', import.meta.url)
const { pairedHostOf, readsPairedHost, serverBackedScope } = loadTsModule(new URL('paired-host.ts', dir))

const view = { state: 'current', connected: true, effective: {}, reasons: {} }
const paired = { nodeId: 'paired-1', capabilities: view }
const scope = (overrides = {}) => ({ nodeId: 'this-machine', local: true, capabilities: undefined, ...overrides })

test('only the local machine has a paired node, a server node never does', () => {
    assert.equal(pairedHostOf(scope({ paired })), paired)
    assert.equal(pairedHostOf(scope({ paired, local: false })), undefined)
    assert.equal(pairedHostOf(scope()), undefined)
})

test('the server backed scope of a paired local machine is the paired node with its capability view and the server transport', () => {
    const backed = serverBackedScope(scope({ paired, nodeName: 'This machine', platform: 'darwin' }))
    assert.equal(backed.nodeId, 'paired-1')
    assert.equal(backed.local, false)
    assert.equal(backed.capabilities, view)
    assert.equal(backed.nodeName, 'This machine')
    assert.equal(backed.platform, 'darwin')
})

test('the server backed scope is the scope itself when there is nothing to pair', () => {
    const unpaired = scope()
    assert.equal(serverBackedScope(unpaired), unpaired)
    const remote = scope({ nodeId: 'node-1', local: false, paired })
    assert.equal(serverBackedScope(remote), remote)
})

test('a panel reads the paired node only when it works through the server and there is one', () => {
    assert.equal(readsPairedHost({ requiresServer: true }, scope({ paired })), true)
    assert.equal(readsPairedHost({ requiresServer: true }, scope()), false)
    assert.equal(readsPairedHost({ requiresServer: true }, scope({ paired, local: false })), false)
    assert.equal(readsPairedHost({}, scope({ paired })), false)
    assert.equal(readsPairedHost({ requiresServer: false }, scope({ paired })), false)
})

test('a panel with its own local transport keeps the local machine even when a paired node exists', () => {
    assert.equal(readsPairedHost({ requiresServer: true, localTransport: true }, scope({ paired })), false)
    assert.equal(readsPairedHost({ requiresServer: true, localTransport: false }, scope({ paired })), true)
})
