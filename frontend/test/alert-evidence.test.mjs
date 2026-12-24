import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import test from 'node:test'
import { extractAlertEvidence } from '@fullstack-starter/shared'
import { loadTsModule } from './ts-graph.mjs'

const monitor = new URL('../src/components/monitor/', import.meta.url)
const replacements = {
    '@/lib/native/desktop': { desktopPlatform: () => undefined, localNodeId: 'this-machine' },
}
const { default: AlertEvidenceBlock } = loadTsModule(new URL('AlertEvidenceBlock.tsx', monitor), replacements)
const model = loadTsModule(new URL('alert-evidence-model.ts', monitor), replacements)
const savedView = loadTsModule(new URL('saved-view.ts', monitor), replacements)
const presentation = loadTsModule(new URL('event-presentation.ts', monitor), replacements)

const NODE = '6f1a2b3c-4d5e-4f60-8a7b-9c0d1e2f3a4b'
const BASE = 'https://nodestats.test'
const alertAt = Date.parse('2026-12-24T10:00:00.000Z')

function evidence(overrides = {}) {
    const parsed = extractAlertEvidence({
        evidence: {
            kind: 'evidence',
            collectedAt: '2026-12-24T10:00:01.000Z',
            resource: 'cpu',
            topProcesses: [
                { name: 'ffmpeg', cpuPercent: 612, memoryBytes: 0, diskBytes: 0, networkBytes: 0, instances: 4 },
                { name: 'postgres', cpuPercent: 88, memoryBytes: 0, diskBytes: 0, networkBytes: 0 },
            ],
            recentChanges: [
                {
                    kind: 'containerRestart',
                    at: '2026-12-24T09:54:00.000Z',
                    summary: 'container api updated 1.4.2 → 1.5.0',
                    subject: 'api',
                },
            ],
            ...overrides,
        },
    })
    assert.ok(parsed, 'fixture is valid evidence')
    return parsed
}

function render(overrides = {}) {
    return renderToStaticMarkup(
        createElement(AlertEvidenceBlock, {
            evidence: evidence(),
            alertAt,
            historyHref: model.alertHistoryHref({ id: NODE, name: 'web-1' }, false, alertAt),
            timelineHref: '?' + model.alertTimelineQuery(NODE, alertAt, alertAt + 3_600_000),
            ...overrides,
        }),
    )
}

test('evidence shows Top processes with their metric and instance count, and Shortly before changes', () => {
    const html = render()
    assert.match(html, />Top</)
    assert.match(html, />Shortly before</)
    assert.match(html, /612% CPU · 4 instances/)
    assert.match(html, /88% CPU/)
    assert.match(html, /6 min before · container api updated 1.4.2 → 1.5.0/)
})

test('evidence never says "caused by"', () => {
    const html = render({ evidence: evidence({ staleAgeSeconds: 300 }) })
    assert.doesNotMatch(html.toLowerCase(), /caused by/)
})

test('the metric follows the resource of the rule', () => {
    const memory = evidence({
        resource: 'memory',
        topProcesses: [{ name: 'java', cpuPercent: 1, memoryBytes: 4_294_967_296, diskBytes: 0, networkBytes: 0 }],
        recentChanges: [],
    })
    assert.match(render({ evidence: memory }), /4 GiB memory/)
    const network = evidence({
        resource: 'network',
        topProcesses: [{ name: 'torrent', cpuPercent: 0, memoryBytes: 0, diskBytes: 0, networkBytes: 2048 }],
        recentChanges: [],
    })
    assert.match(render({ evidence: network }), /2 KiB network/)
})

test('an offline node shows the age of its last known data', () => {
    const offline = evidence({ staleAgeSeconds: 300, recentChanges: [] })
    const html = render({ evidence: offline })
    assert.match(html, /Last known 5 min before going offline/)
    assert.doesNotMatch(html, /Shortly before/)
})

test('a live alert without a stale age shows no offline sentence', () => {
    assert.doesNotMatch(render(), /going offline/)
})

test('untrusted names and summaries render as plain text', () => {
    const hostile = evidence({
        topProcesses: [
            {
                name: 'evil\u0007\n**bold** <img src=x onerror=alert(1)> [x](javascript:alert(1)) \u202Eabc',
                cpuPercent: 5,
                memoryBytes: 0,
                diskBytes: 0,
                networkBytes: 0,
            },
        ],
        recentChanges: [
            {
                kind: 'command',
                at: '2026-12-24T09:59:00.000Z',
                summary: '# Heading\u0000 <script>alert(1)</script>\r\nnext line',
            },
        ],
    })
    const html = render({ evidence: hostile })
    assert.doesNotMatch(html, /<img/)
    assert.doesNotMatch(html, /<script/)
    assert.doesNotMatch(html, /[\p{Cc}\p{Cf}]/u)
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
    assert.match(html, /\*\*bold\*\*/)
    assert.match(html, /# Heading &lt;script&gt;alert\(1\)&lt;\/script&gt; next line/)
})

test('plainText strips control and invisible characters, collapses whitespace and truncates', () => {
    assert.equal(model.plainText('a\u0000b\u202Ec\n\td', 120), 'a b c d')
    assert.equal(model.plainText('  spaced   out  ', 120), 'spaced out')
    const long = model.plainText('x'.repeat(300), 120)
    assert.equal(long.length, 120)
    assert.ok(long.endsWith('…'))
})

test('the History link opens the Task Manager History tab at the alert time', () => {
    const href = model.alertHistoryHref({ id: NODE, name: 'web-1' }, false, alertAt)
    const url = new URL(href, BASE)
    assert.equal(url.pathname, '/tasks')
    assert.equal(url.searchParams.get('node'), NODE)
    assert.equal(url.searchParams.get('name'), 'web-1')
    assert.equal(url.searchParams.get('tab'), 'history')
    assert.equal(url.searchParams.get('at'), '2026-12-24T10:00:00.000Z')
    assert.equal(url.searchParams.get('local'), null)
})

test('the History link of this machine asks the Task Manager for the local node', () => {
    const href = model.alertHistoryHref({ id: 'this-machine', name: 'Studio' }, true, alertAt)
    const url = new URL(href, BASE)
    assert.equal(url.searchParams.get('local'), '1')
    assert.equal(url.searchParams.get('tab'), 'history')
    assert.equal(url.searchParams.get('at'), '2026-12-24T10:00:00.000Z')
})

test('the timeline link shows the events view fifteen minutes either side of the alert', () => {
    const params = new URLSearchParams(model.alertTimelineQuery(NODE, alertAt, alertAt + 3_600_000))
    assert.equal(params.get('node'), NODE)
    assert.equal(params.get('view'), 'events')
    assert.deepEqual(savedView.readViewRange(params), {
        from: '2026-12-24T09:45:00.000Z',
        to: '2026-12-24T10:15:00.000Z',
    })
})

test('the timeline end does not go past the current time', () => {
    const params = new URLSearchParams(model.alertTimelineQuery(NODE, alertAt, alertAt + 60_000))
    assert.deepEqual(savedView.readViewRange(params), {
        from: '2026-12-24T09:45:00.000Z',
        to: '2026-12-24T10:01:00.000Z',
    })
})

test('the block renders the History and timeline actions', () => {
    const html = render()
    assert.match(html, /href="\/tasks\?[^"]*tab=history[^"]*"/)
    assert.match(html, />Open History at /)
    assert.match(html, /href="\?node=[^"]*view=events/)
    assert.match(html, />Show timeline</)
})

test('without a timeline link, the timeline action is a button', () => {
    const html = renderToStaticMarkup(
        createElement(AlertEvidenceBlock, {
            evidence: evidence(),
            alertAt,
            historyHref: '/tasks?node=x',
            onShowTimeline: () => {},
        }),
    )
    assert.match(html, /<button[^>]*>Show timeline<\/button>/)
})

test('host events carry the validated evidence of their alert and drop malformed evidence', () => {
    const valid = {
        evidence: {
            kind: 'evidence',
            collectedAt: '2026-12-24T10:00:01.000Z',
            resource: 'cpu',
            topProcesses: [{ name: 'ffmpeg', cpuPercent: 612, memoryBytes: 0, diskBytes: 0, networkBytes: 0 }],
            recentChanges: [],
        },
    }
    const presented = presentation.presentHostEvents({
        events: [
            { id: 'alert:open:good', at: alertAt, kind: 'alert', message: 'Firing · CPU 97%.', data: valid },
            {
                id: 'alert:open:bad',
                at: alertAt + 1,
                kind: 'alert',
                message: 'Firing · RAM 91%.',
                data: { evidence: 'x' },
            },
        ],
        gaps: [],
        start: alertAt - 3_600_000,
        end: alertAt + 3_600_000,
        host: NODE,
        includeAlerts: true,
    })
    const good = presented.find((event) => event.id === 'alert:open:good')
    const bad = presented.find((event) => event.id === 'alert:open:bad')
    assert.equal(good.evidence.topProcesses[0].name, 'ffmpeg')
    assert.equal(bad.evidence, undefined)
})
