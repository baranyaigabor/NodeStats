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
        Intl,
        URLSearchParams,
        URL,
        localStorage: {
            getItem: () => null,
            setItem() {},
            removeItem() {},
        },
        require: (specifier) => {
            if (specifier === 'react/jsx-runtime') return jsxRuntime
            if (specifier in dependencies) return dependencies[specifier]
            throw new Error(`Unexpected dependency: ${specifier}`)
        },
    })
    return exports
}

const timeRange = compileModule('../src/components/monitor/timeRange.ts', {
    '@fullstack-starter/shared': shared,
})

test('timeRange shift, zoomOut, calendar presets, and equality helpers behave cleanly', () => {
    const now = Date.UTC(2026, 10, 27, 12, 0, 0)

    const steppedBack = structuredClone(timeRange.shiftTimeRange('1h', -1, now))
    assert.ok(steppedBack && typeof steppedBack !== 'string')
    assert.equal(Date.parse(steppedBack.to) - Date.parse(steppedBack.from), 3_600_000)
    assert.equal(Date.parse(steppedBack.to), now - 1_800_000)

    assert.equal(timeRange.shiftTimeRange('15m', 1, now), null)
    const steppedForward = timeRange.shiftTimeRange(steppedBack, 1, now)
    assert.equal(steppedForward, '1h')

    assert.equal(timeRange.zoomOutTimeRange('15m', now), '30m')
    assert.equal(timeRange.zoomOutTimeRange('30d', now), null)
    const fixedZoomOut = structuredClone(timeRange.zoomOutTimeRange(steppedBack, now))
    assert.ok(fixedZoomOut && typeof fixedZoomOut !== 'string')
    assert.equal(Date.parse(fixedZoomOut.to) - Date.parse(fixedZoomOut.from), 7_200_000)

    const midnight = new Date(2026, 10, 27, 0, 0, 0, 0).getTime()
    const midnightBounds = timeRange.timeRangeBounds({ from: 'now/d', to: 'now' }, midnight)
    assert.equal(midnightBounds.end - midnightBounds.start, 1000)

    assert.equal(timeRange.rangesEqual('15m', '15m'), true)
    assert.equal(timeRange.rangesEqual({ from: 'now/d', to: 'now' }, { from: 'now/d', to: 'now' }), true)
    assert.equal(timeRange.rangesEqual({ from: 'now/d', to: 'now' }, { from: 'now/w', to: 'now' }), false)
    assert.match(timeRange.formatUtcOffset(new Date(now)), /^UTC([+-]\d{2}:\d{2})?$/)
})

test('TimeRangePicker renders Grafana segmented toolbar, centered modal dialog without recent ranges, and custom dark time selector', () => {
    const changes = []
    const TimeRangePicker = compileModule('../src/components/monitor/TimeRangePicker.tsx', {
        react: {
            useEffect: () => {},
            useRef: (current) => ({ current }),
            useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
        },
        'radix-ui': {
            Dialog: {
                Root: ({ children }) => jsx('Dialog.Root', { children }),
                Trigger: ({ children }) => jsx('Dialog.Trigger', { children }),
                Portal: ({ children }) => jsx('Dialog.Portal', { children }),
                Overlay: (props) => jsx('Dialog.Overlay', props),
                Content: ({ children, ...props }) => jsx('Dialog.Content', { ...props, children }),
                Title: ({ children, ...props }) => jsx('Dialog.Title', { ...props, children }),
                Close: ({ children }) => jsx('Dialog.Close', { children }),
            },
            Popover: {
                Root: ({ children }) => jsx('Popover.Root', { children }),
                Trigger: ({ children }) => jsx('Popover.Trigger', { children }),
                Portal: ({ children }) => jsx('Popover.Portal', { children }),
                Content: ({ children, ...props }) => jsx('Popover.Content', { ...props, children }),
            },
        },
        'react-icons/lu': makeNamedModule('Lu'),
        '@fullstack-starter/shared': shared,
        '@/components/ui/button': { Button: (props) => jsx('button', props) },
        './timeRange': timeRange,
    }).default

    const tree = renderTree(TimeRangePicker({ value: '15m', onChange: (next) => changes.push(next) }))

    const toolbar = findElements(tree, (el) => el.props?.['aria-label'] === 'Time range controls')[0]
    assert.ok(toolbar)
    const backBtn = findElements(toolbar, (el) => el.props?.['aria-label'] === 'Move time range backward')[0]
    const fwdBtn = findElements(toolbar, (el) => el.props?.['aria-label'] === 'Move time range forward')[0]
    const triggerBtn = findElements(toolbar, (el) => el.props?.['aria-label'] === 'Time range, Last 15 minutes')[0]
    const zoomBtn = findElements(toolbar, (el) => el.props?.['aria-label'] === 'Zoom out time range')[0]
    assert.ok(backBtn && fwdBtn && triggerBtn && zoomBtn)
    assert.equal(fwdBtn.props.disabled, true)
    assert.equal(backBtn.props.disabled, false)
    assert.equal(zoomBtn.props.disabled, false)

    backBtn.props.onClick()
    assert.equal(changes.length, 1)
    assert.equal(typeof changes[0], 'object')

    const dialog = findElements(tree, (el) => el.props?.['aria-label'] === 'Select time range')[0]
    assert.ok(dialog)
    assert.equal(dialog.type, 'Dialog.Content')
    assert.match(dialog.props.className, /\bfixed\b/)
    assert.match(dialog.props.className, /\bm-auto\b/)
    const contentText = textContent(dialog)
    assert.match(contentText, /Absolute time range/)
    assert.match(contentText, /Apply time range/)
    assert.doesNotMatch(contentText, /Recently used ranges/)
    assert.doesNotMatch(contentText, /Relative expressions like/)
    assert.match(contentText, /Last 15 minutes/)
    assert.match(contentText, /Today so far/)
    assert.match(contentText, /Yesterday/)
    assert.match(contentText, /This week so far/)
    assert.match(contentText, /Browser Time/)
    assert.ok(findElements(dialog, (el) => el.props?.['aria-label'] === 'Search quick ranges').length === 1)
    assert.equal(
        findElements(dialog, (el) => el.type === 'input' && el.props?.type === 'time').length,
        0,
        'TimeRangePicker must not render native <input type="time"> elements',
    )

    // Verify RangeCalendar renders custom dark hour/minute listboxes instead of input[type="time"].
    let stateCalls = 0
    const TimeRangeWithCalendar = compileModule('../src/components/monitor/TimeRangePicker.tsx', {
        react: {
            useEffect: () => {},
            useRef: (current) => ({ current }),
            useState: (initial) => {
                const idx = stateCalls++
                const val = typeof initial === 'function' ? initial() : initial
                // State call indices: TimeRangePicker(0: open, 1: dialogContainer) -> RangeOptions(2: draft, 3: search, 4: error, 5: calendar)
                return [idx === 5 ? 'from' : idx === 0 ? true : val, () => {}]
            },
        },
        'radix-ui': {
            Dialog: {
                Root: ({ children }) => jsx('Dialog.Root', { children }),
                Trigger: ({ children }) => jsx('Dialog.Trigger', { children }),
                Portal: ({ children }) => jsx('Dialog.Portal', { children }),
                Overlay: (props) => jsx('Dialog.Overlay', props),
                Content: ({ children, ...props }) => jsx('Dialog.Content', { ...props, children }),
                Title: ({ children, ...props }) => jsx('Dialog.Title', { ...props, children }),
                Close: ({ children }) => jsx('Dialog.Close', { children }),
            },
            Popover: {
                Root: ({ children }) => jsx('Popover.Root', { children }),
                Trigger: ({ children }) => jsx('Popover.Trigger', { children }),
                Portal: ({ children }) => jsx('Popover.Portal', { children }),
                Content: ({ children, ...props }) => jsx('Popover.Content', { ...props, children }),
            },
        },
        'react-icons/lu': makeNamedModule('Lu'),
        '@fullstack-starter/shared': shared,
        '@/components/ui/button': { Button: (props) => jsx('button', props) },
        './timeRange': timeRange,
    }).default
    const calendarTree = renderTree(TimeRangeWithCalendar({ value: '15m', onChange: () => {} }))
    assert.equal(findElements(calendarTree, (el) => el.type === 'input' && el.props?.type === 'time').length, 0)
    assert.ok(findElements(calendarTree, (el) => el.props?.['aria-label'] === 'Hour').length === 1)
    assert.ok(findElements(calendarTree, (el) => el.props?.['aria-label'] === 'Minute').length === 1)
})

test('saved views round-trip relative, absolute and calendar ranges and only workspace fields', () => {
    const saved = compileModule('../src/components/monitor/saved-view.ts', {
        '@fullstack-starter/shared': shared,
        './timeRange': timeRange,
    })
    const params = new URLSearchParams({
        node: 'host',
        peer: 'second',
        sensor: 'memory.pressure',
        folder: 'lab',
        prior: '1',
        first: 'workload.11',
        token: 'hidden',
        to: 'old',
    })
    const now = new Date(2026, 10, 27, 12).getTime()
    for (const range of [
        '45m',
        { from: '2026-11-25T13:14:15.000Z', to: '2026-11-25T14:15:16.000Z' },
        { from: 'now/d', to: 'now' },
    ]) {
        saved.writeViewRange(params, range)
        const stored = saved.readSavedViews(JSON.stringify([{ name: 'Morning', query: params.toString() }]))[0]
        const restored = new URLSearchParams(stored.query)
        assert.deepEqual(structuredClone(saved.readViewRange(restored, now)), range)
        assert.equal(restored.get('token'), null)
        for (const key of ['node', 'peer', 'sensor', 'folder', 'prior', 'first'])
            assert.equal(restored.get(key), params.get(key))
    }
    assert.equal(saved.readViewRange(new URLSearchParams('range=forever')), '15m')
    assert.equal(saved.readSavedViews('broken').length, 0)
    assert.equal(saved.readSavedViews(' '.repeat(512001)).length, 0)
})

test('desktop workspace links target a fixed native route and preserve web account paths', () => {
    const { viewQuery, desktopWorkspacePath, workspaceLink, readChannelMap, writeChannelMap } = compileModule(
        '../src/components/monitor/saved-view.ts',
        {
            '@fullstack-starter/shared': shared,
            './timeRange': timeRange,
        },
    )
    const params = new URLSearchParams({
        node: 'this-machine',
        view: 'investigate',
        peer: 'other',
        sensor: 'storage.123.latency.read',
    })
    const native = workspaceLink(params, true, undefined, 'app://localhost/', 'https://fixture.test', 'nodestats')
    assert.match(native.href, /^nodestats:\/\/workspace\?/)
    assert.equal(desktopWorkspacePath(native.href, 'nodestats'), '/?' + viewQuery(params))
    assert.equal(
        desktopWorkspacePath('nodestats://workspace?redirectTo=//evil.test&connect=1&node=this-machine', 'nodestats'),
        '/?node=this-machine',
    )
    for (const bad of [
        'other://workspace',
        'nodestats://user@workspace',
        'nodestats://workspace:42',
        'nodestats://workspace/path',
        'nodestats://auth/callback',
        'https://workspace/',
        'nodestats://workspace#bad',
    ])
        assert.equal(desktopWorkspacePath(bad, 'nodestats'), null)
    params.set('node', 'paired')
    assert.match(
        workspaceLink(params, true, 'owner', 'app://localhost/', 'https://fixture.test', 'nodestats').href,
        /^https:\/\/fixture.test\/user\/owner\?/,
    )
    // Existing fleet bookmarks can still contain a selected node that no longer exists.
    params.set('view', 'fleet')
    params.set('folder', 'group')
    assert.equal(viewQuery(params), 'view=fleet&folder=group')
    const encoded = writeChannelMap('host', 'other', new Map(), 'storage.1.read', 'storage.2.read')
    assert.equal(readChannelMap(encoded, 'host', 'other').get('storage.1.read'), 'storage.2.read')
    for (const [a, b] of [
        ['host', 'third'],
        ['third', 'other'],
        ['other', 'host'],
    ])
        assert.equal(readChannelMap(encoded, a, b).size, 0)
    assert.equal(
        readChannelMap(
            JSON.stringify({
                node: 'host',
                peer: 'other',
                channels: [
                    ['bad/key', 'good'],
                    ['good', 'bad/key'],
                ],
            }),
            'host',
            'other',
        ).size,
        0,
    )
})
