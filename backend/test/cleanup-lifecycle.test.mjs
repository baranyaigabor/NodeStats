import assert from 'node:assert/strict'
import test from 'node:test'
import {
    inventoryIsStale,
    inventoryRevision,
    inventoryView,
    selectionChanges,
} from '../dist/monitor/cleanup/cleanup-inventory.js'
import {
    CLEANUP_DISPATCH_GRACE_MS,
    canCorrect,
    carryRetryResults,
    changedItems,
    settleFromCommand,
    settleFromOutcome,
} from '../dist/monitor/cleanup/cleanup-lifecycle.js'
import { toCleanupJob } from '../dist/monitor/cleanup/cleanup-view.js'

const NODE = '11111111-1111-4111-8111-111111111111'
const JOB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SOURCE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const IMAGE = 'docker/local/-/image/nginx:1.27'
const VOLUME = 'docker/local/-/volume/data'
const LAYER = 'docker/local/-/danglingLayer/abc'
const LOG = 'system/local/-/systemLog/journal'
const start = new Date('2026-01-01T00:00:00.000Z')
const after = (ms) => new Date(start.getTime() + ms)

const resource = (id, overrides = {}) => ({
    id,
    kind: id.split('/')[3],
    engine: 'docker',
    name: id.split('/')[4],
    instance: `instance-of-${id}`,
    estimatedBytes: 1000,
    inUse: false,
    executable: true,
    ...overrides,
})

const inventory = (resources, overrides = {}) => ({
    revision: inventoryRevision(resources),
    collectedAt: start,
    receivedAt: start,
    complete: true,
    engines: { docker: 'available', kubernetes: 'unavailable' },
    systemLog: 'unsupported',
    summary: [],
    resources,
    ...overrides,
})

const item = (id, overrides = {}) => ({
    id,
    kind: id.split('/')[3],
    name: id.split('/')[4],
    instance: `instance-of-${id}`,
    position: 0,
    status: 'pending',
    attempts: 0,
    retryable: false,
    estimatedBytes: 1000,
    reclaimedBytes: null,
    reclaimedExact: false,
    message: null,
    ...overrides,
})

const job = (overrides = {}) => ({
    id: JOB,
    userId: 'user',
    nodeId: NODE,
    mode: 'execute',
    status: 'queued',
    retryOf: null,
    dryRunId: null,
    inventoryRevision: 'rev',
    failure: null,
    createdAt: start,
    startedAt: null,
    finishedAt: null,
    ...overrides,
})

const command = (state, overrides = {}) => ({
    state,
    failureCode: null,
    errorCode: null,
    errorMessage: null,
    startedAt: null,
    ackedAt: null,
    ...overrides,
})

const outcome = (dryRun, results) => ({ dryRun, results })
const result = (id, status, overrides = {}) => ({ id, status, attempts: 1, retryable: false, ...overrides })

test('the revision follows the objects and their use, never their size', () => {
    const base = [resource(IMAGE), resource(VOLUME)]
    assert.equal(inventoryRevision(base), inventoryRevision([...base].reverse()))
    assert.equal(inventoryRevision(base), inventoryRevision([resource(IMAGE, { estimatedBytes: 5 }), resource(VOLUME)]))
    assert.notEqual(inventoryRevision(base), inventoryRevision([resource(IMAGE, { inUse: true }), resource(VOLUME)]))
    assert.notEqual(
        inventoryRevision(base),
        inventoryRevision([resource(IMAGE, { instance: 'other' }), resource(VOLUME)]),
    )
    assert.notEqual(inventoryRevision(base), inventoryRevision([resource(IMAGE)]))
})

test('the inventory is unknown without a report and stale once it is old', () => {
    assert.equal(inventoryView(undefined, start).state, 'unknown')
    const stored = inventory([resource(IMAGE), resource(LOG, { executable: false, inUse: true })])
    const fresh = inventoryView(stored, after(60_000))
    assert.equal(fresh.state, 'available')
    assert.equal(fresh.resources[0].selectable, true)
    assert.equal(fresh.resources[1].selectable, false)
    assert.match(fresh.resources[1].blockedReason, /provider/)
    const stale = inventoryView(stored, after(3_700_000))
    assert.equal(stale.state, 'stale')
    assert.equal(stale.resources[0].selectable, false)
    assert.equal(inventoryIsStale(stored, after(3_700_000)), true)
})

test('a selection that moved is reported object by object', () => {
    const current = inventory([
        resource(IMAGE, { instance: 'recreated' }),
        resource(VOLUME, { inUse: true }),
        resource(LOG, { executable: false }),
        resource(LAYER),
    ])
    const selected = [IMAGE, VOLUME, LOG, LAYER, 'docker/local/-/image/gone'].map((id) => ({
        id,
        instance: `instance-of-${id}`,
    }))
    assert.deepEqual(selectionChanges(selected, current), [
        { id: IMAGE, change: 'recreated' },
        { id: VOLUME, change: 'inUse' },
        { id: LOG, change: 'notSelectable' },
        { id: 'docker/local/-/image/gone', change: 'missing' },
    ])
    assert.deepEqual(selectionChanges([{ id: LAYER, instance: `instance-of-${LAYER}` }], current), [])
})

test('an outcome gives every item its result and the job its status', () => {
    const items = [item(IMAGE, { position: 0 }), item(VOLUME, { position: 1 }), item(LAYER, { position: 2 })]
    const settled = settleFromOutcome(
        job({ status: 'running', startedAt: start }),
        items,
        outcome(false, [
            result(IMAGE, 'removed', { reclaimedBytes: 900, reclaimedExact: true }),
            result(VOLUME, 'failed', { retryable: true, message: 'volume is busy' }),
            result(LAYER, 'skippedInUse'),
        ]),
        after(5000),
    )
    assert.equal(settled.patch.status, 'partial')
    assert.deepEqual(
        settled.items.map((entry) => [entry.status, entry.attempts, entry.retryable]),
        [
            ['removed', 1, false],
            ['failed', 1, true],
            ['skippedInUse', 1, false],
        ],
    )
    assert.equal(settled.items[0].reclaimedBytes, 900)
    assert.equal(settled.items[0].reclaimedExact, true)
    assert.equal(settled.items[1].reclaimedExact, false)
    assert.equal(settled.items[1].message, 'volume is busy')
    assert.deepEqual(changedItems(items, settled.items).length, 3)
})

test('an item the agent did not mention fails retryably, a dry run counts no attempt', () => {
    const settled = settleFromOutcome(
        job({ status: 'running' }),
        [item(IMAGE), item(VOLUME)],
        outcome(false, [result(IMAGE, 'removed')]),
        after(1000),
    )
    assert.equal(settled.items[1].status, 'failed')
    assert.equal(settled.items[1].retryable, true)
    assert.match(settled.items[1].message, /no result/)
    const dry = settleFromOutcome(
        job({ mode: 'dryRun', status: 'running' }),
        [item(IMAGE)],
        outcome(true, [result(IMAGE, 'wouldRemove', { attempts: 0 })]),
        after(1000),
    )
    assert.equal(dry.patch.status, 'succeeded')
    assert.equal(dry.items[0].attempts, 0)
    assert.equal(dry.items[0].status, 'wouldRemove')
})

test('attempts continue over retries and stay within the limit', () => {
    const retried = settleFromOutcome(
        job({ status: 'running' }),
        [item(IMAGE, { attempts: 2 })],
        outcome(false, [result(IMAGE, 'failed', { attempts: 1, retryable: true, message: 'busy' })]),
        after(1000),
    )
    assert.equal(retried.items[0].attempts, 3)
    const capped = settleFromOutcome(
        job({ status: 'running' }),
        [item(IMAGE, { attempts: 3 })],
        outcome(false, [result(IMAGE, 'failed', { attempts: 9, retryable: true })]),
        after(1000),
    )
    assert.equal(capped.items[0].attempts, 3)
})

test('an outcome of the wrong kind or for a settled job changes nothing', () => {
    assert.equal(
        settleFromOutcome(
            job({ status: 'running' }),
            [item(IMAGE)],
            outcome(true, [result(IMAGE, 'wouldRemove')]),
            start,
        ),
        null,
    )
    assert.equal(
        settleFromOutcome(
            job({ status: 'succeeded' }),
            [item(IMAGE)],
            outcome(false, [result(IMAGE, 'removed')]),
            start,
        ),
        null,
    )
})

test('the state of the command settles a job whose outcome never came', () => {
    const items = [item(IMAGE), item(VOLUME)]
    assert.equal(settleFromCommand(job(), items, command('sent'), after(1000)), null)
    assert.equal(
        settleFromCommand(job(), items, command('running', { startedAt: after(500) }), after(1000)).patch.status,
        'running',
    )
    const timeout = settleFromCommand(
        job({ status: 'running' }),
        items,
        command('failed', { failureCode: 'timeout' }),
        after(9000),
    )
    assert.equal(timeout.patch.status, 'failed')
    assert.equal(timeout.patch.failure.code, 'timeout')
    assert.deepEqual(
        timeout.items.map((entry) => [entry.status, entry.retryable]),
        [
            ['failed', true],
            ['failed', true],
        ],
    )
    assert.match(timeout.items[0].message, /unknown/)
    const expired = settleFromCommand(job(), items, command('expired'), after(9000))
    assert.equal(expired.patch.status, 'expired')
    assert.equal(expired.items[0].status, 'cancelled')
    const invalid = settleFromCommand(job({ status: 'running' }), items, command('succeeded'), after(9000))
    assert.equal(invalid.patch.failure.code, 'invalidOutcome')
    assert.equal(invalid.items[0].retryable, false)
    const engineDown = settleFromCommand(
        job({ status: 'running' }),
        items,
        command('failed', {
            failureCode: 'targetUnavailable',
            errorCode: 'engineUnavailable',
            errorMessage: 'Docker is down',
        }),
        after(9000),
    )
    assert.equal(engineDown.items[0].retryable, true)
    assert.equal(engineDown.patch.failure.message, 'Docker is down')
    const unsupported = settleFromCommand(
        job({ status: 'running' }),
        items,
        command('failed', {
            failureCode: 'targetUnavailable',
            errorCode: 'notSupported',
            errorMessage: 'No Docker here',
        }),
        after(9000),
    )
    assert.equal(unsupported.items[0].retryable, false)
    const revoked = settleFromCommand(job(), items, command('cancelled'), after(9000))
    assert.equal(revoked.patch.status, 'cancelled')
    assert.equal(revoked.patch.failure.code, 'capabilityRevoked')
    assert.equal(
        settleFromCommand(job({ status: 'failed' }), items, command('failed', { failureCode: 'timeout' }), start),
        null,
    )
})

test('a job without a command is given up after the dispatch grace', () => {
    assert.equal(settleFromCommand(job(), [item(IMAGE)], null, after(CLEANUP_DISPATCH_GRACE_MS - 1)), null)
    const lost = settleFromCommand(job(), [item(IMAGE)], null, after(CLEANUP_DISPATCH_GRACE_MS + 1))
    assert.equal(lost.patch.failure.code, 'dispatchLost')
})

test('a late outcome corrects a job that failed for lack of news, once', () => {
    const failed = job({ status: 'failed', failure: { code: 'timeout', message: 'x' }, finishedAt: after(100) })
    assert.equal(canCorrect(failed), true)
    const items = [item(IMAGE, { status: 'failed', retryable: true, message: 'The outcome is unknown' })]
    const corrected = settleFromOutcome(
        failed,
        items,
        outcome(false, [result(IMAGE, 'removed', { reclaimedBytes: 500 })]),
        after(200),
    )
    assert.equal(corrected.patch.status, 'succeeded')
    assert.equal(corrected.patch.failure, null)
    assert.equal(canCorrect(job({ status: 'failed', failure: { code: 'policyDenied', message: 'x' } })), false)
    assert.equal(canCorrect(job({ status: 'succeeded' })), false)
})

test('a retry carries its results back to the job it retried', () => {
    const source = job({ id: SOURCE, status: 'partial', finishedAt: after(100) })
    const sourceItems = [
        item(IMAGE, { position: 0, status: 'removed', attempts: 1, reclaimedBytes: 900 }),
        item(VOLUME, { position: 1, status: 'failed', attempts: 1, retryable: true, message: 'busy' }),
    ]
    const carried = carryRetryResults(source, sourceItems, [
        item(VOLUME, { position: 0, status: 'removed', attempts: 2, reclaimedBytes: 700 }),
    ])
    assert.equal(carried.patch.status, 'succeeded')
    assert.deepEqual(
        carried.items.map((entry) => [entry.id, entry.status, entry.position]),
        [
            [IMAGE, 'removed', 0],
            [VOLUME, 'removed', 1],
        ],
    )
    const stillFailing = carryRetryResults(source, sourceItems, [
        item(VOLUME, { position: 0, status: 'failed', attempts: 2, retryable: true, message: 'busy again' }),
    ])
    assert.equal(stillFailing.patch.status, 'partial')
    assert.equal(stillFailing.items[1].attempts, 2)
    assert.equal(carryRetryResults(source, sourceItems, [item(VOLUME, { status: 'cancelled' })]), null)
    assert.equal(carryRetryResults(source, sourceItems, [item(VOLUME)]), null)
})

test('the view lets a fresh dry run be approved once and a partial job be retried', () => {
    const dry = job({ mode: 'dryRun', status: 'succeeded', finishedAt: start })
    const items = [item(IMAGE, { status: 'wouldRemove' })]
    const context = { retryJobIds: [], approvedJobId: null, nodeBusy: false, now: after(60_000) }
    const view = toCleanupJob(dry, items, context)
    assert.equal(view.canApprove, true)
    assert.equal(view.approvableUntil, after(900_000).toISOString())
    assert.equal(view.items[0].label, 'would remove')
    assert.equal(toCleanupJob(dry, items, { ...context, now: after(901_000) }).canApprove, false)
    assert.equal(toCleanupJob(dry, items, { ...context, approvedJobId: SOURCE }).canApprove, false)
    assert.equal(toCleanupJob(dry, items, { ...context, nodeBusy: true }).canApprove, false)
    const partial = job({ status: 'partial', finishedAt: start })
    const failed = [item(VOLUME, { status: 'failed', retryable: true, attempts: 1, message: 'busy' })]
    const retry = toCleanupJob(partial, failed, context)
    assert.equal(retry.canRetry, true)
    assert.equal(retry.items[0].label, 'failed: busy')
    const exhausted = [item(VOLUME, { status: 'failed', retryable: true, attempts: 3, message: 'busy' })]
    assert.equal(toCleanupJob(partial, exhausted, context).canRetry, false)
})
