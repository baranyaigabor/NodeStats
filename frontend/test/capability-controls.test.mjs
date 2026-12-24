import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import * as shared from '@fullstack-starter/shared'
import ts from 'typescript'

const Fragment = Symbol('Fragment')
const jsx = (type, props = {}, key) => ({ type, props, key })

function renderTree(node) {
    if (node == null || typeof node === 'boolean') return null
    if (Array.isArray(node)) return node.map(renderTree)
    if (typeof node === 'object' && 'type' in node) {
        if (typeof node.type === 'function') return renderTree(node.type(node.props))
        const children = node.props?.children
        return {
            ...node,
            props: children !== undefined ? { ...node.props, children: renderTree(children) } : node.props,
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
    return node.props?.children !== undefined ? textContent(node.props.children) : ''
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

function compileModule(relativePath, dependencies = {}) {
    const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    })
    const exports = {}
    vm.runInNewContext(outputText, {
        exports,
        Intl,
        URLSearchParams,
        AbortController,
        setTimeout,
        clearTimeout,
        window: {},
        require: (specifier) => {
            if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment }
            if (specifier in dependencies) return dependencies[specifier]
            throw new Error(`Unexpected dependency: ${specifier}`)
        },
    })
    return exports
}

const allowed = { processKill: true, dockerControl: true, kubernetesControl: true, logRead: true }
const everything = { ...allowed, benchmark: false, updater: false, cleanup: false }
const capabilityView = (overrides = {}) => ({
    state: 'current',
    connected: true,
    effective: everything,
    reasons: {},
    ...overrides,
})
const readOnlyView = capabilityView({
    readOnly: true,
    effective: { ...everything, processKill: false, dockerControl: false, kubernetesControl: false },
    reasons: { processKill: 'readOnly', dockerControl: 'readOnly', kubernetesControl: 'readOnly' },
})
const missingView = capabilityView({
    effective: { ...everything, processKill: false, dockerControl: false, logRead: false },
    reasons: { processKill: 'capabilityMissing', dockerControl: 'capabilityMissing', logRead: 'capabilityMissing' },
})
const staleView = capabilityView({
    state: 'stale',
    effective: Object.fromEntries(Object.keys(everything).map((key) => [key, false])),
    reasons: Object.fromEntries(Object.keys(everything).map((key) => [key, 'stale'])),
})

function loadWorkloadControls(getState) {
    return compileModule('../src/components/monitor/WorkloadControls.tsx', {
        react: {
            useEffect: () => {},
            useEffectEvent: (fn) => fn,
            useRef: (initial) => ({ current: initial }),
            useState: (initial) => [initial === undefined ? getState() : initial, () => {}],
        },
        'react-icons/lu': makeNamedModule('Lu'),
        '@fullstack-starter/shared': shared,
        '@/components/ui/alert-dialog': makeNamedModule('AlertDialog'),
        './data': { monitor: async () => getState() },
        './NodeContextMenu': {
            workloadActionLabels: { start: 'Start', stop: 'Stop', restart: 'Restart', logs: 'Get logs' },
            operationIcons: { stop: 'StopIcon', restart: 'RestartIcon' },
            operationStyles: {},
            operationButtonClass: '',
            workloadOperations: () => ['stop', 'restart', 'logs'],
        },
    }).default
}

function renderWorkloadControls(capabilities) {
    const state = { available: true, job: null, ...(capabilities ? { capabilities } : {}) }
    const WorkloadControls = loadWorkloadControls(() => state)
    const tree = renderTree(
        WorkloadControls({
            hostId: 'node-1',
            signedIn: true,
            actionsEnabled: true,
            item: { id: 'workload.docker.012345abcdef', name: 'web', kind: 'docker', running: true },
            running: true,
        }),
    )
    const buttons = findElements(tree, (element) => element.type === 'button')
    return Object.fromEntries(
        ['Stop', 'Restart', 'Get logs'].map((label) => [
            label,
            buttons.find((button) => textContent(button).includes(label)),
        ]),
    )
}

test('workload controls keep today behavior for agents without a capability report', () => {
    for (const button of Object.values(renderWorkloadControls(undefined))) {
        assert.equal(button.props.disabled, false)
        assert.equal(button.props.title, undefined)
    }
    const legacy = capabilityView({
        state: 'legacy',
        effective: { ...everything, dockerControl: false },
        reasons: { dockerControl: 'unknown' },
    })
    assert.equal(renderWorkloadControls(legacy).Stop.props.disabled, false)
})

test('workload controls follow effective capabilities with an explanation for disabled actions', () => {
    const current = renderWorkloadControls(capabilityView())
    assert.deepEqual(
        Object.values(current).map((button) => button.props.disabled),
        [false, false, false],
    )

    const readOnly = renderWorkloadControls(readOnlyView)
    assert.equal(readOnly.Stop.props.disabled, true)
    assert.equal(readOnly.Stop.props.title, 'The host is in read-only mode.')
    assert.equal(readOnly['Get logs'].props.disabled, false)

    const missing = renderWorkloadControls(missingView)
    assert.equal(missing.Stop, undefined)
    assert.equal(missing.Restart, undefined)
    assert.equal(missing['Get logs'], undefined)

    const stale = renderWorkloadControls(staleView)
    assert.equal(stale.Stop.props.disabled, true)
    assert.equal(stale['Get logs'].props.title, 'The host has not reported its capabilities recently.')
})

function renderForceQuit(capabilities) {
    const snapshot = {
        available: true,
        job: null,
        ...(capabilities ? { capabilities } : {}),
        processes: [{ pid: 7, started: '1', name: 'Example', status: 'Running', cpu: 1, memory: 1, canQuit: true }],
    }
    const data = compileModule('../src/components/monitor/data.ts', {
        '@/lib/api/errors': {},
        '@/lib/api/fetch': {},
        '@/lib/api/url': {},
        '@/lib/native/platform': { isDesktop: false },
        '@fullstack-starter/shared': shared,
    })
    let stateCall = 0
    const reactMock = {
        useCallback: (fn) => fn,
        useEffect: () => {},
        useId: () => 'r1',
        useMemo: (fn) => fn(),
        useRef: (initial) => ({ current: initial }),
        useState: (initial) => {
            const index = stateCall++
            if (index === 0) return [snapshot, () => {}]
            return [typeof initial === 'function' ? initial() : initial, () => {}]
        },
    }
    const icons = makeNamedModule('Lu')
    const button = { Button: (props) => jsx('button', props) }
    const alertDialog = makeNamedModule('AlertDialog')
    const taskModel = compileModule('../src/components/monitor/tasks/task-model.ts')
    const taskTree = compileModule('../src/components/monitor/tasks/task-tree.ts', {
        './task-model': taskModel,
    })
    const taskLiveHistory = compileModule('../src/components/monitor/tasks/task-live-history.ts', {
        './task-model': taskModel,
    })
    const TaskLiveChart = compileModule('../src/components/monitor/tasks/TaskLiveChart.tsx', {
        react: reactMock,
        '../data': data,
        './task-live-history': taskLiveHistory,
    }).default
    const ProcessTransfer = compileModule('../src/components/monitor/tasks/ProcessTransfer.tsx', {
        '../data': data,
    }).default
    const TaskTable = compileModule('../src/components/monitor/tasks/TaskTable.tsx', {
        react: reactMock,
        'react-dom': { createPortal: (node) => node },
        'react-icons/lu': icons,
        '@/components/ui/button': button,
        '../data': data,
        './ProcessTransfer': ProcessTransfer,
        './task-model': taskModel,
        './task-tree': taskTree,
    }).default
    const TaskDetailsPanel = compileModule('../src/components/monitor/tasks/TaskDetailsPanel.tsx', {
        react: reactMock,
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
    const NodeTasks = compileModule('../src/components/monitor/NodeTasks.tsx', {
        react: reactMock,
        'react-icons/lu': icons,
        '@fullstack-starter/shared': shared,
        '@/components/ui/button': button,
        '@/lib/native/desktop': { desktopPlatform: () => undefined },
        './data': data,
        './TaskManagerHostMetrics': () => null,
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
        './tasks/task-tree': taskTree,
    }).default
    const tree = renderTree(
        NodeTasks({
            node: { id: 'node-1', name: 'Mac', platform: 'macos', refreshIntervalMs: 1000, workload: null },
            local: false,
        }),
    )
    return findElements(tree, (element) => element.type === 'button' && textContent(element).includes('Force quit'))
}

test('force quit buttons are enabled, disabled with a reason or hidden by the processKill capability', () => {
    assert.equal(renderForceQuit(undefined)[0].props.disabled, false)
    assert.equal(renderForceQuit(capabilityView())[0].props.disabled, false)

    const [readOnlyButton] = renderForceQuit(readOnlyView)
    assert.equal(readOnlyButton.props.disabled, true)
    assert.equal(readOnlyButton.props.title, 'The host is in read-only mode.')

    assert.equal(renderForceQuit(staleView)[0].props.disabled, true)
    assert.equal(renderForceQuit(missingView).length, 0)
})
