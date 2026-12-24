process.env.NEXT_PUBLIC_NODESTATS_DESKTOP = 'true'

import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsModule } from './ts-graph.mjs'

const src = new URL('../src/', import.meta.url)
const monitor = new URL('components/monitor/', src)
const stylesheets = { './insights.css': {}, './service-map.css': {}, './workload-deep.css': {}, './hardware.css': {} }

const model = loadTsModule(new URL('components/desktop/agent-settings-model.ts', src))
const { AgentSettingsBody } = loadTsModule(new URL('components/desktop/AgentSettings.tsx', src))
const optIn = loadTsModule(new URL('insights/opt-in.ts', monitor))
const { SectionGapNotice } = loadTsModule(new URL('insights/InsightParts.tsx', monitor), stylesheets)
const { describeTraffic } = loadTsModule(new URL('service-map/map-traffic.ts', monitor), stylesheets)
const DeepImages = loadTsModule(new URL('workload-deep/DeepImages.tsx', monitor), stylesheets).default
const { agentSettingsHref } = loadTsModule(new URL('lib/native/agent-settings.ts', src))

const REVISION_A = 'a'.repeat(64)
const REVISION_B = 'b'.repeat(64)

const key = (name, group, overrides = {}) => ({
    key: name,
    group,
    kind: 'bool',
    editable: true,
    locked: false,
    restartRequired: false,
    raisesPrivilegeWhen: null,
    layers: { overlay: null, file: null, env: null, flag: null },
    effective: false,
    source: 'default',
    ...overrides,
})

const bounds = { min: 11, max: 222, default: 33 }
const limits = {
    uptime: {
        maxChecks: 7,
        nameMaxChars: 12,
        intervalSecs: bounds,
        timeoutSecs: { min: 2, max: 44, default: 5 },
        failureThreshold: { min: 1, max: 9, default: 3 },
    },
}

const settingsState = (keys, overrides = {}) => ({
    schemaVersion: 1,
    stateDir: '/tmp/nodestats',
    entry: 'desktop-local',
    files: {
        overlay: { path: '/tmp/nodestats/desktop-settings.toml', state: 'missing', invalidReason: null },
        file: { path: '/tmp/nodestats/config.toml', state: 'missing', invalidReason: null },
    },
    envInvalidReason: null,
    policy: { readOnly: false, invalidReason: null, revision: REVISION_A },
    limits,
    keys,
    uptimeRejected: [],
    ...overrides,
})

const view = (state, overrides = {}) => ({
    status: 'ready',
    state,
    paired: null,
    busy: false,
    errors: [],
    notices: [],
    apply: async () => true,
    ...overrides,
})

const markup = (element) => renderToStaticMarkup(element)
const body = (state, overrides) => markup(createElement(AgentSettingsBody, { view: view(state, overrides) }))
const labelOf = (html, text) => html.split('<label').find((chunk) => chunk.includes(text)) ?? ''
const withShell = (platform, run) => {
    const previous = globalThis.window
    globalThis.window = { nodeStatsDesktop: platform }
    try {
        return run()
    } finally {
        globalThis.window = previous
    }
}

const baseKeys = [
    key('allow_network_inventory', 'network'),
    key('allow_vpn_inventory', 'network'),
    key('allow_audit_events', 'audit'),
    key('medium_interval_secs', 'sampling', { kind: 'seconds', bounds: { min: 5, max: 90, default: 15 } }),
]

test('a key that config.toml pins is shown locked with where to change it and cannot be edited', () => {
    const html = body(
        settingsState([
            key('allow_network_inventory', 'network'),
            key('allow_vpn_inventory', 'network', { locked: true, source: 'file', effective: true }),
            key('allow_audit_events', 'audit', { locked: true, source: 'env', effective: true }),
            key('audit.include_sources', 'audit', { locked: true, source: 'flag', effective: false }),
        ]),
    )
    assert.match(labelOf(html, 'VPN and mesh inventory'), /disabled=""/)
    assert.match(html, /Pinned in config\.toml\. Edit it there\./)
    assert.match(html, /Pinned by an environment variable of the agent\./)
    assert.match(html, /Pinned by a command line switch of the agent\./)
    assert.doesNotMatch(labelOf(html, 'Listening ports'), /disabled=""/)
    assert.match(html, /data-source="file"/)
})

test('lockedNotice names the source and stays silent for a key the app owns', () => {
    assert.equal(model.lockedNotice(key('a', 'network', { locked: false, source: 'overlay' })), undefined)
    assert.equal(
        model.lockedNotice(key('a', 'network', { locked: true, source: 'file' })),
        'Pinned in config.toml. Edit it there.',
    )
    assert.equal(model.isEditable(key('a', 'network', { locked: true })), false)
    assert.equal(model.isEditable(key('a', 'management', { editable: false })), false)
    assert.equal(model.isEditable(key('a', 'network')), true)
})

test('the task and workload switches are reported with their source and offer no checkbox', () => {
    const html = body(
        settingsState([
            key('allow_task_management', 'management', {
                editable: false,
                effective: true,
                source: 'flag',
                locked: false,
            }),
            key('allow_workload_management', 'management', { editable: false, effective: false }),
        ]),
    )
    assert.match(html, /Task management/)
    assert.match(html, /<b>On<\/b>/)
    assert.match(html, /<b>Off<\/b>/)
    assert.match(html, /command line/)
    assert.doesNotMatch(html, /type="checkbox"/)
})

test('a stored change reads as applying, and the banner says so', () => {
    const state = settingsState(baseKeys)
    assert.match(body(state, { phase: 'applying' }), /data-phase="applying"[^>]*>Applying/)
    assert.match(body(state, { phase: 'applied' }), /data-phase="applied"[^>]*>Applied/)
    assert.match(body(state, { phase: 'unconfirmed' }), /has not confirmed it yet/)
    assert.doesNotMatch(body(state), /data-phase/)
})

test('a change of a grant is applying until the agent reports the new policy revision', () => {
    const pending = { startedAt: 1_000, previousRevision: REVISION_A, targetRevision: REVISION_B }
    assert.equal(model.applyPhase(pending, REVISION_A, 2_000), 'applying')
    assert.equal(model.applyPhase(pending, undefined, 2_000), 'applying')
    assert.equal(model.applyPhase(pending, REVISION_B, 2_000), 'applied')
    assert.equal(model.applyPhase(pending, REVISION_A, 1_000 + model.APPLY_CONFIRM_TIMEOUT_MS), 'unconfirmed')
})

test('a change that leaves the policy revision alone counts as applied after the agent reloaded', () => {
    const pending = { startedAt: 1_000, previousRevision: REVISION_A, targetRevision: REVISION_A }
    assert.equal(model.applyPhase(pending, REVISION_A, 1_000 + model.APPLY_SETTLE_MS - 1), 'applying')
    assert.equal(model.applyPhase(pending, REVISION_A, 1_000 + model.APPLY_SETTLE_MS), 'applied')
})

test('pendingOf waits for the revision of the stored state', () => {
    const result = {
        ok: true,
        clamped: [],
        previousRevision: { local: REVISION_A, paired: null },
        local: settingsState([], { policy: { readOnly: false, invalidReason: null, revision: REVISION_B } }),
    }
    assert.deepEqual(model.pendingOf(result, 5), {
        startedAt: 5,
        previousRevision: REVISION_A,
        targetRevision: REVISION_B,
    })
})

test('the policy revision is read from the capability report of the local snapshot', () => {
    const policy = Object.fromEntries(
        [
            'taskManagement',
            'workloadManagement',
            'dockerControl',
            'kubernetesControl',
            'processKill',
            'logRead',
            'benchmark',
            'updater',
            'cleanup',
            'serviceControl',
            'remoteExec',
            'networkInventory',
            'vpnInventory',
            'auditEvents',
            'trafficSummary',
            'startupInventory',
        ].map((name) => [name, false]),
    )
    const report = {
        version: 1,
        agentVersion: '0.3.0',
        policyRevision: REVISION_B,
        readOnly: false,
        policy,
        engines: { docker: 'available', kubernetes: 'unavailable', processes: 'available' },
        reportedAt: '2026-12-15T09:00:00.000000Z',
    }
    assert.equal(
        model.reportedRevision({
            capabilities: { status: 'ok', payload: report, collectedAt: '2026-12-15T09:00:00.000Z' },
        }),
        REVISION_B,
    )
    assert.equal(model.reportedRevision({ capabilities: { status: 'stale', payload: report } }), undefined)
    assert.equal(model.reportedRevision(undefined), undefined)
})

test('numeric ranges and the uptime limits come from the settings, never from the page', () => {
    const html = body(
        settingsState([
            ...baseKeys,
            key('uptime.check', 'uptime', {
                kind: 'list',
                effective: [{ name: 'api', kind: 'http', target: 'https://example.com' }],
            }),
        ]),
    )
    assert.match(html, /Between 5 and 90 seconds, 15 by default\./)
    assert.match(html, /1 of 7 checks/)
    assert.match(html, /maxLength="12"/)
    assert.match(html, /placeholder="every 33 s"/)
    assert.match(html, /title="Interval, 11 to 222 seconds, 33 by default"/)
})

test('field errors of the agent are shown at the key, and uptime errors at their row', () => {
    const html = body(
        settingsState([
            ...baseKeys,
            key('uptime.check', 'uptime', {
                kind: 'list',
                effective: [
                    { name: 'one', kind: 'tcp', target: 'a:1' },
                    { name: 'two', kind: 'tcp', target: 'b:2' },
                ],
            }),
        ]),
        {
            errors: [
                { key: 'medium_interval_secs', reason: 'not a number the agent accepts' },
                { key: 'uptime.check[1]', reason: 'the target is not a host and port' },
                { key: 'uptime.check[0].interval_s', reason: 'raised to the minimum' },
            ],
        },
    )
    assert.match(html, /not a number the agent accepts/)
    const rows = html.split('data-testid="uptime-row"')
    assert.match(rows[1], /interval_s: raised to the minimum/)
    assert.doesNotMatch(rows[1], /not a host and port/)
    assert.match(rows[2], /the target is not a host and port/)
})

test('rows of the editor are checked for what the page can know, and numbers stay with the agent', () => {
    const draft = { ...model.EMPTY_CHECK, name: 'api', target: 'https://example.com', interval: '1' }
    assert.equal(model.draftProblem(draft, limits.uptime), undefined)
    assert.match(model.draftProblem({ ...draft, name: ' ' }, limits.uptime), /name/)
    assert.match(model.draftProblem({ ...draft, name: 'x'.repeat(13) }, limits.uptime), /12 characters/)
    assert.match(model.draftProblem({ ...draft, interval: 'often' }, limits.uptime), /whole numbers/)
    assert.deepEqual(model.checkOf({ ...draft, interval: '60', allowPrivate: true }), {
        name: 'api',
        kind: 'http',
        target: 'https://example.com',
        interval_s: 60,
        allow_private: true,
    })
})

test('patches have the shape of the settings file', () => {
    assert.deepEqual(model.patchFor('allow_vpn_inventory', true), { allow_vpn_inventory: true })
    assert.deepEqual(model.patchFor('vpn.wireguard', false), { vpn: { wireguard: false } })
    assert.deepEqual(model.patchFor('registry_check.enabled', null), { registry_check: { enabled: null } })
    assert.deepEqual(model.checksPatch([]), { uptime: null })
    assert.deepEqual(model.nutPatch({ host: ' ', port: '', ups: '' }), { nut: null })
    assert.deepEqual(model.nutPatch({ host: 'ups.lan', port: '', ups: 'main' }), {
        nut: { host: 'ups.lan', port: null, ups: 'main' },
    })
})

test('every notice for the local machine points at the group that switches its reading on', () => {
    const input = (capability, flag = 'off') => ({
        section: undefined,
        capability,
        flag,
        subject: 'Section',
        deniedHint: 'denied',
        unsupportedHint: 'unsupported',
        localAgent: { platform: 'darwin' },
    })
    assert.equal(optIn.explainMissingSection(input('networkInventory')).settings, 'network')
    assert.equal(optIn.explainMissingSection(input('vpnInventory')).settings, 'network')
    assert.equal(optIn.explainMissingSection(input('trafficSummary', 'unreported')).settings, 'network')
    assert.equal(optIn.explainMissingSection(input('auditEvents')).settings, 'audit')
    assert.equal(optIn.explainMissingSection(input('auditEvents', 'on')).settings, undefined)
    assert.equal(optIn.explainMissingSection({ ...input('auditEvents'), localAgent: undefined }).settings, undefined)
})

test('the gap notice offers Enable in Settings only in a desktop shell that has the agent settings', () => {
    const explanation = optIn.explainMissingSection({
        section: undefined,
        capability: 'vpnInventory',
        flag: 'off',
        subject: 'VPN inventory',
        deniedHint: 'denied',
        unsupportedHint: 'unsupported',
        localAgent: { platform: 'darwin' },
    })
    const render = () => markup(createElement(SectionGapNotice, { explanation }))
    const withBridge = withShell({ agentSettings: {} }, render)
    assert.match(withBridge, new RegExp(`href="${agentSettingsHref('network')}"`))
    assert.match(withBridge, /Enable in Settings/)
    assert.match(withBridge, /config\.toml/)
    assert.doesNotMatch(withShell({}, render), /Enable in Settings/)
    assert.doesNotMatch(withShell(undefined, render), /Enable in Settings/)
    const remote = optIn.explainMissingSection({
        section: undefined,
        capability: 'vpnInventory',
        flag: 'off',
        subject: 'VPN inventory',
        deniedHint: 'denied',
        unsupportedHint: 'unsupported',
    })
    assert.doesNotMatch(
        withShell({ agentSettings: {} }, () => markup(createElement(SectionGapNotice, { explanation: remote }))),
        /Enable in Settings/,
    )
})

test('the Service Map note links to the settings for the local machine and no longer asks for a restart', () => {
    const unsupported = { access: 'unsupported', summary: null, stale: false }
    const note = (local) =>
        describeTraffic({ traffic: unsupported, flag: 'off', hasObserved: false, hasEdges: true, local })
    assert.equal(note(true).settings, 'network')
    assert.equal(note(false).settings, undefined)
    assert.equal(note(undefined).settings, undefined)
    assert.doesNotMatch(note(true).detail, /restart it/)
    assert.match(note(true).detail, /needs no restart/)
})

test('the image freshness notice links to its group on the local machine only', () => {
    const reading = { enabled: false }
    const render = (local) =>
        withShell({ agentSettings: {} }, () =>
            markup(createElement(DeepImages, { reading, images: [], mapped: undefined, nowMs: 0, local })),
        )
    assert.match(render(true), /href="\/desktop#agent-settings-image-freshness"/)
    assert.doesNotMatch(render(false), /Enable in Settings/)
    assert.match(render(false), /registry_check\.enabled/)
})

test('anchors match the ids of the groups and ignore other fragments', () => {
    assert.equal(model.anchorOf('#agent-settings-uptime'), 'agent-settings-uptime')
    assert.equal(model.anchorOf('agent-settings'), 'agent-settings')
    assert.equal(model.anchorOf('#energy'), undefined)
    assert.equal(model.anchorOf('#agent-settings-unknown'), undefined)
    const html = body(settingsState([...baseKeys, key('uptime.check', 'uptime', { kind: 'list', effective: [] })]))
    assert.match(html, /id="agent-settings-uptime"/)
    assert.match(html, /id="agent-settings-network"/)
})

test('a shell without the settings bridge renders nothing', () => {
    assert.equal(markup(createElement(AgentSettingsBody, { view: view(undefined, { status: 'unavailable' }) })), '')
})
