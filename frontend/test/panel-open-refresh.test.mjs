import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as shared from '@fullstack-starter/shared'

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8')

function loadPanelData() {
    const { outputText } = ts.transpileModule(read('../src/components/desktop/panel-data.ts'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    const exports = {}
    vm.runInNewContext(outputText, {
        exports,
        require: (specifier) => {
            if (specifier === '@fullstack-starter/shared') return shared
            if (specifier === '@/components/monitor/data') return {}
            if (specifier === '@/lib/native/desktop') {
                return {
                    localNodeId: 'this-machine',
                    utilizationMetrics: ['cpu', 'gpu', 'memory'],
                    extraTrayMetrics: [],
                }
            }
            throw new Error(`Unexpected dependency: ${specifier}`)
        },
    })
    return exports
}

test('opening the panel refreshes only when the cached snapshot is older than the minimum gap', () => {
    const { shouldRefreshOnPanelOpen, PANEL_OPEN_REFRESH_MIN_GAP_MS } = loadPanelData()
    const now = 1_000_000
    assert.equal(shouldRefreshOnPanelOpen(0, now), true)
    assert.equal(shouldRefreshOnPanelOpen(now - PANEL_OPEN_REFRESH_MIN_GAP_MS, now), true)
    assert.equal(shouldRefreshOnPanelOpen(now - PANEL_OPEN_REFRESH_MIN_GAP_MS + 1, now), false)
    assert.equal(shouldRefreshOnPanelOpen(now, now), false)
})

test('a snapshot stamped in the future or with an invalid time forces a refresh', () => {
    const { shouldRefreshOnPanelOpen } = loadPanelData()
    assert.equal(shouldRefreshOnPanelOpen(2_000_000, 1_000_000), true)
    assert.equal(shouldRefreshOnPanelOpen(Number.NaN, 1_000_000), true)
})

test('the desktop runtime reacts to the panel opening through the preload bridge', () => {
    const runtime = read('../src/components/desktop/DesktopRuntime.tsx')
    assert.match(runtime, /platform\.onTrayPanelVisible\?\.\(/)
    assert.match(runtime, /shouldRefreshOnPanelOpen\(lastLocalAt, now\)/)
    assert.match(runtime, /shouldRefreshOnPanelOpen\(lastRemoteAt, now\)/)
    assert.match(runtime, /stopPanelRefresh\?\.\(\)/)
    assert.match(read('../src/lib/native/desktop.ts'), /onTrayPanelVisible\?\(listener: \(visible: boolean\) => void\)/)
    assert.match(
        read('../../desktop/src/preload.cjs'),
        /onTrayPanelVisible: \(listener\) => subscribe\('desktop:tray-panel-visible', listener\)/,
    )
})
