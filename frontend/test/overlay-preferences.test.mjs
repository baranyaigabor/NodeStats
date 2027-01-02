import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import * as panel from '@fullstack-starter/shared/workspace-panel'
import * as shared from '@fullstack-starter/shared'

function loadDesktopModule({ desktop = true, platform } = {}) {
    const source = readFileSync(new URL('../src/lib/native/desktop.ts', import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    })
    const storage = new Map()
    const listeners = new Map()
    const window = {
        nodeStatsDesktop: platform,
        addEventListener(type, handler) {
            if (!listeners.has(type)) listeners.set(type, new Set())
            listeners.get(type).add(handler)
        },
        removeEventListener(type, handler) {
            listeners.get(type)?.delete(handler)
        },
        dispatchEvent(event) {
            listeners.get(event.type)?.forEach((handler) => handler(event))
        },
    }
    const localStorage = {
        getItem: (key) => (storage.has(key) ? storage.get(key) : null),
        setItem: (key, value) => storage.set(key, String(value)),
        removeItem: (key) => storage.delete(key),
        clear: () => storage.clear(),
    }
    const subscriptions = []
    const exports = {}
    vm.runInNewContext(outputText, {
        exports,
        Event,
        window,
        localStorage,
        require: (specifier) => {
            if (specifier === '@fullstack-starter/shared/workspace-panel') return panel
            if (specifier === '@fullstack-starter/shared') return shared
            if (specifier === './platform') return { isDesktop: desktop }
            if (specifier === 'react') {
                return {
                    useEffect() {},
                    useState: (initial) => [initial, () => {}],
                    useSyncExternalStore(subscribe, getSnapshot) {
                        subscriptions.push(subscribe(() => {}))
                        return getSnapshot()
                    },
                }
            }
            throw new Error(`Unexpected dependency: ${specifier}`)
        },
    })
    return { exports, localStorage, subscriptions }
}

test('normalizeOverlayOpacity clamps to 30..100, rounds to tens, and defaults invalid values', () => {
    const {
        exports: { normalizeOverlayOpacity },
    } = loadDesktopModule()
    assert.equal(normalizeOverlayOpacity(undefined), 80)
    assert.equal(normalizeOverlayOpacity(null), 80)
    assert.equal(normalizeOverlayOpacity('70'), 80)
    assert.equal(normalizeOverlayOpacity(Number.NaN), 80)
    assert.equal(normalizeOverlayOpacity(Number.POSITIVE_INFINITY), 80)
    assert.equal(normalizeOverlayOpacity(0), 30)
    assert.equal(normalizeOverlayOpacity(29), 30)
    assert.equal(normalizeOverlayOpacity(64), 60)
    assert.equal(normalizeOverlayOpacity(65), 70)
    assert.equal(normalizeOverlayOpacity(100), 100)
    assert.equal(normalizeOverlayOpacity(180), 100)
})

test('normalizeOverlay whitelists fields, deduplicates metrics in order, and returns fresh arrays', () => {
    const {
        exports: { normalizeOverlay },
    } = loadDesktopModule()
    const defaults = {
        metrics: ['fps', 'cpu', 'gpu', 'memory', 'temperature'],
        position: 'top-left',
        size: 'Standard',
        color: 'green',
        layout: 'vertical',
        opacity: 80,
        graphs: false,
        metricScope: 'system',
    }
    const first = normalizeOverlay(undefined)
    assert.deepEqual(structuredClone(first), defaults)
    first.metrics.push('network')
    assert.deepEqual(structuredClone(normalizeOverlay(null)), defaults)

    assert.deepEqual(
        structuredClone(
            normalizeOverlay({
                metrics: ['power', 'cpu', 'unknown', 'cpu', 42, 'network'],
                position: 'bottom-left',
                size: 'ExtraLarge',
                color: 'yellow',
                layout: 'horizontal',
                opacity: 46,
                graphs: true,
                metricScope: 'app',
            }),
        ),
        {
            metrics: ['power', 'cpu', 'network'],
            position: 'bottom-left',
            size: 'Standard',
            color: 'yellow',
            layout: 'horizontal',
            opacity: 50,
            graphs: true,
            metricScope: 'app',
        },
    )
    assert.equal(normalizeOverlay({ metricScope: 'unknown' }).metricScope, 'system')
    assert.deepEqual(Array.from(normalizeOverlay({ metrics: [] }).metrics), [])
})

test('desktop preferences persist and sanitize overlay settings alongside corrupted storage fallbacks', () => {
    const {
        exports: { saveDesktopPreferences, useDesktopPreferences },
        localStorage,
    } = loadDesktopModule()
    const base = useDesktopPreferences('user-1')
    assert.equal(base.overlay.position, 'top-left')

    saveDesktopPreferences('user-1', {
        ...base,
        overlay: {
            metrics: ['gpu', 'fps'],
            position: 'top-right',
            size: 'Large',
            color: 'orange',
            layout: 'horizontal',
            opacity: 90,
            graphs: true,
            metricScope: 'app',
        },
    })
    assert.deepEqual(structuredClone(useDesktopPreferences('user-1').overlay), {
        metrics: ['gpu', 'fps'],
        position: 'top-right',
        size: 'Large',
        color: 'orange',
        layout: 'horizontal',
        opacity: 90,
        graphs: true,
        metricScope: 'app',
    })

    localStorage.setItem('nodestats:desktop:user-1', '{invalid-json')
    assert.equal(useDesktopPreferences('user-1').overlay.opacity, 80)
})

test('useOverlayStatus tracks initial status and live collection updates from Electron', async () => {
    let listener
    const {
        exports: { useOverlayStatus },
        subscriptions,
    } = loadDesktopModule({
        platform: {
            overlayStatus: async () => ({ running: false, supported: true, collecting: false }),
            onOverlayStatus: (cb) => {
                listener = cb
                return () => {
                    listener = undefined
                }
            },
        },
    })

    assert.equal(useOverlayStatus(), undefined)
    await Promise.resolve()
    assert.deepEqual(useOverlayStatus(), { running: false, supported: true, collecting: false })

    listener({ running: true, supported: true, collecting: true })
    assert.deepEqual(useOverlayStatus(), { running: true, supported: true, collecting: true })

    for (const unsubscribe of subscriptions) unsubscribe()
    assert.equal(listener, undefined)
})

test('trayMetrics and overlayMetrics place network directly below memory metrics', () => {
    const {
        exports: { trayMetrics, overlayMetrics },
    } = loadDesktopModule()
    assert.deepEqual(Array.from(trayMetrics), [
        'cpu',
        'gpu',
        'memory',
        'network',
        'power',
        'temperature',
        'storage',
        'system',
    ])
    assert.deepEqual(Array.from(overlayMetrics), [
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
    ])
})
