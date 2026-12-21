import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsModule } from './ts-graph.mjs'
import { section } from './support/host-fixtures.mjs'

const goldenDirectory = new URL('../../client/src/hardware_health/golden/', import.meta.url)
const golden = (name) => JSON.parse(readFileSync(new URL(`${name}.json`, goldenDirectory), 'utf8'))

const dir = new URL('../src/components/monitor/health/', import.meta.url)
const replacements = { './health.css': {}, './hardware.css': {}, './sections.css': {}, '../hardware/hardware.css': {} }
const load = (name) => loadTsModule(new URL(name, dir), replacements)

const model = load('health-model.ts')
const links = load('health-links.ts')
const panels = load('health-panels.ts')
const healthPanel = load('HardwareHealthPanel.tsx').default
const { localHealthChecks } = load('health-alert-input.ts')

const parse = (payload) => model.HEALTH_SCHEMA.parse(payload)
const viewOf = (name) => model.buildHealthView(parse(golden(name)))
const render = (payload, props = {}) =>
    renderToStaticMarkup(
        createElement(healthPanel, {
            nodeId: 'node-1',
            sections: { hardwareHealth: section('hardwareHealth', payload) },
            ...props,
        }),
    )

test('a warning report lists every check in the fixed order with its reason', () => {
    const view = viewOf('hardware-health-warning')

    assert.equal(view.overall, 'warning')
    assert.equal(view.headline, '3 warnings')
    assert.deepEqual(
        view.rows.map(({ id }) => id),
        [
            'smart',
            'ssdWear',
            'battery',
            'memoryEcc',
            'machineChecks',
            'diskIoErrors',
            'thermalState',
            'fans',
            'stabilityFailure',
        ],
    )
    const battery = view.rows.find(({ id }) => id === 'battery')
    assert.equal(battery.verdict, 'warning')
    assert.match(battery.reason, /79% of its design capacity/)
    assert.match(battery.items[0].reason, /79% of the design capacity after 412 cycles/)
    assert.equal(battery.items[0].name, 'Internal battery')
})

test('a check that could not run is worded as not checked and never as healthy', () => {
    const view = viewOf('hardware-health-warning')
    const ecc = view.rows.find(({ id }) => id === 'memoryEcc')

    assert.equal(ecc.verdict, 'unavailable')
    assert.equal(ecc.verdictLabel, 'Not checked')
    assert.equal(ecc.link, undefined)
    assert.match(ecc.reason, /No EDAC memory controller/)
})

test('a report where nothing could run says so', () => {
    const view = viewOf('hardware-health-unavailable')

    assert.equal(view.overall, 'unavailable')
    assert.equal(view.headline, 'No check could run on this machine')
    assert.ok(view.rows.every(({ verdict }) => verdict === 'unavailable'))
    assert.ok(view.rows.filter(({ id }) => id !== 'stabilityFailure').every(({ link }) => link === undefined))
})

test('the stability row links to the stability tab, also when no stability test has run yet', () => {
    const unavailable = viewOf('hardware-health-unavailable').rows.find(({ id }) => id === 'stabilityFailure')
    const critical = viewOf('hardware-health-critical').rows.find(({ id }) => id === 'stabilityFailure')

    assert.deepEqual(unavailable.link, { target: 'stability', label: 'Run the stability test' })
    assert.equal(critical.link.target, 'stability')
})

test('a critical report counts the critical problems and links the checks to their panels', () => {
    const view = viewOf('hardware-health-critical')
    const target = (id) => view.rows.find((row) => row.id === id).link?.target

    assert.equal(view.overall, 'critical')
    assert.match(view.headline, /critical problems?$/)
    assert.equal(target('smart'), 'storage')
    assert.equal(target('ssdWear'), 'storage')
    assert.equal(target('battery'), 'power')
    assert.equal(target('thermalState'), 'thermals')
    assert.equal(target('fans'), 'thermals')
    assert.equal(target('memoryEcc'), undefined)
})

test('a healthy report that skipped some checks says how many were not checked', () => {
    const view = model.buildHealthView(
        parse({
            overall: 'ok',
            checks: [
                { id: 'smart', verdict: 'ok', reason: 'Passed.' },
                { id: 'memoryEcc', verdict: 'unavailable', reason: 'No ECC.' },
            ],
        }),
    )

    assert.equal(view.headline, 'Every check that could run passed, 1 not checked')
})

test('a check the platform cannot provide is not available, and a stability test without a run is not run yet', () => {
    const view = model.buildHealthView(
        parse({
            overall: 'ok',
            checks: [
                { id: 'smart', verdict: 'ok', reason: 'Passed.' },
                { id: 'memoryEcc', verdict: 'unsupported', reason: 'macOS exposes no memory error counters.' },
                {
                    id: 'stabilityFailure',
                    verdict: 'unavailable',
                    reason: 'No stability check has run on this machine yet.',
                },
            ],
        }),
    )
    const row = (id) => view.rows.find((candidate) => candidate.id === id)

    assert.equal(row('memoryEcc').verdictLabel, 'Not available')
    assert.equal(row('memoryEcc').link, undefined)
    assert.equal(row('stabilityFailure').verdictLabel, 'Not run yet')
    assert.equal(row('stabilityFailure').notRun, true)
    assert.deepEqual(row('stabilityFailure').link, { target: 'stability', label: 'Run the stability test' })
    assert.equal(view.headline, 'Every check passed, 1 not available on this machine, stability test not run yet')
})

test('a stability test that ran keeps its own link and verdict words', () => {
    const view = model.buildHealthView(
        parse({ overall: 'ok', checks: [{ id: 'stabilityFailure', verdict: 'ok', reason: 'No errors.' }] }),
    )

    assert.equal(view.rows[0].verdictLabel, 'Healthy')
    assert.equal(view.rows[0].notRun, false)
    assert.equal(view.rows[0].link.label, 'Open the stability test')
    assert.equal(view.headline, 'Every check passed')
})

test('the card marks an unsupported check with its own word', () => {
    const html = render({
        overall: 'ok',
        checks: [
            { id: 'smart', verdict: 'ok', reason: 'Passed.' },
            { id: 'memoryEcc', verdict: 'unsupported', reason: 'macOS exposes no memory error counters.' },
        ],
    })

    assert.match(html, /data-check="memoryEcc" data-verdict="unsupported"/)
    assert.match(html, /Not available/)
})

test('a check of a newer agent is listed after the known ones with a readable title', () => {
    const view = model.buildHealthView(
        parse({
            overall: 'warning',
            checks: [
                { id: 'gpuMemory', verdict: 'warning', reason: 'Errors.' },
                { id: 'fans', verdict: 'ok', reason: 'Running.' },
            ],
        }),
    )

    assert.deepEqual(
        view.rows.map(({ id, title }) => [id, title]),
        [
            ['fans', 'Fans'],
            ['gpuMemory', 'Gpu memory'],
        ],
    )
    assert.equal(view.rows[1].link, undefined)
})

test('a verdict of a newer agent reads as not checked', () => {
    const view = model.buildHealthView(parse({ checks: [{ id: 'smart', verdict: 'exploding' }] }))

    assert.equal(view.rows[0].verdict, 'unavailable')
    assert.equal(view.rows[0].reason, 'The agent gave no reason.')
    assert.equal(view.overall, 'unavailable')
})

test('the panel applies only to a report with checks', () => {
    assert.equal(model.healthHasContent(parse(golden('hardware-health-warning'))), true)
    assert.equal(model.healthHasContent(parse({ overall: 'ok' })), false)
})

test('the panel registers on the system group with the section it reads', () => {
    assert.equal(panels.hardwareHealthPanel.id, 'hardware-health')
    assert.equal(panels.hardwareHealthPanel.group, 'system')
    assert.equal(panels.hardwareHealthPanel.placement, 'node')
    assert.deepEqual(panels.hardwareHealthPanel.sectionNames, ['hardwareHealth'])
    const applies = (payload) =>
        panels.hardwareHealthPanel.appliesTo({ sections: { hardwareHealth: section('hardwareHealth', payload) } })
    assert.equal(applies(golden('hardware-health-warning')), true)
    assert.equal(applies({ overall: 'ok' }), false)
    assert.equal(panels.hardwareHealthPanel.appliesTo({ sections: {} }), false)
})

test('the card shows a mark, a word and the reason for every check and the links of the checks that ran', () => {
    const html = render(golden('hardware-health-warning'))

    assert.match(html, /data-check="battery" data-verdict="warning"/)
    assert.match(html, /data-check="memoryEcc" data-verdict="unavailable"/)
    assert.match(html, /Not checked/)
    assert.match(html, /79% of the design capacity after 412 cycles/)
    assert.match(html, /Open battery panel/)
    assert.match(html, /Open SMART details/)
    assert.match(html, /Open thermals/)
    assert.match(html, /3 warnings/)
})

test('a payload the card cannot read gives a notice', () => {
    assert.match(render('no report'), /could not be read/)
})

test('the storage link keeps the rest of the address and selects the node and the storage view', () => {
    const address = links.storageViewAddress(
        { pathname: '/dashboard', search: '?node=other&view=overview&workload=w1&sensor=cpu.usage', hash: '#top' },
        'node-1',
    )
    const url = new URL(address, 'https://example.test')

    assert.equal(url.pathname, '/dashboard')
    assert.equal(url.searchParams.get('node'), 'node-1')
    assert.equal(url.searchParams.get('view'), 'storage')
    assert.equal(url.searchParams.get('workload'), null)
    assert.equal(url.searchParams.get('sensor'), 'cpu.usage')
    assert.equal(url.hash, '#top')
})

test('the local alert input keeps only the alertable checks with their reasons', () => {
    const checks = localHealthChecks({ hardwareHealth: golden('hardware-health-critical') })
    assert.ok(checks.length > 0)
    for (const { id } of checks) assert.ok(['smart', 'memoryEcc', 'stabilityFailure'].includes(id))
    assert.equal(checks.find(({ id }) => id === 'smart')?.verdict, 'critical')
    assert.ok(checks.find(({ id }) => id === 'smart')?.reason)
})

test('the local alert input is absent without a readable health section', () => {
    assert.equal(localHealthChecks(undefined), undefined)
    assert.equal(localHealthChecks({}), undefined)
    assert.equal(localHealthChecks({ hardwareHealth: 'broken' }), undefined)
})
