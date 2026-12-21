import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsModule } from './ts-graph.mjs'

const dir = new URL('../src/components/monitor/benchmark/', import.meta.url)

const passthrough = ({ children }) => createElement('div', null, children)
const replacements = {
    '../data': { colors: { cpu: '#1', memory: '#2', storage: '#3', temperature: '#4', system: '#5' } },
    '@/components/desktop/AgentSettingsLink': { AgentSettingsLink: () => createElement('a', null, 'settings') },
    '@/components/ui/alert-dialog': new Proxy({}, { get: () => passthrough }),
    '@/lib/native/desktop': { desktopPlatform: () => undefined },
    '../data-client': {},
}
const load = (name) => loadTsModule(new URL(name, dir), replacements)

const record = load('live-record.ts')
const hostLoad = load('host-load.ts')
const stressModel = load('stress-report-model.ts')
const liveProgress = load('load-live.ts').liveProgress
const loadRunLive = load('LoadRunLive.tsx').default
const hostLoadNotes = load('HostLoadNotes.tsx').default
const startDialog = load('LoadStartDialog.tsx').default

const NODE = '11111111-1111-4111-8111-111111111111'
const RUN = 'live-run-1'

const live = (overrides = {}) => ({
    runId: RUN,
    mode: 'stress',
    phase: 'load',
    startedAt: '2026-12-21T12:00:00.000Z',
    updatedAt: '2026-12-21T12:00:28.000Z',
    elapsedSeconds: 28,
    plannedLoadSeconds: 60,
    windowStartSeconds: 0,
    workloads: [{ case: 'cpu', unit: 'Mops/s', burst: 200, timeToThrottleSeconds: 22 }],
    series: {
        intervalSeconds: 1,
        points: 4,
        loadPoints: 4,
        throughput: [{ case: 'cpu', unit: 'Mops/s', values: [200, 190, 170, 160] }],
        temperatureCelsius: [{ group: 'cpu', values: [50, 52, null, 56] }],
        thermalLevel: [0, 0, 1, 1],
        fanRpm: [null, null, null, null],
        otherCpuPercent: [1, 2, 1, 1],
    },
    ...overrides,
})

const sectionOf = (payload, overrides = {}) => ({
    name: 'benchmark',
    freshness: 'current',
    partial: false,
    tier: 'medium',
    payload,
    ...overrides,
})

const runOf = (overrides = {}) => ({
    id: RUN,
    nodeId: NODE,
    status: 'running',
    testVersion: null,
    requestedSettings: { mode: 'stress', durationSeconds: 60, workloads: ['cpu'] },
    maxDurationMs: 360_000,
    cancelRequested: false,
    failure: null,
    report: null,
    createdAt: '2026-12-21T12:00:00.000Z',
    startedAt: '2026-12-21T12:00:00.000Z',
    finishedAt: null,
    leaseUntil: null,
    ...overrides,
})

test('the live record is read from the section and absent when the section has none', () => {
    assert.equal(record.liveRecordOf(sectionOf({ version: 1, live: live() })).runId, RUN)
    assert.equal(record.liveRecordOf(sectionOf({ version: 1 })), undefined)
    assert.equal(record.liveRecordOf(undefined), undefined)
    assert.equal(record.liveRecordOf(sectionOf(undefined, { freshness: 'unknown' })), undefined)
    assert.equal(record.liveRecordOf(sectionOf({ version: 1, live: { runId: RUN } })), undefined)
})

test('only the live record of the active stress run counts', () => {
    const current = live()

    assert.equal(record.liveRecordForRun(current, RUN, 'stress'), current)
    assert.equal(record.liveRecordForRun(current, 'another-run', 'stress'), undefined)
    assert.equal(record.liveRecordForRun(current, RUN, 'stability'), undefined)
    assert.equal(record.liveRecordForRun(current, undefined, 'stress'), undefined)
    assert.equal(record.liveRecordForRun(undefined, RUN, 'stress'), undefined)
})

test('a record that did not change for 45 seconds on this clock is stale', () => {
    assert.equal(record.liveRecordStale(1_000, 1_000 + record.LIVE_STALE_MS), false)
    assert.equal(record.liveRecordStale(1_000, 1_001 + record.LIVE_STALE_MS), true)
})

test('the chart shows the throughput as a share of the burst in seconds since the load started', () => {
    const chart = record.liveChart(live({ windowStartSeconds: 100 }))

    assert.deepEqual(
        chart.rows.map((row) => row.second),
        [101, 102, 103, 104],
    )
    assert.deepEqual(
        chart.rows.map((row) => row.percentOfBurst.cpu),
        [100, 95, 85, 80],
    )
    assert.deepEqual(chart.temperatureGroups, ['cpu'])
    assert.equal(chart.fan, false)
    assert.equal(chart.firstSecond, 100)
    assert.deepEqual(
        chart.rows.map((row) => row.coolDown),
        [false, false, false, false],
    )
})

test('a workload without a burst yet has no share, and a fan reading switches the fan axis on', () => {
    const early = live({
        workloads: [],
        series: { ...live().series, fanRpm: [null, 1200, 1300, null] },
    })
    const chart = record.liveChart(early)

    assert.deepEqual(
        chart.rows.map((row) => row.percentOfBurst.cpu),
        [null, null, null, null],
    )
    assert.equal(chart.fan, true)
})

test('the throttle point and the start of the cool-down are marked while they are known', () => {
    const cooling = live({
        phase: 'coolDown',
        windowStartSeconds: 10,
        series: { ...live().series, loadPoints: 3 },
    })

    assert.deepEqual(record.liveMarkers(cooling), [
        { second: 13, label: record.COOL_DOWN_MARKER },
        { second: 22, label: 'CPU throttles' },
    ])
    assert.deepEqual(record.liveMarkers(live({ workloads: [{ case: 'cpu', unit: 'Mops/s', burst: 200 }] })), [])
})

test('the findings say what is known so far, in words', () => {
    assert.deepEqual(record.liveFindings(live({ workloads: [] })), [
        'The burst speed is known after the first ten seconds of load.',
    ])
    const [throttled] = record.liveFindings(live())
    assert.match(throttled, /CPU burst .*200.*, throttling since 22 s/)
    const [steady] = record.liveFindings(live({ workloads: [{ case: 'cpu', unit: 'Mops/s', burst: 200 }] }))
    assert.match(steady, /no throttling so far/)
})

test('a window that starts after the first second says so', () => {
    assert.equal(record.liveWindowCutsTheStart(live()), false)
    assert.equal(record.liveWindowCutsTheStart(live({ windowStartSeconds: 120 })), true)
})

test('the chart rows are offset by the first second of the window', () => {
    const rows = stressModel.seriesToChartRows(live().series, live(), 50)

    assert.equal(rows[0].second, 51)
    assert.equal(stressModel.seriesToChartRows(live().series, live())[0].second, 1)
})

test('the progress follows the agent when it reports the cool-down before the planned load time is over', () => {
    const run = runOf()
    const early = Date.parse('2026-12-21T12:00:30.000Z')

    assert.equal(liveProgress(run, early).phase, 'load')
    assert.equal(liveProgress(run, early, live()).phase, 'load')
    const cooling = liveProgress(run, early, live({ phase: 'coolDown' }))
    assert.equal(cooling.phase, 'coolDown')
    assert.match(cooling.label, /cooling down/)
})

test('a running stress test with a live record shows the live chart, the findings and no stale note', () => {
    const html = renderToStaticMarkup(
        createElement(loadRunLive, {
            nodeId: NODE,
            local: false,
            run: runOf(),
            section: sectionOf({ version: 1, live: live() }),
            busy: false,
            onStop: () => undefined,
        }),
    )

    assert.match(html, /data-testid="live-throughput-chart"/)
    assert.match(html, /data-testid="live-findings"/)
    assert.match(html, /throttling since 22 s/)
    assert.doesNotMatch(html, /data-testid="live-stale"/)
})

test('without a live record the view falls back to the readings and says the series comes with the report', () => {
    const html = renderToStaticMarkup(
        createElement(loadRunLive, {
            nodeId: NODE,
            local: false,
            run: runOf(),
            section: sectionOf({ version: 1 }),
            busy: false,
            onStop: () => undefined,
        }),
    )

    assert.doesNotMatch(html, /data-testid="live-throughput-chart"/)
    assert.doesNotMatch(html, /data-testid="live-findings"/)
    assert.match(html, /An agent without the live series/)
})

test('the record of another run is not shown', () => {
    const html = renderToStaticMarkup(
        createElement(loadRunLive, {
            nodeId: NODE,
            local: false,
            run: runOf(),
            section: sectionOf({ version: 1, live: live({ runId: 'old-run' }) }),
            busy: false,
            onStop: () => undefined,
        }),
    )

    assert.doesNotMatch(html, /data-testid="live-throughput-chart"/)
})

const metric = (key, value, overrides = {}) => ({
    key,
    label: key,
    unit: key.startsWith('network') ? 'B/s' : '%',
    value,
    group: 'x',
    ...overrides,
})
const presence = (id, value, label = 'web') =>
    metric(`workload.docker.${id}.present`, value, { label, unit: 'state', scope: 'Docker container' })

test('the host load counts the running containers and services and reads the processor and the network', () => {
    const load = hostLoad.hostLoadOf([
        metric('cpu.usage', 37.4),
        metric('network.download', 100_000),
        metric('network.upload', 20_000),
        presence('aaaaaaaaaaaa', 1),
        presence('bbbbbbbbbbbb', 0, 'db'),
        presence('cccccccccccc', 1, 'api'),
    ])

    assert.deepEqual(load, { cpuPercent: 37.4, runningWorkloads: 2, networkBytesPerSecond: 120_000 })
})

test('a host that reports no figures has none, never zero', () => {
    assert.deepEqual(hostLoad.hostLoadOf([]), { cpuPercent: null, runningWorkloads: 0, networkBytesPerSecond: null })
    assert.equal(hostLoad.hostLoadOf([metric('cpu.usage', null)]).cpuPercent, null)
})

test('running workloads give the production warning, with the traffic when there is some', () => {
    const quiet = hostLoad.hostLoadNotices({ cpuPercent: 5, runningWorkloads: 1, networkBytesPerSecond: 1_000 })
    assert.equal(quiet.length, 1)
    assert.equal(quiet[0].tone, 'warning')
    assert.match(quiet[0].text, /1 container or service runs on this host\. /)
    assert.match(quiet[0].text, /production host/)
    assert.doesNotMatch(quiet[0].text, /network traffic/)

    const busy = hostLoad.hostLoadNotices({ cpuPercent: 5, runningWorkloads: 3, networkBytesPerSecond: 2_097_152 })
    assert.match(
        busy[0].text,
        /3 containers or services run on this host and the host carries 2 MiB\/s of network traffic/,
    )
})

test('a busy processor is its own warning, and an idle host says it looks idle', () => {
    const [cpu] = hostLoad.hostLoadNotices({ cpuPercent: 61.2, runningWorkloads: 0, networkBytesPerSecond: null })
    assert.equal(cpu.tone, 'warning')
    assert.match(cpu.text, /already 61% busy/)

    const [idle] = hostLoad.hostLoadNotices({ cpuPercent: 3, runningWorkloads: 0, networkBytesPerSecond: 0 })
    assert.equal(idle.tone, 'info')
    assert.match(idle.text, /looks idle: no container or service runs, the processor is 3% busy/)

    const both = hostLoad.hostLoadNotices({ cpuPercent: 80, runningWorkloads: 2, networkBytesPerSecond: null })
    assert.equal(both.length, 2)
})

test('an unreadable host is never called idle', () => {
    const [unknown] = hostLoad.hostLoadNotices(undefined)

    assert.equal(unknown.tone, 'info')
    assert.match(unknown.text, /could not be read/)
})

test('the notes of the dialog show the loading, the warning and the unavailable state', () => {
    const render = (state) => renderToStaticMarkup(createElement(hostLoadNotes, { state }))

    assert.match(render({ status: 'loading' }), /data-testid="host-load-loading"/)
    assert.match(render({ status: 'unavailable' }), /could not be read/)
    const warned = render({
        status: 'ready',
        load: { cpuPercent: 10, runningWorkloads: 2, networkBytesPerSecond: null },
    })
    assert.match(warned, /data-testid="host-load"/)
    assert.match(warned, /data-tone="warning"/)
    assert.match(warned, /Do not run it on a production host/)
})

test('the start dialog asks for the load of the host before it is confirmed', () => {
    const html = renderToStaticMarkup(
        createElement(startDialog, {
            open: true,
            nodeId: NODE,
            mode: 'stress',
            nodeName: 'Studio',
            local: false,
            onOpenChange: () => undefined,
            onConfirm: () => undefined,
        }),
    )

    assert.match(html, /data-testid="host-load-loading"/)
})
