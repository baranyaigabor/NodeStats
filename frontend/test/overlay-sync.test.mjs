import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as shared from '@fullstack-starter/shared'
import * as panel from '@fullstack-starter/shared/workspace-panel'

const plain = (value) => JSON.parse(JSON.stringify(value))
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

function compile(path, dependencies) {
    const { outputText } = ts.transpileModule(read(path), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    const exports = {}
    vm.runInNewContext(outputText, {
        exports,
        Event,
        window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
        localStorage: { getItem: () => null, setItem() {} },
        require: (specifier) => {
            if (specifier in dependencies) return dependencies[specifier]
            throw new Error(`Unexpected dependency: ${specifier}`)
        },
    })
    return exports
}

const panelData = () =>
    compile('../src/components/desktop/panel-data.ts', {
        '@fullstack-starter/shared': shared,
        '@/components/monitor/data': {},
        '@/lib/native/desktop': { localNodeId: 'this-machine', utilizationMetrics: ['cpu'], extraTrayMetrics: [] },
    })

const desktopModule = () =>
    compile('../src/lib/native/desktop.ts', {
        '@fullstack-starter/shared/workspace-panel': panel,
        '@fullstack-starter/shared': shared,
        './platform': { isDesktop: true },
        react: { useEffect() {}, useState: (initial) => [initial, () => {}], useSyncExternalStore: () => undefined },
    })

test('the shell pushes settings only until it has stored a preference of its own', () => {
    const { shouldPushOverlay } = panelData()
    assert.equal(shouldPushOverlay(false, false), true)
    assert.equal(shouldPushOverlay(false, true), false)
    assert.equal(shouldPushOverlay(false, undefined), false)
    assert.equal(shouldPushOverlay(true, false), false)
})

test('a position chosen in the tray replaces the local one exactly once', () => {
    const { reconcileOverlayPosition } = panelData()
    const base = { pending: false, configured: true, preferred: 'top-left' }
    assert.deepEqual(plain(reconcileOverlayPosition({ ...base, stored: 'above-taskbar', seen: undefined })), {
        seen: 'above-taskbar',
        save: true,
    })
    assert.equal(reconcileOverlayPosition({ ...base, stored: 'above-taskbar', seen: 'above-taskbar' }), undefined)
})

test('a report that matches the local position is remembered without a write', () => {
    const { reconcileOverlayPosition } = panelData()
    assert.deepEqual(
        plain(
            reconcileOverlayPosition({
                pending: false,
                configured: true,
                stored: 'top-left',
                seen: undefined,
                preferred: 'top-left',
            }),
        ),
        { seen: 'top-left', save: false },
    )
})

test('a stale shell report cannot undo a newer local choice', () => {
    const { reconcileOverlayPosition } = panelData()
    const afterLocalEdit = reconcileOverlayPosition({
        pending: false,
        configured: true,
        stored: 'top-left',
        seen: 'top-left',
        preferred: 'bottom-right',
    })
    assert.equal(afterLocalEdit, undefined)
})

test('nothing is adopted while the session loads, before the shell stored a preference, or without a position', () => {
    const { reconcileOverlayPosition } = panelData()
    const base = { stored: 'bottom-left', seen: undefined, preferred: 'top-left' }
    assert.equal(reconcileOverlayPosition({ ...base, pending: true, configured: true }), undefined)
    assert.equal(reconcileOverlayPosition({ ...base, pending: false, configured: false }), undefined)
    assert.equal(reconcileOverlayPosition({ ...base, pending: false, configured: undefined }), undefined)
    assert.equal(reconcileOverlayPosition({ ...base, pending: false, configured: true, stored: undefined }), undefined)
})

test('saved overlay preferences accept the above-taskbar preset and reject unknown positions', () => {
    const { normalizeOverlay, overlayPositions } = desktopModule()
    assert.deepEqual(Array.from(overlayPositions), [
        'top-left',
        'top-right',
        'bottom-left',
        'bottom-right',
        'above-taskbar',
    ])
    assert.equal(normalizeOverlay({ position: 'above-taskbar' }).position, 'above-taskbar')
    assert.equal(normalizeOverlay({ position: 'center' }).position, 'top-left')
})

test('the desktop runtime applies the overlay reconciliation helpers', () => {
    const runtime = read('../src/components/desktop/DesktopRuntime.tsx')
    assert.match(runtime, /shouldPushOverlay\(isPending, hudStored\)/)
    assert.match(runtime, /reconcileOverlayPosition\(\{/)
    assert.match(runtime, /platform\.configureOverlay\(JSON\.parse\(overlayKey\)\)/)
})
