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

/** Checkboxes of a channel card except the "Include likely cause" switch, so node rows keep their positions. */
function isChannelCheckbox(element) {
    return element.props.type === 'checkbox' && element.props['aria-label'] !== 'Include likely cause'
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

function renderSettings({
    desktopRuntime,
    platformName = 'darwin',
    sessionUser = { id: 'u1' },
    sessionPending = false,
    inventory,
    pairedNode,
}) {
    let stateIndex = 0
    const reactMock = {
        Suspense: ({ children }) => jsx(Fragment, { children }),
        useEffect() {},
        useState: (initial) => [++stateIndex === 2 ? inventory : initial, () => {}],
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
            '@/components/monitor/useWorkspaceVisibility': { useWorkspaceVisibility: () => true },
            '@fullstack-starter/shared': {
                deduplicateMonitorNodes: (nodes) => nodes,
                sameMonitorHost: () => false,
            },
            '@/lib/native/desktop': {
                desktopPlatform: () => (desktopRuntime ? { platform: platformName } : undefined),
                hudFontSizes: [13, 14],
                hudSizes: ['Standard'],
                localNodeId: 'this-machine',
                saveDesktopPreferences() {},
                setLocalCollectionPaused() {},
                useLocalCollectionPaused: () => false,
                trayMetrics: ['cpu', 'memory'],
                useDesktopPreferences: () => ({
                    metrics: ['cpu'],
                    favorites: [],
                    pinnedNode: '',
                    pinnedNodes: [],
                    shortcut: true,
                    alerts: { offline: true, overload: true, threshold: 90 },
                    hudSize: 'Standard',
                    hudFontSize: 13,
                    taskManagement: false,
                    workloadManagement: false,
                }),
                useCollectorStatus: () => (pairedNode ? { nodeId: pairedNode } : undefined),
            },
            '@/lib/native/platform': { isDesktop: desktopRuntime },
            '@/lib/use-session': {
                useSession: () => ({ data: sessionUser ? { user: sessionUser } : null, isPending: sessionPending }),
            },
            '@/lib/auth-redirect': { workspaceHref: (id) => (desktopRuntime ? '/' : `/user/${id}`) },
            '@/components/ui/button': { Button: uiButton },
            '@/components/ui/combobox': { Combobox: ({ label }) => jsx('Combobox', { label }) },
            '@/components/ui/number-stepper': { NumberStepper: ({ label }) => jsx('NumberStepper', { label }) },
            sonner: { toast: { error() {}, success() {} } },
            './ExternalLinks': externalLinks,
            './AgentSettings': { AgentSettings: () => null },
            './AlertSettings': { AlertSettings: () => null },
            './AlertSnooze': { AlertSnooze: () => null },
            './AlertDeliverySource': { AlertDeliverySource: () => null },
            './NotificationChannels': { NotificationChannels: (props) => jsx('NotificationChannels', props) },
            './TrayControls': { TrayControls: () => null },
            './EnergyTariffs': { EnergyTariffs: () => jsx('EnergyTariffs', {}) },
            './panel-pins': { withPins: (preferences, pins) => ({ ...preferences, pinnedNodes: pins }) },
            '@fullstack-starter/shared/workspace-panel': { featurePin: () => [] },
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

test('signed-in web and desktop users can configure notifications', () => {
    for (const desktopRuntime of [false, true]) {
        const tree = renderSettings({ desktopRuntime })
        const settingsText = textContent(tree)
        assert.match(settingsText, /A node goes offline/)
        assert.doesNotMatch(settingsText, /Log in to use this feature/)
        assert.doesNotMatch(
            settingsText,
            /In-app notifications|Desktop notifications|Send test notification|Browser push is off/,
        )
        const [channels] = findElements(tree, (element) => element.type === 'NotificationChannels')
        assert.equal(channels.props.user, 'u1')
    }
})

test('notifications show a sign-in placeholder only after the desktop guest session resolves', () => {
    const guest = renderSettings({ desktopRuntime: true, sessionUser: null })
    const [guestSection] = findElements(guest, (element) => element.props.id === 'notifications')
    assert.equal(textContent(guestSection), 'NotificationsLog in to use this feature')

    const webGuest = renderSettings({ desktopRuntime: false, sessionUser: null })
    assert.equal(findElements(webGuest, (element) => element.props.id === 'notifications').length, 0)

    for (const sessionUser of [null, { id: 'u1' }]) {
        const pending = renderSettings({ desktopRuntime: true, sessionUser, sessionPending: true })
        const [pendingSection] = findElements(pending, (element) => element.props.id === 'notifications')
        assert.equal(textContent(pendingSection), 'NotificationsChecking sign-in status…')
        assert.equal(findElements(pendingSection, (element) => element.type === 'NotificationChannels').length, 0)
    }
})

test('the energy cost section shows the tariff form to signed-in users and asks guests to log in', () => {
    const [section] = findElements(
        renderSettings({ desktopRuntime: false }),
        (element) => element.props.id === 'energy',
    )
    assert.equal(findElements(section, (element) => element.type === 'EnergyTariffs').length, 1)
    const guest = renderSettings({ desktopRuntime: true, sessionUser: null })
    const [guestSection] = findElements(guest, (element) => element.props.id === 'energy')
    assert.equal(textContent(guestSection), 'Energy costLog in to use this feature')
})

test('desktop notification settings represent the paired collector as the local machine', () => {
    const local = { id: 'paired-local', name: 'Local collector' }
    const remote = { id: 'remote', name: 'Remote collector' }
    const inventory = { account: 'u1', nodes: [local, remote] }
    const findChannels = (tree) => findElements(tree, (element) => element.type === 'NotificationChannels')[0]
    const desktop = findChannels(renderSettings({ desktopRuntime: true, inventory, pairedNode: local.id }))
    const [localDelivery, remoteDelivery] = desktop.props.nodes
    assert.equal(localDelivery.id, 'this-machine')
    assert.equal(localDelivery.name, 'This machine')
    assert.ok(localDelivery.aliases.includes(local.id))
    assert.equal(remoteDelivery.id, remote.id)
    assert.equal(desktop.props.loadingNodes, false)
    const web = findChannels(renderSettings({ desktopRuntime: false, inventory }))
    assert.deepEqual(
        Array.from(web.props.nodes, ({ id }) => id),
        [local.id, remote.id],
    )
    const otherAccount = findChannels(
        renderSettings({ desktopRuntime: false, inventory: { ...inventory, account: 'other' } }),
    )
    assert.equal(otherAccount.props.nodes.length, 0)
    assert.equal(otherAccount.props.loadingNodes, true)
})

function renderChannelSettings({
    states,
    currentStates = { ...states },
    platform,
    desktopRuntime = true,
    monitor,
    nodes,
}) {
    let first = true
    const { NotificationChannels } = compileModule('../src/components/desktop/NotificationChannels.tsx', {
        react: {
            useEffect(callback) {
                callback()
            },
            useRef: (initial) => ({ current: initial }),
            useState(initial) {
                if (first) {
                    first = false
                    return [states, () => {}]
                }
                const channel = Object.keys(states).find((key) => states[key] === initial)
                const setState = (next) => {
                    if (channel)
                        currentStates[channel] = typeof next === 'function' ? next(currentStates[channel]) : next
                }
                return [initial, setState]
            },
        },
        '@/lib/native/desktop': { desktopPlatform: () => platform },
        '@/lib/native/platform': { isDesktop: desktopRuntime },
        '@/components/monitor/data': { monitor },
        'react-icons/lu': makeNamedModule('Lu'),
        'react-icons/si': makeNamedModule('Si'),
        '@/components/ui/button': { Button: (props) => jsx('button', props) },
        '@/components/ui/input': { Input: (props) => jsx('input', props) },
        './likely-cause': compileModule('../src/components/desktop/likely-cause.ts'),
    })
    return renderTree(NotificationChannels({ user: 'u1', nodes }))
}

test('optional channels manage and test saved destinations independently', () => {
    const states = {
        discord: { configured: true, enabled: false },
        telegram: { configured: true, enabled: true },
        slack: { configured: true, enabled: true },
        email: { configured: false, enabled: false },
    }
    const calls = []
    const subscriptions = []
    const currentStates = { ...states }
    const platform = {
        async notificationChannels() {
            return states
        },
        onNotificationChannelStatus(listener) {
            subscriptions.push(listener)
        },
        async saveNotificationChannel(user, channel, input) {
            const exclusions = input.excludedNodeIds && Array.from(input.excludedNodeIds)
            calls.push(['save', user, channel, input.enabled, input.destination, exclusions])
            return states[channel]
        },
        async testNotificationChannel(user, channel) {
            calls.push(['test', user, channel])
        },
    }
    const nodes = [
        { id: 'existing', name: 'Existing node' },
        { id: 'new', name: 'New node' },
        { id: 'this-machine', name: 'This machine', aliases: ['paired-local'] },
    ]
    states.telegram.excludedNodeIds = ['existing', 'paired-local']
    const tree = renderChannelSettings({ states, currentStates, platform, nodes })
    const channelRow = (id) => findElements(tree, (element) => element.props.id === 'delivery-' + id)[0]
    const [discord, telegram, slack, email] = ['discord', 'telegram', 'slack', 'email'].map(channelRow)
    assert.match(textContent(discord), /Discord\s*Off/)
    assert.match(textContent(telegram), /Telegram\s*On/)
    assert.match(textContent(slack), /Slack\s*On/)
    assert.match(textContent(email), /Email\s*Not set up/)
    const control = (row, label) =>
        findElements(row, (element) => element.type === 'button' && textContent(element) === label)[0]
    const toggle = findElements(discord, isChannelCheckbox)[0]
    assert.equal(toggle.props.checked, false)
    assert.equal(control(discord, 'Send test to Discord').props.disabled, false)
    assert.equal(control(email, 'Send test to Email'), undefined)
    const [, existingNode, newNode, localNode] = findElements(telegram, isChannelCheckbox)
    assert.equal(existingNode.props.checked, false)
    assert.equal(newNode.props.checked, true)
    assert.equal(localNode.props.checked, false)
    assert.equal(findElements(discord, isChannelCheckbox).length, 1)

    const report = (event) => subscriptions.forEach((listener) => listener(event))
    report({ account: 'different-account', channel: 'telegram', lastError: 'Wrong account' })
    report({ channel: 'telegram', lastError: 'Guest message' })
    assert.equal(currentStates.telegram.lastError, undefined)
    report({ account: 'u1', channel: 'discord', lastError: 'Delivery failed.' })
    assert.equal(currentStates.discord.lastError, 'Delivery failed.')
    assert.equal(currentStates.discord.configured, true)
    assert.equal(currentStates.discord.enabled, false)
    assert.equal(currentStates.telegram.lastError, undefined)
    report({ account: 'u1', channel: 'discord' })
    assert.equal(currentStates.discord.lastError, undefined)

    toggle.props.onChange({ target: { checked: true } })
    control(discord, 'Send test to Discord').props.onClick()
    control(slack, 'Send test to Slack').props.onClick()
    newNode.props.onChange({ target: { checked: false } })
    localNode.props.onChange({ target: { checked: true } })
    control(telegram, 'Remove destination').props.onClick()
    assert.deepEqual(calls, [
        ['save', 'u1', 'discord', true, undefined, undefined],
        ['test', 'u1', 'discord'],
        ['test', 'u1', 'slack'],
        ['save', 'u1', 'telegram', true, undefined, ['existing', 'paired-local', 'new']],
        ['save', 'u1', 'telegram', true, undefined, ['existing']],
        ['save', 'u1', 'telegram', false, null, undefined],
    ])
})

test('ntfy and webhook channels show only a host label and use the same validated test path', () => {
    const states = {
        ntfy: { configured: true, enabled: true, excludedNodeIds: [], destination: { label: 'ntfy.example.com' } },
        webhook: { configured: true, enabled: false, excludedNodeIds: [], destination: { label: 'hooks.example.com' } },
        discord: { configured: false, enabled: false, excludedNodeIds: [] },
    }
    const calls = []
    const platform = {
        async testNotificationChannel(user, channel) {
            calls.push(['test', user, channel])
        },
        onNotificationChannelStatus() {},
    }
    const tree = renderChannelSettings({ states, platform, nodes: [] })
    const row = (id) => findElements(tree, (element) => element.props.id === 'delivery-' + id)[0]
    const control = (target, label) =>
        findElements(target, (element) => element.type === 'button' && textContent(element) === label)[0]
    assert.match(textContent(row('ntfy')), /ntfy\s*On.*ntfy\.example\.com/)
    assert.match(textContent(row('webhook')), /Webhook\s*Off.*hooks\.example\.com/)
    assert.doesNotMatch(textContent(row('discord')), /example\.com/)
    assert.equal(control(row('discord'), 'Send test to Discord'), undefined)
    control(row('ntfy'), 'Send test to ntfy').props.onClick()
    control(row('webhook'), 'Send test to Webhook').props.onClick()
    assert.deepEqual(calls, [
        ['test', 'u1', 'ntfy'],
        ['test', 'u1', 'webhook'],
    ])
})

test('browser channel node exclusions save through the account API without native methods', () => {
    const states = {
        discord: { configured: true, enabled: true, excludedNodeIds: ['retired'] },
        telegram: { configured: false, enabled: false, excludedNodeIds: [] },
        email: { configured: false, enabled: false, excludedNodeIds: [] },
    }
    const calls = []
    const tree = renderChannelSettings({
        states,
        desktopRuntime: false,
        nodes: [{ id: 'existing', name: 'Existing node' }],
        async monitor(path, method, input) {
            calls.push([path, method, input?.enabled, input?.excludedNodeIds && Array.from(input.excludedNodeIds)])
            return input ? states.discord : states
        },
    })
    assert.match(textContent(tree), /Destinations are saved to your account/)
    const [discord] = findElements(tree, (element) => element.props.id === 'delivery-discord')
    const [, node] = findElements(discord, isChannelCheckbox)
    assert.equal(node.props.checked, true)
    node.props.onChange({ target: { checked: false } })
    assert.deepEqual(calls, [
        ['/notification-channels', undefined, undefined, undefined],
        ['/notification-channels/discord', 'PUT', true, ['retired', 'existing']],
    ])
})

test('the HUD does not change collector cadence and the dashboard caps repaint frequency', () => {
    const mainCjs = readFileSync(new URL('../../desktop/src/main.cjs', import.meta.url), 'utf8')
    assert.match(mainCjs, /const normalSampleIntervalMs = 1000/)
    assert.doesNotMatch(mainCjs, /overlaySampleIntervalMs/)
    assert.match(mainCjs, /localCollector\.setIntervalMs\(configuredLocalIntervalMs\)/)
    assert.match(mainCjs, /ipcMain\.handle\('desktop:local-refresh-interval'/)

    const dashboardTsx = readFileSync(new URL('../src/components/monitor/Dashboard.tsx', import.meta.url), 'utf8')
    const match = dashboardTsx.match(/export const localSnapshotIntervalMs = [\s\S]*?\n\}/)
    assert.ok(match)
    const { outputText } = ts.transpileModule(match[0], {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    const exports = {}
    vm.runInNewContext(outputText, { exports, MONITOR_REFRESH_LOCAL_DEFAULT_MS: 1000 })
    assert.equal(exports.localSnapshotIntervalMs(1000), 1000)
    assert.equal(exports.localSnapshotIntervalMs(50), 250)
    assert.equal(exports.localSnapshotIntervalMs(5000), 5000)
    assert.equal(exports.localSnapshotIntervalMs(null), 1000)
})
