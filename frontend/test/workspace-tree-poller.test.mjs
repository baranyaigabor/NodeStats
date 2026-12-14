import assert from 'node:assert/strict'
import test, { afterEach, beforeEach, mock } from 'node:test'
import { loadTs } from './support/load-ts.mjs'

class ApiError extends Error {
    constructor({ kind, retryAfterMs }) {
        super(kind)
        this.kind = kind
        this.retryAfterMs = retryAfterMs
    }
}

/**
 * Loads a fresh poller module so the per-account cooldown registry starts empty.
 * @returns {{ createWorkspaceTreePoller: Function }} The poller factory.
 */
function loadPoller() {
    return loadTs(
        new URL('../src/components/monitor/workspace-tree-poller.ts', import.meta.url),
        { '@/lib/api/errors': { ApiError } },
        {
            setTimeout: (...args) => setTimeout(...args),
            clearTimeout: (...args) => clearTimeout(...args),
            Date: { now: () => Date.now() },
        },
    )
}

/**
 * Lets pending promise continuations run without advancing the mocked clock.
 * @returns {Promise<void>} Resolves after the microtask queue drained.
 */
async function flush() {
    for (let turn = 0; turn < 8; turn++) await Promise.resolve()
}

/**
 * Builds a poller whose reads, trees and errors are recorded.
 * @param {Function} createWorkspaceTreePoller The poller factory.
 * @param {{ account?: string, read?: Function }} options Overrides for the poller dependencies.
 * @returns {{ poller: any, reads: number[], trees: unknown[], errors: unknown[], visibility: { visible: boolean } }} The poller and its observations.
 */
function build(createWorkspaceTreePoller, { account = 'account-1', read } = {}) {
    const reads = []
    const trees = []
    const errors = []
    const visibility = { visible: true }
    const poller = createWorkspaceTreePoller({
        account,
        visible: () => visibility.visible,
        read:
            read ??
            (async () => {
                reads.push(Date.now())
                return { nodes: reads.length }
            }),
        onTree: (tree) => trees.push(tree),
        onError: (error) => errors.push(error),
    })
    return { poller, reads, trees, errors, visibility }
}

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'Date'] }))
afterEach(() => mock.timers.reset())

test('the tree poller reads immediately and then once per interval', async () => {
    const { createWorkspaceTreePoller } = loadPoller()
    const { poller, reads, trees } = build(createWorkspaceTreePoller)

    poller.updateVisibility()
    await flush()
    assert.equal(reads.length, 1)
    assert.deepEqual(trees, [{ nodes: 1 }])

    mock.timers.tick(4999)
    await flush()
    assert.equal(reads.length, 1)
    mock.timers.tick(1)
    await flush()
    assert.equal(reads.length, 2)
    poller.stop()
})

test('the tree poller stays idle while hidden and polls as soon as it becomes visible', async () => {
    const { createWorkspaceTreePoller } = loadPoller()
    const { poller, reads, visibility } = build(createWorkspaceTreePoller)
    visibility.visible = false

    poller.updateVisibility()
    mock.timers.tick(60_000)
    await flush()
    assert.equal(reads.length, 0)

    visibility.visible = true
    poller.updateVisibility()
    await flush()
    assert.equal(reads.length, 1)
    poller.stop()
})

test('a rate limited response pauses every poller of the account for the advertised retry window', async () => {
    const { createWorkspaceTreePoller } = loadPoller()
    const limited = build(createWorkspaceTreePoller, {
        read: async () => {
            throw new ApiError({ kind: 'rate-limited', retryAfterMs: 8000 })
        },
    })
    const sibling = build(createWorkspaceTreePoller)

    limited.poller.updateVisibility()
    await flush()
    assert.equal(limited.errors.length, 1)

    sibling.poller.updateVisibility()
    mock.timers.tick(7999)
    await flush()
    assert.equal(sibling.reads.length, 0)
    mock.timers.tick(1)
    await flush()
    assert.equal(sibling.reads.length, 1)
    limited.poller.stop()
    sibling.poller.stop()
})

test('a manual refresh during a read discards the stale tree and reads again immediately', async () => {
    const { createWorkspaceTreePoller } = loadPoller()
    const pending = []
    const { poller, trees } = build(createWorkspaceTreePoller, {
        read: () => new Promise((resolve) => pending.push(resolve)),
    })

    poller.updateVisibility()
    await flush()
    poller.refresh()
    pending[0]({ stale: true })
    await flush()
    assert.deepEqual(trees, [])
    assert.equal(pending.length, 2)

    pending[1]({ fresh: true })
    await flush()
    assert.deepEqual(trees, [{ fresh: true }])
    poller.stop()
})

test('stopping the poller aborts the read in flight and ignores its result', async () => {
    const { createWorkspaceTreePoller } = loadPoller()
    let signal
    let finish
    const { poller, trees, errors } = build(createWorkspaceTreePoller, {
        read: (abort) => {
            signal = abort
            return new Promise((resolve) => (finish = resolve))
        },
    })

    poller.updateVisibility()
    await flush()
    poller.stop()
    assert.equal(signal.aborted, true)
    finish({ late: true })
    await flush()
    assert.deepEqual(trees, [])
    assert.deepEqual(errors, [])
})
