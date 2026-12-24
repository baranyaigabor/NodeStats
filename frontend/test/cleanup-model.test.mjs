import assert from 'node:assert/strict'
import test, { describe } from 'node:test'
import * as shared from '@fullstack-starter/shared'
import { loadTs, plain } from './support/load-ts.mjs'
import { loadTsModule } from './ts-graph.mjs'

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

// Smart cleanup: risk, ordering, smart selection and the confirmation by level. The helpers below are scoped to this block.
describe('smart cleanup risk', () => {
    const format = loadTs(new URL('../src/components/monitor/operation-format.ts', import.meta.url), {})
    const unwrapped = (exports) =>
        Object.fromEntries(
            Object.entries(exports).map(([name, value]) => [
                name,
                typeof value === 'function' ? (...args) => plain(value(...args)) : value,
            ]),
        )

    const risk = unwrapped(
        loadTs(new URL('../src/components/monitor/cleanup/cleanup-risk.ts', import.meta.url), {
            '@fullstack-starter/shared': shared,
            '../operation-format': format,
        }),
    )

    const MIB = 1024 ** 2
    const GIB = 1024 ** 3
    const ID = (kind, name) => `docker/local/default/${kind}/${name}`

    const assessment = (level, overrides = {}) => ({
        level,
        recoverability: 'repullable',
        stillNeeded: 'unlikely',
        disruption: 'none',
        reasons: [{ code: 'baseline', direction: 'baseline', strength: 'fact', text: `Rated ${level}` }],
        recommended: level === 'safe' || level === 'low',
        ruleset: 1,
        ...overrides,
    })

    const resource = (kind, name, level, overrides = {}) => ({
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
        assessment: level === null ? null : assessment(level),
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

    const names = (resources) => resources.map((entry) => entry.name)
    const selectionOf = (...entries) =>
        Object.fromEntries(entries.map((entry) => [entry.id, { instance: entry.instance, name: entry.name }]))

    const jobItem = (entry, overrides = {}) => ({
        id: entry.id,
        kind: entry.kind,
        name: entry.name,
        instance: entry.instance,
        status: 'wouldRemove',
        attempts: 1,
        retryable: false,
        estimatedBytes: entry.estimatedBytes ?? null,
        reclaimedBytes: null,
        reclaimedExact: false,
        message: null,
        label: 'would remove',
        ...overrides,
    })

    const dryRun = (items) => ({
        id: '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        nodeId: '11111111-1111-4111-8111-111111111111',
        mode: 'dryRun',
        status: 'succeeded',
        retryOf: null,
        dryRunId: null,
        approvedJobId: null,
        retryJobIds: [],
        failure: null,
        totals: {},
        items,
        canApprove: true,
        canRetry: false,
        approvableUntil: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: null,
        finishedAt: null,
    })

    test('objects are ordered recommended first, then by level, then by size, biggest first', () => {
        const resources = [
            resource('image', 'high-big', 'high', { estimatedBytes: 900 * MIB }),
            resource('image', 'low-small', 'low', { estimatedBytes: 10 * MIB }),
            resource('image', 'medium', 'medium', { estimatedBytes: 500 * MIB }),
            resource('buildCache', 'safe-small', 'safe', { estimatedBytes: 5 * MIB }),
            resource('image', 'low-big', 'low', { estimatedBytes: 400 * MIB }),
            resource('image', 'unrated', null, { estimatedBytes: 999 * MIB }),
            resource('image', 'safe-blocked', 'safe', {
                selectable: false,
                assessment: assessment('safe', { recommended: false }),
            }),
        ]
        assert.deepEqual(names([...resources].sort(risk.compareByRisk)), [
            'safe-small',
            'low-big',
            'low-small',
            'safe-blocked',
            'medium',
            'high-big',
            'unrated',
        ])
    })

    test('the by risk view puts the recommended objects in the first section and drops empty sections', () => {
        const sections = risk.groupByRisk([
            resource('image', 'a', 'high'),
            resource('image', 'b', 'low'),
            resource('image', 'c', 'medium', { estimatedBytes: 200 * MIB }),
            resource('image', 'd', 'protected', { selectable: false }),
        ])
        assert.deepEqual(
            sections.map((section) => [section.key, section.label, section.resources.length]),
            [
                ['recommended', 'Recommended', 1],
                ['medium', 'Medium risk', 1],
                ['high', 'High risk', 1],
                ['protected', 'Protected', 1],
            ],
        )
        assert.equal(sections[0].reclaimableBytes, 100 * MIB)
        assert.equal(sections[3].reclaimableBytes, 0)
    })

    test('the summary adds up the reclaimable bytes per level and counts protected objects apart', () => {
        const totals = risk.levelTotals([
            resource('image', 'a', 'safe', { estimatedBytes: 2 * GIB }),
            resource('image', 'b', 'low', { estimatedBytes: GIB }),
            resource('image', 'c', 'medium', { estimatedBytes: GIB }),
            resource('image', 'd', 'medium', { selectable: false, estimatedBytes: 5 * GIB }),
            resource('image', 'e', 'protected', { selectable: false, estimatedBytes: 7 * GIB }),
        ])
        assert.deepEqual(
            totals.map((entry) => [entry.level, entry.count, entry.bytes]),
            [
                ['safe', 1, 2 * GIB],
                ['low', 1, GIB],
                ['medium', 1, GIB],
                ['high', 0, 0],
                ['protected', 1, 0],
            ],
        )
        assert.equal(
            risk.riskSummaryText(totals, true),
            '4 GiB reclaimable: 2 GiB safe, 1 GiB low, 1 GiB medium, 1 protected.',
        )
        assert.match(risk.riskSummaryText(totals, false), /^At least 4 GiB reclaimable/)
        assert.equal(risk.riskSummaryText(risk.levelTotals([]), true), 'Nothing can be reclaimed.')
    })

    test('the list is complete only when it holds every object the host counted', () => {
        const summary = [{ kind: 'image', count: 3, inUseCount: 0, reclaimableBytes: 0 }]
        assert.equal(risk.listIsComplete(view([resource('image', 'a', 'low')], { summary })), false)
        assert.equal(
            risk.listIsComplete(
                view([resource('image', 'a', 'low'), resource('image', 'b', 'low'), resource('image', 'c', 'low')], {
                    summary,
                }),
            ),
            true,
        )
    })

    test('select safe ticks only the safe objects that can be selected and never unticks', () => {
        const safe = resource('buildCache', 'cache', 'safe')
        const manual = resource('image', 'manual', 'high')
        const inventory = view([
            safe,
            resource('image', 'low', 'low'),
            resource('image', 'blocked', 'safe', { selectable: false }),
            manual,
            resource('image', 'unrated', null),
        ])
        const result = risk.selectSafe(inventory, selectionOf(manual))
        assert.deepEqual(Object.keys(result.selection).sort(), [manual.id, safe.id].sort())
        assert.equal(result.added, 1)
        assert.equal(result.remaining, 0)
        assert.match(result.note, /Selected 1 safe object, about 100 MiB\./)
        const again = risk.selectSafe(inventory, result.selection)
        assert.equal(again.added, 0)
        assert.deepEqual(again.selection, result.selection)
        assert.equal(again.note, 'All safe objects are selected.')
        assert.equal(
            risk.selectSafe(view([resource('image', 'a', 'medium')]), {}).note,
            'There are no safe objects to select.',
        )
    })

    test('select recommended ticks safe and low objects and leaves medium, high and protected alone', () => {
        const inventory = view([
            resource('buildCache', 'safe', 'safe'),
            resource('image', 'low', 'low'),
            resource('image', 'medium', 'medium'),
            resource('image', 'high', 'high'),
            resource('image', 'protected', 'protected', { selectable: false }),
            resource('image', 'old-server', null),
        ])
        const result = risk.selectRecommended(inventory, {})
        assert.deepEqual(Object.keys(result.selection).sort(), [ID('buildCache', 'safe'), ID('image', 'low')].sort())
    })

    test('a smart selection stops at the limit of one job and says how many objects remain', () => {
        const many = Array.from({ length: shared.CLEANUP_MAX_ITEMS_PER_JOB + 6 }, (_, index) =>
            resource('image', `image-${String(index).padStart(3, '0')}`, 'low', { estimatedBytes: (index + 1) * MIB }),
        )
        const result = risk.selectRecommended(view(many), {})
        assert.equal(Object.keys(result.selection).length, shared.CLEANUP_MAX_ITEMS_PER_JOB)
        assert.equal(result.remaining, 6)
        assert.match(result.note, /6 more did not fit into one job of 64 items/)
        assert.ok(ID('image', 'image-069') in result.selection)
        assert.ok(!(ID('image', 'image-000') in result.selection))
    })

    test('a target is met with the safest and biggest objects first and never needs medium or high risk objects', () => {
        const inventory = view([
            resource('image', 'low-huge', 'low', { estimatedBytes: 6 * GIB }),
            resource('buildCache', 'safe-a', 'safe', { estimatedBytes: 2 * GIB }),
            resource('buildCache', 'safe-b', 'safe', { estimatedBytes: 3 * GIB }),
            resource('image', 'medium', 'medium', { estimatedBytes: 20 * GIB }),
            resource('image', 'high', 'high', { estimatedBytes: 20 * GIB }),
        ])
        const plan = risk.freeUpTarget(inventory, {}, 4 * GIB)
        assert.deepEqual(Object.keys(plan.selection), [ID('buildCache', 'safe-b'), ID('buildCache', 'safe-a')])
        assert.equal(plan.met, true)
        assert.equal(plan.selectedBytes, 5 * GIB)
        assert.match(plan.note, /meets the target of 4 GiB/)
        const small = risk.freeUpTarget(inventory, {}, 2 * GIB)
        assert.deepEqual(Object.keys(small.selection), [ID('buildCache', 'safe-b')])
    })

    test('a target that needs medium or high risk objects says so and still ticks nothing risky', () => {
        const inventory = view([
            resource('buildCache', 'safe', 'safe', { estimatedBytes: GIB }),
            resource('image', 'medium', 'medium', { estimatedBytes: 4 * GIB }),
            resource('image', 'high', 'high', { estimatedBytes: 2 * GIB }),
            resource('image', 'protected', 'protected', { selectable: false, estimatedBytes: 9 * GIB }),
        ])
        const plan = risk.freeUpTarget(inventory, {}, 10 * GIB)
        assert.equal(plan.met, false)
        assert.deepEqual(Object.keys(plan.selection), [ID('buildCache', 'safe')])
        assert.match(plan.note, /frees about 1 GiB of the 10 GiB you asked for/)
        assert.match(plan.note, /medium risk objects \(up to 4 GiB\) and high risk objects \(up to 2 GiB\)/)
        assert.match(plan.note, /never selected for you/)
    })

    test('a target counts what is already selected and reports the job limit with what remains', () => {
        const picked = resource('image', 'picked', 'medium', { estimatedBytes: 3 * GIB })
        const inventory = view([picked, resource('image', 'low', 'low', { estimatedBytes: 2 * GIB })])
        const counted = risk.freeUpTarget(inventory, selectionOf(picked), 4 * GIB)
        assert.deepEqual(Object.keys(counted.selection), [picked.id, ID('image', 'low')])
        assert.equal(counted.selectedBytes, 5 * GIB)
        const crowded = Array.from({ length: shared.CLEANUP_MAX_ITEMS_PER_JOB + 3 }, (_, index) =>
            resource('image', `image-${index}`, 'low', { estimatedBytes: GIB }),
        )
        const limited = risk.freeUpTarget(view(crowded), {}, 500 * GIB)
        assert.equal(Object.keys(limited.selection).length, shared.CLEANUP_MAX_ITEMS_PER_JOB)
        assert.equal(limited.met, false)
        assert.equal(limited.remaining, 3)
        assert.match(
            limited.note,
            /limit of 64 items per job is reached\. 3 more safe or low risk objects \(about 3 GiB\) remain for a second run/,
        )
    })

    test('objects without a size are never ticked for a target', () => {
        const plan = risk.freeUpTarget(
            view([resource('image', 'unsized', 'low', { estimatedBytes: undefined })]),
            {},
            GIB,
        )
        assert.deepEqual(plan.selection, {})
        assert.equal(plan.met, false)
    })

    test('a typed size is read with binary units and a bare number means gigabytes', () => {
        assert.equal(risk.parseTargetBytes('10 GB'), 10 * GIB)
        assert.equal(risk.parseTargetBytes('10'), 10 * GIB)
        assert.equal(risk.parseTargetBytes('500mb'), 500 * MIB)
        assert.equal(risk.parseTargetBytes('1,5 GiB'), 1.5 * GIB)
        assert.equal(risk.parseTargetBytes('2 t'), 2 * 1024 * GIB)
        for (const text of ['', 'ten', '0', '-5 GB', '5 parsecs', '5 GB GB', '99999999 TB']) {
            assert.equal(risk.parseTargetBytes(text), null, text)
        }
    })

    test('a name hint is labelled and an observed fact is not', () => {
        assert.equal(risk.hintLabel({ strength: 'fact' }, 'image'), null)
        assert.equal(risk.hintLabel({ strength: 'hint' }, 'image'), 'Tag name suggests')
        assert.equal(risk.hintLabel({ strength: 'hint' }, 'volume'), 'Name suggests')
        const rated = assessment('high', {
            reasons: [
                { code: 'rollbackTag', direction: 'raise', strength: 'hint', text: 'Tag name marks a rollback point' },
                { code: 'recent', direction: 'raise', strength: 'fact', text: 'Created 3 hours ago' },
            ],
        })
        assert.equal(risk.mainReason(rated).code, 'rollbackTag')
        assert.deepEqual(
            risk.otherReasons(rated).map((reason) => reason.code),
            ['recent'],
        )
        assert.deepEqual(
            risk.dimensionLines(rated).map((line) => line.label),
            ['If removed', 'Recovery', 'Still needed'],
        )
    })

    test('the approval separates high risk items, summarizes medium ones and leaves safe and low selections alone', () => {
        const volume = resource('volume', 'pgdata', 'high', {
            assessment: assessment('high', {
                recoverability: 'irrecoverable',
                reasons: ['a', 'b', 'c', 'd', 'e'].map((code) => ({
                    code,
                    direction: 'raise',
                    strength: 'fact',
                    text: `reason ${code}`,
                })),
            }),
        })
        const image = resource('image', 'cardy:prior', 'medium', { estimatedBytes: 300 * MIB })
        const cache = resource('buildCache', 'cache', 'safe')
        const inventory = view([volume, image, cache, resource('image', 'old', null)])
        const items = [volume, image, cache].map((entry) => jobItem(entry))
        const found = risk.approvalRisk(items, inventory)
        assert.deepEqual(
            found.high.map(({ item }) => item.name),
            ['pgdata'],
        )
        assert.equal(found.mediumCount, 1)
        assert.equal(found.mediumBytes, 300 * MIB)
        assert.deepEqual(risk.approvalReasons(volume.assessment), [
            'reason a',
            'reason b',
            'reason c',
            'and 2 more reasons',
        ])
        assert.equal(
            risk.acknowledgementText('pgdata', volume.assessment),
            'I know pgdata holds data that cannot be recovered.',
        )
        assert.equal(
            risk.mediumSummaryText(1, 300 * MIB),
            '1 item is medium risk (about 300 MiB): they can be needed again or are only recovered with effort.',
        )
        assert.equal(risk.approvalRisk([jobItem(cache)], inventory), null)
        assert.equal(risk.approvalRisk(items, undefined), null)
        assert.equal(risk.approvalRisk([jobItem(resource('image', 'old', null))], inventory), null)
    })

    test('a high risk item must be acknowledged before the approval can go on', () => {
        const first = resource('volume', 'pgdata', 'high')
        const second = resource('image', 'x:rollback', 'high')
        const inventory = view([first, second])
        const found = risk.approvalRisk([jobItem(first), jobItem(second)], inventory)
        assert.equal(risk.isApprovalConfirmed(found, new Set()), false)
        assert.equal(risk.isApprovalConfirmed(found, new Set([first.id])), false)
        assert.equal(risk.isApprovalConfirmed(found, new Set([first.id, second.id])), true)
        assert.equal(risk.isApprovalConfirmed(null, new Set()), true)
        const protectedItem = resource('image', 'kept', 'protected', { selectable: false })
        const guarded = risk.approvalRisk([jobItem(protectedItem)], view([protectedItem]))
        assert.equal(guarded.high.length, 1)
    })

    test('the acknowledgement names what is at stake', () => {
        assert.equal(
            risk.acknowledgementText('web', assessment('high', { disruption: 'breaksService' })),
            'I know removing web can break a running service.',
        )
        assert.equal(
            risk.acknowledgementText('x:rollback', assessment('high', { disruption: 'breaksRollback' })),
            'I know removing x:rollback removes a rollback point.',
        )
        assert.equal(risk.acknowledgementText('x', assessment('high')), 'I know removing x is high risk.')
    })

    test('a dry run is grouped by level with the riskiest group first and stays one list without ratings', () => {
        const high = resource('volume', 'pgdata', 'high')
        const low = resource('image', 'rust', 'low')
        const safe = resource('buildCache', 'cache', 'safe')
        const missing = resource('image', 'gone', 'low')
        const inventory = view([high, low, safe])
        const job = dryRun([low, safe, high, missing].map((entry) => jobItem(entry)))
        const groups = plain(risk.groupJobItemsByRisk(job, inventory))
        assert.deepEqual(
            groups.map((group) => [group.key, group.label, group.items.map((entry) => entry.name)]),
            [
                ['high', 'High risk', ['pgdata']],
                ['low', 'Low risk', ['rust']],
                ['safe', 'Safe', ['cache']],
                ['unrated', 'Not rated', ['gone']],
            ],
        )
        assert.equal(risk.groupJobItemsByRisk(job, undefined), null)
        assert.equal(risk.groupJobItemsByRisk(job, view([resource('image', 'rust', null)])), null)
    })

    test('an inventory without assessments is not rated at all', () => {
        assert.equal(risk.hasAssessments(view([resource('image', 'a', null)])), false)
        assert.equal(risk.hasAssessments(view([resource('image', 'a', null), resource('image', 'b', 'low')])), true)
        assert.equal(risk.assessmentOf({}), null)
        assert.equal(risk.assessmentById(view([resource('image', 'a', 'low')]), ID('image', 'a')).level, 'low')
        assert.equal(risk.assessmentById(undefined, ID('image', 'a')), null)
    })

    test("the native confirmation gets each rated item's risk in the wizard's words, strongest reasons first, hints labelled", () => {
        const rollback = resource('image', 'rollback', 'high', {
            assessment: assessment('high', {
                reasons: [
                    { code: 'rollbackTag', direction: 'raise', strength: 'hint', text: 'Tag matches rollback' },
                    { code: 'stopped', direction: 'raise', strength: 'fact', text: 'Used by a stopped container' },
                    { code: 'third', direction: 'raise', strength: 'fact', text: 'Third reason' },
                    { code: 'fourth', direction: 'raise', strength: 'fact', text: 'Fourth reason is not sent' },
                ],
            }),
        })
        const unrated = resource('image', 'unrated', null)
        const longText = 'z'.repeat(250)
        const long = resource('volume', 'long', 'medium', {
            assessment: assessment('medium', {
                reasons: [{ code: 'long', direction: 'raise', strength: 'fact', text: longText }],
            }),
        })
        const resources = [rollback, unrated, long]
        const sent = risk.nativeRisks(
            [jobItem(rollback), jobItem(unrated), jobItem(long), jobItem(resource('image', 'missing', 'low'))],
            view(resources),
        )
        assert.deepEqual(
            sent.map(({ id }) => id),
            [rollback.id, long.id],
        )
        assert.deepEqual(sent[0], {
            id: rollback.id,
            level: 'high',
            reasons: ['Tag name suggests: Tag matches rollback', 'Used by a stopped container', 'Third reason'],
        })
        assert.equal(sent[1].reasons[0].length, 200)
        assert.ok(sent[1].reasons[0].endsWith('…'))
        assert.equal(risk.nativeRisks([jobItem(rollback)], undefined).length, 0)
    })

    test('the smart selection notes say when the job is already full and what remains', () => {
        const many = Array.from({ length: 66 }, (_, index) => resource('image', `safe-${index}`, 'safe'))
        const first = risk.selectSafe(view(many), {})
        assert.equal(first.added, 64)
        assert.equal(first.remaining, 2)
        const full = risk.selectSafe(view(many), first.selection)
        assert.equal(full.added, 0)
        assert.match(full.note, /already holds 64 items, so no safe object was added\. 2 more did not fit/)
    })
})

describe('smart cleanup bundles', () => {
    const { bundleHeadline } = loadTsModule(
        new URL('../src/components/monitor/cleanup/CleanupBundles.tsx', import.meta.url),
        {
            '@fullstack-starter/shared': shared,
            '../operation-format': format,
            './CleanupRiskBadge': { default: () => null },
            './cleanup-model': model,
            './cleanup-risk': { assessmentOf: (entry) => entry.assessment ?? null },
        },
    )

    const ctr = resource('stoppedContainer', 'old-web', {
        estimatedBytes: 100 * MIB,
        inUse: false,
        selectable: true,
        assessment: {
            level: 'low',
            recoverability: 'regenerable',
            stillNeeded: 'unlikely',
            disruption: 'none',
            reasons: [{ code: 'baseline', direction: 'baseline', strength: 'fact', text: 'Stopped' }],
            recommended: true,
            bundleId: ID('stoppedContainer', 'old-web'),
            ruleset: 1,
        },
    })
    const img = resource('image', 'old-web:dev', {
        estimatedBytes: 300 * MIB,
        inUse: true,
        selectable: true,
        facts: { usedBy: [ctr.id], usedByRunning: 0 },
        assessment: {
            level: 'medium',
            recoverability: 'repullable',
            stillNeeded: 'possible',
            disruption: 'restartCost',
            reasons: [{ code: 'usedByStoppedOnly', direction: 'raise', strength: 'fact', text: 'Used by stopped' }],
            recommended: false,
            bundleId: ctr.id,
            ruleset: 1,
        },
    })
    const vol = resource('volume', 'old-web_data', {
        estimatedBytes: 200 * MIB,
        inUse: true,
        selectable: false,
        blockedReason: 'Pinned by user',
        facts: { usedBy: [ctr.id], usedByRunning: 0 },
        assessment: {
            level: 'protected',
            recoverability: 'irrecoverable',
            stillNeeded: 'likely',
            disruption: 'breaksService',
            reasons: [{ code: 'userPin', direction: 'protect', strength: 'fact', text: 'Pinned by user' }],
            recommended: false,
            bundleId: ctr.id,
            ruleset: 1,
        },
    })
    const bundle = {
        bundleId: ctr.id,
        containerId: ctr.id,
        containerName: ctr.name,
        memberIds: [ctr.id, img.id, vol.id],
        reclaimableBytes: 600 * MIB,
        level: 'protected',
    }
    const bundleView = (overrides = {}) => ({
        state: 'available',
        revision: 'rev-1',
        collectedAt: '2026-01-01T00:00:00.000Z',
        receivedAt: '2026-01-01T00:00:01.000Z',
        complete: true,
        engines: { docker: 'available', kubernetes: 'unsupported' },
        systemLog: null,
        summary: [],
        resources: [ctr, img, vol],
        bundlesSupported: true,
        bundles: [bundle],
        ...overrides,
    })

    test('bundleHeadline formats container name and reclaimable size', () => {
        assert.equal(bundleHeadline(bundle), 'Bundle: stopped container old-web · frees 600 MiB')
        assert.equal(bundleHeadline({ ...bundle, reclaimableBytes: 0 }), 'Bundle: stopped container old-web')
    })

    test('ticking a bundle ticks non-protected members and unticking all removes them', () => {
        const supported = bundleView()
        const ticked = model.toggleBundleSelection({}, bundle, supported)
        assert.deepEqual(Object.keys(ticked).sort(), [img.id, ctr.id].sort())
        const unticked = model.toggleBundleSelection(ticked, bundle, supported)
        assert.deepEqual(unticked, {})

        // Unsupported agent refuses bundle selection
        const unsupported = bundleView({ bundlesSupported: false })
        assert.deepEqual(model.toggleBundleSelection({}, bundle, unsupported), {})
    })

    test('unticking the holding stopped container cascades untick to dependent members', () => {
        const supported = bundleView()
        const initial = model.toggleBundleSelection({}, bundle, supported)
        assert.deepEqual(Object.keys(initial).sort(), [img.id, ctr.id].sort())

        // Unticking dependent image keeps container ticked
        const withoutImg = model.toggleSelectionWithBundles(initial, img, supported)
        assert.deepEqual(Object.keys(withoutImg), [ctr.id])

        // Unticking container automatically unticks dependent image
        const withoutCtr = model.toggleSelectionWithBundles(initial, ctr, supported)
        assert.deepEqual(withoutCtr, {})

        // Ticking dependent image automatically ticks its non-protected holding container
        const autoHolder = model.toggleSelectionWithBundles({}, img, supported)
        assert.deepEqual(Object.keys(autoHolder).sort(), [img.id, ctr.id].sort())
    })

    test('inventoryDrift allows bundle selection only when bundles are supported and all holders are present', () => {
        const both = [
            { id: ctr.id, instance: ctr.instance },
            { id: img.id, instance: img.instance },
        ]
        assert.deepEqual(model.inventoryDrift(both, bundleView({ bundlesSupported: true })), [])
        assert.deepEqual(model.inventoryDrift(both, bundleView({ bundlesSupported: false })), [
            { id: img.id, change: 'inUse' },
        ])
        assert.deepEqual(model.inventoryDrift([both[1]], bundleView({ bundlesSupported: true })), [
            { id: img.id, change: 'inUse' },
        ])
    })
})
