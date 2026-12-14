import test from 'node:test'
import assert from 'node:assert/strict'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/insights/', import.meta.url)
const load = (name) => loadTsModule(new URL(name, dir), {})

const palette = load('insights-palette.ts')
const navigation = load('panel-navigation.ts')

const NODE = { id: 'node-1', name: 'edge-01' }
const PANEL_TITLES = [
    'Listening ports',
    'VPN and mesh',
    'Audit events',
    'Uptime and TLS',
    'Drift log',
    'Service map',
    'Workload deep detail',
]

function recorder({ workloadOpen = false, capabilities = undefined } = {}) {
    const calls = []
    const source = {
        node: NODE,
        folderName: 'Production',
        capabilities,
        workloadOpen: () => workloadOpen,
        openView: (view) => calls.push(['view', view]),
        scrollTo: (title) => calls.push(['scroll', title]),
    }
    return { calls, entries: palette.insightPanelEntries(source) }
}

test('every insight panel has an entry with a stable id scoped to the node', () => {
    const { entries } = recorder()
    assert.equal(entries.length, palette.INSIGHT_PANELS.length)
    assert.deepEqual(
        entries.map(({ id }) => id),
        palette.INSIGHT_PANELS.map(({ definition }) => `panel:${definition.id}:node-1`),
    )
    assert.equal(new Set(entries.map(({ id }) => id)).size, entries.length)
    assert.ok(
        entries.every(
            ({ badge, subtitle, kind }) =>
                badge === palette.INSIGHT_PALETTE_BADGE && subtitle === 'edge-01 · Production' && kind === 'view',
        ),
    )
})

test('the titles of the entries are the titles of the registered panels', () => {
    const titles = recorder().entries.map(({ title }) => title)
    for (const title of PANEL_TITLES) assert.ok(titles.includes(title), title)
})

test('a view panel opens its own host view', () => {
    const { calls, entries } = recorder()
    const entry = entries.find(({ id }) => id.startsWith('panel:listening-ports:'))
    assert.deepEqual(entry.availability(), { enabled: true })
    entry.run()
    assert.deepEqual(calls, [['view', 'section:listening-ports']])
})

test('a panel of the overview opens the overview and scrolls to the panel', () => {
    const { calls, entries } = recorder()
    entries.find(({ id }) => id.startsWith('panel:uptime-checks:')).run()
    assert.deepEqual(calls, [
        ['view', 'overview'],
        ['scroll', 'Uptime and TLS'],
    ])
})

test('the workload panel is only offered while a workload is open and then scrolls to it', () => {
    const closed = recorder()
    const closedEntry = closed.entries.find(({ id }) => id.startsWith('panel:workload-deep:'))
    const availability = closedEntry.availability()
    assert.equal(availability.enabled, false)
    assert.equal(availability.code, 'unsupported')
    assert.match(availability.reason, /Open a workload first/)
    const open = recorder({ workloadOpen: true })
    const openEntry = open.entries.find(({ id }) => id.startsWith('panel:workload-deep:'))
    assert.deepEqual(openEntry.availability(), { enabled: true })
    openEntry.run()
    assert.deepEqual(open.calls, [['scroll', 'Workload deep detail']])
})

test('every entry carries keywords that lead to its panel', () => {
    const { entries } = recorder()
    const keywordsOf = (prefix) => entries.find(({ id }) => id.startsWith(prefix)).keywords
    assert.ok(keywordsOf('panel:listening-ports:').includes('ports'))
    assert.ok(keywordsOf('panel:mesh-vpn:').includes('tailscale'))
    assert.ok(keywordsOf('panel:uptime-checks:').includes('certificate'))
    assert.ok(keywordsOf('panel:service-map:').includes('topology'))
    assert.ok(keywordsOf('panel:workload-deep:').includes('oom'))
})

const frames = (titles) => ({
    querySelectorAll: () =>
        titles.map((title) => ({
            getAttribute: (name) => (name === 'aria-label' ? title : null),
            scrollIntoView: () => {},
        })),
})

test('the frame of a panel is found by its title and nothing else matches', () => {
    const root = frames(['Drift log', 'Service map'])
    assert.equal(navigation.findPanelElement(root, 'Service map').getAttribute('aria-label'), 'Service map')
    assert.equal(navigation.findPanelElement(root, 'Uptime'), undefined)
})

function withAnimationFrames(run) {
    const queue = []
    const original = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame }
    globalThis.requestAnimationFrame = (callback) => queue.push(callback)
    globalThis.cancelAnimationFrame = (handle) => {
        queue[handle - 1] = () => {}
    }
    const step = () => queue.shift()?.()
    try {
        run({ step, pending: () => queue.length })
    } finally {
        globalThis.requestAnimationFrame = original.raf
        globalThis.cancelAnimationFrame = original.caf
    }
}

const environment = ({ root, now = () => 0, watch = () => () => {} }) => ({ root, now, watch })

test('scrolling waits for a lazily rendered panel and then scrolls once', () => {
    withAnimationFrames(({ step, pending }) => {
        const scrolled = []
        const elements = []
        const root = {
            querySelectorAll: () => elements,
        }
        navigation.scrollToPanel('Drift log', environment({ root }))
        step()
        step()
        assert.equal(pending(), 1)
        elements.push({
            getAttribute: () => 'Drift log',
            scrollIntoView: (options) => scrolled.push(options),
        })
        step()
        assert.deepEqual(scrolled, [{ block: 'start', behavior: 'smooth' }])
        assert.equal(pending(), 0)
    })
})

test('scrolling gives up after a bounded wait', () => {
    withAnimationFrames(({ step, pending }) => {
        const frameMs = 100
        let time = 0
        navigation.scrollToPanel('Missing', environment({ root: frames([]), now: () => time }))
        let steps = 0
        while (pending() > 0 && steps < navigation.MAX_SCROLL_WAIT_MS) {
            time += frameMs
            step()
            steps += 1
        }
        assert.equal(steps, navigation.MAX_SCROLL_WAIT_MS / frameMs)
    })
})

test('a cancelled scroll never runs', () => {
    withAnimationFrames(({ step }) => {
        const scrolled = []
        const root = {
            querySelectorAll: () => [{ getAttribute: () => 'Drift log', scrollIntoView: () => scrolled.push(1) }],
        }
        const cancel = navigation.scrollToPanel('Drift log', environment({ root }))
        cancel()
        step()
        assert.deepEqual(scrolled, [])
    })
})

function watchedScroll() {
    const scrolled = []
    const watchers = []
    const stopped = []
    const root = {
        querySelectorAll: () => [{ getAttribute: () => 'VPN and mesh', scrollIntoView: () => scrolled.push(1) }],
    }
    const watch = (element, onChange) => {
        watchers.push(onChange)
        return () => stopped.push(element)
    }
    return { scrolled, watchers, stopped, environment: environment({ root, watch }) }
}

test('the panel is scrolled to again whenever the layout around it changes while it settles', () => {
    withAnimationFrames(({ step }) => {
        const { scrolled, watchers, environment: env } = watchedScroll()
        navigation.scrollToPanel('VPN and mesh', env)
        step()
        assert.equal(scrolled.length, 1)
        assert.equal(watchers.length, 1)
        watchers[0]()
        watchers[0]()
        assert.equal(scrolled.length, 3)
    })
})

test('cancelling the scroll also stops watching the layout', () => {
    withAnimationFrames(({ step }) => {
        const { stopped, environment: env } = watchedScroll()
        const cancel = navigation.scrollToPanel('VPN and mesh', env)
        step()
        assert.equal(stopped.length, 0)
        cancel()
        assert.equal(stopped.length, 1)
    })
})

test('nothing is watched while the panel has not rendered', () => {
    withAnimationFrames(({ step }) => {
        const watchers = []
        const cancel = navigation.scrollToPanel(
            'Missing',
            environment({ root: frames([]), watch: (element, onChange) => watchers.push(onChange) }),
        )
        step()
        cancel()
        assert.equal(watchers.length, 0)
    })
})
