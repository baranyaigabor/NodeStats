import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'

const Fragment = Symbol('Fragment')
const jsx = (type, props = {}, key) => ({ type, props, key })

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

function compileTrayControls({ platform }) {
    const source = readFileSync(new URL('../src/components/desktop/TrayControls.tsx', import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    })
    const effects = []
    const toasts = []
    let state
    const exports = {}
    vm.runInNewContext(outputText, {
        exports,
        require: (specifier) => {
            if (specifier === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment }
            if (specifier === 'react') {
                return {
                    useState: (initial) => [state ?? initial, (next) => (state = next)],
                    useEffect: (effect) => effects.push(effect),
                }
            }
            if (specifier === 'sonner') return { toast: { error: (message) => toasts.push(message) } }
            if (specifier === '@/components/ui/button') return { Button: 'button' }
            if (specifier === '@/lib/native/desktop') return { desktopPlatform: () => platform }
            throw new Error(`Unexpected dependency: ${specifier}`)
        },
    })
    const render = () => {
        effects.length = 0
        return exports.TrayControls()
    }
    const settle = async () => {
        for (const effect of effects.splice(0)) effect()
        await new Promise((resolve) => setImmediate(resolve))
    }
    return { exports, render, settle, toasts }
}

test('the hint explains the GNOME extension when no tray host is running', () => {
    const { exports } = compileTrayControls({ platform: {} })
    assert.equal(exports.trayHint(undefined), '')
    assert.equal(exports.trayHint({ iconVisible: true, host: 'available' }), '')
    const gnome = exports.trayHint({ iconVisible: false, host: 'missing' })
    assert.match(gnome, /AppIndicator and KStatusNotifierItem Support extension/)
    assert.match(gnome, /keyboard shortcut/)
    const generic = exports.trayHint({ iconVisible: false, host: 'not-applicable' })
    assert.match(generic, /could not be created/)
    assert.doesNotMatch(generic, /GNOME/)
})

test('nothing renders when the desktop shell has no quick panel bridge', () => {
    const { render } = compileTrayControls({ platform: { platform: 'win32' } })
    assert.equal(render(), null)
})

test('the button opens the quick panel and reports a failure', async () => {
    const calls = []
    const platform = {
        platform: 'linux',
        openQuickPanel: () => {
            calls.push('open')
            return Promise.reject(new Error('no window'))
        },
    }
    const { render, toasts } = compileTrayControls({ platform })
    const tree = render()
    const [button] = findElements(tree, (element) => element.type === 'button')
    assert.equal(textContent(button), 'Open quick panel')
    button.props.onClick()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(calls, ['open'])
    assert.deepEqual(toasts, ['Could not open the quick panel.'])
})

test('a missing tray host shows the hint after the status arrives', async () => {
    const platform = {
        platform: 'linux',
        openQuickPanel: async () => undefined,
        trayStatus: async () => ({ iconVisible: false, host: 'missing' }),
    }
    const { render, settle } = compileTrayControls({ platform })
    assert.equal(findElements(render(), (element) => element.props?.role === 'status').length, 0)
    await settle()
    const [notice] = findElements(render(), (element) => element.props?.role === 'status')
    assert.match(textContent(notice), /AppIndicator/)
})

test('a visible tray icon shows no hint', async () => {
    const platform = {
        platform: 'win32',
        openQuickPanel: async () => undefined,
        trayStatus: async () => ({ iconVisible: true, host: 'not-applicable' }),
    }
    const { render, settle } = compileTrayControls({ platform })
    render()
    await settle()
    assert.equal(findElements(render(), (element) => element.props?.role === 'status').length, 0)
})

test('the settings page renders the controls only inside the desktop app', () => {
    const settings = readFileSync(new URL('../src/components/desktop/DesktopSettings.tsx', import.meta.url), 'utf8')
    assert.match(settings, /\{isDesktop && <TrayControls \/>\}/)
})
