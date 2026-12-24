import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTs, plain } from './support/load-ts.mjs'

const model = loadTs(new URL('../src/components/monitor/tasks/task-model.ts', import.meta.url), {})

const pids = (list) => Array.from(list, (p) => p.pid)

const makeProcess = (overrides = {}) => ({
    pid: 100,
    started: '1000',
    name: 'worker',
    cpu: 0,
    memory: 10 * 1024 * 1024,
    canQuit: false,
    ...overrides,
})

test('formatRunTime handles invalid values and formats seconds, minutes, hours, and days', () => {
    assert.equal(model.formatRunTime(undefined), '—')
    assert.equal(model.formatRunTime(Number.NaN), '—')
    assert.equal(model.formatRunTime(Number.POSITIVE_INFINITY), '—')
    assert.equal(model.formatRunTime(-12), '0s')
    assert.equal(model.formatRunTime(0), '0s')
    assert.equal(model.formatRunTime(45.9), '45s')
    assert.equal(model.formatRunTime(125), '2m 5s')
    assert.equal(model.formatRunTime(3665), '1h 1m')
    assert.equal(model.formatRunTime(2 * 86400 + 3 * 3600 + 15), '2d 3h')
})

test('cpuHeatColor, hashTone, and platform metadata return expected visual and label values', () => {
    assert.equal(model.cpuHeatColor(85).text, 'text-rose-400')
    assert.equal(model.cpuHeatColor(40).text, 'text-[#ff925c]')
    assert.equal(model.cpuHeatColor(10).text, 'text-amber-300')
    assert.equal(model.cpuHeatColor(9.9).text, 'text-emerald-300')

    assert.equal(model.hashTone('Chrome'), model.hashTone('Chrome'))
    assert.ok(model.badgeTones.includes(model.hashTone('Firefox')))

    const mac = model.getTaskPlatformMeta('macos')
    assert.equal(mac.windows, false)
    assert.equal(mac.ioLabel, 'Disk I/O')
    assert.equal(mac.networkLabel, 'Network')

    const linux = model.getTaskPlatformMeta('linux')
    assert.equal(linux.networkLabel, 'Network (TCP)')
    assert.equal(linux.ioLabel, 'Disk I/O')

    const win = model.getTaskPlatformMeta('windows')
    assert.equal(win.windows, true)
    assert.equal(win.ioLabel, 'Process I/O')
    assert.equal(win.ioTitle, 'Combined file, network, and device I/O')

    assert.equal(model.getJobMessage('queued'), 'Waiting for the node')
    assert.equal(model.getJobMessage('stopped'), 'Force quit accepted by the host')
    assert.equal(model.getJobMessage('exited'), 'Process exited')
    assert.match(model.getJobMessage('stillRunning'), /save/i)
    assert.equal(model.getShowFileLabel('macos'), 'Show in Finder')
    assert.equal(model.getShowFileLabel('darwin'), 'Show in Finder')
    assert.equal(model.getShowFileLabel('windows'), 'Show in Explorer')
    assert.equal(model.getShowFileLabel('linux'), 'Show in file manager')
    assert.equal(model.isSuspendedProcess({ status: 'Stopped' }), true)
    assert.equal(model.isSuspendedProcess({ status: 'Running' }), false)
    assert.equal(model.shouldConfirmProcessAction('resume', 'process', 'macos'), false)
    assert.equal(model.shouldConfirmProcessAction('quit', 'process', 'macos'), true)
    assert.equal(model.shouldConfirmProcessAction('suspend', 'process', 'windows'), true)
    assert.equal(model.shouldConfirmProcessAction('setPriority', 'process', 'linux'), true)
    assert.equal(model.shouldConfirmProcessAction('setPriority', 'process', 'windows'), false)
    assert.equal(
        model.formatProcessActionJobMessage({
            id: '00000000-0000-4000-8000-000000000001',
            name: 'Editor',
            pid: 42,
            status: 'done',
            counts: { done: 3, skipped: 1, failed: 0 },
        }),
        'Action completed (3 done, 1 skipped)',
    )
    assert.match(
        model.getElevatedAgentHint({
            state: 'current',
            connected: true,
            effective: { processKill: false },
            reasons: { processKill: 'engineDenied' },
        }) ?? '',
        /elevated/i,
    )
    assert.equal(
        model.getElevatedAgentHint({
            state: 'current',
            connected: true,
            effective: { processKill: true },
            reasons: {},
        }),
        undefined,
    )
    const descendants = model.collectDescendantTargets(
        [
            makeProcess({ pid: 10, started: '100', name: 'parent', parentPid: 1 }),
            makeProcess({ pid: 11, started: '200', name: 'child', parentPid: 10 }),
            makeProcess({ pid: 12, started: '300', name: 'grandchild', parentPid: 11 }),
            makeProcess({ pid: 13, started: '50', name: 'reused-parent-child', parentPid: 10 }),
            makeProcess({ pid: 99, started: '400', name: 'other', parentPid: 1 }),
        ],
        { pid: 10, started: '100' },
    )
    assert.deepEqual(plain(descendants.map((item) => item.pid)), [11, 12])
})

test('display name, subtitle, target, and memorySharePercent derive UI fields consistently', () => {
    const helper = makeProcess({
        pid: 42,
        started: '999',
        name: 'Google Chrome Helper',
        appName: 'Google Chrome',
        exe: '/Applications/Chrome',
        command: '/Applications/Chrome --helper',
    })
    assert.equal(model.processDisplayName(helper), 'Google Chrome')
    assert.equal(model.processSubtitle(helper), 'Google Chrome Helper')
    assert.deepEqual(plain(model.toTaskTarget(helper)), { pid: 42, started: '999', name: 'Google Chrome' })

    const sameCase = makeProcess({ name: 'chrome', appName: 'Chrome', exe: '/bin/chrome' })
    assert.equal(model.processSubtitle(sameCase), '/bin/chrome')

    const cmdOnly = makeProcess({ name: 'node', command: 'node server.js' })
    assert.equal(model.processSubtitle(cmdOnly), 'node server.js')

    assert.equal(model.memorySharePercent(makeProcess({ memory: 50, memoryPercent: 12.5 }), 100), 12.5)
    assert.equal(model.memorySharePercent(makeProcess({ memory: 50 }), 200), 25)
    assert.equal(model.memorySharePercent(makeProcess({ memory: 50 }), 0), 0)
})

test('selection state helpers toggle and resolve processes by pid and started identity', () => {
    const first = makeProcess({ pid: 10, started: '100', name: 'first' })
    const second = makeProcess({ pid: 10, started: '200', name: 'reused' })
    const key1 = model.processKey(first)
    const key2 = model.processKey(second)

    assert.equal(key1, '10:100')
    assert.equal(model.toggleSelectedKey(null, key1), key1)
    assert.equal(model.toggleSelectedKey(key1, key1), null)
    assert.equal(model.toggleSelectedKey(key1, key2), key2)

    assert.equal(model.resolveSelectedProcess([first, second], null), null)
    assert.equal(model.resolveSelectedProcess([first, second], '10:300'), null)
    assert.equal(model.resolveSelectedProcess([first, second], key2), second)
})

test('summarizeProcesses computes counts, tops, capped memory percent, and disk totals', () => {
    const empty = model.summarizeProcesses([])
    assert.equal(empty.count, 0)
    assert.equal(empty.totalMemPct, undefined)
    assert.equal(empty.diskRead, undefined)
    assert.equal(empty.diskWritten, undefined)
    assert.equal(empty.maxProcessMem, 0)

    const summary = model.summarizeProcesses([
        makeProcess({
            pid: 1,
            name: 'a',
            status: 'Running',
            cpu: 25,
            memory: 200,
            memoryPercent: 60,
            diskRead: 10,
            canQuit: true,
        }),
        makeProcess({
            pid: 2,
            name: 'b',
            appName: 'App B',
            status: 'Sleeping',
            cpu: 80,
            memory: 500,
            memoryPercent: 55,
            diskRead: 20,
            diskWritten: 40,
        }),
        makeProcess({ pid: 3, name: 'c', status: 'Idle', cpu: 5, memory: 100 }),
    ])
    assert.equal(summary.count, 3)
    assert.equal(summary.running, 1)
    assert.equal(summary.sleeping, 2)
    assert.equal(summary.apps, 2)
    assert.equal(summary.totalCpu, 110)
    assert.equal(summary.topCpu.pid, 2)
    assert.equal(summary.totalMem, 800)
    assert.equal(summary.totalMemPct, 100)
    assert.equal(summary.maxProcessMem, 500)
    assert.equal(summary.topMem.pid, 2)
    assert.equal(summary.diskRead, 30)
    assert.equal(summary.diskWritten, 40)
})

test('filterProcesses filters by category and case-insensitive trimmed query', () => {
    const list = [
        makeProcess({
            pid: 1,
            name: 'kernel',
            status: 'Sleeping',
            user: 'root',
            cpu: 0.2,
            memory: 50 * 1024 * 1024,
        }),
        makeProcess({
            pid: 202,
            name: 'chrome-helper',
            appName: 'Google Chrome',
            status: 'Running',
            user: 'alice',
            cpu: 0.5,
            memory: 150 * 1024 * 1024,
            exe: '/Applications/Google Chrome.app',
            command: 'chrome --type=renderer',
        }),
        makeProcess({
            pid: 3,
            name: 'builder',
            status: 'Idle',
            user: 'alice',
            cpu: 1.5,
            memory: 20 * 1024 * 1024,
            diskWritten: 512,
            canQuit: true,
        }),
    ]

    assert.equal(model.filterProcesses(list, '', 'all').length, 3)
    assert.deepEqual(pids(model.filterProcesses(list, '', 'active')), [202, 3])
    assert.deepEqual(pids(model.filterProcesses(list, '', 'apps')), [202, 3])
    assert.deepEqual(pids(model.filterProcesses(list, '', 'memory')), [202])
    assert.deepEqual(pids(model.filterProcesses(list, '', 'io')), [3])

    assert.deepEqual(pids(model.filterProcesses(list, '  CHROME  ', 'all')), [202])
    assert.deepEqual(pids(model.filterProcesses(list, '202', 'all')), [202])
    assert.deepEqual(pids(model.filterProcesses(list, 'root', 'all')), [1])
    assert.deepEqual(pids(model.filterProcesses(list, 'idle', 'all')), [3])
    assert.deepEqual(pids(model.filterProcesses(list, 'renderer', 'all')), [202])
    assert.deepEqual(pids(model.filterProcesses(list, '/applications/', 'all')), [202])

    // Remote scope excludes exe and command.
    assert.deepEqual(pids(model.filterProcesses(list, 'renderer', 'all', false)), [])
    assert.deepEqual(pids(model.filterProcesses(list, '/applications/', 'all', false)), [])
    assert.deepEqual(pids(model.filterProcesses(list, 'chrome', 'all', false)), [202])
})

test('resolveTaskTotals prefers valid server totals and flags truncation only when true', () => {
    const fallback = model.summarizeProcesses([
        makeProcess({ pid: 1, status: 'Running', cpu: 10, memory: 100 }),
        makeProcess({ pid: 2, status: 'Sleeping', cpu: 20, memory: 200 }),
    ])

    const legacy = plain(model.resolveTaskTotals({ available: true, job: null, processes: [{}, {}] }, fallback))
    assert.deepEqual(legacy, {
        count: 2,
        running: 1,
        sleeping: 1,
        cpu: 30,
        memory: 300,
        shownCount: 2,
        truncated: false,
    })

    const withTotals = plain(
        model.resolveTaskTotals(
            {
                available: true,
                job: null,
                processes: [{}, {}],
                totals: { count: 842, running: 12, sleeping: 830, cpu: 145.5, memory: 99_000 },
                truncated: true,
            },
            fallback,
        ),
    )
    assert.deepEqual(withTotals, {
        count: 842,
        running: 12,
        sleeping: 830,
        cpu: 145.5,
        memory: 99_000,
        shownCount: 2,
        truncated: true,
    })

    assert.match(model.getSearchPlaceholder(true), /path.*command/i)
    assert.doesNotMatch(model.getSearchPlaceholder(false), /path|command/i)
})

test('sort helpers order columns, break ties, and keep unavailable readings last', () => {
    assert.equal(model.defaultSortDir('name'), 'asc')
    assert.equal(model.defaultSortDir('user'), 'asc')
    assert.equal(model.defaultSortDir('status'), 'asc')
    assert.equal(model.defaultSortDir('cpu'), 'desc')
    assert.equal(model.defaultSortDir('pid'), 'desc')

    assert.deepEqual(plain(model.toggleSortState('cpu', 'desc', 'cpu')), { sortBy: 'cpu', sortDir: 'asc' })
    assert.deepEqual(plain(model.toggleSortState('cpu', 'asc', 'cpu')), { sortBy: 'cpu', sortDir: 'desc' })
    assert.deepEqual(plain(model.toggleSortState('cpu', 'desc', 'name')), { sortBy: 'name', sortDir: 'asc' })
    assert.deepEqual(plain(model.toggleSortState('name', 'asc', 'memory')), { sortBy: 'memory', sortDir: 'desc' })

    assert.equal(model.addReadings(undefined, undefined), undefined)
    assert.equal(model.addReadings(10, undefined), 10)
    assert.equal(model.addReadings(undefined, 25), 25)
    assert.equal(model.addReadings(10, 25), 35)

    const items = [
        makeProcess({ pid: 1, name: 'zeta', user: 'root', status: 'Sleeping', cpu: 5, memory: 20, runTime: 100 }),
        makeProcess({
            pid: 2,
            name: 'alpha',
            user: 'alice',
            status: 'Running',
            cpu: 5,
            memory: 40,
            gpuPercent: 20,
            networkReceivedPerSec: 100,
            diskRead: 50,
            runTime: 50,
        }),
        makeProcess({
            pid: 3,
            name: 'beta',
            user: 'bob',
            status: 'Idle',
            cpu: 30,
            memory: 10,
            gpuPercent: 80,
            networkReceivedPerSec: 20,
            networkSentPerSec: 10,
            diskRead: 10,
            diskWritten: 90,
            runTime: 10,
        }),
    ]

    assert.deepEqual(pids(model.sortProcesses(items, 'cpu', 'desc')), [3, 2, 1])
    assert.deepEqual(pids(model.sortProcesses(items, 'name', 'asc')), [2, 3, 1])
    assert.deepEqual(pids(model.sortProcesses(items, 'user', 'asc')), [2, 3, 1])
    assert.deepEqual(pids(model.sortProcesses(items, 'status', 'asc')), [3, 2, 1])
    assert.deepEqual(pids(model.sortProcesses(items, 'memory', 'desc')), [2, 1, 3])
    assert.deepEqual(pids(model.sortProcesses(items, 'runTime', 'desc')), [1, 2, 3])
    assert.deepEqual(pids(model.sortProcesses(items, 'gpu', 'desc')), [3, 2, 1])
    assert.deepEqual(pids(model.sortProcesses(items, 'gpu', 'asc')), [2, 3, 1])
    assert.deepEqual(pids(model.sortProcesses(items, 'network', 'desc')), [2, 3, 1])
    assert.deepEqual(pids(model.sortProcesses(items, 'disk', 'desc')), [3, 2, 1])
    assert.deepEqual(pids(model.filterAndSortProcesses(items, 'a', 'all', 'pid', 'asc')), [1, 2, 3])
})

test('buildFilterPills preserves pill order, counts, and platform I/O label', () => {
    const pills = plain(model.buildFilterPills(12, 4, 'Process I/O'))
    assert.deepEqual(
        pills.map(({ id, label, count }) => ({ id, label, count })),
        [
            { id: 'all', label: 'All', count: 12 },
            { id: 'active', label: 'Active CPU', count: undefined },
            { id: 'apps', label: 'Apps', count: 4 },
            { id: 'memory', label: 'Heavy RAM', count: undefined },
            { id: 'io', label: 'Process I/O', count: undefined },
        ],
    )
})
