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

test('workspace polling follows both document and native window visibility', async () => {
    const listeners = new EventTarget()
    const document = {
        visibilityState: 'visible',
        addEventListener: listeners.addEventListener.bind(listeners),
        removeEventListener: listeners.removeEventListener.bind(listeners),
    }
    let resolveSnapshot
    let notifyWindow
    let cleanup
    const states = []
    let platform = {
        workspaceVisible: () => new Promise((resolve) => (resolveSnapshot = resolve)),
        onWorkspaceVisible(listener) {
            notifyWindow = listener
            return () => (notifyWindow = undefined)
        },
    }
    const { useWorkspaceVisibility } = compileModule(
        '../src/components/monitor/useWorkspaceVisibility.ts',
        {
            '@/lib/native/desktop': { desktopPlatform: () => platform },
            react: {
                useEffect: (start) => (cleanup = start()),
                useState: (initial) => [initial, (value) => states.push(value)],
            },
        },
        { document },
    )
    useWorkspaceVisibility()
    assert.equal(states.at(-1), false)
    notifyWindow(true)
    resolveSnapshot(false)
    await Promise.resolve()
    assert.equal(states.at(-1), true, 'a newer show event wins over the initial window snapshot')

    document.visibilityState = 'hidden'
    listeners.dispatchEvent(new Event('visibilitychange'))
    assert.equal(states.at(-1), false)
    notifyWindow(false)
    document.visibilityState = 'visible'
    listeners.dispatchEvent(new Event('visibilitychange'))
    assert.equal(states.at(-1), false, 'a visible document does not wake a hidden Electron workspace')
    notifyWindow(true)
    assert.equal(states.at(-1), true)
    cleanup()
    assert.equal(notifyWindow, undefined)

    platform = undefined
    useWorkspaceVisibility()
    document.visibilityState = 'hidden'
    listeners.dispatchEvent(new Event('visibilitychange'))
    assert.equal(states.at(-1), false)
    cleanup()
    document.visibilityState = 'visible'
    listeners.dispatchEvent(new Event('visibilitychange'))
    assert.equal(states.at(-1), false, 'a browser tab does not notify after unmount')
})

test('ChartZoom batches previews and commits zoom using the release X coordinate', () => {
    const zoomed = []
    const frames = new Map()
    let nextFrame = 0
    let layoutReads = 0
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
                useRef: (initial) => ({ current: initial }),
                useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
            },
            recharts: {
                usePlotArea: () => ({ x: 50, y: 10, width: 400, height: 150 }),
            },
        },
        {
            window: windowMock,
            requestAnimationFrame: (callback) => {
                frames.set(++nextFrame, callback)
                return nextFrame
            },
            cancelAnimationFrame: (id) => frames.delete(id),
        },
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
    hitRect.props.ref.current = {
        getBoundingClientRect: () => {
            layoutReads++
            return { left: 50, width: 400, top: 0, height: 200 }
        },
    }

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
    hitRect.props.onPointerMove({ pointerId: 1, clientX: 270, clientY: -300 })
    assert.equal(frames.size, 1)
    assert.equal(layoutReads, 1)
    const preview = frames.get(nextFrame)
    frames.clear()
    preview()
    assert.equal(layoutReads, 2)

    hitRect.props.onPointerMove({ pointerId: 1, clientX: 300, clientY: 999 })
    assert.equal(frames.size, 1)
    hitRect.props.onPointerUp({ pointerId: 1, clientX: 350, clientY: 999 })
    assert.equal(frames.size, 0)
    assert.equal(zoomed.length, 1)
    assert.equal(zoomed[0].from, new Date(start + 15_000).toISOString())
    assert.equal(zoomed[0].to, new Date(start + 45_000).toISOString())

    const values = []
    const valueTree = renderTree(ChartZoom({ start: 0, end: 10, onValueZoom: (range) => values.push(range) }))
    const valueRect = findElements(valueTree, (el) => el.type === 'rect' && el.props?.fill === 'transparent')[0]
    valueRect.props.ref.current = hitRect.props.ref.current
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

function loadTaskManagerHostMetrics() {
    const data = compileModule('../src/components/monitor/data.ts', {
        '@/lib/api/errors': {},
        '@/lib/api/fetch': {},
        '@/lib/api/url': {},
        '@/lib/native/platform': { isDesktop: false },
        '@fullstack-starter/shared': shared,
    })
    const hostMetrics = compileModule('../src/components/monitor/TaskManagerHostMetrics.tsx', {
        './data': data,
        'react-icons/lu': makeNamedModule('Lu'),
    })
    return { data, hostMetrics }
}

test('Task Manager host metrics prefer measured host values, including zero, over device and interface readings', () => {
    const { hostMetrics } = loadTaskManagerHostMetrics()
    const metrics = [
        { key: 'gpu.usage', label: 'GPU utilization', group: 'gpu', unit: '%', value: 0 },
        { key: 'gpu.abc.usage', label: 'GPU 1 utilization', group: 'gpu', unit: '%', value: 76 },
        { key: 'network.download', label: 'Download', group: 'network', unit: 'B/s', value: 0 },
        { key: 'network.upload', label: 'Upload', group: 'network', unit: 'B/s', value: 2048 },
        { key: 'network.abc.rx', label: 'en0 rx', group: 'network', unit: 'B/s', value: 8192 },
        { key: 'network.abc.tx', label: 'en0 tx', group: 'network', unit: 'B/s', value: 4096 },
    ]

    const text = textContent(renderTree(hostMetrics.default({ metrics })))
    assert.match(text, /GPU/)
    assert.match(text, /Host/)
    assert.match(text, /0%/)
    assert.doesNotMatch(text, /76%/)
    assert.match(text, /Network/)
    assert.match(text, /Download\s*0 B\/s/)
    assert.match(text, /Upload\s*2 KiB\/s/)
    assert.doesNotMatch(text, /Unavailable|8 KiB\/s|4 KiB\/s/)
})

test('Task Manager host metrics distinguish missing utilization and traffic from measured values', () => {
    const { hostMetrics } = loadTaskManagerHostMetrics()
    const metrics = [
        { key: 'gpu.usage', label: 'GPU utilization', group: 'gpu', unit: '%', value: null },
        { key: 'gpu.abc.memory.used', label: 'GPU memory used', group: 'gpu', unit: '%', value: 45 },
        { key: 'network.abc.rx', label: 'en0 rx', group: 'network', unit: 'B/s', value: 4096 },
        { key: 'network.abc.tx', label: 'en0 tx', group: 'network', unit: 'B/s', value: null },
        { key: 'network.def.rx', label: 'lo0 rx', group: 'network', unit: 'B/s', value: 32768 },
    ]

    const tree = renderTree(hostMetrics.default({ metrics }))
    const [gpu] = findElements(tree, (element) => element.props?.['aria-label'] === 'Host GPU')
    assert.match(textContent(gpu), /Unavailable/)

    const text = textContent(tree)
    assert.doesNotMatch(text, /45%|32 KiB\/s/)
    assert.match(text, /interface only/i)
    assert.match(text, /Download\s*4 KiB\/s/)
    assert.match(text, /Upload\s*Unavailable/)
})

test('NodeTasks displays process details and keeps host readings visible when process telemetry is unavailable', () => {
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
                gpuPercent: 0,
                networkReceivedPerSec: 2048,
                networkSentPerSec: 0,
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

    const { data, hostMetrics } = loadTaskManagerHostMetrics()
    const hostSample = {
        nodeId: 'node-1',
        sample: {
            at: new Date().toISOString(),
            metrics: [
                { key: 'gpu.usage', label: 'GPU utilization', group: 'gpu', unit: '%', value: 38 },
                { key: 'network.download', label: 'Download', group: 'network', unit: 'B/s', value: 1024 },
            ],
        },
    }
    let processSnapshot = richSnapshot
    let stateCall = 0
    const icons = makeNamedModule('Lu')
    const button = { Button: (props) => jsx('button', props) }
    const alertDialog = makeNamedModule('AlertDialog')
    const taskModel = compileModule('../src/components/monitor/tasks/task-model.ts')
    const taskTreeMod = compileModule('../src/components/monitor/tasks/task-tree.ts', {
        './task-model': taskModel,
    })
    const taskLiveHistory = compileModule('../src/components/monitor/tasks/task-live-history.ts', {
        './task-model': taskModel,
    })
    const TaskLiveChart = compileModule('../src/components/monitor/tasks/TaskLiveChart.tsx', {
        react: { useId: () => 'r1' },
        '../data': data,
        './task-live-history': taskLiveHistory,
    }).default
    const ProcessTransfer = compileModule('../src/components/monitor/tasks/ProcessTransfer.tsx', {
        '../data': data,
    }).default
    const TaskTable = compileModule('../src/components/monitor/tasks/TaskTable.tsx', {
        react: {
            useEffect: () => {},
            useRef: (initial) => ({ current: initial }),
            useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
        },
        'react-dom': { createPortal: (node) => node },
        'react-icons/lu': icons,
        '@/components/ui/button': button,
        '../data': data,
        './ProcessTransfer': ProcessTransfer,
        './task-model': taskModel,
        './task-tree': taskTreeMod,
    }).default
    const TaskDetailsPanel = compileModule('../src/components/monitor/tasks/TaskDetailsPanel.tsx', {
        react: { useEffect: () => {}, useState: (initial) => [initial, () => {}] },
        'react-icons/lu': icons,
        '@/components/ui/button': button,
        '@/lib/native/desktop': { desktopPlatform: () => undefined },
        '../data': data,
        './ProcessTransfer': ProcessTransfer,
        './TaskLiveChart': TaskLiveChart,
        './task-model': taskModel,
    }).default
    const TaskActionDialogs = compileModule('../src/components/monitor/tasks/TaskActionDialogs.tsx', {
        '@/components/ui/alert-dialog': alertDialog,
    }).default
    let currentViewMode = 'list'
    let currentLocal = false
    const NodeTasks = compileModule('../src/components/monitor/NodeTasks.tsx', {
        react: {
            useCallback: (fn) => fn,
            useEffect: () => {},
            useMemo: (fn) => fn(),
            useRef: (initial) => ({ current: initial }),
            useState: (initial) => {
                const idx = stateCall++
                // States: snapshot(0), filter(1), category(2), sortBy(3), sortDir(4), paused(5), refreshing(6), selectedKey(7), ..., hostSample(13), viewMode(14)
                if (idx === 0) return [processSnapshot, () => {}]
                if (idx === 7) return ['4242:100', () => {}]
                if (idx === 13) return [hostSample, () => {}]
                if (idx === 14) return [currentViewMode, () => {}]
                return [typeof initial === 'function' ? initial() : initial, () => {}]
            },
        },
        'react-icons/lu': icons,
        '@fullstack-starter/shared': shared,
        '@/lib/native/desktop': { desktopPlatform: () => undefined },
        './data': data,
        '@/components/ui/button': button,
        './TaskManagerHostMetrics': hostMetrics,
        './tasks/TaskActionDialogs': TaskActionDialogs,
        './tasks/TaskDetailsPanel': TaskDetailsPanel,
        '@/lib/use-session': { useSession: () => ({ data: undefined }) },
        './processes/ProcessRuleEditor': { ProcessRuleEditor: () => null },
        './processes/process-rule-model': {
            countInstances: () => 0,
            draftForNewRule: () => ({}),
            watchedNameOf: (seed) => seed.name,
        },
        './tasks/TaskHistoryTab': { default: () => null },
        './tasks/TaskStartupTab': { default: () => null },
        './tasks/TaskTable': TaskTable,
        './tasks/task-model': taskModel,
        './tasks/task-live-history': taskLiveHistory,
        './tasks/task-tree': taskTreeMod,
    }).default

    const renderTasks = (nodeId = 'node-1', platform = 'macos', local = currentLocal) => {
        stateCall = 0
        return renderTree(
            NodeTasks({
                node: {
                    id: nodeId,
                    name: 'MacBook Pro',
                    platform,
                    osVersion: 'macOS 15.4',
                    arch: 'arm64',
                    refreshIntervalMs: 250,
                    workload: null,
                    folderId: null,
                    position: 0,
                    lastSeen: null,
                },
                local,
                standalone: true,
            }),
        )
    }

    const taskTree = renderTasks()
    const text = textContent(taskTree)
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
    const row = findElements(taskTree, (item) => item.type === 'tr' && textContent(item).includes('Google Chrome'))[0]
    assert.match(textContent(row), /0%↓2 KiB\/s↑0 B\/s↓4 KiB↑1 KiB/)
    assert.match(textContent(renderTasks('node-1', 'linux')), /Network \(TCP\)/)
    assert.match(textContent(renderTasks('node-1', 'windows')), /Process I\/O/)

    processSnapshot = {
        ...richSnapshot,
        processes: [
            {
                ...richSnapshot.processes[0],
                gpuPercent: undefined,
                networkReceivedPerSec: undefined,
                networkSentPerSec: undefined,
                diskRead: undefined,
                diskWritten: undefined,
            },
        ],
    }
    const unavailableRow = findElements(
        renderTasks(),
        (item) => item.type === 'tr' && textContent(item).includes('Google Chrome'),
    )[0]
    assert.equal(findElements(unavailableRow, (item) => item.props?.title === 'Unavailable').length, 3)

    processSnapshot = { available: false, job: null, processes: [] }
    const noProcesses = textContent(renderTasks())
    assert.match(noProcesses, /enable remote Task Manager in its Desktop Settings/)
    assert.match(noProcesses, /38%/)
    assert.match(noProcesses, /Download\s*1 KiB\/s/)
    assert.doesNotMatch(noProcesses, /Memory Footprint/)

    const otherNode = textContent(renderTasks('node-2'))
    assert.match(otherNode, /Download\s*Unavailable/)
    assert.doesNotMatch(otherNode, /38%|1 KiB\/s/)

    // Showing N of M only appears when truncated is true, and search placeholder reflects scope.
    processSnapshot = {
        ...richSnapshot,
        totals: { count: 820, running: 4, sleeping: 816, cpu: 55, memory: 2048 },
        truncated: false,
    }
    const notTruncatedTree = renderTasks('node-1', 'macos', false)
    assert.doesNotMatch(textContent(notTruncatedTree), /Showing 1 of 820/)
    assert.match(textContent(notTruncatedTree), /820/)
    const remoteSearch = findElements(notTruncatedTree, (item) => item.type === 'input')[0]
    assert.doesNotMatch(remoteSearch.props.placeholder, /path|command/i)

    const localSearch = findElements(renderTasks('node-1', 'macos', true), (item) => item.type === 'input')[0]
    assert.match(localSearch.props.placeholder, /path.*command/i)

    processSnapshot = { ...processSnapshot, truncated: true }
    assert.match(textContent(renderTasks('node-1', 'macos', false)), /Showing 1 of 820/)

    currentViewMode = 'tree'
    const treeGrid = findElements(renderTasks('node-1', 'macos', false), (item) => item.type === 'table')[0]
    assert.equal(treeGrid.props.role, 'treegrid')
})

test('WorkloadControls renders compact readiness badge, semantic buttons, and terminal log toolbar', () => {
    let stateValue = {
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
    const WorkloadControls = compileModule(
        '../src/components/monitor/WorkloadControls.tsx',
        {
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
                operationIcons: { stop: 'StopIcon', restart: 'RestartIcon' },
                operationStyles: {},
                operationButtonClass: '',
                workloadOperations: () => ['stop', 'restart', 'logs'],
            },
        },
        { window: { nodeStatsDesktop: { localWorkloadActions: async () => stateValue } } },
    ).default

    const tree = renderTree(
        WorkloadControls({
            hostId: 'node-1',
            signedIn: true,
            actionsEnabled: true,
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
    const localStatus = (signedIn) => {
        stateCall = 0
        return textContent(
            renderTree(
                WorkloadControls({
                    local: true,
                    signedIn,
                    actionsEnabled: false,
                    item: { id: 'workload.docker.012345abcdef', name: 'Docker', kind: 'docker', running: true },
                    running: true,
                }),
            ),
        )
    }
    assert.match(localStatus(false), /Log in to use this feature/)
    assert.doesNotMatch(localStatus(false), /Enable workload controls|Restart|Get logs|Copy logs|line 1/)
    assert.match(
        localStatus(true),
        /Enable workload controls in Settings → This machine and keep local collection running[.]/,
    )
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
    assert.equal(panelData.localPanelRefreshMs(null), 1000)
    assert.equal(panelData.localPanelRefreshMs(100), 1000)
    assert.equal(panelData.localPanelRefreshMs(10_000), 10_000)
    assert.equal(panelData.remotePanelRefreshMs([]), 10_000)
    assert.equal(panelData.remotePanelRefreshMs([{ refreshIntervalMs: 30_000 }]), 30_000)
    assert.equal(panelData.remotePanelRefreshMs([{ refreshIntervalMs: 50 }, { refreshIntervalMs: 5_000 }]), 5000)

    let timelineState = []
    const timeline = compileModule('../src/components/monitor/Timeline.tsx', {
        './export-data': { timelineCsvTraces: () => [] },
        './ChartMetricsExport': () => null,
        './chart-markers': compileModule('../src/components/monitor/chart-markers.ts'),
        './chart-axis': compileModule('../src/components/monitor/chart-axis.ts'),
        './paired-ping': compileModule('../src/components/monitor/paired-ping.ts'),
        './backlog-status': compileModule('../src/components/monitor/backlog-status.ts', {
            '@fullstack-starter/shared': shared,
        }),
        react: {
            useEffect: () => {},
            useMemo: (fn) => fn(),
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
            {
                scope: 'host:0:cpu.usage',
                points: bufferTimes.map((t) => ({ at: iso(t), t, values: { 'cpu.usage': 1 } })),
            },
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
    assert.deepEqual(observedGaps([3500], [], true), [[3500, null]])
    assert.deepEqual(observedGaps([3500], []), [])
    assert.deepEqual(observedGaps([], [], true), [])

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

    const menuProps = {
        name: 'Docker',
        children: jsx('div', {}),
        onOpen() {},
        workload: {
            id: 'workload.docker.012345abcdef',
            kind: 'docker',
            level: 'Docker runtime',
            control: true,
            running: true,
        },
    }
    const actions = []
    const enabledMenu = renderTree(NodeContextMenu({ ...menuProps, onWorkloadAction: (op) => actions.push(op) }))
    const buttons = findElements(enabledMenu, (el) => el.props?.className?.startsWith('workload-menu-action'))
    assert.deepEqual(buttons.map(textContent), ['Stop', 'Restart'])
    assert.match(buttons[0].props.className, /border-rose-500/)
    assert.match(buttons[1].props.className, /border-amber-500/)
    buttons[1].props.onSelect()
    assert.deepEqual(actions, ['restart'])
    assert.doesNotMatch(textContent(renderTree(NodeContextMenu(menuProps))), /Stop|Restart/)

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
        '@fullstack-starter/shared': shared,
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
            tree: {
                nodes: [remoteNode, { ...remoteNode, id: 'node-uuid-2', name: 'desktop-host', desktopApp: true }],
                folders: [],
            },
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
    const desktopMenu = editableMenus.find((el) => el.props.name === 'desktop-host')
    assert.equal(remoteMenu.props.onTasks, undefined)
    assert.equal(typeof localMenu.props.onTasks, 'function')
    assert.equal(typeof desktopMenu.props.onTasks, 'function')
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
        './CopyButton': () => jsx('CopyButton', {}),
        './container-targets': {},
        './download-files': { KUBERNETES_MANIFEST_FILE: 'nodestats-kubernetes.yaml' },
        './EnrollmentPanel': () => jsx('EnrollmentPanel', {}),
        './install-command': {},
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
    assert.equal(
        findElements(tree, (el) => el.type === 'a' && el.props?.href === '/downloads/nodestats-kubernetes.yaml').length,
        1,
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
            './ChartMetricsExport': () => null,
            './monitor-queries': compileModule('../src/components/monitor/monitor-queries.ts'),
            react: {
                useEffect: () => {},
                useLayoutEffect: () => {},
                useMemo: (fn) => fn(),
                useRef: (initial) => ({ current: initial }),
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
            './TimeRangePicker': () => null,
            './Timeline': { appendLiveSamplePoint: (p) => p },
            './chart-axis': compileModule('../src/components/monitor/chart-axis.ts'),
            './top-consumers': compileModule('../src/components/monitor/top-consumers.ts'),
            './workload-series': compileModule('../src/components/monitor/workload-series.ts'),
            './child-rows': compileModule('../src/components/monitor/child-rows.ts', {
                './workload-series': compileModule('../src/components/monitor/workload-series.ts'),
            }),
            './workload-network': compileModule('../src/components/monitor/workload-network.ts', {
                '@fullstack-starter/shared': shared,
            }),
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
    const opened = []
    const hidden = []
    for (const moving of [false, true]) {
        const WorkloadCharts = compileCharts((initial) => {
            if (initial && !Array.isArray(initial) && typeof initial === 'object')
                return [{ 'c1.cpu.used': [historic] }, () => {}]
            const [value, setValue] = defaultState(initial)
            if (Object.prototype.toString.call(value) === '[object Set]') {
                return [value, (update) => hidden.push([...update(value)])]
            }
            return [value, setValue]
        }, moving).default
        const view = WorkloadCharts({
            nodeId: 'node',
            enclosingId: 'host',
            enclosingName: 'Host',
            openWorkload: (item) => opened.push(item.id),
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
        if (!moving) {
            for (const title of ['CPU Usage per Child', 'Memory — Total + Breakdown', 'Memory — Individual Usage']) {
                const [panel] = findElements(view, (el) => el.props?.title === title)
                const rendered = renderTree(panel)
                const [checkbox] = findElements(rendered, (el) => el.props?.['aria-label'] === 'Show backend')
                const [row] = findElements(
                    rendered,
                    (el) =>
                        el.type === 'div' && Array.isArray(el.props.children) && el.props.children.includes(checkbox),
                )
                const [open] = row.props.children.filter((el) => el?.type === 'button')
                assert.equal(open.props['aria-label'], 'Open backend')
                assert.match(textContent(open), /backend/)
                assert.equal(findElements(open, (el) => el.props?.type === 'checkbox').length, 0)
                assert.equal(checkbox.props.type, 'checkbox')
                assert.equal(checkbox.props.checked, true)
                opened.length = 0
                hidden.length = 0
                checkbox.props.onChange()
                assert.deepEqual(hidden, [['c1']])
                assert.deepEqual(opened, [])
                open.props.onClick()
                assert.deepEqual(opened, ['c1'])
                assert.deepEqual(hidden, [['c1']])
                assert.equal(
                    findElements(rendered, (el) => el.type === 'button' && textContent(el) === 'Open').length,
                    0,
                )
            }
        }
        const bars = findElements(view, (el) => el.props?.layout === 'vertical')[0].props.data
        assert.deepEqual(
            Array.from(bars, (b) => b.name),
            ['backend'],
        )
    }

    const tasksSrc = readFileSync(new URL('../src/components/monitor/tasks/TaskTable.tsx', import.meta.url), 'utf8')
    assert.match(tasksSrc, /table-fixed/)
    assert.match(tasksSrc, /<colgroup>/)
})

test('alert runtime runs only in the main desktop workspace, regardless of its route', () => {
    const active = new Error('desktop alert runtime mounted')
    const render = (isDesktop, platform, pathname) => {
        const Runtime = compileModule('../src/components/desktop/DesktopRuntime.tsx', {
            react: {},
            './alert-delivery': {},
            './alert-inbox': {},
            './alert-routing': {},
            './panel-backend': {},
            './panel-data': {},
            './panel-details': {},
            './panel-intents': {},
            './panel-links': {},
            './panel-node-details': {},
            './panel-pins': {},
            './panel-signals': {},
            './panel-snooze': {},
            './panel-summary': {},
            './summary-feed-client': {},
            './summary-feed-transport': {},
            './alert-snooze': {},
            './local-alert-evidence': { withLocalAlertEvidence: async (alerts) => alerts },
            '@fullstack-starter/shared': {},
            '@fullstack-starter/shared/workspace-panel': {},
            '@/lib/auth-redirect': {},
            'next/navigation': { usePathname: () => pathname },
            '@/components/monitor/data': {},
            '@/components/monitor/health/health-alert-input': {},
            '@/components/monitor/workspace-tree-poller': {},
            '@/lib/api/errors': {},
            '@/lib/native/desktop': { desktopPlatform: () => platform },
            '@/lib/native/platform': { isDesktop },
            '@/lib/use-session': {
                useSession() {
                    throw active
                },
            },
            sonner: {},
        }).default
        return textContent(renderTree(Runtime({ children: 'Page' })))
    }
    assert.equal(render(false, { isTaskWindow: false }, '/'), 'Page')
    assert.equal(render(true, undefined, '/'), 'Page')
    assert.equal(render(true, { isTaskWindow: true }, '/'), 'Page')
    assert.equal(render(true, {}, '/tasks/'), 'Page')
    assert.throws(() => render(true, { isTaskWindow: false }, '/tasks/'), active)
})

test('host event markers expose intervals and all nearby points without opening workloads automatically', () => {
    const opened = []
    const focused = []
    const item = { id: 'app', kind: 'docker', name: 'API' }
    const before = { id: 'old', at: 1, kind: 'availability', message: 'Outside range' }
    const workload = { id: 'changed', at: 20, kind: 'workload', workloadId: 'app', message: 'API observed running' }
    const gap = { id: 'gap', at: 40, from: 30, kind: 'gap', message: 'Host telemetry gap' }
    const alert = { id: 'cached-alert', at: 21, kind: 'alert', message: 'CPU overload' }
    const events = [before, workload, gap, alert]
    const exportData = compileModule('../src/components/monitor/export-data.ts')
    const eventPresentation = compileModule('../src/components/monitor/event-presentation.ts', {
        '@fullstack-starter/shared': shared,
        './export-data': exportData,
    })
    let states = []
    let index = 0
    const HostEvents = compileModule(
        '../src/components/monitor/HostEvents.tsx',
        {
            react: {
                useEffect: () => {},
                useRef: () => ({ current: null }),
                useId: () => 'event',
                useMemo: (fn) => fn(),
                useState(initial) {
                    const slot = index++
                    if (!(slot in states)) states[slot] = initial === 0 ? 300 : initial
                    return [
                        states[slot],
                        (value) => {
                            states[slot] = typeof value === 'function' ? value(states[slot]) : value
                        },
                    ]
                },
                useSyncExternalStore: (_, read) => read(),
            },
            'react-icons/lu': makeNamedModule('Lu'),
            '@/components/ui/combobox': makeNamedModule('Combobox'),
            './ExportDialog': { __esModule: true, default: (props) => jsx('ExportDialog', props) },
            './event-presentation': eventPresentation,
            './export-data': exportData,
            './AlertEvidenceBlock': { __esModule: true, default: (props) => jsx('AlertEvidenceBlock', props) },
            './alert-evidence-model': {
                ALERT_TIMELINE_WINDOW_MS: 900_000,
                alertHistoryHref: () => '/tasks',
                openAlertHistory: () => {},
            },
            '@/lib/native/desktop': { localNodeId: 'this-machine' },
            './workload-hierarchy': { canManageWorkload: () => true },
        },
        { document: { getElementById: (id) => ({ focus: () => focused.push(id) }) } },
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
    const render = (overrides = {}) => {
        index = 0
        return renderTree(HostEvents({ ...props, ...overrides }))
    }
    const timeMarkers = (tree) => findElements(tree, (el) => el.type === 'button' && el.props.title)
    const buttons = (tree, label) => findElements(tree, (el) => el.type === 'button' && textContent(el).includes(label))
    const tree = render()
    assert.match(textContent(tree), /3 events/)
    assert.equal(timeMarkers(tree).length, 3)
    assert.doesNotMatch(textContent(tree), /Alert firing|Outside range/)
    assert.equal(buttons(tree, 'details and logs').length, 0)

    timeMarkers(tree)
        .find((marker) => marker.props.title.startsWith('Workload'))
        .props.onClick({ currentTarget: {} })
    assert.deepEqual(focused, ['event-details'])
    assert.deepEqual(opened, [])
    buttons(render(), 'details and logs')[0].props.onClick()
    assert.deepEqual(opened, [item])

    states = []
    const partial = render({ start: 32, end: 36, gaps: [{ from: 29, at: 41 }] })
    assert.match(textContent(partial), /2 events/)
    assert.equal(timeMarkers(partial).length, 2)
    for (const marker of timeMarkers(partial)) {
        assert.match(marker.props.style.left, /0%/)
        assert.match(marker.props.style.width, /100%/)
    }

    states = []
    const clustered = render({ includeAlerts: true })
    const cluster = timeMarkers(clustered).find((marker) => marker.props.title === 'Nearby events')
    assert.ok(cluster)
    assert.equal(textContent(cluster), '', 'cluster markers show a dot without a count')
    cluster.props.onClick({ currentTarget: {} })
    const expanded = render({ includeAlerts: true })
    assert.match(textContent(expanded), /Nearby events/)
    assert.equal(buttons(expanded, 'Alert firing').length, 2, 'cluster and log both expose the alert')
    const search = findElements(expanded, (el) => el.type === 'input' && el.props.type === 'search')[0]
    search.props.onChange({ target: { value: 'absent' } })
    assert.match(textContent(render({ includeAlerts: true })), /No matching events/)
})

test('fleet cold entry distinguishes pending tree, empty workspace and populated rows', () => {
    const Fleet = compileModule('../src/components/monitor/Fleet.tsx', {
        react: { useState: (initial) => [initial, () => {}] },
        './data': { fmt: () => '—', online: () => false },
    }).default
    const render = (nodes, loading, inbox) =>
        textContent(renderTree(Fleet({ nodes, loading, inbox, select: () => {} })))
    assert.match(render([], true), /Loading fleet hosts/)
    assert.doesNotMatch(render([], true), /No matching|No hosts in/)
    assert.match(render([], false), /No hosts in this workspace/)
    const nodes = [{ id: 'one', name: 'First host', platform: 'Linux' }]
    assert.match(render(nodes, false), /First host/)
    assert.doesNotMatch(render(nodes, false), /Firing alerts/)
    assert.match(render(nodes, false, []), /Firing alerts/)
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
        const tree = renderTree(Fleet({ nodes, inbox: [], loading: false, select: () => {} }))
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
