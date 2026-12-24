process.env.NEXT_PUBLIC_NODESTATS_DESKTOP = 'true'

import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsModule } from './ts-graph.mjs'

const src = new URL('../src/', import.meta.url)
const { formatBacklogDuration, formatBacklogStatus, formatBackfillNote, formatBackfillNotes } = loadTsModule(
    new URL('components/monitor/backlog-status.ts', src),
)
const { AgentSettingsBody } = loadTsModule(new URL('components/desktop/AgentSettings.tsx', src))

test('formatBacklogDuration and formatBacklogStatus format hours, minutes, and hide when empty', () => {
    const now = Date.parse('2026-12-24T17:00:00Z')
    assert.equal(formatBacklogStatus(undefined, now), null)
    assert.equal(formatBacklogStatus({ pendingSegments: 0, pendingSamples: 0 }, now), null)

    assert.equal(
        formatBacklogDuration(
            { pendingSegments: 10, pendingSamples: 180, oldestAt: '2026-12-24T14:00:00Z', uploading: true },
            now,
        ),
        '3 h',
    )
    assert.equal(
        formatBacklogStatus(
            { pendingSegments: 10, pendingSamples: 180, oldestAt: '2026-12-24T14:00:00Z', uploading: true },
            now,
        ),
        'Uploading 3 h of stored readings',
    )
    assert.equal(
        formatBacklogStatus(
            { pendingSegments: 2, pendingSamples: 30, oldestAt: '2026-12-24T16:45:00Z', uploading: true },
            now,
        ),
        'Uploading 15 min of stored readings',
    )
    assert.equal(
        formatBacklogStatus(
            { pendingSegments: 1, pendingSamples: 1, oldestAt: '2026-12-24T16:59:50Z', uploading: true },
            now,
        ),
        'Uploading 1 min of stored readings',
    )
    // Fallback to pendingSamples * 10s when oldestAt is absent.
    assert.equal(
        formatBacklogStatus({ pendingSegments: 2, pendingSamples: 120 }, now),
        'Uploading 20 min of stored readings',
    )
})

test('formatBackfillNote and formatBackfillNotes merge contiguous windows and render HH:MM text', () => {
    assert.equal(
        formatBackfillNote({ from: '2026-12-24T14:02:00Z', to: '2026-12-24T17:10:00Z', samples: 120 }, 'UTC'),
        'Readings of 14:02 to 17:10 were delivered later',
    )
    // Midnight formats as 00:05, never 24:05.
    assert.equal(
        formatBackfillNote({ from: '2026-12-24T00:05:00Z', to: '2026-12-24T01:00:00Z', samples: 10 }, 'UTC'),
        'Readings of 00:05 to 01:00 were delivered later',
    )
    const notes = formatBackfillNotes(
        [
            { from: '2026-12-24T14:02:00Z', to: '2026-12-24T14:07:00Z', samples: 30 },
            { from: '2026-12-24T14:08:00Z', to: '2026-12-24T14:15:00Z', samples: 30 },
            { from: '2026-12-24T16:00:00Z', to: '2026-12-24T16:10:00Z', samples: 30 },
        ],
        'UTC',
    )
    assert.deepEqual(notes, [
        {
            key: '2026-12-24T14:02:00.000Z/2026-12-24T14:15:00.000Z',
            text: 'Readings of 14:02 to 14:15 were delivered later',
        },
        {
            key: '2026-12-24T16:00:00.000Z/2026-12-24T16:10:00.000Z',
            text: 'Readings of 16:00 to 16:10 were delivered later',
        },
    ])
    assert.deepEqual(formatBackfillNotes(undefined, 'UTC'), [])
})

test('AgentSettings renders Outage backlog enabled switch and max size MB stepper', () => {
    const state = {
        schemaVersion: 1,
        stateDir: '/tmp/nodestats',
        entry: 'desktop-local',
        files: {
            overlay: { path: '/tmp/nodestats/desktop-settings.toml', state: 'loaded', invalidReason: null },
            file: { path: '/tmp/nodestats/config.toml', state: 'missing', invalidReason: null },
        },
        envInvalidReason: null,
        policy: { readOnly: false, invalidReason: null, revision: 'a'.repeat(64) },
        limits: {
            uptime: {
                maxChecks: 10,
                nameMaxChars: 40,
                intervalSecs: { min: 10, max: 300, default: 60 },
                timeoutSecs: { min: 1, max: 30, default: 5 },
                failureThreshold: { min: 1, max: 10, default: 3 },
            },
        },
        keys: [
            {
                key: 'backlog.enabled',
                group: 'backlog',
                kind: 'bool',
                editable: true,
                locked: false,
                restartRequired: false,
                raisesPrivilegeWhen: null,
                layers: { overlay: true, file: null, env: null, flag: null },
                effective: true,
                source: 'overlay',
            },
            {
                key: 'backlog.max_mb',
                group: 'backlog',
                kind: 'mb',
                editable: true,
                locked: false,
                restartRequired: false,
                raisesPrivilegeWhen: null,
                layers: { overlay: 128, file: null, env: null, flag: null },
                effective: 128,
                source: 'overlay',
                bounds: { min: 1, max: 4096, default: 64 },
            },
        ],
        uptimeRejected: [],
    }
    const html = renderToStaticMarkup(
        createElement(AgentSettingsBody, {
            view: {
                status: 'ready',
                state,
                paired: null,
                busy: false,
                errors: [],
                notices: [],
                apply: async () => true,
            },
        }),
    )
    assert.match(html, /Outage backlog/)
    assert.match(html, /Buffer readings during outages/)
    assert.match(html, /Maximum backlog size/)
    assert.match(html, /Between 1 and 4096 MB, 64 by default\./)
})
