import assert from 'node:assert/strict'
import test from 'node:test'
import * as shared from '@fullstack-starter/shared'
import { loadTs, plain } from './support/load-ts.mjs'

const plainResult = (value) =>
    value === undefined || Object.prototype.toString.call(value) === '[object Map]' ? value : plain(value)
const unwrapped = (exports) =>
    Object.fromEntries(
        Object.entries(exports).map(([name, value]) => [
            name,
            typeof value === 'function' ? (...args) => plainResult(value(...args)) : value,
        ]),
    )

const format = unwrapped(loadTs(new URL('../src/components/monitor/operation-format.ts', import.meta.url), {}))
const model = unwrapped(
    loadTs(new URL('../src/components/monitor/cleanup/cleanup-model.ts', import.meta.url), {
        '@fullstack-starter/shared': shared,
        '../operation-format': format,
    }),
)

const MIB = 1024 ** 2
const NODE = '11111111-1111-4111-8111-111111111111'
const JOB = (digit) => `${digit}`.repeat(8) + '-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ID = (kind, name) => `docker/local/default/${kind}/${name}`

const resource = (kind, name, overrides = {}) => ({
    id: ID(kind, name),
    kind,
    engine: 'docker',
    name,
    instance: `${name}-instance`,
    estimatedBytes: 100 * MIB,
    inUse: false,
    executable: true,
    selectable: true,
    blockedReason: null,
    ...overrides,
})

const view = (resources, overrides = {}) => ({
    state: 'available',
    revision: 'rev-1',
    collectedAt: '2026-01-01T00:00:00.000Z',
    receivedAt: '2026-01-01T00:00:01.000Z',
    complete: true,
    engines: { docker: 'available', kubernetes: 'unsupported' },
    systemLog: null,
    summary: [],
    resources,
    ...overrides,
})

const item = (kind, name, status, overrides = {}) => ({
    id: ID(kind, name),
    kind,
    name,
    instance: `${name}-instance`,
    status,
    attempts: 1,
    retryable: false,
    estimatedBytes: 100 * MIB,
    reclaimedBytes: null,
    reclaimedExact: false,
    message: null,
    label: status,
    ...overrides,
})

const totals = (overrides = {}) => ({
    pending: 0,
    removed: 0,
    wouldRemove: 0,
    skippedInUse: 0,
    skippedMissing: 0,
    unsupported: 0,
    failed: 0,
    cancelled: 0,
    reclaimedBytes: 0,
    reclaimedUnmeasured: 0,
    ...overrides,
})

const job = (overrides = {}) => ({
    id: JOB(1),
    nodeId: NODE,
    mode: 'dryRun',
    status: 'succeeded',
    retryOf: null,
    dryRunId: null,
    approvedJobId: null,
    retryJobIds: [],
    failure: null,
    totals: totals(),
    items: [],
    canApprove: false,
    canRetry: false,
    approvableUntil: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    ...overrides,
})

test('the inventory is grouped by kind in a fixed order and totals come from the host summary', () => {
    const groups = model.groupResources(
        view([resource('volume', 'data'), resource('image', 'nginx'), resource('image', 'redis', { inUse: true })], {
            summary: [{ kind: 'image', count: 5, inUseCount: 1, reclaimableBytes: 5 * 1024 * MIB }],
        }),
    )
    assert.deepEqual(
        groups.map((group) => [group.kind, group.label, group.total, group.resources.length]),
        [
            ['image', 'Images', 5, 2],
            ['volume', 'Volumes', 1, 1],
        ],
    )
    assert.equal(groups[0].inUse, 1)
    assert.equal(groups[0].reclaimableBytes, 5 * 1024 * MIB)
    assert.deepEqual(model.groupResources(view([])), [])
})

test('objects are selected one by one and blocked objects can never be added', () => {
    const image = resource('image', 'nginx')
    const used = resource('image', 'redis', { inUse: true, selectable: false, blockedReason: 'The object is in use' })
    const log = resource('systemLog', 'journal', { executable: false, selectable: false })
    let selection = model.toggleSelection({}, image)
    assert.deepEqual(selection, { [image.id]: { instance: 'nginx-instance', name: 'nginx' } })
    assert.deepEqual(model.toggleSelection(selection, used), selection)
    assert.deepEqual(model.toggleSelection(selection, log), selection)
    selection = model.toggleSelection(selection, image)
    assert.deepEqual(selection, {})
})

test('a selection never grows beyond the number of items one job carries', () => {
    let selection = {}
    for (let index = 0; index < shared.CLEANUP_MAX_ITEMS_PER_JOB + 5; index += 1) {
        selection = model.toggleSelection(selection, resource('image', `image-${index}`))
    }
    assert.equal(Object.keys(selection).length, shared.CLEANUP_MAX_ITEMS_PER_JOB)
})

test('the request names every selected object with the runtime object the user saw', () => {
    const selection = model.toggleSelection(model.toggleSelection({}, resource('image', 'a')), resource('volume', 'b'))
    assert.deepEqual(model.selectionItems(selection), [
        { id: ID('image', 'a'), instance: 'a-instance' },
        { id: ID('volume', 'b'), instance: 'b-instance' },
    ])
})

test('the selection summary adds up the estimates and counts objects without a size apart', () => {
    const resources = [
        resource('image', 'a', { estimatedBytes: 100 * MIB }),
        resource('image', 'b', { estimatedBytes: 50 * MIB }),
        resource('volume', 'c', { estimatedBytes: undefined }),
    ]
    const selection = resources.reduce((chosen, entry) => model.toggleSelection(chosen, entry), {})
    const summary = model.selectionSummary(view(resources), selection)
    assert.deepEqual(summary, { count: 3, estimatedBytes: 150 * MIB, withoutSize: 1 })
    assert.equal(model.selectionText(summary), '3 objects selected, about 150 MiB, 1 without a size.')
    assert.equal(model.selectionText({ count: 0, estimatedBytes: 0, withoutSize: 0 }), 'Nothing selected.')
    assert.equal(model.selectionText({ count: 1, estimatedBytes: 0, withoutSize: 0 }), '1 object selected.')
})

test('objects that changed since they were selected are detected the way the server detects them', () => {
    const a = resource('image', 'a')
    const b = resource('image', 'b')
    const c = resource('image', 'c')
    const d = resource('volume', 'd')
    const e = resource('image', 'e')
    const selection = [a, b, c, d, e].reduce((chosen, entry) => model.toggleSelection(chosen, entry), {})
    const now = view([
        a,
        { ...b, instance: 'recreated' },
        { ...c, inUse: true, selectable: false },
        { ...d, executable: false, selectable: false },
    ])
    assert.deepEqual(model.selectionDrift(selection, now), [
        { id: b.id, change: 'recreated' },
        { id: c.id, change: 'inUse' },
        { id: d.id, change: 'notSelectable' },
        { id: e.id, change: 'missing' },
    ])
    assert.deepEqual(model.selectionDrift(selection, view([a, b, c, d, e])), [])
    assert.deepEqual(model.selectionDrift(selection, undefined), [])
    assert.deepEqual(model.selectionDrift(selection, view([], { state: 'unknown' })), [])
})

test('changed objects can be dropped from a selection and named in plain words', () => {
    const a = resource('image', 'a')
    const b = resource('image', 'b')
    const selection = [a, b].reduce((chosen, entry) => model.toggleSelection(chosen, entry), {})
    const changes = [{ id: b.id, change: 'inUse' }]
    assert.deepEqual(Object.keys(model.dropChanged(selection, changes)), [a.id])
    assert.deepEqual(model.changeNotes(changes, model.selectionNames(selection)), ['b is now in use'])
    assert.deepEqual(model.changeNotes([{ id: 'x', change: 'missing' }], new Map()), ['x no longer in the inventory'])
    assert.deepEqual(Object.keys(model.pruneSelection(selection, view([a, { ...b, instance: 'other' }]))), [a.id])
})

test('a dry run is compared with the inventory by the items it would remove', () => {
    const dryRun = job({
        items: [
            item('image', 'a', 'wouldRemove'),
            item('image', 'b', 'skippedInUse'),
            item('image', 'c', 'wouldRemove'),
        ],
        totals: totals({ wouldRemove: 2, skippedInUse: 1 }),
        canApprove: true,
    })
    const now = view([resource('image', 'a'), resource('image', 'b', { inUse: true, selectable: false })])
    assert.deepEqual(model.jobDrift(dryRun, now), [{ id: ID('image', 'c'), change: 'missing' }])
})

test('the inventory notice says what the user must know before selecting', () => {
    assert.equal(model.inventoryNotice(view([])), null)
    assert.equal(model.inventoryNotice(view([], { state: 'unknown' })).tone, 'info')
    assert.match(model.inventoryNotice(view([], { state: 'stale' })).text, /out of date/)
    assert.match(model.inventoryNotice(view([], { complete: false })).text, /incomplete/)
    assert.deepEqual(model.engineNotes(view([], { engines: { docker: 'denied', kubernetes: 'unavailable' } })), [
        'Docker denies the agent access.',
        'Kubernetes is not reachable on the host.',
    ])
    assert.deepEqual(model.engineNotes(view([])), [])
    assert.equal(model.canSelectFrom(view([])), true)
    assert.equal(model.canSelectFrom(view([], { state: 'stale' })), false)
})

test('jobs are read faster while one is active and not at all in a hidden tab', () => {
    const idle = [job()]
    const busy = [job({ id: JOB(2), mode: 'execute', status: 'running' }), job()]
    const now = Date.parse('2026-01-01T01:00:00.000Z')
    assert.equal(model.pollDelayMs(idle, false, now), model.IDLE_POLL_MS)
    assert.equal(model.pollDelayMs(busy, false, now), model.JOB_POLL_MS)
    assert.equal(model.pollDelayMs(busy, true, now), null)
    const justFinished = [job({ finishedAt: '2026-01-01T00:59:50.000Z' })]
    assert.equal(model.pollDelayMs(justFinished, false, now), model.JOB_POLL_MS)
    assert.equal(model.pollDelayMs(justFinished, false, now + model.SETTLE_WINDOW_MS), model.IDLE_POLL_MS)
    assert.equal(model.activeJobOf(busy).id, JOB(2))
    assert.equal(model.activeJobOf(idle), undefined)
})

test('every job state has a headline and a failed job shows its reason', () => {
    for (const mode of ['dryRun', 'execute']) {
        for (const status of ['queued', 'running', 'succeeded', 'partial', 'failed', 'expired', 'cancelled']) {
            assert.ok(model.jobHeadline(job({ mode, status })).length > 0)
        }
    }
    const failed = job({
        mode: 'execute',
        status: 'failed',
        failure: { code: 'agentOffline', message: 'The agent went offline.' },
    })
    assert.equal(model.jobHeadline(failed), 'The agent went offline.')
    assert.match(
        model.jobHeadline(job({ items: [item('image', 'a', 'wouldRemove')], totals: totals({ wouldRemove: 1 }) })),
        /Dry run finished: 1 item would be removed, about 100 MiB/,
    )
    assert.match(
        model.jobHeadline(job({ mode: 'execute', status: 'partial', totals: totals({ removed: 2, failed: 1 }) })),
        /partly done: 2 removed, 1 failed/,
    )
    assert.match(
        model.jobHeadline(job({ mode: 'execute', totals: totals({ removed: 3, reclaimedBytes: 300 * MIB }) })),
        /3 items removed, 300 MiB freed\./,
    )
    assert.match(
        model.jobHeadline(
            job({ mode: 'execute', totals: totals({ removed: 3, reclaimedBytes: 300 * MIB, reclaimedUnmeasured: 1 }) }),
        ),
        /3 items removed, at least 300 MiB freed \(1 not measured\)\./,
    )
    assert.match(
        model.jobHeadline(job({ mode: 'execute', totals: totals({ removed: 2, reclaimedUnmeasured: 2 }) })),
        /2 items removed, freed size not measured \(2 not measured\)\./,
    )
    assert.equal(
        model.jobHeadline(job({ mode: 'execute', totals: totals({ removed: 1 }) })),
        'Cleanup finished: 1 item removed.',
    )
})

test('item results read done, skipped: in use and failed: reason', () => {
    assert.equal(model.itemText(item('image', 'a', 'removed')), 'done')
    assert.equal(model.itemText(item('image', 'a', 'skippedInUse')), 'skipped: in use')
    assert.equal(model.itemText(item('image', 'a', 'failed', { message: 'conflict' })), 'failed: conflict')
    assert.equal(
        model.itemText(item('image', 'a', 'failed', { message: 'conflict', attempts: 2 })),
        'failed: conflict (attempt 2)',
    )
    assert.equal(model.itemTone('removed'), 'good')
    assert.equal(model.itemTone('failed'), 'bad')
    assert.equal(model.itemTone('skippedInUse'), 'neutral')
    assert.equal(model.itemBytesText(item('image', 'a', 'removed', { reclaimedBytes: 80 * MIB })), '~80 MiB')
    assert.equal(
        model.itemBytesText(item('image', 'a', 'removed', { reclaimedBytes: 80 * MIB, reclaimedExact: true })),
        '80 MiB',
    )
    assert.equal(model.itemBytesText(item('image', 'a', 'removed', { reclaimedBytes: 0, reclaimedExact: true })), '0 B')
    assert.equal(model.itemBytesText(item('image', 'a', 'removed', { reclaimedBytes: null })), '~100 MiB')
    assert.equal(model.itemBytesText(item('image', 'a', 'wouldRemove')), '~100 MiB')
    assert.equal(model.itemBytesText(item('image', 'a', 'failed', { estimatedBytes: null })), '—')
})

test('the totals line leaves out zero counts and adds the freed space', () => {
    assert.equal(
        model.totalsLine(totals({ removed: 2, skippedInUse: 1, failed: 1, reclaimedBytes: 200 * MIB })),
        '2 done · 1 skipped: in use · 1 failed · 200 MiB freed',
    )
    assert.equal(
        model.totalsLine(totals({ removed: 2, reclaimedBytes: 200 * MIB, reclaimedUnmeasured: 1 })),
        '2 done · at least 200 MiB freed',
    )
    assert.equal(model.totalsLine(totals()), 'No results yet')
})

test('only failed items worth another attempt are counted for the retry', () => {
    const partial = job({
        mode: 'execute',
        status: 'partial',
        canRetry: true,
        items: [
            item('image', 'a', 'removed'),
            item('image', 'b', 'failed', { retryable: true, attempts: 1 }),
            item('image', 'c', 'failed', { retryable: false }),
            item('image', 'd', 'failed', { retryable: true, attempts: shared.CLEANUP_MAX_ATTEMPTS }),
        ],
    })
    assert.equal(model.retryableCount(partial), 1)
})

test('the approval states what goes, that it cannot be undone and that the agent checks again', () => {
    const dryRun = job({
        items: ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => item('image', name, 'wouldRemove')),
        totals: totals({ wouldRemove: 7 }),
        canApprove: true,
    })
    const lines = model.approvalStatement(dryRun, 'Build box')
    assert.match(lines[0], /removes 7 items from Build box: a, b, c, d, e and 2 more\./)
    assert.ok(lines.some((line) => /cannot be restored/.test(line)))
    assert.ok(lines.some((line) => /about 700 MiB/.test(line)))
    assert.ok(lines.some((line) => /checks every object again/.test(line)))
    assert.equal(model.approvableItems(dryRun).length, 7)
    const unsized = job({ items: [item('image', 'a', 'wouldRemove', { estimatedBytes: null })] })
    assert.ok(model.approvalStatement(unsized, 'Build box').some((line) => /not known/.test(line)))
})
