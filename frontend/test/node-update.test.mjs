import assert from 'node:assert/strict'
import test from 'node:test'
import * as shared from '@fullstack-starter/shared'
import { loadTs, plain } from './support/load-ts.mjs'
import { findElements, loadTsx, namedModule, renderTree, textContent } from './support/render-tsx.mjs'

const logic = loadTs(new URL('../src/components/monitor/node-update.ts', import.meta.url), {
    '@fullstack-starter/shared': shared,
})

const everything = {
    processKill: true,
    dockerControl: true,
    kubernetesControl: true,
    logRead: true,
    benchmark: false,
    updater: true,
    cleanup: false,
}
const capabilityView = (overrides = {}) => ({
    state: 'current',
    connected: true,
    agentVersion: '0.2.5',
    effective: everything,
    reasons: {},
    ...overrides,
})
const updaterOff = capabilityView({
    effective: { ...everything, updater: false },
    reasons: { updater: 'capabilityMissing' },
})
const updaterReadOnly = capabilityView({
    readOnly: true,
    effective: { ...everything, updater: false },
    reasons: { updater: 'readOnly' },
})
const staleView = capabilityView({
    state: 'stale',
    effective: Object.fromEntries(Object.keys(everything).map((key) => [key, false])),
    reasons: Object.fromEntries(Object.keys(everything).map((key) => [key, 'stale'])),
})

const job = (overrides = {}) => ({
    commandId: '3f6c1d2e-0a4b-4c1e-8f60-2f7f6a1b9c01',
    outcome: 'pending',
    requestedAt: '2026-03-01T12:00:00.000Z',
    ...overrides,
})

test('only agents that report a usable updater capability show the update action', () => {
    assert.deepEqual(plain(logic.updateGate(capabilityView())), { visible: true, enabled: true })
    assert.deepEqual(plain(logic.updateGate(undefined)), { visible: false, enabled: false })
    for (const state of ['legacy', 'unknown']) {
        assert.equal(logic.updateGate(capabilityView({ state })).visible, false, state)
    }
    assert.equal(logic.updateGate(updaterOff).visible, false)
})

test('a read-only, stale or disconnected agent shows the action disabled with the reason', () => {
    const readOnly = logic.updateGate(updaterReadOnly)
    assert.deepEqual(
        [readOnly.visible, readOnly.enabled, readOnly.reason],
        [true, false, 'The host is in read-only mode.'],
    )
    const stale = logic.updateGate(staleView)
    assert.deepEqual(
        [stale.visible, stale.enabled, stale.reason],
        [true, false, 'The host has not reported its capabilities recently.'],
    )
    const offline = logic.updateGate(capabilityView({ connected: false }))
    assert.deepEqual(
        [offline.visible, offline.enabled, offline.reason],
        [true, false, 'The agent is not connected over the control channel.'],
    )
})

test('the desktop app and container agents are never updated from the dashboard', () => {
    const base = { platform: 'linux', desktopApp: false, workload: null }
    assert.equal(logic.updateEligible(base), true)
    assert.equal(logic.updateEligible({ ...base, platform: 'macos', desktopApp: undefined }), true)
    assert.equal(logic.updateEligible({ ...base, desktopApp: true }), false)
    assert.equal(logic.updateEligible({ ...base, workload: 'web' }), false)
    assert.equal(logic.updateEligible({ ...base, platform: ' Docker ' }), false)
    assert.equal(logic.updateEligible({ ...base, platform: 'kubernetes' }), false)
    assert.equal(logic.nodeUpdateGate({ ...base, desktopApp: true }, capabilityView()).visible, false)
    assert.equal(logic.nodeUpdateGate(base, capabilityView()).enabled, true)
})

test('the typed release is validated and empty values fall back to the agent defaults', () => {
    assert.deepEqual(plain(logic.parseUpdateTarget({ channel: '', version: '' })), { ok: true, args: {} })
    assert.deepEqual(plain(logic.parseUpdateTarget({ channel: ' beta ', version: ' 1.2.3 ' })), {
        ok: true,
        args: { channel: 'beta', version: '1.2.3' },
    })
    assert.deepEqual(plain(logic.parseUpdateTarget({ channel: 'stable', version: '' })).args, { channel: 'stable' })
    for (const channel of ['https://example.test', '../beta', 'Beta', 'a b', '1beta', 'x'.repeat(33)]) {
        const result = logic.parseUpdateTarget({ channel, version: '' })
        assert.equal(result.ok, false, channel)
        assert.match(result.error, /channel/)
    }
    for (const version of ['1.2', '1.2.3-rc1', 'v1.2.3', 'latest', '01.2.3', 'http://example.test/agent']) {
        const result = logic.parseUpdateTarget({ channel: '', version })
        assert.equal(result.ok, false, version)
        assert.match(result.error, /version/)
    }
})

test('the command body carries the typed release and can never carry a URL', () => {
    const body = plain(logic.updateCommandBody({ channel: 'beta' }, '3f6c1d2e-0a4b-4c1e-8f60-2f7f6a1b9c01'))
    assert.deepEqual(body, {
        kind: 'selfUpdate',
        args: { channel: 'beta' },
        requestId: '3f6c1d2e-0a4b-4c1e-8f60-2f7f6a1b9c01',
    })
    assert.equal(shared.ControlCommandSubmitSchema.safeParse(body).success, true)
    const hostile = logic.parseUpdateTarget({ channel: 'https://example.test/agent', version: '' })
    assert.equal(hostile.ok, false)
})

test('every outcome of an update has its own summary and a rollback is not a success', () => {
    assert.deepEqual(plain(logic.summarizeUpdate(null)), { tone: 'idle', label: 'No update has been requested yet' })
    assert.equal(logic.summarizeUpdate(undefined).tone, 'idle')
    assert.deepEqual([logic.summarizeUpdate(job()).tone, logic.summarizeUpdate(job()).label], ['pending', 'Updating'])
    assert.deepEqual(plain(logic.summarizeUpdate(job({ outcome: 'succeeded' }))), { tone: 'success', label: 'Updated' })
    const rolledBack = logic.summarizeUpdate(
        job({ outcome: 'rolledBack', code: 'updateRolledBack', reason: 'Version 0.2.7 did not finish startup' }),
    )
    assert.deepEqual(plain(rolledBack), {
        tone: 'warning',
        label: 'Rolled back',
        detail: 'Version 0.2.7 did not finish startup',
    })
    assert.match(logic.summarizeUpdate(job({ outcome: 'rolledBack' })).detail, /previous version is running again/)
    assert.deepEqual(
        plain(logic.summarizeUpdate(job({ outcome: 'failed', reason: 'Update signature did not verify' }))),
        { tone: 'error', label: 'Update failed', detail: 'Update signature did not verify' },
    )
    assert.match(logic.summarizeUpdate(job({ outcome: 'failed' })).detail, /left as it was/)
    const unsupported = logic.summarizeUpdate(job({ outcome: 'unsupported', reason: 'Redeploy the image' }))
    assert.deepEqual(
        [unsupported.tone, unsupported.label, unsupported.detail],
        ['warning', 'Not supported on this host', 'Redeploy the image'],
    )
})

test('the requested release is described and only a running update keeps being polled', () => {
    assert.equal(logic.describeUpdateRequest(job()), 'Requested the latest version from the default channel.')
    assert.equal(
        logic.describeUpdateRequest(job({ channel: 'beta', version: '1.2.3' })),
        'Requested version 1.2.3 from the beta channel.',
    )
    assert.equal(logic.updatePending(job()), true)
    for (const outcome of ['succeeded', 'rolledBack', 'failed', 'unsupported']) {
        assert.equal(logic.updatePending(job({ outcome })), false, outcome)
    }
    assert.equal(logic.updatePending(null), false)
    assert.equal(logic.updatePending(undefined), false)
})

test('a started update is pending and carries what was asked for', () => {
    const started = plain(
        logic.startedUpdateJob(
            '3f6c1d2e-0a4b-4c1e-8f60-2f7f6a1b9c01',
            { channel: 'beta' },
            new Date('2026-03-01T12:00:00Z'),
        ),
    )
    assert.deepEqual(started, {
        commandId: '3f6c1d2e-0a4b-4c1e-8f60-2f7f6a1b9c01',
        outcome: 'pending',
        requestedAt: '2026-03-01T12:00:00.000Z',
        channel: 'beta',
    })
    assert.equal(logic.updatePending(started), true)
})

test('the update state is read from the control and update endpoints of the node', async () => {
    const calls = []
    const responses = {
        '/nodes/node%201/control': { connected: true, capabilities: capabilityView() },
        '/nodes/node%201/update': { job: job({ outcome: 'succeeded' }) },
    }
    const api = loadTs(new URL('../src/components/monitor/node-update-api.ts', import.meta.url), {
        '@fullstack-starter/shared': shared,
        './data': {
            monitor: async (path, method, body, signal) => {
                calls.push({ path, method, body, signal })
                return responses[path]
            },
        },
        './node-update': logic,
    })
    const signal = new AbortController().signal
    const state = plain(await api.readNodeUpdate('node 1', signal))
    assert.equal(state.status.agentVersion, '0.2.5')
    assert.equal(state.job.outcome, 'succeeded')
    assert.deepEqual(
        calls.map((call) => [call.path, call.method]),
        [
            ['/nodes/node%201/control', 'GET'],
            ['/nodes/node%201/update', 'GET'],
        ],
    )
    assert.ok(calls.every((call) => call.signal === signal))
})

test('an update is requested with the generic command endpoint and a request id', async () => {
    const calls = []
    const api = loadTs(
        new URL('../src/components/monitor/node-update-api.ts', import.meta.url),
        {
            '@fullstack-starter/shared': shared,
            './data': { monitor: async (path, method, body) => calls.push({ path, method, body }) },
            './node-update': logic,
        },
        { crypto: globalThis.crypto },
    )
    await api.requestNodeUpdate('node-1', { version: '1.2.3' }, '3f6c1d2e-0a4b-4c1e-8f60-2f7f6a1b9c01')
    await api.requestNodeUpdate('node-1', {})
    const [explicit, generated] = plain(calls)
    assert.deepEqual(explicit, {
        path: '/nodes/node-1/commands',
        method: 'POST',
        body: { kind: 'selfUpdate', args: { version: '1.2.3' }, requestId: '3f6c1d2e-0a4b-4c1e-8f60-2f7f6a1b9c01' },
    })
    assert.equal(shared.ControlCommandSubmitSchema.safeParse(generated.body).success, true)
    assert.notEqual(generated.body.requestId, explicit.body.requestId)
})

const noop = () => {}
const model = (overrides = {}) => ({
    gate: { visible: true, enabled: true },
    agentVersion: '0.2.5',
    job: null,
    channel: '',
    version: '',
    error: '',
    sending: false,
    confirming: false,
    setChannel: noop,
    setVersion: noop,
    ask: noop,
    cancel: noop,
    confirm: async () => {},
    ...overrides,
})

const view = loadTsx(new URL('../src/components/monitor/NodeUpdate.tsx', import.meta.url), {
    'react-icons/lu': namedModule('Lu'),
    '@fullstack-starter/shared': shared,
    './node-update': logic,
    './useNodeUpdate': { useNodeUpdate: (node) => ({ ...model(), agentVersion: node.capabilities.agentVersion }) },
})

const render = (overrides) => renderTree(view.NodeUpdatePanel(model(overrides)))
const buttons = (tree) => findElements(tree, (element) => element.type === 'button')
const buttonWith = (tree, text) => buttons(tree).find((button) => textContent(button).includes(text))
const statusOf = (tree) => findElements(tree, (element) => element.props?.role === 'status')[0]

test('the panel is not rendered for nodes that can not be updated from the dashboard', () => {
    assert.equal(render({ gate: { visible: false, enabled: false } }), null)
})

test('the panel shows the installed version and an enabled action before any update', () => {
    const tree = render()
    assert.match(textContent(tree), /Installed version/)
    assert.match(textContent(tree), /0\.2\.5/)
    assert.match(textContent(statusOf(tree)), /No update has been requested yet/)
    const action = buttonWith(tree, 'Update agent')
    assert.equal(action.props.disabled, false)
    assert.equal(action.props.title, undefined)
    const inputs = findElements(tree, (element) => element.type === 'input')
    assert.deepEqual(
        inputs.map((input) => [input.props.name, input.props.disabled]),
        [
            ['updateChannel', false],
            ['updateVersion', false],
        ],
    )
})

test('the typed release is passed on and the action asks for a confirmation', () => {
    const typed = []
    let asked = 0
    const tree = render({
        setChannel: (value) => typed.push(['channel', value]),
        setVersion: (value) => typed.push(['version', value]),
        ask: () => asked++,
    })
    const [channel, version] = findElements(tree, (element) => element.type === 'input')
    channel.props.onChange({ target: { value: 'beta' } })
    version.props.onChange({ target: { value: '1.2.3' } })
    buttonWith(tree, 'Update agent').props.onClick()
    assert.deepEqual(typed, [
        ['channel', 'beta'],
        ['version', '1.2.3'],
    ])
    assert.equal(asked, 1)
})

test('the confirmation explains the rollback and can be confirmed or cancelled', async () => {
    let confirmed = 0
    let cancelled = 0
    const tree = render({
        confirming: true,
        confirm: async () => {
            confirmed++
        },
        cancel: () => cancelled++,
    })
    assert.match(textContent(tree), /goes back to the current version on its own/)
    assert.equal(buttonWith(tree, 'Update agent'), undefined)
    await buttonWith(tree, 'Confirm update').props.onClick()
    buttonWith(tree, 'Cancel').props.onClick()
    assert.deepEqual([confirmed, cancelled], [1, 1])
    assert.ok(findElements(tree, (element) => element.type === 'input').every((input) => input.props.disabled))
    const starting = buttonWith(render({ confirming: true, sending: true }), 'Starting')
    assert.equal(starting.props.disabled, true)
})

test('a disabled action keeps its reason visible and a running update locks the form', () => {
    const reason = 'The host is in read-only mode.'
    const denied = render({ gate: { visible: true, enabled: false, reason } })
    const action = buttonWith(denied, 'Update agent')
    assert.deepEqual([action.props.disabled, action.props.title], [true, reason])
    assert.match(textContent(denied), /read-only mode/)

    const running = render({ job: job() })
    assert.equal(buttonWith(running, 'Updating').props.disabled, true)
    assert.match(textContent(statusOf(running)), /Updating/)
    assert.ok(findElements(running, (element) => element.type === 'input').every((input) => input.props.disabled))
})

test('the final status of an update is shown, including a rollback and the requested release', () => {
    const rolledBack = render({
        job: job({
            outcome: 'rolledBack',
            channel: 'beta',
            version: '0.2.7',
            reason: 'Version 0.2.7 did not finish startup, so 0.2.5 is running again',
            finishedAt: '2026-03-01T12:03:00.000Z',
        }),
    })
    const text = textContent(statusOf(rolledBack))
    assert.match(text, /Rolled back/)
    assert.match(text, /0\.2\.7 did not finish startup, so 0\.2\.5 is running again/)
    assert.match(text, /Requested version 0\.2\.7 from the beta channel\./)
    assert.equal(buttonWith(rolledBack, 'Update agent').props.disabled, false)

    const outcomes = {
        succeeded: /Updated/,
        failed: /Update failed/,
        unsupported: /Not supported on this host/,
    }
    for (const [outcome, pattern] of Object.entries(outcomes)) {
        assert.match(textContent(statusOf(render({ job: job({ outcome }) }))), pattern, outcome)
    }
})

test('an error is announced to assistive technology', () => {
    const alert = findElements(
        render({ error: 'Use a version such as 1.2.3.' }),
        (element) => element.props?.role === 'alert',
    )
    assert.equal(alert.length, 1)
    assert.equal(textContent(alert[0]), 'Use a version such as 1.2.3.')
})

test('the node settings render the panel with the state of the node', () => {
    const tree = renderTree(
        view.default({ node: { id: 'node-1', capabilities: capabilityView({ agentVersion: '0.3.0' }) } }),
    )
    assert.match(textContent(tree), /0\.3\.0/)
    assert.ok(buttonWith(tree, 'Update agent'))
})
