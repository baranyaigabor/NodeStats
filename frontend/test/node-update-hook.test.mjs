import assert from 'node:assert/strict'
import test from 'node:test'
import * as shared from '@fullstack-starter/shared'
import { loadTs, plain } from './support/load-ts.mjs'

const logic = loadTs(new URL('../src/components/monitor/node-update.ts', import.meta.url), {
    '@fullstack-starter/shared': shared,
})

const capabilities = {
    state: 'current',
    connected: true,
    agentVersion: '0.2.5',
    effective: { processKill: true, dockerControl: true, kubernetesControl: true, logRead: true, updater: true },
    reasons: {},
}
const job = (overrides = {}) => ({
    commandId: '3f6c1d2e-0a4b-4c1e-8f60-2f7f6a1b9c01',
    outcome: 'pending',
    requestedAt: '2026-03-01T12:00:00.000Z',
    ...overrides,
})
const REQUEST_ID = '9b1e5c7a-2d3f-4a6b-8c9d-0e1f2a3b4c5d'
const settle = () => new Promise((resolve) => setImmediate(resolve))

/**
 * Runs the hook against a minimal React stand-in: state slots that persist between renders, effects that run
 * only when their dependencies changed, and timers that fire when the test says so.
 */
function createHarness({ node: initialNode, reads = [], requests = [] }) {
    let node = initialNode
    const slots = []
    const effects = []
    const cleanups = []
    const timers = new Map()
    const calls = { reads: 0, requests: [] }
    let cursor = 0
    let effectCursor = 0
    let nextTimer = 1
    let latest

    const react = {
        useState(initial) {
            const index = cursor++
            if (!(index in slots)) slots[index] = initial
            return [
                slots[index],
                (next) => {
                    slots[index] = typeof next === 'function' ? next(slots[index]) : next
                },
            ]
        },
        useEffect(effect, dependencies) {
            const index = effectCursor++
            effects[index] = { effect, dependencies, ran: effects[index]?.ran }
        },
    }
    const api = {
        readNodeUpdate: async () => {
            calls.reads++
            const next = reads.shift()
            if (next instanceof Error) throw next
            return next
        },
        requestNodeUpdate: async (nodeId, args) => {
            calls.requests.push([nodeId, plain(args)])
            const outcome = requests.shift()
            if (outcome instanceof Error) throw outcome
            return REQUEST_ID
        },
    }
    const hook = loadTs(
        new URL('../src/components/monitor/useNodeUpdate.ts', import.meta.url),
        { react, '@fullstack-starter/shared': shared, './node-update-api': api, './node-update': logic },
        {
            setTimeout: (callback) => {
                const id = nextTimer++
                timers.set(id, callback)
                return id
            },
            clearTimeout: (id) => timers.delete(id),
            Error,
        },
    ).useNodeUpdate

    return {
        calls,
        timers,
        setNode(next) {
            node = next
        },
        get model() {
            return latest
        },
        render() {
            cursor = 0
            effectCursor = 0
            latest = hook(node)
            return latest
        },
        async flush() {
            for (const [index, entry] of effects.entries()) {
                if (entry.ran?.every((value, at) => Object.is(value, entry.dependencies[at]))) continue
                entry.ran = entry.dependencies
                cleanups[index]?.()
                cleanups[index] = entry.effect()
            }
            await settle()
            this.render()
        },
        async fireTimers() {
            const due = [...timers.values()]
            timers.clear()
            for (const callback of due) await callback()
            await settle()
            this.render()
        },
    }
}

const remoteNode = (overrides = {}) => ({
    id: 'node-1',
    platform: 'linux',
    desktopApp: false,
    workload: null,
    capabilities,
    ...overrides,
})

test('a node that cannot be updated never reads or polls anything', async () => {
    const harness = createHarness({ node: remoteNode({ desktopApp: true }) })
    harness.render()
    await harness.flush()
    assert.equal(harness.model.gate.visible, false)
    assert.equal(harness.calls.reads, 0)
    assert.equal(harness.timers.size, 0)
})

test('the status is read when the action is shown and an idle node is not polled', async () => {
    const harness = createHarness({
        node: remoteNode(),
        reads: [{ status: { ...capabilities, agentVersion: '0.2.6' }, job: job({ outcome: 'succeeded' }) }],
    })
    harness.render()
    assert.equal(harness.model.agentVersion, '0.2.5')
    await harness.flush()
    assert.equal(harness.calls.reads, 1)
    assert.equal(harness.model.agentVersion, '0.2.6')
    assert.equal(harness.model.job.outcome, 'succeeded')
    assert.equal(harness.timers.size, 0)
})

test('a capability view that arrives while the action is open reveals it and starts the read', async () => {
    const harness = createHarness({
        node: remoteNode({ capabilities: undefined }),
        reads: [{ status: capabilities, job: null }],
    })
    harness.render()
    await harness.flush()
    assert.equal(harness.model.gate.visible, false)
    assert.equal(harness.calls.reads, 0)
    harness.setNode(remoteNode())
    harness.render()
    harness.render()
    assert.equal(harness.model.gate.visible, true)
    await harness.flush()
    assert.equal(harness.calls.reads, 1)
})

test('a running update is polled until it reaches its final status', async () => {
    const harness = createHarness({
        node: remoteNode(),
        reads: [
            { status: capabilities, job: job() },
            { status: capabilities, job: job() },
            {
                status: capabilities,
                job: job({ outcome: 'rolledBack', reason: 'Version 0.2.7 did not finish startup' }),
            },
        ],
    })
    harness.render()
    await harness.flush()
    assert.equal(harness.timers.size, 1)
    await harness.fireTimers()
    assert.equal(harness.timers.size, 1)
    await harness.fireTimers()
    assert.equal(harness.calls.reads, 3)
    assert.equal(harness.model.job.outcome, 'rolledBack')
    assert.equal(harness.timers.size, 0)
})

test('a failed read is reported and retried', async () => {
    const harness = createHarness({
        node: remoteNode(),
        reads: [new Error('Service unavailable'), { status: capabilities, job: null }],
    })
    harness.render()
    await harness.flush()
    assert.equal(harness.model.error, 'Service unavailable')
    assert.equal(harness.timers.size, 1)
    await harness.fireTimers()
    assert.equal(harness.model.error, '')
    assert.equal(harness.model.job, null)
})

test('an invalid release is refused before anything is asked or sent', async () => {
    const harness = createHarness({ node: remoteNode(), reads: [{ status: capabilities, job: null }] })
    harness.render()
    await harness.flush()
    harness.model.setVersion('1.2')
    harness.render()
    harness.model.ask()
    harness.render()
    assert.equal(harness.model.confirming, false)
    assert.match(harness.model.error, /version/)
    await harness.model.confirm()
    assert.deepEqual(harness.calls.requests, [])
})

test('a confirmed update is requested once and followed until it settles', async () => {
    const harness = createHarness({
        node: remoteNode(),
        reads: [
            { status: capabilities, job: null },
            { status: capabilities, job: job({ channel: 'beta', version: '0.2.6' }) },
            { status: capabilities, job: job({ outcome: 'succeeded', channel: 'beta', version: '0.2.6' }) },
        ],
    })
    harness.render()
    await harness.flush()
    harness.model.setChannel(' beta ')
    harness.model.setVersion('0.2.6')
    harness.render()
    harness.model.ask()
    harness.render()
    assert.equal(harness.model.confirming, true)
    assert.equal(harness.model.error, '')
    harness.model.cancel()
    harness.render()
    assert.equal(harness.model.confirming, false)
    harness.model.ask()
    harness.render()
    await harness.model.confirm()
    harness.render()
    assert.deepEqual(harness.calls.requests, [['node-1', { channel: 'beta', version: '0.2.6' }]])
    assert.equal(harness.model.confirming, false)
    assert.equal(harness.model.sending, false)
    await harness.flush()
    assert.equal(harness.model.job.outcome, 'pending')
    assert.equal(harness.timers.size, 1)
    await harness.fireTimers()
    assert.equal(harness.model.job.outcome, 'succeeded')
    assert.equal(harness.timers.size, 0)
})

test('a refused request shows the server message and leaves the confirmation', async () => {
    const harness = createHarness({
        node: remoteNode(),
        reads: [{ status: capabilities, job: null }],
        requests: [new Error('An update is already in progress on this host')],
    })
    harness.render()
    await harness.flush()
    harness.model.ask()
    harness.render()
    await harness.model.confirm()
    harness.render()
    assert.equal(harness.model.error, 'An update is already in progress on this host')
    assert.equal(harness.model.confirming, false)
    assert.equal(harness.model.sending, false)
    assert.equal(harness.calls.reads, 1)
})

test('the outcome of an earlier update is replaced at once by the update that was just confirmed', async () => {
    const harness = createHarness({
        node: remoteNode(),
        reads: [
            { status: capabilities, job: job({ outcome: 'rolledBack', version: '0.2.7' }) },
            { status: capabilities, job: job({ outcome: 'succeeded', version: '0.2.6' }) },
        ],
    })
    harness.render()
    await harness.flush()
    assert.equal(harness.model.job.outcome, 'rolledBack')
    harness.model.setVersion('0.2.6')
    harness.render()
    harness.model.ask()
    harness.render()
    await harness.model.confirm()
    harness.render()
    assert.equal(harness.model.job.outcome, 'pending')
    assert.equal(harness.model.job.commandId, REQUEST_ID)
    assert.equal(harness.model.job.version, '0.2.6')
    await harness.flush()
    assert.equal(harness.model.job.outcome, 'succeeded')
})
