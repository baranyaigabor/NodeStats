import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import * as shared from '@fullstack-starter/shared'
import ts from 'typescript'

const Fragment = Symbol('Fragment')

function jsx(type, props = {}, key) {
    return { type, props, key }
}

function renderTree(node) {
    if (node == null || typeof node === 'boolean') return null
    if (Array.isArray(node)) return node.map(renderTree)
    if (typeof node === 'object' && 'type' in node) {
        if (typeof node.type === 'function') return renderTree(node.type(node.props))
        return {
            ...node,
            props:
                node.props?.children !== undefined
                    ? { ...node.props, children: renderTree(node.props.children) }
                    : node.props,
        }
    }
    return node
}

function findElements(node, predicate, results = []) {
    if (node == null || typeof node !== 'object') return results
    if (Array.isArray(node)) {
        for (const item of node) findElements(item, predicate, results)
        return results
    }
    if (predicate(node)) results.push(node)
    if (node.props?.children !== undefined) findElements(node.props.children, predicate, results)
    return results
}

function textContent(node) {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textContent).join('')
    if (typeof node === 'object' && node.props?.children !== undefined) return textContent(node.props.children)
    return ''
}

function makeNamedModule(prefix) {
    return new Proxy(
        { __esModule: true },
        {
            get(target, prop) {
                if (prop in target) return target[prop]
                const Component = (props) => jsx(`${prefix}.${String(prop)}`, props)
                Component.displayName = `${prefix}.${String(prop)}`
                return Component
            },
        },
    )
}

function compileModule(relativePath, dependencies = {}, globals = {}) {
    const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
        },
    })
    const exports = {}
    const jsxRuntime = { jsx, jsxs: jsx, Fragment }
    vm.runInNewContext(outputText, {
        exports,
        Intl,
        URLSearchParams,
        AbortController,
        setTimeout,
        clearTimeout,
        requestAnimationFrame: (cb) => {
            cb()
            return 1
        },
        cancelAnimationFrame() {},
        ...globals,
        require: (specifier) => {
            if (specifier === 'react/jsx-runtime') return jsxRuntime
            if (specifier in dependencies) return dependencies[specifier]
            throw new Error(`Unexpected dependency: ${specifier}`)
        },
    })
    return exports
}

test('ChartZoom zooms purely by X coordinates regardless of vertical Y movement and has no onPointerLeave clearing', () => {
    const zoomed = []
    const refs = []
    const windowListeners = {}
    const windowMock = {
        addEventListener: (name, fn) => {
            windowListeners[name] = fn
        },
        removeEventListener: (name, fn) => {
            if (windowListeners[name] === fn) delete windowListeners[name]
        },
    }

    const ChartZoom = compileModule(
        '../src/components/monitor/ChartZoom.tsx',
        {
            react: {
                useCallback: (fn) => fn,
                useEffect: (fn) => fn(),
                useRef: (initial) => {
                    const ref = { current: initial }
                    refs.push(ref)
                    return ref
                },
                useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
            },
            recharts: {
                usePlotArea: () => ({ x: 50, y: 10, width: 400, height: 150 }),
            },
        },
        { window: windowMock },
    ).default

    const start = Date.UTC(2026, 10, 27, 12, 0, 0)
    const end = start + 60_000
    const tree = renderTree(ChartZoom({ start, end, onZoom: (range) => zoomed.push(range) }))
    const hitRect = findElements(tree, (el) => el.type === 'rect' && el.props?.fill === 'transparent')[0]
    assert.ok(hitRect)
    assert.equal(hitRect.props.onPointerLeave, undefined)
    assert.equal(hitRect.props.y, 0)
    assert.equal(hitRect.props.height, '100%')

    // Assign rect bounding box matching plot X=50..450
    refs[0].current = { getBoundingClientRect: () => ({ left: 50, width: 400, top: 0, height: 200 }) }

    hitRect.props.onPointerDown({
        isPrimary: true,
        button: 0,
        pointerId: 1,
        clientX: 150, // 25% along plot -> +15s
        clientY: 50,
        currentTarget: { setPointerCapture() {} },
    })
    // Move far vertically out of plot (clientY = -300 and +999) while dragging horizontally to X=350 (75% -> +45s)
    hitRect.props.onPointerMove({ pointerId: 1, clientX: 250, clientY: -300 })
    hitRect.props.onPointerUp({ pointerId: 1, clientX: 350, clientY: 999 })

    assert.equal(zoomed.length, 1)
    assert.equal(zoomed[0].from, new Date(start + 15_000).toISOString())
    assert.equal(zoomed[0].to, new Date(start + 45_000).toISOString())

    const values = []
    const valueTree = renderTree(ChartZoom({ start: 0, end: 10, onValueZoom: (range) => values.push(range) }))
    const valueRect = findElements(valueTree, (el) => el.type === 'rect' && el.props?.fill === 'transparent')[0]
    refs[2].current = refs[0].current
    valueRect.props.onPointerDown({
        isPrimary: true,
        button: 0,
        pointerId: 2,
        clientX: 150,
        currentTarget: { setPointerCapture() {} },
    })
    valueRect.props.onPointerUp({ pointerId: 2, clientX: 350 })
    assert.deepEqual(Array.from(values[0]), [2.5, 7.5])
})

test('WorkloadTree sidebar CSS prevents nested count overflow when narrowing sidebar', () => {
    const css = readFileSync(new URL('../workspace.css', import.meta.url), 'utf8')
    const folderContentBlocks = [...css.matchAll(/\.workload-folder-content\s*\{([^}]+)\}/g)]
        .map((match) => match[1])
        .join('\n')
    assert.match(folderContentBlocks, /grid-template-columns:\s*minmax\(0,\s*1fr\)/)
    assert.match(folderContentBlocks, /min-width:\s*0/)
    const childrenBlocks = [...css.matchAll(/\.workload-children\s*\{([^}]+)\}/g)].map((match) => match[1]).join('\n')
    assert.match(childrenBlocks, /min-width:\s*0/)
    const branchSmallBlocks = [...css.matchAll(/\.workload-branch small\s*\{([^}]+)\}/g)]
        .map((match) => match[1])
        .join('\n')
    assert.match(branchSmallBlocks, /flex:\s*none/)
})

test('openTaskManagerWindow opens Electron BrowserWindow on desktop and popup window on web', () => {
    const desktopCalls = []
    const webCalls = []
    let focused = false

    const node = {
        id: 'node-uuid-1',
        name: 'prod-box',
        platform: 'linux',
        osVersion: 'Ubuntu 24.04',
        arch: 'x64',
    }

    const desktopModule = compileModule('../src/lib/task-manager-window.ts', {
        './native/desktop': {
            desktopPlatform: () => ({
                openTaskManager: (target) => {
                    desktopCalls.push(target)
                    return Promise.resolve()
                },
            }),
        },
    })
    desktopModule.openTaskManagerWindow(node, true)
    assert.deepEqual(structuredClone(desktopCalls), [
        {
            id: 'node-uuid-1',
            name: 'prod-box',
            local: true,
            platform: 'linux',
            osVersion: 'Ubuntu 24.04',
            arch: 'x64',
            refreshIntervalMs: null,
        },
    ])

    const webModule = compileModule(
        '../src/lib/task-manager-window.ts',
        {
            './native/desktop': { desktopPlatform: () => undefined },
        },
        {
            window: {
                open: (url, target, features) => {
                    webCalls.push({ url, target, features })
                    return {
                        focus() {
                            focused = true
                        },
                    }
                },
            },
        },
    )
    webModule.openTaskManagerWindow(node, false)
    assert.equal(webCalls.length, 1)
    assert.match(webCalls[0].url, /^\/tasks\?/)
    assert.match(webCalls[0].url, /node=node-uuid-1/)
    assert.equal(webCalls[0].target, 'nodestats-tasks-node-uuid-1')
    assert.match(webCalls[0].features, /popup=yes/)
    assert.equal(focused, true)
})

test('NodeTasks displays rich process telemetry, KPI summary cards, and process detail inspector', () => {
    const richSnapshot = {
        available: true,
        job: null,
        processes: [
            {
                pid: 4242,
                started: '100',
                name: 'Google Chrome Helper (Renderer)',
                appName: 'Google Chrome',
                status: 'Running',
                user: 'boss',
                parentPid: 1000,
                cpu: 42.5,
                memory: 512 * 1024 * 1024,
                memoryPercent: 3.2,
                virtualMemory: 2048 * 1024 * 1024,
                diskRead: 4096,
                diskWritten: 1024,
                totalDiskRead: 10_000_000,
                totalDiskWritten: 2_000_000,
                runTime: 3665,
                exe: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
                command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer',
                canQuit: true,
            },
        ],
    }

    let stateCall = 0
    const NodeTasks = compileModule('../src/components/monitor/NodeTasks.tsx', {
        react: {
            useCallback: (fn) => fn,
            useEffect: () => {},
            useMemo: (fn) => fn(),
            useState: (initial) => {
                const idx = stateCall++
                // States: snapshot(0), filter(1), category(2), sortBy(3), sortDir(4), paused(5), refreshing(6), selectedKey(7)
                if (idx === 0) return [richSnapshot, () => {}]
                if (idx === 7) return ['4242:100', () => {}]
                return [typeof initial === 'function' ? initial() : initial, () => {}]
            },
        },
        'react-icons/lu': makeNamedModule('Lu'),
        '@fullstack-starter/shared': shared,
        '@/lib/native/desktop': { desktopPlatform: () => undefined },
        '@/lib/task-manager-window': { subscribeNodeRefreshChange: () => () => {} },
        '@/components/ui/button': { Button: (props) => jsx('button', props) },
        '@/components/ui/alert-dialog': makeNamedModule('AlertDialog'),
        './data': {
            fmt: (v, unit) => `${v}${unit ? ' ' + unit : ''}`,
            monitor: async () => richSnapshot,
        },
    }).default

    const tree = renderTree(
        NodeTasks({
            node: {
                id: 'node-1',
                name: 'MacBook Pro',
                platform: 'macos',
                osVersion: 'macOS 15.4',
                arch: 'arm64',
                refreshIntervalMs: 250,
                workload: null,
                folderId: null,
                position: 0,
                lastSeen: null,
            },
            local: false,
            standalone: true,
        }),
    )

    const text = textContent(tree)
    assert.match(text, /MacBook Pro/)
    assert.match(text, /Live · 1s/)
    assert.match(text, /Google Chrome/)
    assert.match(text, /Running/)
    assert.match(text, /boss/)
    assert.match(text, /PPID 1000/)
    assert.match(text, /\/Applications\/Google Chrome\.app/)
    assert.match(text, /Memory Footprint/)
    assert.match(text, /Disk I\/O/)
    assert.match(text, /1h 1m/)
})

test('WorkloadControls renders compact readiness badge, semantic buttons, and terminal log toolbar', () => {
    const stateValue = {
        available: true,
        job: {
            id: 'j1',
            target: 'docker:web',
            operation: 'logs',
            status: 'done',
            logs: 'line 1\nline 2',
        },
    }
    let stateCall = 0
    const WorkloadControls = compileModule('../src/components/monitor/WorkloadControls.tsx', {
        react: {
            useEffect: () => {},
            useEffectEvent: (fn) => fn,
            useRef: (initial) => ({ current: initial }),
            useState: (initial) => {
                const idx = stateCall++
                // state(0), confirm(1), error(2), loadFailed(3), sending(4), copiedLogs(5)
                if (idx === 0) return [stateValue, () => {}]
                return [typeof initial === 'function' ? initial() : initial, () => {}]
            },
        },
        'react-icons/lu': makeNamedModule('Lu'),
        '@fullstack-starter/shared': shared,
        '@/components/ui/alert-dialog': makeNamedModule('AlertDialog'),
        './data': { monitor: async () => stateValue },
        './NodeContextMenu': {
            workloadActionLabels: { start: 'Start', stop: 'Stop', restart: 'Restart', logs: 'Get logs' },
            workloadOperations: () => ['stop', 'restart', 'logs'],
        },
    }).default

    const tree = renderTree(
        WorkloadControls({
            hostId: 'node-1',
            item: { id: 'docker:web', name: 'web', kind: 'docker', running: true },
            running: true,
        }),
    )

    const text = textContent(tree)
    assert.match(text, /Workload controls/)
    assert.match(text, /Host controls ready/)
    assert.match(text, /Stop/)
    assert.match(text, /Restart/)
    assert.match(text, /Get logs/)
    assert.match(text, /2 lines/)
    assert.match(text, /Copy logs/)
    assert.ok(findElements(tree, (el) => el.props?.['aria-label'] === 'Recent workload logs').length === 1)
})

test('panel-data and Timeline helpers follow configured per-node refresh intervals end to end', () => {
    const panelData = compileModule('../src/components/desktop/panel-data.ts', {
        '@fullstack-starter/shared': shared,
        '@/components/monitor/data': { monitor: async () => ({}), online: () => true, primary: () => undefined },
        '@/lib/native/desktop': {
            localNodeId: 'this-machine',
            utilizationMetrics: ['cpu', 'gpu', 'memory'],
            extraTrayMetrics: ['network', 'power', 'temperature', 'storage', 'system'],
        },
    })
    assert.equal(panelData.localPanelRefreshMs(false, null), 1000)
    assert.equal(panelData.localPanelRefreshMs(false, 100), 100)
    assert.equal(panelData.localPanelRefreshMs(true, 10_000), 10)
    assert.equal(panelData.remotePanelRefreshMs([]), 10_000)
    assert.equal(panelData.remotePanelRefreshMs([{ refreshIntervalMs: 30_000 }]), 30_000)
    assert.equal(panelData.remotePanelRefreshMs([{ refreshIntervalMs: 50 }, { refreshIntervalMs: 5_000 }]), 250)

    let timelineState = []
    const timeline = compileModule('../src/components/monitor/Timeline.tsx', {
        './export-data': { downloadCsv() {} },
        react: {
            useEffect: () => {},
            useRef: (initial) => ({ current: initial }),
            useState: (initial) => [timelineState.length ? timelineState.shift() : initial, () => {}],
        },
        recharts: makeNamedModule('Recharts'),
        'react-icons/lu': makeNamedModule('Lu'),
        '@fullstack-starter/shared': shared,
        './data': {
            clock: () => '',
            colors: {},
            fmt: () => '',
            groupNames: {},
            monitor: async () => ({}),
            networkReadings: () => null,
            overview: [],
            primary: () => undefined,
        },
        '@/lib/native/desktop': { desktopPlatform: () => undefined },
        './TimeRangePicker': () => jsx('TimeRangePicker', {}),
        './ChartZoom': () => jsx('ChartZoom', {}),
        './timeRange': { isMovingRange: () => true, timeRangeBounds: () => ({ start: 0, end: 1 }) },
    })
    let buf = timeline.appendLiveSamplePoint([], {
        at: '2026-11-27T12:00:00.000Z',
        metrics: [{ key: 'cpu.usage', value: 12 }],
    })
    buf = timeline.appendLiveSamplePoint(buf, {
        at: '2026-11-27T12:00:00.000Z',
        metrics: [{ key: 'cpu.usage', value: 99 }],
    })
    buf = timeline.appendLiveSamplePoint(buf, {
        at: '2026-11-27T12:00:00.250Z',
        metrics: [{ key: 'cpu.usage', value: 34 }],
    })
    assert.equal(buf.length, 2)
    assert.equal(buf[0].values['cpu.usage'], 12)
    assert.equal(buf[1].values['cpu.usage'], 34)

    const iso = (t) => new Date(t).toISOString()
    const observedGaps = (sampleTimes, bufferTimes, moving = false) => {
        let intervals
        const metric = { key: 'cpu.usage', label: 'CPU', group: 'cpu', unit: '%', value: 1 }
        timelineState = [
            {
                from: iso(5000),
                to: iso(6000),
                resolutionSeconds: 1,
                series: { 'cpu.usage': sampleTimes.map((t) => ({ at: iso(t), value: 1, max: 1 })) },
            },
            '',
            { scope: 'host:0', points: bufferTimes.map((t) => ({ at: iso(t), t, values: { 'cpu.usage': 1 } })) },
        ]
        timeline.default({
            nodeId: 'host',
            local: false,
            range: moving ? '15m' : { from: iso(5000), to: iso(6000) },
            metric,
            metrics: [metric],
            refreshIntervalMs: 1000,
            renderEvents: (_start, _end, gaps) => {
                intervals = gaps
            },
        })
        return Array.from(intervals, (gap) => [gap.from, gap.at])
    }
    assert.deepEqual(observedGaps([2000, 5500], []), [[2000, 5500]])
    assert.deepEqual(observedGaps([], [2000, 8000]), [[2000, 8000]])
    assert.deepEqual(observedGaps([1000], [8000]), [])
    assert.deepEqual(observedGaps([5500], []), [])
    assert.deepEqual(observedGaps([5500], [9000], true), [[5500, 9000]])

    const timelineSrc = readFileSync(new URL('../src/components/monitor/Timeline.tsx', import.meta.url), 'utf8')
    assert.match(timelineSrc, /hasLiveSample\]/)
    assert.doesNotMatch(timelineSrc, /seriesScope, liveSample\]/)

    const mainSrc = readFileSync(new URL('../../desktop/src/main.cjs', import.meta.url), 'utf8')
    assert.match(mainSrc, /broadcastToTaskWindows\('desktop:local-refresh-interval'/)
    assert.match(mainSrc, /Date\.now\(\) - lastLocalRefreshSetAt < 5000/)
})

test('NodeContextMenu and Sidebar allow removing paired account nodes via right-click menu', () => {
    const { default: NodeContextMenu } = compileModule('../src/components/monitor/NodeContextMenu.tsx', {
        radix: {},
        'radix-ui': { ContextMenu: makeNamedModule('ContextMenu') },
        'react-icons/lu': makeNamedModule('Lu'),
        '@fullstack-starter/shared': shared,
        './data': { refreshPresetsMs: [10, 100, 1000] },
    })

    let deleted = 0
    const withDelete = renderTree(
        NodeContextMenu({
            name: 'prod-db',
            children: jsx('div', {}),
            onOpen() {},
            onDelete: () => {
                deleted += 1
            },
        }),
    )
    const removeItem = findElements(
        withDelete,
        (el) => el.type === 'ContextMenu.Item' && el.props?.className === 'destructive',
    )[0]
    assert.ok(removeItem)
    assert.match(textContent(removeItem), /Remove node/)
    removeItem.props.onSelect()
    assert.equal(deleted, 1)

    const withoutDelete = renderTree(
        NodeContextMenu({
            name: 'prod-db',
            children: jsx('div', {}),
            onOpen() {},
        }),
    )
    assert.equal(
        findElements(withoutDelete, (el) => el.type === 'ContextMenu.Item' && el.props?.className === 'destructive')
            .length,
        0,
    )

    const removedNodes = []
    const Sidebar = compileModule('../src/components/monitor/Sidebar.tsx', {
        '@dnd-kit/core': {
            DndContext: ({ children }) => jsx('DndContext', { children }),
            PointerSensor: function PointerSensor() {},
            useSensor: () => ({}),
            useSensors: (...sensors) => sensors,
            useDraggable: () => ({ attributes: {}, listeners: {}, setNodeRef() {}, isDragging: false }),
            useDndContext: () => ({ active: null }),
            useDroppable: () => ({ setNodeRef() {}, isOver: false }),
            pointerWithin: () => [],
        },
        react: { useRef: (current) => ({ current }), useState: (initial) => [initial, () => {}] },
        '@/lib/native/desktop': { localNodeId: 'this-machine' },
        'radix-ui': { Collapsible: makeNamedModule('Collapsible'), Dialog: makeNamedModule('Dialog') },
        'react-icons/lu': makeNamedModule('Lu'),
        './data': { online: () => true },
        '@fullstack-starter/shared': {
            MONITOR_REFRESH_DEFAULT_MS: 2000,
            MONITOR_REFRESH_LOCAL_DEFAULT_MS: 1000,
            MonitorTaskPlatformSchema: { safeParse: () => ({ success: false }) },
        },
        './NodeContextMenu': {
            __esModule: true,
            default: (props) => jsx('NodeContextMenu', props),
            FolderContextMenu: (props) => jsx('FolderContextMenu', props),
        },
        './WorkloadTree': () => jsx('WorkloadTree', {}),
        './sidebar-width': {
            SIDEBAR_DEFAULT_WIDTH: 256,
            SIDEBAR_MAX_WIDTH: 420,
            SIDEBAR_MIN_WIDTH: 200,
            clampSidebarWidth: (w) => w,
        },
    }).default

    const remoteNode = {
        id: 'node-uuid-1',
        name: 'worker-1',
        folderId: null,
        position: 0,
        lastSeen: null,
        platform: 'linux',
        workloads: [],
    }
    const localNode = {
        id: 'this-machine',
        name: 'MacBook',
        folderId: null,
        position: 0,
        lastSeen: null,
        platform: 'macos',
        workloads: [],
    }

    const editableTree = renderTree(
        Sidebar({
            tree: { nodes: [remoteNode], folders: [] },
            selected: 'node-uuid-1',
            local: localNode,
            localNodeIds: new Set(),
            canEdit: true,
            onSelect() {},
            onWorkloadSelect() {},
            onEdit() {},
            onNodeDelete: (node) => removedNodes.push(node.id),
            onMove() {},
            onFolderMove() {},
            mobile: false,
            close() {},
        }),
    )
    const editableMenus = findElements(editableTree, (el) => el.type === 'NodeContextMenu')
    const remoteMenu = editableMenus.find((el) => el.props.name === 'worker-1')
    const localMenu = editableMenus.find((el) => el.props.name === 'MacBook')
    assert.ok(remoteMenu.props.onDelete)
    assert.equal(localMenu.props.onDelete, undefined)
    remoteMenu.props.onDelete()
    assert.deepEqual(removedNodes, ['node-uuid-1'])

    const readonlyTree = renderTree(
        Sidebar({
            tree: { nodes: [remoteNode], folders: [] },
            selected: 'node-uuid-1',
            local: undefined,
            localNodeIds: new Set(),
            canEdit: false,
            onSelect() {},
            onWorkloadSelect() {},
            onEdit() {},
            onNodeDelete: (node) => removedNodes.push(node.id),
            onMove() {},
            onFolderMove() {},
            mobile: false,
            close() {},
        }),
    )
    const readonlyMenu = findElements(readonlyTree, (el) => el.type === 'NodeContextMenu')[0]
    assert.equal(readonlyMenu.props.onDelete, undefined)

    const dashboardSrc = readFileSync(new URL('../src/components/monitor/Dashboard.tsx', import.meta.url), 'utf8')
    assert.match(dashboardSrc, /monitor\('\/nodes\/' \+ targetNode\.id, 'DELETE'\)/)
    assert.match(dashboardSrc, /Remove \{nodeToRemove\?\.name\}\?/)
})

test('DownloadsHub renders package manager commands, checksums, and desktop installers', () => {
    const DownloadsHub = compileModule('../src/app/(main)/downloads/DownloadsHub.tsx', {
        'next/link': ({ href, children, ...rest }) => jsx('a', { href, ...rest, children }),
        react: { useState: (initial) => [initial, () => {}] },
        'react-icons/fa': makeNamedModule('Fa'),
        'react-icons/si': makeNamedModule('Si'),
        'react-icons/lu': makeNamedModule('Lu'),
        './ComposeSnippet': () => jsx('ComposeSnippet', {}),
    }).default

    const tree = renderTree(
        DownloadsHub({
            isDesktop: false,
            releaseAvailable: true,
            collectorVersion: '0.2.5',
            collectorFiles: [{ label: 'Linux x64 · tar.gz', file: 'nodestats-0.2.5-linux-amd64.tar.gz' }],
            collectorChecksumFile: 'nodestats-0.2.5-SHA256SUMS.txt',
            desktopVersion: '0.2.8',
            desktopChecksumFile: 'nodestats-desktop-0.2.8-SHA256SUMS.txt',
            desktopPlatforms: [
                {
                    name: 'macOS',
                    id: 'macos',
                    files: [{ label: 'Apple silicon · DMG', file: 'nodestats-desktop-0.2.8-macos-arm64.dmg' }],
                },
            ],
            manualDesktopRelease: true,
            browserDownloadsUrl: 'https://nodestats.hu/downloads',
            githubRepoUrl: 'https://github.com/baranyaigabor/NodeStats',
            githubReleasesUrl: 'https://github.com/baranyaigabor/NodeStats/releases/latest',
        }),
    )

    const text = textContent(tree)
    assert.match(text, /Install NodeStats on every host/)
    assert.match(text, /brew install nodestats/)
    assert.match(text, /Desktop applications/)
    assert.match(text, /Container setup/)
    assert.ok(
        findElements(
            tree,
            (el) => el.type === 'a' && el.props?.href === '/downloads/nodestats-desktop-0.2.8-macos-arm64.dmg',
        ).length === 1,
    )
    assert.ok(
        findElements(tree, (el) => el.type === 'a' && el.props?.href === 'https://github.com/baranyaigabor/NodeStats')
            .length >= 1,
    )

    const hubSrc = readFileSync(new URL('../src/app/(main)/downloads/DownloadsHub.tsx', import.meta.url), 'utf8')
    assert.match(hubSrc, /sudo apt update && sudo apt install -y nodestats/)
    assert.match(hubSrc, /sudo dnf install -y nodestats/)
})

test('WorkloadCharts groups child workloads, supports Others bucket, and NodeTasks locks column widths', () => {
    const hierarchy = compileModule('../src/components/monitor/workload-hierarchy.ts', {
        './docker-service': compileModule('../src/components/monitor/docker-service.ts'),
    })
    const branches = hierarchy.workloadHierarchy([
        { id: 'docker:runtime', kind: 'docker', level: 'Docker runtime', name: 'Docker', running: true },
        {
            id: 'docker:proj:cardy',
            kind: 'docker',
            level: 'Docker Compose project',
            name: 'cardy',
            composeProject: 'cardy',
            running: true,
        },
        { id: 'docker:c1', kind: 'docker', name: 'cardy-backend-1', composeProject: 'cardy', running: true },
        { id: 'docker:c2', kind: 'docker', name: 'cardy-db-1', composeProject: 'cardy', running: true },
    ])
    const dockerBranch = hierarchy.findWorkloadBranch(branches, 'docker:runtime')
    assert.ok(dockerBranch)
    const leaves = hierarchy.collectWorkloadLeaves(dockerBranch)
    assert.equal(leaves.length, 2)

    const compileCharts = (useState, moving = false) =>
        compileModule('../src/components/monitor/WorkloadCharts.tsx', {
            './export-data': { downloadCsv() {} },
            './investigation-data': compileModule('../src/components/monitor/investigation-data.ts'),
            react: {
                useEffect: () => {},
                useMemo: (fn) => fn(),
                useState,
            },
            recharts: makeNamedModule('Recharts'),
            'react-icons/lu': makeNamedModule('Lu'),
            '@fullstack-starter/shared': shared,
            '@/lib/native/desktop': { desktopPlatform: () => undefined },
            './data': {
                colors: { cpu: 'red', memory: 'blue' },
                clock: () => '',
                fmt: (v) => String(v),
                monitor: async () => ({}),
            },
            './ChartZoom': () => null,
            './Timeline': { appendLiveSamplePoint: (p) => p },
            './timeRange': { isLiveRange: () => moving, timeRangeBounds: () => ({ start: 0, end: 1 }) },
        })

    const defaultState = (initial) => [typeof initial === 'function' ? initial() : initial, () => {}]
    const chartsMod = compileCharts(defaultState)
    const children = [
        { id: 'c1', label: 'backend', item: { id: 'c1', kind: 'docker', name: 'backend', running: true } },
        { id: 'c2', label: 'db', item: { id: 'c2', kind: 'docker', name: 'db', running: true } },
        { id: 'c3', label: 'proxy', item: { id: 'c3', kind: 'docker', name: 'proxy', running: true } },
    ]
    const rows = [{ at: '2026-11-27T17:00:00Z', t: 1, c1: 100, c2: 200, c3: 50 }]
    const grouped = chartsMod.buildGroupedSeries(
        rows,
        children,
        [{ id: 'g1', name: 'Core', color: '#ff8248', memberIds: ['c1', 'c2'] }],
        true,
    )
    assert.equal(grouped.series.length, 2)
    assert.equal(grouped.series[0].label, 'Core')
    assert.equal(grouped.series[0].last, 300)
    assert.equal(grouped.series[1].label, 'Others')
    assert.equal(grouped.series[1].last, 50)
    const missing = chartsMod.buildGroupedSeries(
        [{ t: 1, at: 'missing', c1: 0 }],
        children,
        [{ id: 'g1', name: 'Core', color: '#ff8248', memberIds: ['c1', 'c2'] }],
        false,
    )
    assert.equal(missing.rows[0]['group:g1'], null)
    assert.equal(missing.series[0].last, null)

    const paged = chartsMod.buildGroupedSeries(
        rows,
        children,
        [{ id: 'large', name: 'Large', color: 'red', memberIds: ['c1', 'offpage'] }],
        true,
        true,
    )
    assert.equal(paged.series.find((s) => s.id === 'group:large').last, 100)
    assert.match(paged.series.find((s) => s.id === 'group:large').label, /1\/2 members/)
    assert.equal(paged.series.find((s) => s.id === 'group:__others__').label, 'Others on this page')

    const historic = { at: new Date(1).toISOString(), value: 1, min: 1, max: 1 }
    const current = { at: new Date(100).toISOString(), metrics: [{ key: 'c2.cpu.used', value: 10 }] }
    for (const moving of [false, true]) {
        const WorkloadCharts = compileCharts((initial) => {
            if (initial && !Array.isArray(initial) && typeof initial === 'object')
                return [{ 'c1.cpu.used': [historic] }, () => {}]
            return defaultState(initial)
        }, moving).default
        const view = WorkloadCharts({
            nodeId: 'node',
            enclosingId: 'host',
            enclosingName: 'Host',
            directChildren: children,
            leafChildren: children,
            liveSample: current,
            metrics: current.metrics,
            range: moving ? '15m' : { from: 'now-1d/d', to: 'now/d' },
            onZoom: () => {},
        })
        const series = findElements(view, (el) => el.props?.title === 'CPU Usage per Child')[0].props.series
        assert.equal(series[0].id, 'c1')
        assert.equal(series[0].last, 1)
        assert.equal(series.find((s) => s.id === 'c2').last, null)
        const bars = findElements(view, (el) => el.props?.layout === 'vertical')[0].props.data
        assert.deepEqual(
            Array.from(bars, (b) => b.name),
            ['backend'],
        )
    }

    const tasksSrc = readFileSync(new URL('../src/components/monitor/NodeTasks.tsx', import.meta.url), 'utf8')
    assert.match(tasksSrc, /table-fixed/)
    assert.match(tasksSrc, /<colgroup>/)
})

test('host event markers show range-filtered evidence and open workload details only on request', () => {
    const opened = []
    const focused = []
    const item = { id: 'app', kind: 'docker', name: 'API' }
    const events = [
        { id: 'old', at: 1, kind: 'availability', message: 'Outside range' },
        { id: 'changed', at: 20, kind: 'workload', workloadId: 'app', message: 'API observed running' },
        { id: 'gap', at: 40, from: 30, kind: 'gap', message: 'Host telemetry gap' },
    ]
    const HostEvents = compileModule(
        '../src/components/monitor/HostEvents.tsx',
        {
            react: {
                useEffect: () => {},
                useRef: () => ({ current: null }),
                useId: () => 'event-',
                useState: (initial) => [initial === 0 ? 300 : initial, () => {}],
                useSyncExternalStore: (_, read) => read(),
            },
            './workload-hierarchy': { canManageWorkload: () => true },
        },
        {
            document: { getElementById: (id) => ({ focus: () => focused.push(id) }) },
        },
    ).default
    const props = {
        history: { read: () => events },
        host: 'host',
        start: 10,
        end: 50,
        gaps: [
            { from: 30, at: 40 },
            { from: 30, at: 40 },
        ],
        workloads: [item],
        openWorkload: (value) => opened.push(value),
    }
    const tree = HostEvents(props)
    assert.deepEqual(
        findElements(tree, (el) => el.type === 'li').map((el) => el.props.id),
        ['event-changed', 'event-gap', 'event-metric-gap:30:40'],
    )
    const markers = findElements(tree, (el) => el.type === 'button' && el.props.title)
    assert.equal(markers.length, 2)
    markers[0].props.onClick()
    assert.deepEqual(focused, ['event-changed'])
    assert.deepEqual(opened, [])
    findElements(tree, (el) => el.type === 'button' && textContent(el).includes('details and logs'))[0].props.onClick()
    assert.deepEqual(opened, [item])

    const partial = HostEvents({ ...props, start: 32, end: 36, gaps: [{ from: 29, at: 41 }] })
    assert.deepEqual(
        findElements(partial, (el) => el.type === 'li').map((el) => el.props.id),
        ['event-gap', 'event-metric-gap:29:41'],
    )
    const intersectingMarkers = findElements(partial, (el) => el.type === 'button' && el.props.title)
    assert.equal(intersectingMarkers.length, 1)
    assert.equal(intersectingMarkers[0].props.style.left, '100%')

    const close = HostEvents({
        ...props,
        start: 0,
        end: 100,
        gaps: [],
        history: {
            read: () => [
                { ...events[1], at: 49 },
                { ...events[0], at: 51 },
                { ...events[2], at: 65 },
            ],
        },
    })
    const closeMarkers = findElements(close, (el) => el.type === 'button' && el.props.title)
    assert.equal(closeMarkers.length, 2)
    assert.match(closeMarkers[0].props.title, /2 nearby events/)
})

test('fleet cold entry distinguishes pending tree, empty workspace and populated rows', () => {
    const Fleet = compileModule('../src/components/monitor/Fleet.tsx', {
        react: { useState: (initial) => [initial, () => {}] },
        './data': { fmt: () => '—', online: () => false },
    }).default
    const render = (nodes, loading) =>
        textContent(renderTree(Fleet({ nodes, loading, select: () => {}, availability: () => {} })))
    assert.match(render([], true), /Loading fleet hosts/)
    assert.doesNotMatch(render([], true), /No matching|No hosts in/)
    assert.match(render([], false), /No hosts in this workspace/)
    assert.match(render([{ id: 'one', name: 'First host', platform: 'Linux' }], false), /First host/)
})

test('fleet separates last contact, last sample and fresh sensor summaries', () => {
    const now = new Date('2026-01-02T00:00:00Z').toISOString()
    const backfill = new Date('2025-01-02T00:00:00Z').toISOString()
    const nodes = [
        ['backfilled', now, backfill],
        ['online without sample', now, null],
        ['offline with sample', backfill, now],
        ['paired', null, null],
        ['fresh', now, now],
    ].map(([name, lastSeen, sampleAt]) => ({
        id: name,
        name,
        lastSeen,
        sampleAt,
        platform: 'linux',
        utilization: { cpu: 96, memory: 87 },
        readings: { temperature: { value: 70, unit: '°C' } },
    }))
    function rows(filter) {
        let index = 0
        const Fleet = compileModule('../src/components/monitor/Fleet.tsx', {
            react: { useState: (initial) => [index++ === 2 ? filter : initial, () => {}] },
            './data': {
                fmt: (value, unit) => (value == null ? '—' : String(value) + unit),
                online: (at) => at === now,
            },
        }).default
        const tree = renderTree(Fleet({ nodes, loading: false, select: () => {}, availability: () => {} }))
        return findElements(tree, (e) => e.type === 'tr')
            .slice(1)
            .map((row) => findElements(row, (e) => e.type === 'td').map(textContent))
    }
    const all = rows('')
    assert.deepEqual(
        all.map((c) => [c[0], c[2], c[3], c[4], c[5], c[8]]),
        [
            ['backfilled', 'Online', '—', '—', '—', new Date(backfill).toLocaleString()],
            ['online without sample', 'Online', '—', '—', '—', '—'],
            ['offline with sample', 'Offline', '—', '—', '—', new Date(now).toLocaleString()],
            ['paired', 'Paired', '—', '—', '—', '—'],
            ['fresh', 'Online', '96%', '87%', '70°C', new Date(now).toLocaleString()],
        ],
    )
    assert.deepEqual(
        rows('offline').map((c) => c[0]),
        ['offline with sample'],
    )
    assert.deepEqual(
        rows('busy').map((c) => c[0]),
        ['fresh'],
    )
})
