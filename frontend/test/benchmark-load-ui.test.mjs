import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/benchmark/', import.meta.url)
const goldenDirectory = new URL('../../client/src/benchmark/golden/', import.meta.url)
const golden = (name) => JSON.parse(readFileSync(new URL(`${name}.json`, goldenDirectory), 'utf8'))

const passthrough = ({ children }) => createElement('div', null, children)
const replacements = {
    '../data': { colors: { cpu: '#1', memory: '#2', storage: '#3', temperature: '#4', system: '#5' } },
    '@/components/desktop/AgentSettingsLink': {
        AgentSettingsLink: ({ group }) => createElement('a', { 'data-settings-group': group }, 'Open agent settings'),
    },
    '@/components/ui/alert-dialog': new Proxy({}, { get: () => passthrough }),
    '@/lib/native/desktop': { desktopPlatform: () => undefined },
    '../data-client': {},
}
const load = (name) => loadTsModule(new URL(name, dir), replacements)

const gate = load('benchmark-gate.ts')
const intent = load('benchmark-tab-intent.ts')
const stressView = load('StressReportView.tsx').default
const stabilityView = load('StabilityReportView.tsx').default
const loadHistory = load('LoadHistory.tsx').default
const loadTab = load('LoadTab.tsx').default
const tabs = load('BenchmarkTabs.tsx').default

const NODE = '11111111-1111-4111-8111-111111111111'
const ID = (digit) => `${digit}`.repeat(8) + '-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const runOf = (id, report, overrides = {}) => ({
    id,
    nodeId: NODE,
    status: 'succeeded',
    testVersion: report?.testVersion ?? null,
    requestedSettings: report ? { mode: report.settings.mode } : {},
    maxDurationMs: 330_000,
    cancelRequested: false,
    failure: null,
    report,
    createdAt: report?.startedAt ?? '2026-12-21T11:00:00.000Z',
    startedAt: report?.startedAt ?? '2026-12-21T11:00:00.000Z',
    finishedAt: report?.finishedAt ?? '2026-12-21T11:00:30.000Z',
    leaseUntil: null,
    ...overrides,
})

const status = (stress, overrides = {}) => ({
    state: 'current',
    connected: true,
    effective: { benchmark: true, stress },
    reasons: stress ? {} : { stress: 'capabilityMissing' },
    ...overrides,
})

test('the stress gate is the separate capability and names the switch when it is off', () => {
    assert.deepEqual(gate.stressGate(false, status(true)), { enabled: true, reason: null, switchedOff: false })

    const off = gate.stressGate(false, status(false))
    assert.equal(off.enabled, false)
    assert.equal(off.switchedOff, true)
    assert.equal(off.reason, gate.STRESS_OFF_REASON)
    assert.match(off.reason, /allow_stress/)

    const offLocal = gate.stressGate(true, status(false))
    assert.equal(offLocal.switchedOff, true)

    assert.equal(gate.stressGate(true, undefined).enabled, true)
})

test('an unreported, legacy or disconnected remote host disables the stress controls without the settings switch', () => {
    const unknown = gate.stressGate(false, undefined)
    assert.equal(unknown.enabled, false)
    assert.equal(unknown.switchedOff, false)
    assert.match(unknown.reason, /has not reported/)
    assert.match(gate.stressGate(false, status(true, { state: 'legacy' })).reason, /stress tests/)
    assert.match(gate.stressGate(false, status(true, { connected: false })).reason, /not connected/)
})

test('a benchmark capability alone does not enable the stress controls', () => {
    const only = status(false)
    assert.equal(gate.benchmarkGate(false, only).enabled, true)
    assert.equal(gate.stressGate(false, only).enabled, false)
})

test('a tab request reaches an open panel and waits for a panel that is not open yet', () => {
    const events = new EventTarget()
    globalThis.window = events
    const seen = []
    const stop = intent.subscribeBenchmarkTab(NODE, (tab) => seen.push(tab))

    intent.requestBenchmarkTab(NODE, 'stability')
    intent.requestBenchmarkTab('someone-else', 'stress')
    assert.deepEqual(seen, ['stability'])
    assert.equal(intent.takeBenchmarkTab(NODE), undefined)
    assert.equal(intent.takeBenchmarkTab('someone-else'), 'stress')
    assert.equal(intent.takeBenchmarkTab('someone-else'), undefined)

    stop()
    intent.requestBenchmarkTab(NODE, 'stress')
    assert.deepEqual(seen, ['stability'])
    assert.equal(intent.takeBenchmarkTab(NODE), 'stress')
    delete globalThis.window
})

test('the tab bar lists the three kinds of test and marks the shown one', () => {
    const html = renderToStaticMarkup(createElement(tabs, { tab: 'stress', onChange: () => undefined }))

    assert.match(html, /role="tablist"/)
    for (const label of ['Benchmark', 'Stress', 'Stability']) assert.match(html, new RegExp(`>${label}<`))
    assert.match(html, /id="benchmark-tab-stress"[^>]*aria-selected="true"/)
    assert.match(html, /id="benchmark-tab-stability"[^>]*aria-selected="false"/)
})

test('the stress report shows the figures table, the verdict, the interference warning and the chart', () => {
    const html = renderToStaticMarkup(createElement(stressView, { run: runOf(ID(1), golden('stress-macos')) }))

    for (const title of [
        'Burst throughput',
        'Sustained throughput',
        'Sustained ratio',
        'Time to throttle',
        'Peak and steady temperature',
        'Thermal state reached',
        'Recovery time',
        'Interference',
        'Verdict',
    ]) {
        assert.match(html, new RegExp(`>${title}<`))
    }
    assert.match(html, /Throttles after 22 s, sustains 86% of burst/)
    assert.match(html, /data-testid="interference-warning"/)
    assert.match(html, /data-testid="stress-chart"/)
    assert.doesNotMatch(html, /data-testid="stop-reason"/)
    assert.doesNotMatch(html, />Fan response</)
})

test('a stress run stopped by a safety rule says why in words', () => {
    const report = golden('stress-macos')
    report.stress.stopReason = 'thermalCritical'
    const html = renderToStaticMarkup(createElement(stressView, { run: runOf(ID(1), report) }))

    assert.match(html, /data-testid="stop-reason"/)
    assert.match(html, /Stopped automatically: macOS reported the critical thermal state/)
})

test('the stability report shows pass, the counts, the memory note with memtest86 and the pinning note', () => {
    const html = renderToStaticMarkup(createElement(stabilityView, { run: runOf(ID(2), golden('stability-macos')) }))

    assert.match(html, /data-outcome="passed"/)
    assert.match(html, />Passed</)
    assert.match(html, /Stable: no wrong result in 10 seconds\./)
    for (const part of ['cpu', 'memory', 'disk'])
        assert.match(html, new RegExp(`data-case="${part}" data-mismatches="0"`))
    assert.match(html, /memtest86/)
    assert.match(html, /not all installed RAM/)
    assert.match(html, /does not allow pinning workers to cores/)
})

test('a failed stability report is red and lists the location of every error', () => {
    const report = golden('stability-macos')
    report.stability.verification = {
        passed: false,
        totalMismatches: 1,
        cases: [{ case: 'memory', mismatches: 1 }],
        recorded: [{ case: 'memory', offset: 64, pattern: 'alternating bits', expected: '0xaa', actual: '0xab' }],
    }
    const html = renderToStaticMarkup(createElement(stabilityView, { run: runOf(ID(2), report, { status: 'failed' }) }))

    assert.match(html, /data-outcome="failed"/)
    assert.match(html, />Failed · 1 wrong result</)
    assert.match(html, /Memory, pattern alternating bits, offset 64: expected 0xaa, found 0xab/)
    assert.match(html, /Memory pattern alternating bits: 1 recorded/)
})

test('the history lists the runs of one mode with their outcome and offers the overlay only for stress', () => {
    const html = renderToStaticMarkup(
        createElement(loadHistory, {
            mode: 'stress',
            runs: [runOf(ID(1), golden('stress-macos'))],
            viewedId: ID(1),
            onView: () => undefined,
            overlaySelected: [],
            onToggleOverlay: () => undefined,
        }),
    )
    assert.match(html, /aria-label="Stress test history"/)
    assert.match(html, /stress-1/)
    assert.match(html, /CPU sustained 86\.1% of burst/)
    assert.match(html, /Overlay the run of/)
    assert.match(html, /Showing/)

    const stability = renderToStaticMarkup(
        createElement(loadHistory, {
            mode: 'stability',
            runs: [runOf(ID(2), golden('stability-macos'))],
            viewedId: undefined,
            onView: () => undefined,
        }),
    )
    assert.match(stability, /stability-1/)
    assert.match(stability, /No wrong result/)
    assert.doesNotMatch(stability, /Overlay the run of/)

    assert.match(
        renderToStaticMarkup(
            createElement(loadHistory, { mode: 'stability', runs: [], viewedId: undefined, onView: () => undefined }),
        ),
        /No stability check has run on this host yet/,
    )
})

const controller = (overrides = {}) => ({
    history: { status: 'ready', runs: [] },
    activeRun: undefined,
    busy: false,
    actionError: '',
    actionCode: undefined,
    start: async () => true,
    cancel: async () => undefined,
    ...overrides,
})

const renderTab = (props) =>
    renderToStaticMarkup(
        createElement(loadTab, {
            mode: 'stress',
            nodeId: NODE,
            nodeName: 'Studio',
            local: false,
            runs: [],
            allRuns: [],
            capabilities: status(true),
            benchmark: controller(),
            ...props,
        }),
    )

test('the stress tab has an enabled start button when the host allows the load', () => {
    const html = renderTab()

    assert.match(html, /Run stress test…/)
    assert.doesNotMatch(html, /<button[^>]*disabled=""[^>]*>[^]*?Run stress test…/)
    assert.doesNotMatch(html, /data-testid="load-blocked"/)
    assert.match(html, /No stress test has run on this host yet/)
    assert.match(html, /5, 15 or 30 minutes/)
})

test('the start stays visible but disabled with the reason and a link to the settings when allow_stress is off', () => {
    const html = renderTab({ capabilities: status(false), local: true })

    assert.match(html, /<button[^>]*disabled=""[^>]*>[^]*?Run stress test…/)
    assert.match(html, /data-testid="load-blocked"/)
    assert.match(html, /allow_stress/)
    assert.match(html, /data-settings-group="control"/)
})

test('the stability tab states the check and the same gate', () => {
    const html = renderTab({ mode: 'stability', capabilities: status(false) })

    assert.match(html, /Run stability check…/)
    assert.match(html, /about 5 minutes/)
    assert.match(html, /allow_stress/)
})

test('a machine that is still resting disables the start and states the remaining time', () => {
    const finished = Date.now() - 4 * 60_000
    const report = golden('stress-macos')
    const recent = runOf(ID(1), report, { finishedAt: new Date(finished).toISOString() })
    const html = renderTab({ runs: [recent], allRuns: [recent] })

    assert.match(html, /<button[^>]*disabled=""[^>]*>[^]*?Run stress test…/)
    assert.match(
        html,
        /The machine is resting after its last stress or stability run\. The next one can start in [56] min/,
    )
})

test('a refusal for rest from the server shows the remaining time and not the raw error', () => {
    const html = renderTab({
        benchmark: controller({
            actionError: 'The machine rests after its last stress or stability run. Try again in 7 min',
            actionCode: 'BENCHMARK_RESTING',
        }),
    })

    assert.match(html, /data-testid="resting-refusal"/)
    assert.match(html, /can start in 7 min\./)
})

test('an active run disables the start and says so', () => {
    const running = runOf(ID(3), null, { status: 'running', requestedSettings: { mode: 'stress' } })
    const html = renderTab({ benchmark: controller({ activeRun: running }) })

    assert.match(html, /A benchmark is already queued or running on this host\./)
    assert.match(html, /<button[^>]*disabled=""[^>]*>[^]*?Run stress test…/)
})

test('the stress tab opens the newest report and offers the overlay of the two newest runs of one version', () => {
    const older = golden('stress-macos')
    const newer = golden('stress-macos')
    newer.startedAt = '2026-12-22T11:04:19Z'
    newer.finishedAt = '2026-12-22T11:04:50Z'
    const runs = [runOf(ID(2), newer), runOf(ID(1), older)]
    const html = renderTab({ runs, allRuns: runs })

    assert.match(html, /data-testid="stress-report"/)
    assert.match(html, /data-testid="stress-overlay"/)
    assert.match(html, /Overlay of stress runs/)
    assert.doesNotMatch(html, /data-testid="overlay-blocked"/)
})
