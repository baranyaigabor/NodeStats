import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const Fragment = Symbol('Fragment')

function jsx(type, props = {}, key) {
    return { type, props, key }
}

function renderTree(node) {
    if (node == null || typeof node === 'boolean') return null
    if (Array.isArray(node)) return node.map(renderTree)
    if (typeof node === 'object' && 'type' in node) {
        if (typeof node.type === 'function') {
            return renderTree(node.type(node.props))
        }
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
        {},
        {
            get(_, prop) {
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
        require: (specifier) => {
            if (specifier === 'react/jsx-runtime') return jsxRuntime
            if (specifier in dependencies) return dependencies[specifier]
            throw new Error(`Unexpected dependency: ${specifier}`)
        },
    })
    return exports
}

function compileComponent(relativePath, dependencies) {
    return compileModule(relativePath, dependencies).default
}

const overlayMetrics = [
    'fps',
    'cpu',
    'gpu',
    'memory',
    'memoryUsed',
    'network',
    'temperature',
    'power',
    'displayHz',
    'frametime',
    'low1',
    'low01',
]

test('PerformanceMonitor exposes toggleable and reorderable FPS across macOS, Windows, and Linux', () => {
    for (const platformName of ['darwin', 'win32', 'linux']) {
        let savedPreferences
        let currentMetrics = ['fps', 'cpu', 'gpu', 'memory', 'temperature']
        const PerformanceMonitor = compileComponent('../src/components/desktop/PerformanceMonitor.tsx', {
            'radix-ui': { Dialog: makeNamedModule('Dialog') },
            react: { useState: (initial) => [initial, () => {}], useEffect() {} },
            'react-icons/lu': makeNamedModule('Lu'),
            sonner: { toast: { error() {} } },
            '@/components/monitor/MetricIcon': ({ group }) => jsx('MetricIcon', { group }),
            '@/components/ui/button': { Button: (props) => jsx('button', props) },
            '@/components/ui/combobox': { Combobox: ({ label }) => jsx('Combobox', { label }) },
            '@/lib/native/desktop': {
                desktopPlatform: () => ({
                    platform: platformName,
                    launchOverlay: async () => ({ running: true, supported: true }),
                    stopOverlay: async () => ({ running: false, supported: true }),
                    listOverlayApplications: async () => ({}),
                    overlayScreenAccess: async () => false,
                }),
                overlayColors: ['green', 'white'],
                overlayLayouts: ['vertical', 'horizontal'],
                overlayMetrics,
                overlayOpacities: [30, 80, 100],
                overlayPositions: ['top-left', 'top-right'],
                overlayScopes: ['system', 'app'],
                overlaySizes: ['Compact', 'Standard', 'Large'],
                publishOverlayStatus() {},
                saveDesktopPreferences(_, next) {
                    savedPreferences = next
                },
                setLocalCollectionPaused() {},
                useDesktopPreferences: () => ({
                    overlay: {
                        metrics: currentMetrics,
                        position: 'top-left',
                        size: 'Standard',
                        color: 'green',
                        layout: 'vertical',
                        opacity: 80,
                        graphs: false,
                        metricScope: 'system',
                    },
                }),
                useLocalCollectionPaused: () => false,
                useOverlayStatus: () => ({ running: false, supported: true, collecting: true }),
            },
            '@/lib/use-session': { useSession: () => ({ data: { user: { id: 'user-1' } } }) },
        })

        const tree = renderTree(PerformanceMonitor({ open: true, onOpenChange() {} }))
        assert.equal(
            findElements(tree, (el) => el.props?.role === 'group' && el.props?.['aria-label'] === 'Metric scope').length,
            0,
            `${platformName} should hide scope toggle when All applications is selected`,
        )
        const sheetHead = findElements(tree, (el) => el.props?.className === 'sheet-head')
        assert.equal(sheetHead.length, 1, `${platformName} should render .sheet-head`)
        const headerTitleGroup = findElements(sheetHead[0], (el) => el.props?.className === 'sheet-head-title')
        assert.equal(headerTitleGroup.length, 1, `${platformName} should render .sheet-head-title inside .sheet-head`)
        assert.equal(
            findElements(headerTitleGroup[0], (el) => el.props?.className === 'sheet-icon').length,
            1,
            `${platformName} should place .sheet-icon next to the dialog title`,
        )
        const dialogTitle = findElements(headerTitleGroup[0], (el) => el.type === 'Dialog.Title')
        assert.equal(dialogTitle.length, 1, `${platformName} should place Dialog.Title inside .sheet-head-title`)
        assert.equal(textContent(dialogTitle[0]), 'Performance Monitor')

        const dialogDescription = findElements(tree, (el) => el.type === 'Dialog.Description')
        assert.equal(dialogDescription.length, 1)
        const descriptionText = textContent(dialogDescription[0])
        assert.equal(
            descriptionText,
            'Shows live system stats in a floating overlay over your apps without blocking clicks.',
        )
        assert.equal(/(afterburner|\bosd\b|\bhud\b)/i.test(descriptionText), false)

        const metricsList = findElements(
            tree,
            (el) => el.type === 'ul' && el.props?.className?.includes('overlay-metrics'),
        )
        assert.equal(metricsList.length, 1)
        const checkboxes = findElements(metricsList[0], (el) => el.type === 'input' && el.props?.type === 'checkbox')
        const expectedCount = platformName === 'darwin' ? overlayMetrics.length - 3 : overlayMetrics.length
        assert.equal(checkboxes.length, expectedCount, `${platformName} should render every supported overlay metric`)
        if (platformName === 'darwin') {
            const listText = textContent(metricsList[0])
            assert.equal(listText.includes('Frame time'), false, 'macOS should hide Frame time')
            assert.equal(listText.includes('1% low FPS'), false, 'macOS should hide 1% low FPS')
            assert.equal(listText.includes('0.1% low FPS'), false, 'macOS should hide 0.1% low FPS')
        }

        const graphsLabel = findElements(tree, (el) => el.type === 'label' && textContent(el).includes('Show graphs'))
        assert.equal(graphsLabel.length, 1, `${platformName} should render Show graphs toggle`)
        const graphsCheckbox = findElements(
            graphsLabel[0],
            (el) => el.type === 'input' && el.props?.type === 'checkbox',
        )
        assert.equal(graphsCheckbox.length, 1)
        graphsCheckbox[0].props.onChange({ target: { checked: true } })
        assert.equal(savedPreferences.overlay.graphs, true)
        assert.equal(
            findElements(tree, (el) => el.type === 'option' && textContent(el) === 'All applications').length,
            1,
        )
        assert.equal(
            findElements(tree, (el) => el.props?.['aria-label'] === 'FPS permission').length,
            platformName === 'darwin' ? 1 : 0,
        )
        assert.equal(
            checkboxes.some((el) => el.props.disabled),
            false,
            `${platformName} should not render any disabled metric checkbox`,
        )
        assert.equal(
            findElements(tree, (el) => el.props?.id === 'overlay-fps-note').length,
            0,
            `${platformName} should omit #overlay-fps-note`,
        )
        assert.equal(
            findElements(tree, (el) => el.type === 'Combobox' && el.props?.label === 'Text color').length,
            0,
            `${platformName} should omit the superseded Text color selector`,
        )

        const moveFpsDown = findElements(
            tree,
            (el) => el.type === 'button' && el.props?.['aria-label'] === 'Move FPS down',
        )
        assert.equal(moveFpsDown.length, 1, `${platformName} should allow reordering FPS`)
        moveFpsDown[0].props.onClick()
        assert.deepEqual(Array.from(savedPreferences.overlay.metrics), ['cpu', 'fps', 'gpu', 'memory', 'temperature'])

        checkboxes[0].props.onChange({ target: { checked: false } })
        assert.deepEqual(Array.from(savedPreferences.overlay.metrics), ['cpu', 'gpu', 'memory', 'temperature'])

        currentMetrics = ['cpu']
        const uncheckedTree = renderTree(PerformanceMonitor({ open: true, onOpenChange() {} }))
        const uncheckedBoxes = findElements(uncheckedTree, (el) => el.type === 'input' && el.props?.type === 'checkbox')
        const fpsCheckbox = uncheckedBoxes.find((el) => el.props.checked === false)
        assert.ok(fpsCheckbox)
        fpsCheckbox.props.onChange({ target: { checked: true } })
        assert.deepEqual(Array.from(savedPreferences.overlay.metrics), ['cpu', 'fps'])
    }
})

test('PerformanceMonitor shows metric scope toggle and per-metric hints when an application is selected', () => {
    for (const platformName of ['darwin', 'win32', 'linux']) {
        let savedPreferences
        const renderWithScope = (metricScope) => {
            const PerformanceMonitor = compileComponent('../src/components/desktop/PerformanceMonitor.tsx', {
                'radix-ui': { Dialog: makeNamedModule('Dialog') },
                react: { useState: (initial) => [initial, () => {}], useEffect() {} },
                'react-icons/lu': makeNamedModule('Lu'),
                sonner: { toast: { error() {} } },
                '@/components/monitor/MetricIcon': ({ group }) => jsx('MetricIcon', { group }),
                '@/components/ui/button': { Button: (props) => jsx('button', props) },
                '@/components/ui/combobox': { Combobox: ({ label }) => jsx('Combobox', { label }) },
                '@/lib/native/desktop': {
                    desktopPlatform: () => ({
                        platform: platformName,
                        launchOverlay: async () => ({ running: true, supported: true }),
                        stopOverlay: async () => ({ running: false, supported: true }),
                        listOverlayApplications: async () => ({}),
                        overlayScreenAccess: async () => false,
                    }),
                    overlayColors: ['green', 'white'],
                    overlayLayouts: ['vertical', 'horizontal'],
                    overlayMetrics,
                    overlayOpacities: [30, 80, 100],
                    overlayPositions: ['top-left', 'top-right'],
                    overlayScopes: ['system', 'app'],
                    overlaySizes: ['Compact', 'Standard', 'Large'],
                    publishOverlayStatus() {},
                    saveDesktopPreferences(_, next) {
                        savedPreferences = next
                    },
                    setLocalCollectionPaused() {},
                    useDesktopPreferences: () => ({
                        overlay: {
                            application: '/Applications/Game.app',
                            metrics: ['fps', 'cpu', 'gpu', 'memory', 'memoryUsed', 'network', 'temperature', 'power'],
                            position: 'top-left',
                            size: 'Standard',
                            color: 'green',
                            layout: 'vertical',
                            opacity: 80,
                            graphs: false,
                            metricScope,
                        },
                    }),
                    useLocalCollectionPaused: () => false,
                    useOverlayStatus: () => ({
                        running: false,
                        supported: true,
                        collecting: true,
                        applicationTargeting: true,
                    }),
                },
                '@/lib/use-session': { useSession: () => ({ data: { user: { id: 'user-1' } } }) },
            })
            return renderTree(PerformanceMonitor({ open: true, onOpenChange() {} }))
        }

        const systemTree = renderWithScope('system')
        const scopeGroup = findElements(
            systemTree,
            (el) => el.props?.role === 'group' && el.props?.['aria-label'] === 'Metric scope',
        )
        assert.equal(scopeGroup.length, 1, `${platformName} should show Metric scope toggle`)
        const scopeButtons = findElements(scopeGroup[0], (el) => el.type === 'button')
        assert.deepEqual(
            scopeButtons.map((btn) => textContent(btn)),
            ['System', 'Selected app'],
        )
        assert.equal(scopeButtons[0].props['aria-pressed'], true)
        assert.equal(scopeButtons[1].props['aria-pressed'], false)
        assert.equal(textContent(scopeGroup[0]).includes('Whole machine'), true)

        scopeButtons[1].props.onClick()
        assert.equal(savedPreferences.overlay.metricScope, 'app')

        const appTree = renderWithScope('app')
        const metricsList = findElements(
            appTree,
            (el) => el.type === 'ul' && el.props?.className?.includes('overlay-metrics'),
        )[0]
        const itemTexts = findElements(metricsList, (el) => el.type === 'li').map(textContent)
        assert.ok(itemTexts.some((t) => t.includes('FPS') && t.includes('App')))
        assert.ok(itemTexts.some((t) => t.includes('CPU usage') && t.includes('App')))
        assert.ok(itemTexts.some((t) => t.includes('RAM usage') && t.includes('App')))
        assert.ok(itemTexts.some((t) => t.includes('RAM used') && t.includes('App')))
        assert.ok(
            itemTexts.some(
                (t) => t.includes('GPU usage') && t.includes(platformName === 'darwin' ? 'System (macOS)' : 'System'),
            ),
        )
        assert.ok(itemTexts.some((t) => t.includes('Temperature') && t.includes('System')))
        assert.ok(itemTexts.some((t) => t.includes('Power') && t.includes('System')))
        assert.ok(itemTexts.some((t) => t.includes('Network') && t.includes('System')))
    }
})

test('Navbar shares responsive actions between web and desktop while keeping platform-specific controls', () => {
    function renderNavbar({
        desktopRuntime,
        overlayRunning,
        pathname = '/',
        session = { user: { id: 'u1' } },
        isPending = false,
        logoOnly = false,
    }) {
        let states = [false, false]
        let stateIndex = 0
        let effectCallback
        const setMonitorCalls = []
        const Navbar = compileComponent('../src/components/layout/Navbar.tsx', {
            'next/link': ({ href, children, ...props }) => jsx('a', { href, ...props, children }),
            'next/image': (props) => jsx('img', props),
            'next/navigation': { usePathname: () => pathname },
            react: {
                useState(initial) {
                    const idx = stateIndex++
                    if (states[idx] === undefined) states[idx] = initial
                    return [
                        states[idx],
                        (next) => {
                            states[idx] = typeof next === 'function' ? next(states[idx]) : next
                            if (idx === 1) setMonitorCalls.push(states[idx])
                        },
                    ]
                },
                useEffect(fn) {
                    effectCallback = fn
                },
            },
            'radix-ui': { DropdownMenu: makeNamedModule('DropdownMenu') },
            'react-icons/lu': makeNamedModule('Lu'),
            '@/lib/use-session': { useSession: () => ({ data: session, isPending }) },
            '@/lib/auth-redirect': {
                workspaceHref: (userId) => (desktopRuntime || !userId ? '/' : `/user/${encodeURIComponent(userId)}`),
            },
            '@/lib/native/desktop': {
                desktopPlatform: () => (desktopRuntime ? { platform: 'win32' } : undefined),
                useOverlayStatus: () => (desktopRuntime ? { running: overlayRunning, supported: true } : undefined),
            },
            '@/lib/native/platform': { isDesktop: desktopRuntime },
            '@/components/desktop/DesktopUpdateButton': () => jsx('DesktopUpdateButton', {}),
            '@/components/desktop/PerformanceMonitor': (props) => jsx('PerformanceMonitor', props),
            '@/components/layout/NotificationInbox': (props) => jsx('NotificationInbox', props),
        })

        renderTree(Navbar({ logoOnly }))
        effectCallback?.()
        stateIndex = 0
        const tree = renderTree(Navbar({ logoOnly }))
        return { tree, setMonitorCalls, getMonitorOpen: () => states[1] }
    }

    const desktopView = renderNavbar({ desktopRuntime: true, overlayRunning: true })
    const navs = findElements(
        desktopView.tree,
        (el) => el.type === 'nav' && el.props?.['aria-label'] === 'Main navigation',
    )
    assert.equal(navs.length, 1)
    const [desktopActions] = findElements(
        navs[0],
        (el) => el.type === 'div' && el.props.className === 'desktop-nav-actions',
    )
    const actions = findElements(desktopActions, (el) => el.props?.className?.split(' ').includes('nav-account'))
    assert.deepEqual(
        actions.map((el) => el.props['aria-label']),
        ['Performance Monitor (running)', 'Settings', 'Profile'],
    )
    for (const action of actions) {
        assert.equal(
            findElements(action, (el) => el.type === 'span' && el.props.className === 'desktop-nav-label').length,
            1,
        )
    }
    assert.equal(findElements(actions[0], (el) => el.props?.className?.includes('status-dot online')).length, 1)
    actions[0].props.onClick()
    assert.equal(desktopView.getMonitorOpen(), true)
    assert.equal(findElements(navs[0], (el) => el.props?.['aria-label'] === 'Menu').length, 0)
    assert.equal(findElements(navs[0], (el) => el.type === 'a' && el.props?.href === '/downloads').length, 0)
    const [desktopInbox] = findElements(navs[0], (el) => el.type === 'NotificationInbox')
    assert.equal(desktopInbox.props.user, 'u1')
    assert.equal(navs[0].props.children.at(-1), desktopInbox)

    const rootMonitors = findElements(desktopView.tree, (el) => el.type === 'PerformanceMonitor')
    assert.equal(rootMonitors.length, 1)
    assert.equal(findElements(navs[0], (el) => el.type === 'PerformanceMonitor').length, 0)

    const webView = renderNavbar({ desktopRuntime: false, overlayRunning: false })
    const [webActions] = findElements(
        webView.tree,
        (el) => el.type === 'div' && el.props.className === 'desktop-nav-actions',
    )
    const webLinks = findElements(webActions, (el) => el.type === 'a')
    assert.deepEqual(
        webLinks.map((el) => el.props.href),
        ['/downloads', '/desktop', '/profile'],
    )
    assert.deepEqual(
        webLinks.map((el) => el.props['aria-label']),
        ['Download', 'Settings', 'Profile'],
    )
    for (const link of webLinks) {
        assert.equal(
            findElements(link, (el) => el.type === 'span' && el.props.className === 'desktop-nav-label').length,
            1,
        )
    }
    assert.equal(findElements(webView.tree, (el) => el.type === 'DesktopUpdateButton').length, 0)
    assert.equal(findElements(webView.tree, (el) => el.type === 'PerformanceMonitor').length, 0)
    assert.equal(findElements(webView.tree, (el) => el.type === 'NotificationInbox').length, 1)
    const signedOutWeb = renderNavbar({ desktopRuntime: false, overlayRunning: false, session: null })
    assert.equal(findElements(signedOutWeb.tree, (el) => el.type === 'NotificationInbox').length, 0)
    const signedOutDesktop = renderNavbar({ desktopRuntime: true, overlayRunning: false, session: null })
    assert.equal(findElements(signedOutDesktop.tree, (el) => el.type === 'NotificationInbox').length, 0)
    assert.equal(findElements(signedOutDesktop.tree, (el) => el.props?.['aria-label'] === 'Log in').length, 1)
    const pendingDesktop = renderNavbar({ desktopRuntime: true, overlayRunning: false, isPending: true })
    assert.equal(findElements(pendingDesktop.tree, (el) => el.type === 'NotificationInbox').length, 0)

    const authHeaderView = renderNavbar({ desktopRuntime: true, overlayRunning: false, logoOnly: true })
    assert.equal(findElements(authHeaderView.tree, (el) => el.props?.['aria-label'] === 'Back to workspace').length, 0)
})

test('AuthLayout renders desktop Back to workspace button below Navbar inside account-stage and omits it on web', () => {
    function renderAuthLayout(desktopRuntime) {
        const AuthLayout = compileComponent('../src/app/(auth)/layout.tsx', {
            'next/link': ({ href, children, ...props }) => jsx('a', { href, ...props, children }),
            'react-icons/lu': makeNamedModule('Lu'),
            '@/components/layout/Navbar': (props) => jsx('Navbar', props),
            '@/components/ui/button': { Button: (props) => jsx('button', props) },
            '@/lib/native/platform': { isDesktop: desktopRuntime },
        })
        return renderTree(AuthLayout({ children: jsx('div', { className: 'child-form' }) }))
    }

    const desktopTree = renderAuthLayout(true)
    const navbar = findElements(desktopTree, (el) => el.type === 'Navbar')
    assert.equal(navbar.length, 1)
    assert.equal(navbar[0].props.logoOnly, true)
    const main = findElements(desktopTree, (el) => el.type === 'main' && el.props?.className === 'account-stage')[0]
    assert.ok(main)
    const navRow = findElements(main, (el) => el.props?.className === 'account-stage-nav')
    assert.equal(navRow.length, 1)
    const backLink = findElements(
        navRow[0],
        (el) => el.type === 'a' && el.props?.href === '/' && el.props?.['aria-label'] === 'Back to workspace',
    )
    assert.equal(backLink.length, 1)

    const webTree = renderAuthLayout(false)
    assert.equal(findElements(webTree, (el) => el.props?.className === 'account-stage-nav').length, 0)
    assert.equal(findElements(webTree, (el) => el.props?.['aria-label'] === 'Back to workspace').length, 0)
})

test('Sidebar omits PerformanceMonitor, overlay-launcher, and side-actions when not editable or local', () => {
    const sidebarWidthModule = compileModule('../src/components/monitor/sidebar-width.ts')
    const Sidebar = compileComponent('../src/components/monitor/Sidebar.tsx', {
        '@dnd-kit/core': {
            DndContext: ({ children }) => jsx('DndContext', { children }),
            PointerSensor: function PointerSensor() {},
            useSensor: () => ({}),
            useSensors: () => [],
            useDraggable: () => ({ attributes: {}, listeners: {}, setNodeRef() {}, isDragging: false }),
            useDndContext: () => ({ active: null }),
            useDroppable: () => ({ setNodeRef() {}, isOver: false }),
            pointerWithin: () => [],
        },
        react: {
            useRef: (current) => ({ current }),
            useState: (initial) => [initial, () => {}],
        },
        '@/lib/native/desktop': { localNodeId: 'this-machine' },
        'radix-ui': { Collapsible: makeNamedModule('Collapsible'), Dialog: makeNamedModule('Dialog') },
        'react-icons/lu': makeNamedModule('Lu'),
        './data': { online: () => true },
        '@fullstack-starter/shared': {
            MONITOR_REFRESH_DEFAULT_MS: 2000,
            MONITOR_REFRESH_LOCAL_DEFAULT_MS: 1000,
            supportsTaskManager: () => false,
        },
        './NodeContextMenu': {
            __esModule: true,
            default: (props) => jsx('NodeContextMenu', props),
            FolderContextMenu: (props) => jsx('FolderContextMenu', props),
        },
        './WorkloadTree': () => jsx('WorkloadTree', {}),
        './sidebar-width': sidebarWidthModule,
    })

    const widthChanges = []
    let resets = 0
    const tree = renderTree(
        Sidebar({
            tree: { nodes: [], folders: [] },
            selected: '',
            local: undefined,
            localNodeIds: new Set(),
            canEdit: false,
            onSelect() {},
            onWorkloadSelect() {},
            onEdit() {},
            onMove() {},
            onFolderMove() {},
            mobile: false,
            close() {},
            sidebarWidth: 260,
            onSidebarWidthChange: (width, persist) => widthChanges.push({ width, persist }),
            onSidebarWidthReset: () => {
                resets += 1
            },
        }),
    )

    assert.equal(findElements(tree, (el) => el.props?.className === 'side-actions').length, 0)
    assert.equal(findElements(tree, (el) => el.props?.className?.includes('overlay-launcher')).length, 0)
    assert.equal(findElements(tree, (el) => textContent(el).includes('Performance Monitor')).length, 0)

    assert.equal(sidebarWidthModule.clampSidebarWidth(120, 1280), 200)
    assert.equal(sidebarWidthModule.clampSidebarWidth(600, 1280), 480)
    assert.equal(sidebarWidthModule.clampSidebarWidth(400, 620), 300)

    const separators = findElements(
        tree,
        (el) => el.props?.role === 'separator' && el.props?.['aria-label'] === 'Resize sidebar',
    )
    assert.equal(separators.length, 1, 'only the desktop rail should render the resize separator')
    assert.equal(separators[0].props['aria-valuenow'], 260)

    let prevented = 0
    separators[0].props.onKeyDown({ key: 'ArrowRight', preventDefault: () => (prevented += 1) })
    separators[0].props.onKeyDown({ key: 'ArrowLeft', preventDefault: () => (prevented += 1) })
    separators[0].props.onDoubleClick()
    assert.equal(prevented, 2)
    assert.deepEqual(widthChanges, [
        { width: 276, persist: true },
        { width: 244, persist: true },
    ])
    assert.equal(resets, 1)
})

test('FolderContextMenu renders Manage folder and destructive Delete folder actions', () => {
    const { FolderContextMenu } = compileModule('../src/components/monitor/NodeContextMenu.tsx', {
        'radix-ui': { ContextMenu: makeNamedModule('ContextMenu') },
        'react-icons/lu': makeNamedModule('Lu'),
        '@fullstack-starter/shared': {
            formatRefreshInterval: (ms) => `${Number((ms / 1000).toFixed(2))}s`,
            MONITOR_REFRESH_DEFAULT_MS: 2000,
        },
        './data': { refreshPresetsMs: [10, 1000, 60_000] },
    })

    let managed = 0
    let deleted = 0
    const tree = renderTree(
        FolderContextMenu({
            name: 'halo',
            children: jsx('div', { className: 'group-title' }),
            onManage: () => {
                managed += 1
            },
            onDelete: () => {
                deleted += 1
            },
        }),
    )

    const labels = findElements(tree, (el) => el.type === 'ContextMenu.Label')
    assert.equal(labels.length, 1)
    assert.equal(textContent(labels[0]), 'halo')

    const items = findElements(tree, (el) => el.type === 'ContextMenu.Item')
    assert.equal(items.length, 2)
    assert.equal(textContent(items[0]).trim(), 'Manage folder')
    assert.equal(textContent(items[1]).trim(), 'Delete folder')
    assert.equal(items[1].props.className, 'destructive')
    assert.equal(findElements(tree, (el) => el.type === 'ContextMenu.Separator').length, 1)

    items[0].props.onSelect()
    items[1].props.onSelect()
    assert.equal(managed, 1)
    assert.equal(deleted, 1)
})

test('Sidebar wraps editable folders in FolderContextMenu and omits it on Ungrouped or read-only trees', () => {
    const sidebarWidthModule = compileModule('../src/components/monitor/sidebar-width.ts')
    const Sidebar = compileComponent('../src/components/monitor/Sidebar.tsx', {
        '@dnd-kit/core': {
            DndContext: ({ children }) => jsx('DndContext', { children }),
            PointerSensor: function PointerSensor() {},
            useSensor: () => ({}),
            useSensors: () => [],
            useDraggable: () => ({ attributes: {}, listeners: {}, setNodeRef() {}, isDragging: false }),
            useDndContext: () => ({ active: null }),
            useDroppable: () => ({ setNodeRef() {}, isOver: false }),
            pointerWithin: () => [],
        },
        react: {
            useRef: (current) => ({ current }),
            useState: (initial) => [initial, () => {}],
        },
        '@/lib/native/desktop': { localNodeId: 'this-machine' },
        'radix-ui': { Collapsible: makeNamedModule('Collapsible'), Dialog: makeNamedModule('Dialog') },
        'react-icons/lu': makeNamedModule('Lu'),
        './data': { online: () => true },
        '@fullstack-starter/shared': {
            MONITOR_REFRESH_DEFAULT_MS: 2000,
            MONITOR_REFRESH_LOCAL_DEFAULT_MS: 1000,
            supportsTaskManager: () => false,
        },
        './NodeContextMenu': {
            __esModule: true,
            default: (props) => jsx('NodeContextMenu', props),
            FolderContextMenu: (props) => jsx('FolderContextMenu', props),
        },
        './WorkloadTree': () => jsx('WorkloadTree', {}),
        './sidebar-width': sidebarWidthModule,
    })

    const halo = { id: 'folder-1', name: 'halo', position: 0 }
    const ungroupedNode = {
        id: 'node-1',
        name: 'MacBook',
        folderId: null,
        position: 0,
        lastSeen: null,
        platform: 'darwin',
        workloads: [],
    }
    const edits = []
    const deletes = []
    const editableTree = renderTree(
        Sidebar({
            tree: { nodes: [ungroupedNode], folders: [halo] },
            selected: '',
            local: undefined,
            localNodeIds: new Set(),
            canEdit: true,
            onSelect() {},
            onWorkloadSelect() {},
            onEdit: (editor) => edits.push(editor),
            onMove() {},
            onFolderMove() {},
            onFolderDelete: (folder) => deletes.push(folder),
            mobile: false,
            close() {},
        }),
    )

    // Sidebar renders desktop + mobile rails, each with one FolderContextMenu for 'halo' and none for 'Ungrouped'.
    const folderMenus = findElements(editableTree, (el) => el.type === 'FolderContextMenu')
    assert.equal(folderMenus.length, 2)
    assert.equal(folderMenus[0].props.name, 'halo')
    folderMenus[0].props.onManage()
    folderMenus[0].props.onDelete()
    assert.deepEqual(structuredClone(edits), [{ kind: 'folder', folder: halo }])
    assert.deepEqual(deletes, [halo])

    const readOnlyTree = renderTree(
        Sidebar({
            tree: { nodes: [ungroupedNode], folders: [halo] },
            selected: '',
            local: undefined,
            localNodeIds: new Set(),
            canEdit: false,
            onSelect() {},
            onWorkloadSelect() {},
            onEdit() {},
            onMove() {},
            onFolderMove() {},
            onFolderDelete() {},
            mobile: false,
            close() {},
        }),
    )
    assert.equal(findElements(readOnlyTree, (el) => el.type === 'FolderContextMenu').length, 0)
})

test('EditorDialog deletes existing folders and omits delete for new folders or nodes', async () => {
    const monitorCalls = []
    const doneCalls = []
    let closeCalls = 0
    const states = []
    let stateIndex = 0
    const EditorDialog = compileComponent('../src/components/monitor/EditorDialog.tsx', {
        'next/link': ({ href, children, ...props }) => jsx('a', { href, ...props, children }),
        'radix-ui': { Dialog: makeNamedModule('Dialog') },
        '@/components/ui/combobox': { Combobox: (props) => jsx('Combobox', props) },
        './NodeUpdate': () => jsx('NodeUpdate', {}),
        react: {
            useRef: (current) => ({ current }),
            useState(initial) {
                const idx = stateIndex++
                if (states[idx] === undefined) states[idx] = typeof initial === 'function' ? initial() : initial
                return [
                    states[idx],
                    (next) => {
                        states[idx] = typeof next === 'function' ? next(states[idx]) : next
                    },
                ]
            },
        },
        'react-icons/lu': makeNamedModule('Lu'),
        '@fullstack-starter/shared': {
            formatRefreshInterval: (ms) => `${Number((ms / 1000).toFixed(2))}s`,
            MONITOR_REFRESH_DEFAULT_MS: 2000,
            MONITOR_REFRESH_LOCAL_DEFAULT_MS: 1000,
        },
        './data': {
            monitor: async (path, method, body) => {
                monitorCalls.push({ path, method, body })
                return {}
            },
            parseRefreshSecondsInput: () => null,
            sanitizeRefreshSecondsInput: (raw) => raw,
            normalizeRefreshSecondsOnBlur: (raw) => raw,
            refreshPresetsMs: [10, 100, 250, 500, 1000, 2000, 5000],
        },
    })

    const halo = { id: 'folder-1', name: 'halo', position: 0 }
    const sampleTree = {
        folders: [halo],
        nodes: [
            { id: 'node-1', name: 'n1', folderId: 'folder-1', position: 0 },
            { id: 'node-2', name: 'n2', folderId: null, position: 0 },
        ],
    }

    stateIndex = 0
    states.length = 0
    const createTree = renderTree(
        EditorDialog({
            editor: { kind: 'folder' },
            tree: sampleTree,
            open: true,
            close() {},
            done: async () => {},
        }),
    )
    assert.equal(
        findElements(createTree, (el) => el.type === 'button' && textContent(el).includes('Delete folder')).length,
        0,
    )

    stateIndex = 0
    states.length = 0
    const nodeTree = renderTree(
        EditorDialog({
            editor: { kind: 'node', node: sampleTree.nodes[0] },
            tree: sampleTree,
            open: true,
            close() {},
            done: async () => {},
        }),
    )
    assert.equal(
        findElements(nodeTree, (el) => el.type === 'button' && textContent(el).includes('Delete folder')).length,
        0,
    )

    stateIndex = 0
    states.length = 0
    const editTree = renderTree(
        EditorDialog({
            editor: { kind: 'folder', folder: halo },
            tree: sampleTree,
            open: true,
            close: () => {
                closeCalls += 1
            },
            done: async (result) => {
                doneCalls.push(result)
            },
        }),
    )
    const deleteButtons = findElements(
        editTree,
        (el) => el.type === 'button' && textContent(el).includes('Delete folder'),
    )
    assert.equal(deleteButtons.length, 1)
    assert.equal(deleteButtons[0].props.type, 'button')
    assert.equal(
        findElements(editTree, (el) => el.type === 'form' && findElements(el, (c) => c === deleteButtons[0]).length > 0)
            .length,
        0,
    )
    assert.equal(textContent(editTree).includes('Nodes in this folder'), false)

    deleteButtons[0].props.onClick()
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.deepEqual(monitorCalls, [{ path: '/folders/folder-1', method: 'DELETE', body: undefined }])
    assert.deepEqual(structuredClone(doneCalls), [{ deletedFolder: { id: 'folder-1', movedNodes: 1 } }])
    assert.equal(closeCalls, 1)
})

test('NumberStepper supports manual numeric entry, +1/-1 buttons, keyboard stepping, and min/max bounds', () => {
    let currentValue = 90
    let states = []
    let stateIndex = 0
    const changes = []
    const { NumberStepper, clampStepValue } = compileModule('../src/components/ui/number-stepper.tsx', {
        react: {
            useId: () => 'stepper-id',
            useRef: (current) => ({ current }),
            useState(initial) {
                const idx = stateIndex++
                if (states[idx] === undefined) states[idx] = typeof initial === 'function' ? initial() : initial
                return [
                    states[idx],
                    (next) => {
                        states[idx] = typeof next === 'function' ? next(states[idx]) : next
                    },
                ]
            },
        },
        'react-icons/lu': makeNamedModule('Lu'),
    })

    assert.equal(clampStepValue(49.4, 50, 100), 50)
    assert.equal(clampStepValue(101, 50, 100), 100)

    const renderStepper = (overrides = {}) => {
        stateIndex = 0
        return renderTree(
            NumberStepper({
                label: 'Overload threshold',
                value: currentValue,
                min: 50,
                max: 100,
                step: 1,
                suffix: '%',
                onChange: (next) => {
                    currentValue = next
                    changes.push(next)
                },
                ...overrides,
            }),
        )
    }

    let tree = renderStepper()
    const input = () => findElements(tree, (el) => el.type === 'input' && el.props?.role === 'spinbutton')[0]
    const incBtn = () =>
        findElements(
            tree,
            (el) => el.type === 'button' && el.props?.['aria-label'] === 'Increase Overload threshold',
        )[0]
    const decBtn = () =>
        findElements(
            tree,
            (el) => el.type === 'button' && el.props?.['aria-label'] === 'Decrease Overload threshold',
        )[0]

    assert.equal(input().props.value, '90')
    assert.equal(input().props['aria-valuemin'], 50)
    assert.equal(input().props['aria-valuemax'], 100)
    assert.equal(input().props['aria-valuenow'], 90)
    assert.equal(input().props['aria-valuetext'], '90%')
    assert.equal(textContent(findElements(tree, (el) => el.props?.className === 'number-stepper-suffix')[0]), '%')

    incBtn().props.onClick()
    assert.equal(currentValue, 91)
    tree = renderStepper()
    decBtn().props.onClick()
    assert.equal(currentValue, 90)

    let prevented = 0
    tree = renderStepper()
    input().props.onKeyDown({ key: 'ArrowUp', preventDefault: () => (prevented += 1) })
    assert.equal(currentValue, 91)
    tree = renderStepper()
    input().props.onKeyDown({ key: 'ArrowDown', preventDefault: () => (prevented += 1) })
    assert.equal(currentValue, 90)
    tree = renderStepper()
    input().props.onKeyDown({ key: 'Home', preventDefault: () => (prevented += 1) })
    assert.equal(currentValue, 50)
    tree = renderStepper()
    input().props.onKeyDown({ key: 'End', preventDefault: () => (prevented += 1) })
    assert.equal(currentValue, 100)
    assert.equal(prevented, 4)
    assert.equal(incBtn().props.disabled, false)
    tree = renderStepper()
    assert.equal(incBtn().props.disabled, true)

    // Typing an in-range value updates immediately; partial/out-of-range waits until blur.
    input().props.onChange({ target: { value: '75' } })
    assert.equal(currentValue, 75)
    tree = renderStepper()
    input().props.onChange({ target: { value: '4' } })
    assert.equal(currentValue, 75)
    tree = renderStepper()
    assert.equal(input().props.value, '4')
    input().props.onChange({ target: { value: '42' } })
    assert.equal(currentValue, 75)
    tree = renderStepper()
    assert.equal(input().props.value, '42')
    input().props.onBlur()
    assert.equal(currentValue, 50)
    tree = renderStepper()
    assert.equal(input().props.value, '50')
    assert.equal(decBtn().props.disabled, true)

    // Typing above max clamps to max on blur; empty draft reverts cleanly to current value.
    input().props.onChange({ target: { value: '150' } })
    tree = renderStepper()
    input().props.onBlur()
    assert.equal(currentValue, 100)
    tree = renderStepper()
    input().props.onChange({ target: { value: '' } })
    tree = renderStepper()
    assert.equal(input().props.value, '')
    input().props.onBlur()
    assert.equal(currentValue, 100)
    tree = renderStepper()
    assert.equal(input().props.value, '100')

    tree = renderStepper({ disabled: true })
    assert.equal(input().props.disabled, true)
    assert.equal(incBtn().props.disabled, true)
    assert.equal(decBtn().props.disabled, true)
    assert.deepEqual(changes, [91, 90, 91, 90, 50, 100, 75, 50, 100])
})

test('monitor overview and groupNames place network directly below memory and scroll helper targets 10% inset', () => {
    const { overview, groupNames, sensorGroupScrollDistance } = compileModule('../src/components/monitor/data.ts', {
        '@/lib/api/errors': {},
        '@/lib/api/fetch': { apiFetch() {} },
        '@/lib/api/url': { apiUrl: (path) => path },
        '@/lib/native/platform': { isDesktop: false },
        '@fullstack-starter/shared': {
            MONITOR_REFRESH_MIN_MS: 10,
            MONITOR_REFRESH_MAX_MS: 60_000,
            MONITOR_REFRESH_DEFAULT_MS: 2_000,
            nodeOnlineTimeoutMs: (ms) => Math.max(16_000, (ms ?? 2_000) * 3 + 6_000),
        },
    })
    assert.deepEqual(Array.from(overview), ['cpu', 'gpu', 'memory', 'network', 'power', 'temperature', 'storage'])
    assert.deepEqual(Object.keys(groupNames), [
        'cpu',
        'gpu',
        'memory',
        'network',
        'power',
        'temperature',
        'storage',
        'system',
    ])
    assert.equal(sensorGroupScrollDistance(56, 800, 656), 520)
    assert.equal(sensorGroupScrollDistance(56, 800, 136), 0)
    assert.equal(sensorGroupScrollDistance(56, 800, 90), 0)
    assert.equal(sensorGroupScrollDistance(56, 0, 400), 0)
    assert.equal(sensorGroupScrollDistance(Number.NaN, 800, 400), 0)
})

test('parseRefreshSecondsInput, online timeout scaling, NodeContextMenu, Sidebar, and EditorDialog support 0.01s–60s refresh intervals', async () => {
    const sharedMock = {
        MONITOR_REFRESH_MIN_MS: 10,
        MONITOR_REFRESH_MAX_MS: 60_000,
        MONITOR_REFRESH_DEFAULT_MS: 2_000,
        MONITOR_REFRESH_LOCAL_DEFAULT_MS: 1_000,
        formatRefreshInterval: (ms) => `${Number((ms / 1000).toFixed(2))}s`,
        nodeOnlineTimeoutMs: (ms) => Math.max(16_000, (ms ?? 2_000) * 3 + 6_000),
        supportsTaskManager: () => false,
    }
    const dataModule = compileModule('../src/components/monitor/data.ts', {
        '@/lib/api/errors': {},
        '@/lib/api/fetch': { apiFetch() {} },
        '@/lib/api/url': { apiUrl: (path) => path },
        '@/lib/native/platform': { isDesktop: false },
        '@fullstack-starter/shared': sharedMock,
    })

    assert.equal(dataModule.parseRefreshSecondsInput('0.01'), 10)
    assert.equal(dataModule.parseRefreshSecondsInput('0,25s'), 250)
    assert.equal(dataModule.parseRefreshSecondsInput('60'), 60_000)
    assert.equal(dataModule.parseRefreshSecondsInput('0.005'), null)
    assert.equal(dataModule.parseRefreshSecondsInput('60.1'), null)
    assert.equal(dataModule.parseRefreshSecondsInput('abc'), null)

    assert.equal(dataModule.sanitizeRefreshSecondsInput('.', ''), '0.')
    assert.equal(dataModule.sanitizeRefreshSecondsInput('0,25', '0'), '0.25')
    assert.equal(dataModule.sanitizeRefreshSecondsInput('05', '0'), '5')
    assert.equal(dataModule.sanitizeRefreshSecondsInput('00', '0'), '0')
    assert.equal(dataModule.sanitizeRefreshSecondsInput('0.00', '0.0'), '0.0')
    assert.equal(dataModule.sanitizeRefreshSecondsInput('0.015', '0.01'), '0.01')
    assert.equal(dataModule.sanitizeRefreshSecondsInput('1a', '1'), '1')
    assert.equal(dataModule.sanitizeRefreshSecondsInput('-1', ''), '')
    assert.equal(dataModule.sanitizeRefreshSecondsInput('60.', '60'), '60')
    assert.equal(dataModule.sanitizeRefreshSecondsInput('65', '6'), '60')
    assert.equal(dataModule.sanitizeRefreshSecondsInput('120', ''), '60')
    assert.equal(dataModule.sanitizeRefreshSecondsInput('0.001', ''), '0.01')
    assert.equal(dataModule.normalizeRefreshSecondsOnBlur('0'), '0.01')
    assert.equal(dataModule.normalizeRefreshSecondsOnBlur('0.'), '0.01')
    assert.equal(dataModule.normalizeRefreshSecondsOnBlur('0.0'), '0.01')
    assert.equal(dataModule.normalizeRefreshSecondsOnBlur('5.'), '5')
    assert.equal(dataModule.normalizeRefreshSecondsOnBlur(''), '')

    const fiftySecondsAgo = new Date(Date.now() - 50_000).toISOString()
    assert.equal(dataModule.online(fiftySecondsAgo), false)
    assert.equal(dataModule.online(fiftySecondsAgo, 60_000), true)

    const refreshChanges = []
    let customTriggered = 0
    const { default: NodeContextMenu } = compileModule('../src/components/monitor/NodeContextMenu.tsx', {
        'radix-ui': { ContextMenu: makeNamedModule('ContextMenu') },
        'react-icons/lu': makeNamedModule('Lu'),
        '@fullstack-starter/shared': sharedMock,
        './data': dataModule,
    })

    const menuTree = renderTree(
        NodeContextMenu({
            name: 'prod-eu',
            children: jsx('div', {}),
            onOpen() {},
            onManage() {},
            refreshIntervalMs: 10,
            defaultRefreshMs: 2_000,
            onRefreshChange: (ms) => refreshChanges.push(ms),
            onCustomRefresh: () => {
                customTriggered += 1
            },
        }),
    )

    assert.equal(textContent(findElements(menuTree, (el) => el.props?.className === 'node-context-value')[0]), '0.01s')
    const submenuItems = findElements(menuTree, (el) => el.type === 'ContextMenu.SubContent')[0]
    const presetItems = findElements(submenuItems, (el) => el.type === 'ContextMenu.Item')
    assert.equal(textContent(presetItems[0]).includes('Auto (2s)'), true)
    assert.equal(textContent(presetItems[1]).trim(), '0.01s')
    assert.equal(textContent(presetItems.at(-2)).trim(), '5s')
    assert.equal(textContent(presetItems.at(-1)).includes('Custom'), true)
    assert.equal(
        presetItems.some((item) => /^(10|30|60)s$/.test(textContent(item).trim())),
        false,
    )

    presetItems[0].props.onSelect()
    presetItems[1].props.onSelect()
    presetItems.at(-2).props.onSelect()
    presetItems.at(-1).props.onSelect()
    assert.deepEqual(refreshChanges, [null, 10, 5000])
    assert.equal(customTriggered, 1)

    const sidebarRefreshCalls = []
    const sidebarEdits = []
    const sidebarWidthModule = compileModule('../src/components/monitor/sidebar-width.ts')
    const Sidebar = compileComponent('../src/components/monitor/Sidebar.tsx', {
        '@dnd-kit/core': {
            DndContext: ({ children }) => jsx('DndContext', { children }),
            PointerSensor: function PointerSensor() {},
            useSensor: () => ({}),
            useSensors: () => [],
            useDraggable: () => ({ attributes: {}, listeners: {}, setNodeRef() {}, isDragging: false }),
            useDndContext: () => ({ active: null }),
            useDroppable: () => ({ setNodeRef() {}, isOver: false }),
            pointerWithin: () => [],
        },
        react: { useRef: (current) => ({ current }), useState: (initial) => [initial, () => {}] },
        '@/lib/native/desktop': { localNodeId: 'this-machine' },
        'radix-ui': { Collapsible: makeNamedModule('Collapsible'), Dialog: makeNamedModule('Dialog') },
        'react-icons/lu': makeNamedModule('Lu'),
        './data': dataModule,
        '@fullstack-starter/shared': sharedMock,
        './NodeContextMenu': {
            __esModule: true,
            default: (props) => jsx('NodeContextMenu', props),
            FolderContextMenu: (props) => jsx('FolderContextMenu', props),
        },
        './WorkloadTree': () => jsx('WorkloadTree', {}),
        './sidebar-width': sidebarWidthModule,
    })

    const localNode = {
        id: 'this-machine',
        name: 'MacBook',
        folderId: null,
        position: 0,
        lastSeen: null,
        platform: 'macos',
        refreshIntervalMs: 500,
        workloads: [],
    }
    const remoteNode = {
        id: 'remote-1',
        name: 'db-1',
        folderId: null,
        position: 0,
        lastSeen: null,
        platform: 'linux',
        refreshIntervalMs: 10_000,
        workloads: [],
    }
    const signedOutSidebar = renderTree(
        Sidebar({
            tree: { nodes: [remoteNode], folders: [] },
            selected: 'this-machine',
            local: localNode,
            localNodeIds: new Set(),
            canEdit: false,
            onSelect() {},
            onWorkloadSelect() {},
            onEdit: (editor) => sidebarEdits.push(editor),
            onNodeRefresh: (node, ms, isLocal) => sidebarRefreshCalls.push({ id: node.id, ms, isLocal }),
            onMove() {},
            onFolderMove() {},
            mobile: false,
            close() {},
        }),
    )
    const contextMenus = findElements(signedOutSidebar, (el) => el.type === 'NodeContextMenu')
    const localMenu = contextMenus.find((el) => el.props.name === 'MacBook')
    const remoteMenu = contextMenus.find((el) => el.props.name === 'db-1')
    assert.ok(localMenu.props.onRefreshChange)
    assert.equal(remoteMenu.props.onRefreshChange, undefined)
    localMenu.props.onRefreshChange(10)
    localMenu.props.onCustomRefresh()
    assert.deepEqual(sidebarRefreshCalls, [{ id: 'this-machine', ms: 10, isLocal: true }])
    assert.equal(sidebarEdits[0].kind, 'refresh')
    assert.equal(sidebarEdits[0].local, true)

    let states = []
    let stateIndex = 0
    const savedRefresh = []
    let closed = 0
    const EditorDialog = compileComponent('../src/components/monitor/EditorDialog.tsx', {
        'next/link': ({ href, children, ...props }) => jsx('a', { href, ...props, children }),
        'radix-ui': { Dialog: makeNamedModule('Dialog') },
        '@/components/ui/combobox': { Combobox: (props) => jsx('Combobox', props) },
        './NodeUpdate': () => jsx('NodeUpdate', {}),
        react: {
            useRef: (current) => ({ current }),
            useState(initial) {
                const idx = stateIndex++
                if (states[idx] === undefined) states[idx] = typeof initial === 'function' ? initial() : initial
                return [
                    states[idx],
                    (next) => {
                        states[idx] = typeof next === 'function' ? next(states[idx]) : next
                    },
                ]
            },
        },
        'react-icons/lu': makeNamedModule('Lu'),
        '@fullstack-starter/shared': sharedMock,
        './data': {
            ...dataModule,
            monitor: async () => ({}),
        },
    })

    const renderRefreshDialog = () => {
        stateIndex = 0
        return renderTree(
            EditorDialog({
                editor: { kind: 'refresh', node: localNode, local: true },
                tree: { folders: [], nodes: [] },
                open: true,
                close: () => {
                    closed += 1
                },
                done: async () => {},
                onSaveRefresh: async (node, ms, isLocal) => {
                    savedRefresh.push({ id: node.id, ms, isLocal })
                },
            }),
        )
    }

    let dialogTree = renderRefreshDialog()
    const inputEl = () =>
        findElements(dialogTree, (el) => el.type === 'input' && el.props?.name === 'refreshSeconds')[0]
    assert.equal(inputEl().props.value, '0.5')
    inputEl().props.onChange({ target: { value: '99' } })
    dialogTree = renderRefreshDialog()
    assert.equal(inputEl().props.value, '60')
    inputEl().props.onChange({ target: { value: '0,05' } })
    dialogTree = renderRefreshDialog()
    assert.equal(inputEl().props.value, '0.05')
    inputEl().props.onChange({ target: { value: '0.05x' } })
    dialogTree = renderRefreshDialog()
    assert.equal(inputEl().props.value, '0.05')

    const form = findElements(dialogTree, (el) => el.type === 'form')[0]
    let prevented = 0
    form.props.onSubmit({
        preventDefault: () => (prevented += 1),
        currentTarget: { elements: [] },
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(prevented, 1)
    assert.deepEqual(savedRefresh, [{ id: 'this-machine', ms: 50, isLocal: true }])
    assert.equal(closed, 1)
})

test('PerformanceMonitor offers the above-taskbar position on Windows only and stores every change in the desktop shell', () => {
    const positions = ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'above-taskbar']
    for (const platformName of ['darwin', 'win32', 'linux']) {
        const configured = []
        let savedPreferences
        const PerformanceMonitor = compileComponent('../src/components/desktop/PerformanceMonitor.tsx', {
            'radix-ui': { Dialog: makeNamedModule('Dialog') },
            react: { useState: (initial) => [initial, () => {}], useEffect() {} },
            'react-icons/lu': makeNamedModule('Lu'),
            sonner: { toast: { error() {} } },
            '@/components/monitor/MetricIcon': ({ group }) => jsx('MetricIcon', { group }),
            '@/components/ui/button': { Button: (props) => jsx('button', props) },
            '@/components/ui/combobox': {
                Combobox: ({ label, options, onChange }) => jsx('Combobox', { label, options, onChange }),
            },
            '@/lib/native/desktop': {
                desktopPlatform: () => ({
                    platform: platformName,
                    launchOverlay: async () => ({ running: true, supported: true }),
                    stopOverlay: async () => ({ running: false, supported: true }),
                    configureOverlay: async (settings) => configured.push(settings),
                }),
                overlayColors: ['green'],
                overlayLayouts: ['vertical'],
                overlayMetrics,
                overlayOpacities: [80],
                overlayPositions: positions,
                overlaySizes: ['Standard'],
                publishOverlayStatus() {},
                saveDesktopPreferences(_, next) {
                    savedPreferences = next
                },
                setLocalCollectionPaused() {},
                useDesktopPreferences: () => ({
                    overlay: {
                        metrics: ['cpu'],
                        position: 'top-left',
                        size: 'Standard',
                        color: 'green',
                        layout: 'vertical',
                        opacity: 80,
                    },
                }),
                useLocalCollectionPaused: () => false,
                useOverlayStatus: () => ({ running: false, supported: true, collecting: true }),
            },
            '@/lib/use-session': { useSession: () => ({ data: { user: { id: 'user-1' } } }) },
        })

        const tree = renderTree(PerformanceMonitor({ open: true, onOpenChange() {} }))
        const [position] = findElements(tree, (el) => el.type === 'Combobox' && el.props.label === 'Position')
        const values = Array.from(position.props.options, (option) => option.value)
        assert.deepEqual(values, platformName === 'win32' ? positions : positions.slice(0, 4), platformName)
        const labels = Array.from(position.props.options, (option) => option.label)
        if (platformName === 'win32') assert.equal(labels.at(-1), 'Above taskbar')

        position.props.onChange(values.at(-1))
        assert.equal(savedPreferences.overlay.position, values.at(-1))
        assert.equal(configured.length, 1, `${platformName} should send the change to the shell while stopped`)
        assert.equal(configured[0].position, values.at(-1))
    }
})
