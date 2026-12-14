/* eslint-disable @typescript-eslint/no-require-imports -- Node test for the Electron main process. */
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createAccountRequests } = require('../src/account-requests.cjs')

const collectorRequest = (user = 'alice', overrides = {}) => ({
    user,
    enabled: true,
    taskManagement: true,
    workloadManagement: false,
    ...overrides,
})

function createRequests({ pair } = {}) {
    const paired = []
    const workload = []
    const errors = []
    const requests = createAccountRequests({
        pairCollector: async (request) => {
            paired.push(request)
            await pair?.(request)
        },
        setLocalWorkloadManagement: (enabled) => workload.push(enabled),
        onError: (error) => errors.push(error.message),
    })
    return { requests, paired, workload, errors }
}

test('the last valid requests are played again when the same account is verified after the sign-out', async () => {
    const { requests, paired, workload } = createRequests()
    requests.rememberCollector(collectorRequest('alice', { workloadManagement: true }))
    requests.rememberLocalWorkloadManagement('alice')
    requests.signedOut('alice')
    await requests.verified('alice')
    assert.deepEqual(paired, [collectorRequest('alice', { workloadManagement: true })])
    assert.deepEqual(workload, [true])
})

test('a replay happens once per sign-out', async () => {
    const { requests, paired, workload } = createRequests()
    requests.rememberCollector(collectorRequest())
    requests.rememberLocalWorkloadManagement('alice')
    await requests.verified('alice')
    assert.equal(paired.length, 0)
    requests.signedOut('alice')
    await requests.verified('alice')
    await requests.verified('alice')
    assert.equal(paired.length, 1)
    assert.deepEqual(workload, [true])
})

test('only the last request of each kind is played and the requests that were turned off stay off', async () => {
    const { requests, paired, workload } = createRequests()
    requests.rememberCollector(collectorRequest('alice', { taskManagement: false }))
    requests.rememberCollector(collectorRequest('alice', { taskManagement: true }))
    requests.rememberLocalWorkloadManagement('alice')
    requests.rememberLocalWorkloadManagement(null)
    requests.signedOut('alice')
    await requests.verified('alice')
    assert.deepEqual(paired, [collectorRequest('alice', { taskManagement: true })])
    assert.deepEqual(workload, [])
})

test('an unpaired collector request clears the memory of the collector', async () => {
    const { requests, paired } = createRequests()
    requests.rememberCollector(collectorRequest())
    requests.rememberCollector(null)
    requests.signedOut('alice')
    await requests.verified('alice')
    assert.deepEqual(paired, [])
})

test('a stored request is not changed by later edits of the object that was passed in', async () => {
    const { requests, paired } = createRequests()
    const request = collectorRequest()
    requests.rememberCollector(request)
    request.enabled = false
    requests.signedOut('alice')
    await requests.verified('alice')
    assert.equal(paired[0].enabled, true)
})

test('another account that is verified after the sign-out gets nothing and the memory is dropped', async () => {
    const { requests, paired, workload } = createRequests()
    requests.rememberCollector(collectorRequest('alice'))
    requests.rememberLocalWorkloadManagement('alice')
    requests.signedOut('alice')
    await requests.verified('bob')
    await requests.verified('alice')
    requests.signedOut('alice')
    await requests.verified('alice')
    assert.deepEqual(paired, [])
    assert.deepEqual(workload, [])
})

test('a sign-out without a verified account replays nothing', async () => {
    const { requests, paired, workload } = createRequests()
    requests.rememberCollector(collectorRequest())
    requests.rememberLocalWorkloadManagement('alice')
    requests.signedOut(undefined)
    await requests.verified('alice')
    assert.deepEqual(paired, [])
    assert.deepEqual(workload, [])
})

test('forgetting drops the memory and the pending replay', async () => {
    const { requests, paired, workload } = createRequests()
    requests.rememberCollector(collectorRequest())
    requests.rememberLocalWorkloadManagement('alice')
    requests.signedOut('alice')
    requests.forget()
    await requests.verified('alice')
    requests.rememberCollector(collectorRequest())
    requests.forget()
    requests.signedOut('alice')
    await requests.verified('alice')
    assert.deepEqual(paired, [])
    assert.deepEqual(workload, [])
})

test('a request of the same kind that arrives during the replay wins over the replay', async () => {
    let release
    const gate = new Promise((resolve) => {
        release = resolve
    })
    const { requests, paired, workload } = createRequests({ pair: () => gate })
    requests.rememberCollector(collectorRequest())
    requests.rememberLocalWorkloadManagement('alice')
    requests.signedOut('alice')
    const replay = requests.verified('alice')
    requests.rememberLocalWorkloadManagement(null)
    release()
    await replay
    assert.equal(paired.length, 1)
    assert.deepEqual(workload, [])
})

test('a failing replay is reported and does not reject', async () => {
    const { requests, workload, errors } = createRequests({
        pair: async () => {
            throw new Error('spawn failed')
        },
    })
    requests.rememberCollector(collectorRequest())
    requests.rememberLocalWorkloadManagement('alice')
    requests.signedOut('alice')
    await requests.verified('alice')
    assert.deepEqual(errors, ['spawn failed'])
    assert.deepEqual(workload, [])
})

test('a failed retry during the outage does not lose the pending replay', async () => {
    const { requests, paired, workload } = createRequests()
    requests.rememberCollector(collectorRequest())
    requests.rememberLocalWorkloadManagement('alice')
    requests.signedOut('alice')
    requests.signedOut(undefined)
    requests.signedOut(undefined)
    await requests.verified('alice')
    assert.equal(paired.length, 1)
    assert.deepEqual(workload, [true])
})
