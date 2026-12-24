import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTs, plain } from './support/load-ts.mjs'

const taskModel = loadTs(new URL('../src/components/monitor/tasks/task-model.ts', import.meta.url), {})
const tree = loadTs(new URL('../src/components/monitor/tasks/task-tree.ts', import.meta.url), {
    './task-model': taskModel,
})

const makeProcess = (overrides = {}) => ({
    pid: 100,
    started: '1000',
    name: 'worker',
    cpu: 0,
    memory: 10 * 1024 * 1024,
    canQuit: false,
    ...overrides,
})

const makeStorage = (initial = {}) => {
    const map = new Map(Object.entries(initial))
    return {
        getItem: (key) => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => map.set(key, String(value)),
        dump: () => Object.fromEntries(map),
    }
}

test('view mode persistence reads/writes per device and falls back safely to list', () => {
    const storage = makeStorage({
        [`${tree.TASK_VIEW_MODE_STORAGE_KEY_PREFIX}node-a`]: 'apps',
        [`${tree.TASK_VIEW_MODE_STORAGE_KEY_PREFIX}node-b`]: 'invalid-mode',
    })
    assert.equal(tree.readTaskViewMode('node-a', storage), 'apps')
    assert.equal(tree.readTaskViewMode('node-b', storage), 'list')
    assert.equal(tree.readTaskViewMode('node-c', storage), 'list')

    tree.writeTaskViewMode('node-c', 'tree', storage)
    assert.equal(tree.readTaskViewMode('node-c', storage), 'tree')
    assert.equal(tree.readTaskViewMode('node-a', storage), 'apps')

    const broken = {
        getItem: () => {
            throw new Error('denied')
        },
        setItem: () => {
            throw new Error('quota')
        },
    }
    assert.equal(tree.readTaskViewMode('node-a', broken), 'list')
    assert.doesNotThrow(() => tree.writeTaskViewMode('node-a', 'apps', broken))
})

test('parseStarted and parentStartedAfterChild handle 64-bit integer identities', () => {
    assert.equal(tree.parseStarted('1735000000123456'), 1735000000123456n)
    assert.equal(tree.parseStarted('not-a-number'), null)

    // Beyond Number.MAX_SAFE_INTEGER (Windows FILETIME / large u64 values)
    assert.equal(tree.parentStartedAfterChild({ started: '9007199254740993' }, { started: '9007199254740992' }), true)
    assert.equal(tree.parentStartedAfterChild({ started: '9007199254740992' }, { started: '9007199254740993' }), false)
    assert.equal(tree.parentStartedAfterChild({ started: '100' }, { started: '100' }), false)
})

test('resolveParentMap treats missing parents and reused PIDs (parent started later) as roots', () => {
    const processes = [
        makeProcess({ pid: 10, started: '500', name: 'reused-parent' }),
        makeProcess({ pid: 20, started: '100', parentPid: 10, name: 'older-child' }),
        makeProcess({ pid: 30, started: '200', parentPid: 9999, name: 'missing-parent' }),
        makeProcess({ pid: 40, started: '300', parentPid: 20, name: 'real-grandchild' }),
    ]
    const { parentOf } = tree.resolveParentMap(processes)
    assert.equal(parentOf.get('10:500'), undefined)
    assert.equal(parentOf.get('20:100'), undefined)
    assert.equal(parentOf.get('30:200'), undefined)
    assert.equal(parentOf.get('40:300'), '20:100')
})

test('resolveParentMap breaks cycles deterministically independent of input order', () => {
    const a = makeProcess({ pid: 10, started: '100', parentPid: 30, name: 'a' })
    const b = makeProcess({ pid: 20, started: '100', parentPid: 10, name: 'b' })
    const c = makeProcess({ pid: 30, started: '100', parentPid: 20, name: 'c' })
    const tail = makeProcess({ pid: 40, started: '100', parentPid: 20, name: 'tail' })
    const selfLoop = makeProcess({ pid: 50, started: '100', parentPid: 50, name: 'self' })

    const r1 = tree.resolveParentMap([a, b, c, tail, selfLoop])
    const r2 = tree.resolveParentMap([c, tail, selfLoop, b, a])

    // Smallest PID in cycle (10) becomes the root in every input order.
    assert.equal(r1.parentOf.get('10:100'), undefined)
    assert.equal(r1.parentOf.get('20:100'), '10:100')
    assert.equal(r1.parentOf.get('30:100'), '20:100')
    assert.equal(r1.parentOf.get('40:100'), '20:100')
    assert.equal(r1.parentOf.get('50:100'), undefined)

    assert.deepEqual(plain(Object.fromEntries(r1.parentOf)), plain(Object.fromEntries(r2.parentOf)))

    // Tree build must complete cleanly with every node present when expanded.
    const rows = tree.buildTaskTableRows({
        processes: [c, b, a, tail, selfLoop],
        viewMode: 'tree',
        filter: '',
        category: 'all',
        sortBy: 'pid',
        sortDir: 'asc',
        expandedKeys: new Set(['10:100', '20:100', '30:100']),
    })
    assert.equal(rows.length, 5)
    assert.deepEqual(plain(rows.map((r) => [r.key, r.depth])), [
        ['10:100', 0],
        ['20:100', 1],
        ['30:100', 2],
        ['40:100', 2],
        ['50:100', 0],
    ])
})

test('Apps mode groups by appName, inherits nearest ancestor appName, falls back to name, and never joins pid 1', () => {
    const processes = [
        makeProcess({ pid: 1, started: '1', name: 'launchd', appName: 'System Root' }),
        makeProcess({
            pid: 100,
            started: '10',
            parentPid: 1,
            name: 'chrome',
            appName: 'Google Chrome',
            cpu: 20,
            memory: 200,
        }),
        makeProcess({ pid: 101, started: '11', parentPid: 100, name: 'chrome-helper', cpu: 15, memory: 150 }),
        makeProcess({ pid: 102, started: '12', parentPid: 101, name: 'chrome-sub', cpu: 5, memory: 50 }),
        makeProcess({ pid: 200, started: '15', parentPid: 1, name: 'daemon-a', cpu: 1, memory: 10 }),
        makeProcess({ pid: 201, started: '16', parentPid: 1, name: 'daemon-a', cpu: 2, memory: 20 }),
        makeProcess({ pid: 300, started: '20', parentPid: 1, name: 'solo', cpu: 0.5, memory: 5 }),
    ]

    const collapsed = tree.buildTaskTableRows({
        processes,
        viewMode: 'apps',
        filter: '',
        category: 'all',
        sortBy: 'cpu',
        sortDir: 'desc',
        expandedKeys: new Set(),
    })

    // Chrome (3 procs, 40 CPU), daemon-a (2 procs, 3 CPU), solo (1 proc, 0.5 CPU), launchd (1 proc, 0 CPU, pid 1 isolated)
    assert.deepEqual(
        plain(collapsed.map((r) => [r.displayName, r.kind, r.metrics.processCount, r.metrics.cpu, r.metrics.memory])),
        [
            ['Google Chrome', 'app-group', 3, 40, 400],
            ['daemon-a', 'app-group', 2, 3, 30],
            ['solo', 'process', 1, 0.5, 5],
            ['System Root', 'process', 1, 0, 10 * 1024 * 1024],
        ],
    )
})

test('aggregateGroupMetrics marks sums with unknown members as partial lower bounds', () => {
    const partial = tree.aggregateGroupMetrics([
        makeProcess({
            pid: 1,
            name: 'a',
            cpu: 10,
            memory: 100,
            memoryPercent: 2.5,
            gpuPercent: 12,
            networkReceivedPerSec: 1000,
            networkSentPerSec: 500,
            diskRead: 200,
            diskWritten: undefined,
            runTime: 30,
        }),
        makeProcess({
            pid: 2,
            name: 'b',
            cpu: 5,
            memory: 50,
            memoryPercent: undefined,
            gpuPercent: undefined,
            networkReceivedPerSec: 250,
            networkSentPerSec: undefined,
            diskRead: 100,
            diskWritten: undefined,
            runTime: 90,
        }),
    ])

    assert.equal(partial.processCount, 2)
    assert.equal(partial.cpu, 15)
    assert.equal(partial.cpuPartial, false)
    assert.equal(partial.memory, 150)
    assert.equal(partial.memoryPartial, false)
    assert.equal(partial.memoryPercent, 2.5)
    assert.equal(partial.memoryPercentPartial, true)
    assert.equal(partial.gpuPercent, 12)
    assert.equal(partial.gpuPartial, true)
    assert.equal(partial.networkReceivedPerSec, 1250)
    assert.equal(partial.networkReceivedPartial, false)
    assert.equal(partial.networkSentPerSec, 500)
    assert.equal(partial.networkSentPartial, true)
    assert.equal(partial.diskRead, 300)
    assert.equal(partial.diskReadPartial, false)
    assert.equal(partial.diskWritten, undefined)
    assert.equal(partial.diskWrittenPartial, false)
    assert.equal(partial.runTime, 90)
})

test('active filter keeps ancestors visible and dimmed in Tree and Apps modes, and respects remote scope', () => {
    const processes = [
        makeProcess({ pid: 10, started: '100', name: 'root-shell', exe: '/bin/zsh' }),
        makeProcess({ pid: 20, started: '110', parentPid: 10, name: 'parent-node', appName: 'Dev App' }),
        makeProcess({
            pid: 30,
            started: '120',
            parentPid: 20,
            name: 'target-worker',
            command: 'node --special-secret-flag',
        }),
        makeProcess({ pid: 40, started: '130', parentPid: 20, name: 'sibling-idle' }),
        makeProcess({ pid: 50, started: '140', name: 'unrelated' }),
    ]

    const treeRows = tree.buildTaskTableRows({
        processes,
        viewMode: 'tree',
        filter: 'target-worker',
        category: 'all',
        includeDetails: true,
        sortBy: 'pid',
        sortDir: 'asc',
        expandedKeys: new Set(),
    })
    assert.deepEqual(plain(treeRows.map((r) => [r.key, r.depth, r.dimmed, r.isExpanded])), [
        ['10:100', 0, true, true],
        ['20:110', 1, true, true],
        ['30:120', 2, false, false],
    ])

    // Remote scope must NOT match command/exe.
    const remoteHidden = tree.buildTaskTableRows({
        processes,
        viewMode: 'tree',
        filter: 'special-secret-flag',
        category: 'all',
        includeDetails: false,
        sortBy: 'pid',
        sortDir: 'asc',
        expandedKeys: new Set(),
    })
    assert.equal(remoteHidden.length, 0)

    const localFound = tree.buildTaskTableRows({
        processes,
        viewMode: 'tree',
        filter: 'special-secret-flag',
        category: 'all',
        includeDetails: true,
        sortBy: 'pid',
        sortDir: 'asc',
        expandedKeys: new Set(),
    })
    assert.equal(localFound.length, 3)

    // Apps mode keeps synthetic group header dimmed when only a child matches by name.
    const appRows = tree.buildTaskTableRows({
        processes,
        viewMode: 'apps',
        filter: 'target-worker',
        category: 'all',
        includeDetails: true,
        sortBy: 'pid',
        sortDir: 'asc',
        expandedKeys: new Set(),
    })
    assert.deepEqual(plain(appRows.map((r) => [r.kind, r.displayName, r.dimmed, r.depth])), [
        ['app-group', 'Dev App', true, 0],
        ['process', 'target-worker', false, 1],
    ])
})

test('sorting operates on group values and child rows inside expanded groups', () => {
    const processes = [
        makeProcess({ pid: 10, started: '10', name: 'a', appName: 'App A', cpu: 5, memory: 100 }),
        makeProcess({ pid: 11, started: '11', parentPid: 10, name: 'a-helper', cpu: 25, memory: 100 }),
        makeProcess({ pid: 20, started: '20', name: 'b', appName: 'App B', cpu: 10, memory: 500 }),
        makeProcess({ pid: 21, started: '21', parentPid: 20, name: 'b-helper', cpu: 2, memory: 400 }),
    ]

    const byCpu = tree.buildTaskTableRows({
        processes,
        viewMode: 'apps',
        filter: '',
        category: 'all',
        sortBy: 'cpu',
        sortDir: 'desc',
        expandedKeys: new Set(['app:app a']),
    })
    assert.deepEqual(plain(byCpu.map((r) => [r.key, r.metrics.cpu])), [
        ['app:app a', 30],
        ['11:11', 25],
        ['10:10', 5],
        ['app:app b', 12],
    ])

    const byMem = tree.buildTaskTableRows({
        processes,
        viewMode: 'apps',
        filter: '',
        category: 'all',
        sortBy: 'memory',
        sortDir: 'desc',
        expandedKeys: new Set(),
    })
    assert.deepEqual(plain(byMem.map((r) => [r.key, r.metrics.memory])), [
        ['app:app b', 900],
        ['app:app a', 200],
    ])
})

test('computeVirtualWindow windows large lists cleanly and skips spacers for small lists', () => {
    const small = tree.computeVirtualWindow({ totalRows: 12, scrollTop: 0, viewportHeight: 460 })
    assert.equal(small.virtualized, false)
    assert.equal(small.startIndex, 0)
    assert.equal(small.endIndex, 12)
    assert.equal(small.topSpacerPx, 0)
    assert.equal(small.bottomSpacerPx, 0)

    const big = tree.computeVirtualWindow({
        totalRows: 1000,
        scrollTop: 4800,
        viewportHeight: 480,
        rowHeight: 48,
        overscan: 5,
        threshold: 40,
    })
    assert.equal(big.virtualized, true)
    assert.equal(big.startIndex, 95)
    assert.equal(big.endIndex, 115)
    assert.equal(big.topSpacerPx, 95 * 48)
    assert.equal(big.bottomSpacerPx, (1000 - 115) * 48)
})

test('resolveTreeKeyAction handles ArrowUp, ArrowDown, ArrowLeft, and ArrowRight', () => {
    const rows = [
        { key: 'app:chrome', kind: 'app-group', depth: 0, hasChildren: true, isExpanded: false },
        { key: '10:1', kind: 'process', depth: 0, hasChildren: true, isExpanded: true },
        { key: '11:2', kind: 'process', depth: 1, hasChildren: false, isExpanded: false, parentKey: '10:1' },
    ]

    assert.deepEqual(plain(tree.resolveTreeKeyAction(rows, null, 'ArrowDown')), { type: 'select', key: 'app:chrome' })
    assert.deepEqual(plain(tree.resolveTreeKeyAction(rows, null, 'ArrowUp')), { type: 'select', key: '11:2' })
    assert.deepEqual(plain(tree.resolveTreeKeyAction(rows, 'app:chrome', 'ArrowRight')), {
        type: 'expand',
        key: 'app:chrome',
    })
    assert.deepEqual(plain(tree.resolveTreeKeyAction(rows, '10:1', 'ArrowRight')), { type: 'select', key: '11:2' })
    assert.deepEqual(plain(tree.resolveTreeKeyAction(rows, '10:1', 'ArrowLeft')), { type: 'collapse', key: '10:1' })
    assert.deepEqual(plain(tree.resolveTreeKeyAction(rows, '11:2', 'ArrowLeft')), { type: 'select', key: '10:1' })
    assert.deepEqual(plain(tree.resolveTreeKeyAction(rows, 'app:chrome', 'Enter')), {
        type: 'toggle-expand',
        key: 'app:chrome',
    })
})
