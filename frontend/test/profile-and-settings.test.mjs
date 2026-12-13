import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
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

function compileModule(relativePath, dependencies = {}, env = {}) {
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
        URL,
        URLSearchParams,
        process: { env },
        require: (specifier) => {
            if (specifier === 'react/jsx-runtime') return jsxRuntime
            if (specifier in dependencies) return dependencies[specifier]
            throw new Error(`Unexpected dependency: ${specifier}`)
        },
    })
    return exports
}

function renderProfile({ desktopRuntime }) {
    const reactMock = {
        useState: (initial) => [initial, () => {}],
    }
    const uiButton = ({ asChild, size, variant, children, ...props }) =>
        jsx(asChild ? 'ButtonAsChild' : 'button', { 'data-size': size, 'data-variant': variant, ...props, children })
    const sharedEnv = { NEXT_PUBLIC_APP_URL: 'https://nodestats.hu' }
    const externalLinks = compileModule(
        '../src/components/desktop/ExternalLinks.tsx',
        {
            react: reactMock,
            'react-icons/lu': makeNamedModule('Lu'),
            sonner: { toast: { error() {}, success() {} } },
            '@/components/ui/button': { Button: uiButton },
            '@/lib/constants': {
                githubRepoUrl: 'https://github.com/baranyaigabor/nodestats',
                siteUrl: 'https://nodestats.hu',
            },
            '@/lib/native/auth': { openWebDashboard: async () => {} },
            '@/lib/native/platform': { isDesktop: desktopRuntime },
        },
        sharedEnv,
    )
    const ProfileCard = compileModule(
        '../src/components/profile/ProfileCard.tsx',
        {
            'next/link': ({ href, children, ...props }) => jsx('a', { href, ...props, children }),
            'next/navigation': { useRouter: () => ({ replace() {} }) },
            react: reactMock,
            'react-icons/lu': makeNamedModule('Lu'),
            sonner: { toast: { error() {}, success() {} } },
            '@/components/Turnstile': Object.assign(() => jsx('Turnstile', {}), { turnstileSiteKey: () => undefined }),
            '@/components/desktop/ExternalLinks': externalLinks,
            '@/components/ui/button': { Button: uiButton },
            '@/components/ui/input': { Input: (props) => jsx('input', props) },
            '@/lib/api/auth': { requestPasswordReset: async () => {} },
            '@/lib/api/errors': { apiErrorMessage: (_e, fallback) => fallback },
            '@/lib/api/user': { updateCurrentUserProfile: async () => {} },
            '@/lib/auth-client': { authClient: { signOut: async () => ({}) } },
            '@/lib/auth-redirect': { workspaceHref: (id) => (desktopRuntime ? '/' : `/user/${id}`) },
            '@/lib/native/platform': { isDesktop: desktopRuntime, isNative: desktopRuntime },
            '@/lib/public-config': { usePublicConfig: () => ({ features: { passwordReset: true } }) },
            '@/lib/use-session': {
                useSession: () => ({
                    data: { user: { id: 'u1', name: 'Gabor', email: 'gabor@example.test' } },
                    refetch: async () => {},
                }),
            },
        },
        sharedEnv,
    ).default
    return renderTree(ProfileCard())
}

function renderSettings({ desktopRuntime, platformName = 'darwin', sessionUser = { id: 'u1' } }) {
    const reactMock = {
        Suspense: ({ children }) => jsx(Fragment, { children }),
        useEffect() {},
        useState: (initial) => [initial, () => {}],
    }
    const uiButton = ({ asChild, size, variant, children, ...props }) =>
        jsx(asChild ? 'ButtonAsChild' : 'button', { 'data-size': size, 'data-variant': variant, ...props, children })
    const sharedEnv = { NEXT_PUBLIC_APP_URL: 'https://nodestats.hu' }
    const externalLinks = compileModule(
        '../src/components/desktop/ExternalLinks.tsx',
        {
            react: reactMock,
            'react-icons/lu': makeNamedModule('Lu'),
            sonner: { toast: { error() {}, success() {} } },
            '@/components/ui/button': { Button: uiButton },
            '@/lib/constants': {
                githubRepoUrl: 'https://github.com/baranyaigabor/nodestats',
                siteUrl: 'https://nodestats.hu',
            },
            '@/lib/native/auth': { openWebDashboard: async () => {} },
            '@/lib/native/platform': { isDesktop: desktopRuntime },
        },
        sharedEnv,
    )
    const DesktopSettings = compileModule(
        '../src/components/desktop/DesktopSettings.tsx',
        {
            'next/link': ({ href, children, ...props }) => jsx('a', { href, ...props, children }),
            'next/navigation': { useSearchParams: () => new URLSearchParams() },
            react: reactMock,
            'radix-ui': { Collapsible: makeNamedModule('Collapsible') },
            'react-icons/lu': makeNamedModule('Lu'),
            '@/components/monitor/MetricIcon': ({ group }) => jsx('MetricIcon', { group }),
            '@/components/monitor/data': {
                groupNames: { cpu: 'CPU', memory: 'Memory' },
                monitor: async () => ({ nodes: [] }),
            },
            '@fullstack-starter/shared': {
                deduplicateMonitorNodes: (nodes) => nodes,
                sameMonitorHost: () => false,
            },
            '@/lib/native/desktop': {
                desktopPlatform: () => (desktopRuntime ? { platform: platformName } : undefined),
                hudFontSizes: [13, 14],
                hudSizes: ['Standard'],
                localNodeId: '__local__',
                saveDesktopPreferences() {},
                setLocalCollectionPaused() {},
                useLocalCollectionPaused: () => false,
                trayMetrics: ['cpu', 'memory'],
                useDesktopPreferences: () => ({
                    metrics: ['cpu'],
                    favorites: [],
                    pinnedNode: '',
                    shortcut: true,
                    alerts: { offline: true, overload: true, threshold: 90 },
                    hudSize: 'Standard',
                    hudFontSize: 13,
                    taskManagement: false,
                    workloadManagement: false,
                }),
                useCollectorStatus: () => undefined,
            },
            '@/lib/native/platform': { isDesktop: desktopRuntime },
            '@/lib/use-session': { useSession: () => ({ data: sessionUser ? { user: sessionUser } : null }) },
            '@/lib/auth-redirect': { workspaceHref: (id) => (desktopRuntime ? '/' : `/user/${id}`) },
            '@/components/ui/button': { Button: uiButton },
            '@/components/ui/combobox': { Combobox: ({ label }) => jsx('Combobox', { label }) },
            '@/components/ui/number-stepper': { NumberStepper: ({ label }) => jsx('NumberStepper', { label }) },
            sonner: { toast: { error() {}, success() {} } },
            './ExternalLinks': externalLinks,
            './web-alerts': { testWebAlert: async () => {} },
        },
        sharedEnv,
    ).default
    return renderTree(DesktopSettings())
}

test('ProfileCard matches Settings layout and shows Web app section only on Desktop', () => {
    assert.equal(existsSync(new URL('../src/components/profile/ProfileCard.module.css', import.meta.url)), false)

    for (const desktopRuntime of [false, true]) {
        const tree = renderProfile({ desktopRuntime })
        const backButton = findElements(
            tree,
            (el) =>
                el.type === 'ButtonAsChild' &&
                el.props['data-size'] === 'icon' &&
                el.props['data-variant'] === 'outline',
        )
        assert.equal(backButton.length, 1)
        const backLink = findElements(backButton[0], (el) => el.type === 'a')[0]
        assert.equal(backLink.props['aria-label'], 'Back to Workspace')

        const headings = findElements(tree, (el) => el.type === 'h1')
        assert.equal(headings.length, 1)
        assert.equal(textContent(headings[0]), 'Profile')
        assert.match(textContent(tree), /Log out/)
        assert.match(textContent(tree), /Save name/)
        assert.match(textContent(tree), /Email reset link/)

        const legends = findElements(tree, (el) => el.type === 'legend').map(textContent)
        if (desktopRuntime) {
            assert.deepEqual(Array.from(legends), ['Account', 'Security', 'Web app'])
            assert.match(textContent(tree), /Open nodestats\.hu/)
        } else {
            assert.deepEqual(Array.from(legends), ['Account', 'Security'])
            assert.doesNotMatch(textContent(tree), /Open nodestats\.hu/)
        }
    }
})

test('DesktopSettings exposes Cmd+Shift+N shortcut, GitHub links on web and a single three-button row on desktop', () => {
    const mainCjs = readFileSync(new URL('../../desktop/src/main.cjs', import.meta.url), 'utf8')
    assert.match(mainCjs, /const accelerator = 'CommandOrControl\+Shift\+N'/)

    const webTree = renderSettings({ desktopRuntime: false })
    assert.doesNotMatch(textContent(webTree), /Open nodestats\.hu/)
    const webLinks = findElements(webTree, (el) => el.type === 'a').map((el) => el.props.href)
    assert.equal(webLinks.filter((href) => href === 'https://github.com/baranyaigabor/nodestats').length, 2)
    assert.match(textContent(webTree), /View on GitHub/)
    assert.match(textContent(webTree), /Star on GitHub/)

    const macDesktopTree = renderSettings({ desktopRuntime: true, platformName: 'darwin' })
    const macKbd = findElements(macDesktopTree, (el) => el.type === 'kbd')
    assert.equal(macKbd.length, 1)
    assert.equal(textContent(macKbd[0]), '⌘ Shift N')
    assert.match(textContent(macDesktopTree), /Open nodestats\.hu/)
    assert.match(textContent(macDesktopTree), /signed in automatically/)
    const linksRow = findElements(
        macDesktopTree,
        (el) =>
            el.type === 'div' &&
            el.props.className === 'flex flex-wrap gap-2' &&
            /Star on GitHub/.test(textContent(el)),
    )
    assert.equal(linksRow.length, 1)
    assert.match(textContent(linksRow[0]), /Open nodestats\.hu.*View on GitHub.*Star on GitHub/)

    const winDesktopTree = renderSettings({ desktopRuntime: true, platformName: 'win32', sessionUser: null })
    const winKbd = findElements(winDesktopTree, (el) => el.type === 'kbd')
    assert.equal(textContent(winKbd[0]), 'Ctrl Shift N')
    assert.match(textContent(winDesktopTree), /Open nodestats\.hu/)
    assert.doesNotMatch(textContent(winDesktopTree), /signed in automatically/)
})

test('Performance Monitor uses 10ms local sensor cadence while running and respects custom refresh intervals', () => {
    const mainCjs = readFileSync(new URL('../../desktop/src/main.cjs', import.meta.url), 'utf8')
    assert.match(mainCjs, /const normalSampleIntervalMs = 1000/)
    assert.match(mainCjs, /const overlaySampleIntervalMs = 10/)
    assert.match(mainCjs, /function syncLocalInterval\(\)/)
    assert.match(
        mainCjs,
        /overlayRunning\s+\?\s+Math\.min\(configuredLocalIntervalMs, overlaySampleIntervalMs\)\s+:\s+configuredLocalIntervalMs/,
    )
    assert.match(mainCjs, /ipcMain\.handle\('desktop:local-refresh-interval'/)

    const dashboardTsx = readFileSync(new URL('../src/components/monitor/Dashboard.tsx', import.meta.url), 'utf8')
    const match = dashboardTsx.match(/export const localSnapshotIntervalMs = [\s\S]*?\n\}/)
    assert.ok(match)
    const { outputText } = ts.transpileModule(match[0], {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    const exports = {}
    vm.runInNewContext(outputText, { exports, MONITOR_REFRESH_LOCAL_DEFAULT_MS: 1000 })
    assert.equal(exports.localSnapshotIntervalMs(true, 1000), 10)
    assert.equal(exports.localSnapshotIntervalMs(true, 50), 10)
    assert.equal(exports.localSnapshotIntervalMs(false, 5000), 5000)
    assert.equal(exports.localSnapshotIntervalMs(false, null), 1000)
})
