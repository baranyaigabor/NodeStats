import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsModule } from './ts-graph.mjs'

const logsDir = new URL('../src/components/monitor/logs/', import.meta.url)
const sectionsDir = new URL('../src/components/monitor/sections/', import.meta.url)
const replacements = { './logs.css': {}, './sections.css': {} }
const loadLogs = (name) => loadTsModule(new URL(name, logsDir), replacements)

const { resolveLogTarget, LOG_TARGET_MAX_CHOICES } = loadLogs('log-target.ts')
const viewModel = loadLogs('log-view-model.ts')
const { logsPaletteEntry, OPEN_LOGS_TITLE } = loadLogs('logs-palette-entry.ts')
const { LogBuffer } = loadLogs('log-buffer.ts')
const { lineFromRecord, skippedFromDropped } = loadLogs('log-entries.ts')
const { EMPTY_LOG_FILTER } = loadLogs('log-filter.ts')
const LogViewer = loadLogs('LogViewer.tsx').default
const registry = loadTsModule(new URL('registry.ts', sectionsDir), replacements)
const access = loadTsModule(new URL('panel-access.ts', sectionsDir), replacements)

const hex = (index) => index.toString(16).padStart(12, '0')
const docker = (index, extra = {}) => ({
    id: `workload.docker.${hex(index)}`,
    kind: 'docker',
    name: `web-${index}`,
    running: true,
    ...extra,
})
const settled = (buffer) => {
    buffer.judge(() => 0)
    return buffer
}
const NOW = Date.parse('2026-12-14T12:00:00.000Z')
const record = (sequence, text, source = 'web') => ({
    sequence,
    source,
    timestamp: '2026-12-14T12:00:00.000Z',
    text,
})

test('a container or pod streams its own log', () => {
    const resolution = resolveLogTarget(docker(1))
    assert.equal(resolution.kind, 'ready')
    assert.deepEqual(resolution.target, { id: `workload.docker.${hex(1)}`, name: 'web-1', kind: 'docker' })
    const pod = { id: `workload.kubernetes.${hex(2)}`, kind: 'kubernetes', name: 'shop/api-1', running: true }
    assert.equal(resolveLogTarget(pod).kind, 'ready')
    const container = { ...pod, level: 'Kubernetes container' }
    assert.equal(resolveLogTarget(container).kind, 'ready')
})

test('a group offers its readable members, bounded and without members that have no log', () => {
    const members = Array.from({ length: LOG_TARGET_MAX_CHOICES + 20 }, (_, index) => docker(index))
    const group = {
        id: 'summary:Docker service:web',
        kind: 'docker',
        level: 'Docker service',
        name: 'web',
        running: true,
        members: [{ id: 'not-a-target', kind: 'docker', name: 'odd', running: true }, ...members],
    }
    const resolution = resolveLogTarget(group)
    assert.equal(resolution.kind, 'choose')
    assert.equal(resolution.choices.length, LOG_TARGET_MAX_CHOICES)
    assert.ok(resolution.choices.every((choice) => choice.id.startsWith('workload.docker.')))
})

test('a reported group row never streams, even when its id looks like a target', () => {
    const project = docker(3, { level: 'Docker Compose project', members: [docker(4), docker(5)] })
    const resolution = resolveLogTarget(project)
    assert.equal(resolution.kind, 'choose')
    assert.deepEqual(
        resolution.choices.map((choice) => choice.name),
        ['web-4', 'web-5'],
    )
})

test('a workload without a log explains why', () => {
    assert.match(resolveLogTarget(undefined).reason, /Select a container or pod/)
    const vm = { id: 'vm-1', kind: 'vm', name: 'builder', running: true }
    assert.match(resolveLogTarget(vm).reason, /Virtual machines have no log/)
    const emptyGroup = {
        id: 'summary:Docker service:x',
        kind: 'docker',
        level: 'Docker service',
        name: 'x',
        running: false,
        members: [{ id: 'x', kind: 'docker', name: 'y', running: false }],
    }
    assert.match(resolveLogTarget(emptyGroup).reason, /None of the members/)
    const unknown = { id: 'something', kind: 'docker', name: 'z', running: true }
    assert.match(resolveLogTarget(unknown).reason, /no log to stream/)
})

test('every phase of the stream has a badge, a running flag and an empty text', () => {
    const buffer = new LogBuffer().snapshot()
    const statuses = [
        { phase: 'idle' },
        { phase: 'connecting' },
        { phase: 'live', streamId: 's', windowEndsAt: NOW, resumed: false },
        { phase: 'live', streamId: 's', windowEndsAt: NOW, resumed: true },
        { phase: 'reconnecting', attempt: 2, retryAt: NOW },
        { phase: 'ended', end: { reason: 'finished', sequence: 3, reconnect: false } },
        { phase: 'failed', failure: { code: 'AGENT_OFFLINE', message: 'offline', retryable: false } },
    ]
    for (const status of statuses) {
        assert.ok(viewModel.describeStatus(status).label.length > 0)
        assert.ok(viewModel.emptyText(status, buffer, 'web').length > 0)
    }
    assert.deepEqual(statuses.map(viewModel.isRunning), [false, true, true, true, true, false, false])
    assert.equal(viewModel.describeStatus(statuses[3]).label, 'Live · resumed')
    assert.equal(viewModel.describeStatus(statuses[4]).label, 'Reconnecting · attempt 2')
})

test('only an ended or failed stream carries a notice', () => {
    assert.equal(viewModel.noticeFor({ phase: 'idle' }), undefined)
    assert.equal(viewModel.noticeFor({ phase: 'live', streamId: 's', windowEndsAt: NOW, resumed: false }), undefined)
    const revoked = viewModel.noticeFor({
        phase: 'ended',
        end: { reason: 'permissionRevoked', sequence: 4, reconnect: false },
    })
    assert.equal(revoked.tone, 'danger')
    assert.match(revoked.title, /revoked/)
    const closed = viewModel.noticeFor({
        phase: 'ended',
        end: { reason: 'windowEnded', sequence: 5, reconnect: false },
    })
    assert.match(closed.title, /window ended/)
})

test('only a stream closed by lost access is announced in a toast that outlives the panel', () => {
    const ended = (reason) => ({ phase: 'ended', end: { reason, sequence: 3, reconnect: false } })
    const revoked = viewModel.toastFor(ended('permissionRevoked'))
    assert.equal(revoked.title, 'Log access was revoked')
    assert.match(revoked.description, /no longer allows reading logs/)
    assert.match(viewModel.toastFor(ended('credentialRevoked')).title, /credentials were revoked/)
    for (const reason of ['windowEnded', 'finished', 'nodeOffline', 'cancelled', 'stopped']) {
        assert.equal(viewModel.toastFor(ended(reason)), undefined, reason)
    }
    assert.equal(viewModel.toastFor({ phase: 'idle' }), undefined)
    assert.equal(viewModel.toastFor({ phase: 'failed', failure: { code: 'AGENT_OFFLINE', message: 'x' } }), undefined)
})

test('the counters keep zero, skipped and removed lines apart', () => {
    const buffer = new LogBuffer()
    assert.deepEqual(viewModel.summarize(settled(buffer).snapshot(), EMPTY_LOG_FILTER), ['0 lines'])
    buffer.append(lineFromRecord(record(1, 'one'), buffer.nextKey()))
    buffer.append(skippedFromDropped({ sequence: 2, count: 42, reason: 'rateLimit' }, buffer.nextKey()))
    assert.deepEqual(viewModel.summarize(settled(buffer).snapshot(), EMPTY_LOG_FILTER), ['1 line', '42 skipped'])
    assert.ok(
        viewModel.summarize(settled(buffer).snapshot(), { ...EMPTY_LOG_FILTER, query: 'one' }).includes('2 shown'),
    )
})

test('the palette entry opens the log of the workload in view and carries no log text', () => {
    let opened = 0
    const target = { id: `workload.docker.${hex(1)}`, name: 'web-1', kind: 'docker' }
    const entry = logsPaletteEntry('node-1', target, () => (opened += 1))
    assert.equal(entry.title, OPEN_LOGS_TITLE)
    assert.equal(entry.title, 'Open logs')
    assert.equal(entry.id, `logs:open:node-1:${target.id}`)
    assert.equal(entry.icon, 'logs')
    assert.deepEqual(entry.availability(), { enabled: true })
    entry.run()
    assert.equal(opened, 1)
    assert.ok(entry.keywords.includes('tail'))
})

test('the application registry offers the log panel to workloads and gates it by logRead', () => {
    const definition = registry.panelRegistry.find('workload-logs')
    assert.ok(definition)
    assert.equal(definition.placement, 'workload')
    assert.equal(definition.requiresCapability, 'logRead')
    assert.ok(registry.panelRegistry.forPlacement('workload').some((panel) => panel.id === 'workload-logs'))
    assert.ok(!registry.panelRegistry.forPlacement('node').some((panel) => panel.id === 'workload-logs'))
    assert.deepEqual(access.panelAccess(definition, undefined), { kind: 'allowed' })
})

function controllerStub(snapshot) {
    const calls = []
    return {
        calls,
        getSnapshot: () => snapshot,
        start: (seconds) => calls.push(['start', seconds]),
        stop: () => calls.push(['stop']),
        pause: () => calls.push(['pause']),
        resume: () => calls.push(['resume']),
        clear: () => calls.push(['clear']),
        setFilter: (spec) => calls.push(['setFilter', spec]),
    }
}

function renderViewer(snapshot) {
    return renderToStaticMarkup(
        createElement(LogViewer, {
            controller: controllerStub(snapshot),
            snapshot,
            workloadName: 'web-1',
            startSignal: 0,
        }),
    )
}

function snapshotOf(buffer, status, extra = {}) {
    return { status, buffer: buffer.snapshot(), filter: EMPTY_LOG_FILTER, ...extra }
}

test('an idle view invites to start and offers no stop', () => {
    const html = renderViewer(snapshotOf(new LogBuffer(), { phase: 'idle' }))
    assert.match(html, /Start streaming/)
    assert.match(html, /Start streaming to read the live output of web-1/)
    assert.doesNotMatch(html, />Stop</)
    assert.match(html, /role="log"/)
    assert.match(html, /aria-label="Log of web-1"/)
})

test('a live view lists lines with sources and the skipped marker, and offers stop', () => {
    const buffer = new LogBuffer()
    buffer.append(lineFromRecord(record(1, 'GET /health 200', 'web'), buffer.nextKey()))
    buffer.append(lineFromRecord(record(2, 'ERROR cannot reach db', 'worker'), buffer.nextKey()))
    buffer.append(skippedFromDropped({ sequence: 3, count: 42, reason: 'rateLimit' }, buffer.nextKey()))
    const html = renderViewer(
        snapshotOf(settled(buffer), { phase: 'live', streamId: 's', windowEndsAt: NOW, resumed: false }),
    )
    assert.match(html, />Stop</)
    assert.match(html, /GET \/health 200/)
    assert.match(html, /data-level="error"/)
    assert.match(html, /42 lines skipped/)
    assert.match(html, /class="log-source"/)
    assert.match(html, /Live/)
})

test('a revoked permission ends the view with an alert that keeps the lines and offers a new stream', () => {
    const buffer = new LogBuffer()
    buffer.append(lineFromRecord(record(1, 'last words'), buffer.nextKey()))
    const status = { phase: 'ended', end: { reason: 'permissionRevoked', sequence: 2, reconnect: false } }
    const html = renderViewer(snapshotOf(settled(buffer), status))
    assert.match(html, /role="alert"/)
    assert.match(html, /Log access was revoked/)
    assert.match(html, /last words/)
    assert.match(html, /Start new stream/)
})

test('a refused pattern is explained under the filter field and the field is marked invalid', () => {
    const html = renderViewer(
        snapshotOf(new LogBuffer(), { phase: 'idle' }, { filterError: 'Back references are not supported.' }),
    )
    assert.match(html, /aria-invalid="true"/)
    assert.match(html, /Back references are not supported\./)
    assert.match(html, /The previous filter stays in effect\./)
})

test('a paused view shows how many new lines wait', () => {
    const buffer = new LogBuffer()
    buffer.pause()
    buffer.append(lineFromRecord(record(1, 'held'), buffer.nextKey()))
    const html = renderViewer(
        snapshotOf(settled(buffer), { phase: 'live', streamId: 's', windowEndsAt: NOW, resumed: false }),
    )
    assert.match(html, /Resume \(1 new\)/)
    assert.match(html, /paused, 1 new/)
})
