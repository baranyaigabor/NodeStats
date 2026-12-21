import test from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadTsModule } from './ts-graph.mjs'
import { golden, overlappingPowerSources, section } from './support/host-fixtures.mjs'

const dir = new URL('../src/components/monitor/hardware/', import.meta.url)
const replacements = {
    './hardware.css': {},
    './sections.css': {},
    'next/link': { __esModule: true, default: ({ href, children }) => createElement('a', { href }, children) },
}
const load = (name) => loadTsModule(new URL(name, dir), replacements)

const format = load('hardware-format.ts')
const usage = load('usage-level.ts')
const apple = load('apple-silicon-model.ts')
const gpu = load('gpu-model.ts')
const power = load('power-device-model.ts')
const sources = load('power-source-model.ts')
const panels = load('hardware-panels.ts')
const applePanel = load('AppleSiliconPanel.tsx').default
const gpuPanel = load('GpuPanel.tsx').default
const batteryPanel = load('BatteryPanel.tsx').default

const NOW = Date.parse('2026-12-14T12:00:00.000Z')
const render = (component, name, payload, overrides = {}) =>
    renderToStaticMarkup(
        createElement(component, { sections: { [name]: section(name, payload) }, nowMs: NOW, ...overrides }),
    )

test('a missing value renders as the placeholder and a reported zero as zero in every format', () => {
    for (const formatted of [
        format.formatWatts,
        format.formatWattHours,
        format.formatPercentage,
        format.formatBytes,
        format.formatMinutes,
        format.formatSeconds,
        format.formatCelsius,
        format.formatMegahertz,
        format.formatVolts,
    ]) {
        assert.equal(formatted(undefined), '—')
        assert.notEqual(formatted(0), '—')
    }
    assert.equal(format.formatWatts(0), '0 W')
    assert.equal(format.formatWatts(0.004), '<0.01 W')
    assert.equal(format.formatPercentage(91.8), '91.8%')
})

test('durations are phrased in hours and whole minutes', () => {
    assert.equal(format.formatMinutes(45), '45 min')
    assert.equal(format.formatMinutes(176), '2 h 56 min')
    assert.equal(format.formatMinutes(120), '2 h')
    assert.equal(format.formatSeconds(30), '30 s')
    assert.equal(format.formatSeconds(1860), '31 min')
    assert.equal(format.formatSeconds(3661), '1 h 1 min')
})

test('only the figures the host reported are listed', () => {
    const kept = format.reported([{ label: 'A', value: '1' }, undefined, { label: 'B', value: '2' }])
    assert.deepEqual(
        kept.map(({ label }) => label),
        ['A', 'B'],
    )
})

test('usage is judged against fixed thresholds and an unknown limit is not judged', () => {
    assert.equal(usage.usageLevel(undefined), 'unknown')
    assert.equal(usage.usageLevel(0), 'normal')
    assert.equal(usage.usageLevel(74.9), 'normal')
    assert.equal(usage.usageLevel(75), 'elevated')
    assert.equal(usage.usageLevel(90), 'high')
    assert.equal(usage.usageLevelLabel('high'), 'High')
    assert.equal(usage.usageLevelLabel('elevated'), 'Elevated')
    assert.equal(usage.usageLevelLabel('normal'), undefined)
    assert.equal(usage.usageLevelLabel('unknown'), undefined)
})

test('a privileged Mac shows the power of every domain and the combined power', () => {
    const view = apple.buildAppleSiliconView(golden('apple-silicon-privileged'))
    assert.equal(view.chipName, 'Apple M5 Pro')
    assert.equal(view.chipDetail, 'M5 Pro')
    assert.deepEqual(
        view.domains.map(({ key, watts }) => [key, watts]),
        [
            ['cpu', '5.12 W'],
            ['gpu', '0.05 W'],
            ['ane', '0 W'],
            ['dram', '0.48 W'],
        ],
    )
    assert.equal(view.combined.watts, '5.17 W')
    assert.equal(view.windowNote, 'Average power over 1 s')
})

test('a denied energy counter is permission missing with the hint and never zero watts', () => {
    const view = apple.buildAppleSiliconView(golden('apple-silicon-unprivileged'))
    const byKey = Object.fromEntries(view.domains.map((domain) => [domain.key, domain]))
    for (const key of ['cpu', 'dram']) {
        assert.equal(byKey[key].watts, undefined, key)
        assert.equal(byKey[key].status.state, 'denied')
        assert.equal(byKey[key].status.label, 'Permission missing')
        assert.match(byKey[key].status.detail, /elevated access may be required\. To enable these counters/)
    }
    assert.equal(byKey.gpu.watts, '0.05 W')
    assert.equal(byKey.ane.watts, undefined)
    assert.equal(byKey.ane.status.state, 'unknown')
    assert.equal(view.combined.watts, undefined)
    assert.match(view.combined.note, /Missing: CPU, Neural Engine/)
})

test('an Intel Mac has no chip counters and says so instead of showing zero watts', () => {
    const view = apple.buildAppleSiliconView(golden('apple-silicon-intel'))
    assert.equal(view.isAppleSilicon, false)
    assert.match(view.chipDetail, /Intel Mac/)
    assert.deepEqual(view.domains, [])
    assert.equal(view.combined, undefined)
    assert.deepEqual(
        view.sources.map(({ key, status }) => [key, status.state]),
        [
            ['ioreport', 'unsupported'],
            ['memoryPressure', 'current'],
        ],
    )
})

test('the memory pressure shows the level, the free share and the swap with its encryption', () => {
    const { pressure } = apple.buildAppleSiliconView(golden('apple-silicon-privileged'))
    assert.equal(pressure.level, 'Normal')
    assert.deepEqual(
        pressure.stats.map(({ label }) => label),
        ['Free memory', 'Swap used'],
    )
    assert.equal(pressure.stats[1].note, 'Encrypted swap')
})

test('the Apple Silicon panel belongs to macOS nodes only', () => {
    assert.equal(apple.isMacPlatform('macos'), true)
    assert.equal(apple.isMacPlatform('darwin'), true)
    assert.equal(apple.isMacPlatform('linux'), false)
    assert.equal(apple.isMacPlatform('windows'), false)
    assert.equal(apple.isMacPlatform(undefined), false)
    const sectionOf = (payload, overrides) => section('appleSilicon', payload, overrides)
    const applies = (platform, appleSection) =>
        panels.appleSiliconPanel.appliesTo({ platform, sections: { appleSilicon: appleSection } })
    const reported = sectionOf(golden('apple-silicon-privileged'))
    assert.equal(applies('macos', reported), true)
    assert.equal(applies('linux', reported), false)
    assert.equal(applies('macos', undefined), false)
    assert.equal(applies('macos', sectionOf(undefined, { freshness: 'denied', payload: undefined })), true)
    assert.equal(applies('macos', sectionOf(undefined, { freshness: 'unsupported', payload: undefined })), false)
})

test('the Apple Silicon panel words a denied domain and keeps the other domains', () => {
    const html = render(applePanel, 'appleSilicon', golden('apple-silicon-unprivileged'))
    assert.match(html, /Permission missing/)
    assert.match(html, /elevated access may be required/)
    assert.match(html, /0\.05 W/)
    assert.doesNotMatch(html, />0 W</)
    assert.match(html, /Memory pressure/)
})

test('two adapters are two cards, each with its own memory pools and processes', () => {
    const view = gpu.buildGpuView(golden('gpu-details-two-adapters'))
    assert.equal(view.adapters.length, 2)
    const [nvidia, amd] = view.adapters
    assert.equal(nvidia.name, 'NVIDIA GeForce RTX 4090')
    assert.deepEqual(
        nvidia.memory.map(({ label }) => label),
        ['Dedicated (VRAM)'],
    )
    assert.deepEqual(
        amd.memory.map(({ label }) => label),
        ['Dedicated (VRAM)', 'Shared (system memory)'],
    )
    assert.equal(nvidia.processes.length, 2)
    assert.equal(amd.processes.length, 1)
    assert.equal(nvidia.stats.find(({ label }) => label === 'Video encoder').value, '0%')
    assert.equal(nvidia.stats.find(({ label }) => label === 'Video decoder').value, '8%')
})

test('the same device from two sources is one card and the two cards of equal models stay two', () => {
    const base = {
        id: 'pci:0000:01:00.0',
        vendor: 'nvidia',
        status: 'ok',
        pciAddress: '0000:01:00.0',
        sources: ['nvml'],
    }
    const merged = gpu.dedupeAdapters([
        base,
        { ...base, id: 'sysfs-card0', pciAddress: '01:00.0', sources: ['sysfs'], temperatureC: 50 },
        { ...base, id: 'pci:0000:02:00.0', pciAddress: '0000:02:00.0', pciId: '10de:2684' },
    ])
    assert.equal(merged.length, 2)
    const first = merged.find(({ pciAddress }) => pciAddress === '0000:01:00.0')
    assert.deepEqual(first.sources, ['nvml', 'sysfs'])
    assert.equal(first.temperatureC, 50)
})

test('the PCIe link is shown against its maximum and flagged only when it is below it', () => {
    const view = gpu.buildGpuView(golden('gpu-details-two-adapters'))
    assert.deepEqual(view.adapters[0].pcie, { current: 'Gen 4 x16', maximum: 'Gen 4 x16', reduced: false })
    assert.equal(gpu.pcieView({ generation: 3, width: 16, maxGeneration: 4, maxWidth: 16 }).reduced, true)
    assert.equal(gpu.pcieView({ generation: 4, width: 8, maxGeneration: 4, maxWidth: 16 }).reduced, true)
    assert.equal(gpu.pcieView({ generation: 4, maxGeneration: undefined }).reduced, false)
    assert.equal(gpu.pcieView(undefined), undefined)
    assert.equal(gpu.pcieView({}), undefined)
})

test('dedicated and shared memory are separate pools with their own share', () => {
    const [, amd] = gpu.buildGpuView(golden('gpu-details-two-adapters')).adapters
    assert.equal(amd.memory[0].percent, 50)
    assert.equal(amd.memory[1].used, '1 GiB')
    assert.ok(amd.memory[1].percent > 0 && amd.memory[1].percent < 10)
})

test('a missing vendor library is an unsupported source and its adapters still show', () => {
    const view = gpu.buildGpuView(golden('gpu-details-no-vendor-library'))
    const nvml = view.sources.find(({ key }) => key === 'nvml')
    assert.equal(nvml.status.state, 'unsupported')
    assert.equal(nvml.status.label, 'Not available')
    assert.match(nvml.status.detail, /NVIDIA library is not installed/)
    assert.equal(view.adapters.length, 1)
    assert.equal(view.adapters[0].note, 'may not read: fan')
    assert.equal(view.sources.find(({ key }) => key === 'fdinfo').status.state, 'denied')
})

test('a process whose memory the driver does not state is not shown as zero bytes', () => {
    const view = gpu.buildGpuView(golden('gpu-details-two-adapters'))
    const xorg = view.adapters[0].processes.find(({ name }) => name === 'Xorg')
    assert.equal(xorg.dedicated, '—')
    assert.equal(xorg.shared, '—')
    assert.equal(xorg.memoryNote, 'Not reported by the driver')
    const python = view.adapters[0].processes.find(({ name }) => name === 'python3')
    assert.equal(python.dedicated, '1 GiB')
    assert.equal(python.memoryNote, undefined)
})

test('a process without a name falls back to its PID and one on an unknown adapter is kept apart', () => {
    const payload = golden('gpu-details-two-adapters')
    const view = gpu.buildGpuView({
        ...payload,
        processes: [
            ...payload.processes,
            { adapterId: 'pci:0000:09:00.0', kind: 'unknown', memoryStatus: 'ok', pid: 7, sources: [] },
        ],
    })
    assert.equal(view.otherProcesses.length, 1)
    assert.equal(view.otherProcesses[0].name, 'PID 7')
    const unnamed = view.adapters[1].processes[0]
    assert.equal(unnamed.name, 'PID 4200000001')
})

test('the GPU panel applies when an adapter exists or a source was denied, not when nothing was found', () => {
    assert.equal(gpu.gpuHasContent(golden('gpu-details-two-adapters')), true)
    assert.equal(gpu.gpuHasContent({ adapters: [], sources: { fdinfo: { status: 'denied' } } }), true)
    assert.equal(gpu.gpuHasContent({ adapters: [], sources: { nvml: { status: 'unsupported' } } }), false)
    assert.equal(gpu.gpuHasContent({}), false)
})

test('the GPU panel lists the adapters, the process table and says a missing process has not exited', () => {
    const html = render(gpuPanel, 'gpuDetails', golden('gpu-details-two-adapters'))
    assert.match(html, /NVIDIA GeForce RTX 4090/)
    assert.match(html, /Dedicated \(VRAM\)/)
    assert.match(html, /Shared \(system memory\)/)
    assert.match(html, /PCIe link: Gen 4 x16, maximum Gen 4 x16/)
    assert.match(html, /python3/)
    assert.match(html, /not necessarily exited/)
    const unsupported = render(gpuPanel, 'gpuDetails', golden('gpu-details-no-vendor-library'))
    assert.match(unsupported, /Not available/)
    assert.match(unsupported, /NVIDIA library is not installed/)
})

const APPLE_GPU = {
    adapters: [
        {
            id: 'macos:0',
            vendor: 'apple',
            status: 'ok',
            name: 'Apple M5 Pro',
            sources: ['ioregistry'],
            coreCount: 20,
            utilizationPercent: 12,
            memory: { sharedUsedBytes: 1181116006 },
        },
    ],
    processes: [],
    processSource: 'unsupported',
    sources: { ioregistry: { status: 'ok' } },
}

test('unified memory without a total says how much is in use and never "of —"', () => {
    const [adapter] = gpu.buildGpuView(APPLE_GPU).adapters
    assert.equal(adapter.memory.length, 1)
    assert.equal(adapter.memory[0].label, 'Unified memory')
    assert.equal(adapter.memory[0].percent, undefined)
    assert.equal(adapter.memory[0].summary, '1.1 GiB in use')
    const html = render(gpuPanel, 'gpuDetails', APPLE_GPU)
    assert.match(html, /Unified memory: 1\.1 GiB in use/)
    assert.doesNotMatch(html, /of —/)
})

test('a platform that cannot list processes does not show the process sentence', () => {
    assert.equal(gpu.buildGpuView(APPLE_GPU).processesListed, false)
    assert.doesNotMatch(render(gpuPanel, 'gpuDetails', APPLE_GPU), /not necessarily exited/)
    assert.equal(gpu.buildGpuView({ ...APPLE_GPU, processSource: 'available' }).processesListed, true)
    assert.match(render(gpuPanel, 'gpuDetails', { ...APPLE_GPU, processSource: 'available' }), /not necessarily exited/)
})

test('an old agent without processSource is judged by its sources', () => {
    const { processSource, ...old } = APPLE_GPU
    assert.equal(processSource, 'unsupported')
    assert.equal(gpu.buildGpuView(old).processesListed, false)
    assert.equal(gpu.buildGpuView(golden('gpu-details-two-adapters')).processesListed, true)
    assert.equal(gpu.buildGpuView({ adapters: [] }).processesListed, true)
})

test('a pool with a known total still shows both figures and a bar', () => {
    const [, amd] = gpu.buildGpuView(golden('gpu-details-two-adapters')).adapters
    assert.equal(amd.memory[0].summary, '256 MiB of 512 MiB')
})

test('the sign of the charge rate decides between charging and discharging', () => {
    assert.deepEqual(power.describeChargeRate(12.5), { direction: 'charging', text: 'Charging at 12.5 W' })
    assert.deepEqual(power.describeChargeRate(-11.4), { direction: 'discharging', text: 'Discharging at 11.4 W' })
    assert.deepEqual(power.describeChargeRate(0), { direction: 'idle', text: 'Idle, 0 W' })
    assert.equal(power.describeChargeRate(undefined), undefined)
})

test('health exists only when the design and the full charge capacity are both known', () => {
    assert.equal(power.batteryHealth({ designWh: 57, fullChargeWh: 52.3 }), (52.3 / 57) * 100)
    assert.equal(power.batteryHealth({ designWh: 57 }), undefined)
    assert.equal(power.batteryHealth({ fullChargeWh: 52.3 }), undefined)
    assert.equal(power.batteryHealth({ healthPercent: 90 }), undefined)
    assert.equal(power.batteryHealth({ designWh: 0, fullChargeWh: 10 }), undefined)
    assert.equal(power.batteryHealth({ designWh: 57, fullChargeWh: 52.3, healthPercent: 91.8 }), 91.8)
})

test('the supply of a UPS is read from its status flags and unknown flags stay unknown', () => {
    assert.equal(power.upsSupply(['OL']), 'mains')
    assert.equal(power.upsSupply(['OB', 'DISCHRG']), 'battery')
    assert.equal(power.upsSupply(['OL', 'OB']), 'battery')
    assert.equal(power.upsSupply(['ALARM']), 'unknown')
    assert.equal(power.upsSupply(undefined), 'unknown')
})

test('a laptop on battery and a UPS on mains each get a card with their own figures', () => {
    const view = power.buildPowerView(golden('power-laptop-and-ups'), NOW)
    assert.equal(view.supply, 'Running on battery')
    const [battery, ups] = view.devices
    assert.equal(battery.kindLabel, 'Battery')
    assert.equal(battery.chargeRate.direction, 'discharging')
    const stat = (device, label) => device.stats.find((entry) => entry.label === label)?.value
    assert.equal(stat(battery, 'Cycle count'), '212')
    assert.equal(stat(battery, 'Design capacity'), '57 Wh')
    assert.equal(stat(battery, 'Full charge'), '52.3 Wh')
    assert.equal(stat(battery, 'Health'), '91.8%')
    assert.equal(stat(battery, 'Time to empty'), '2 h 56 min')
    assert.equal(ups.kindLabel, 'UPS')
    assert.equal(ups.ups.supply, 'mains')
    assert.equal(ups.ups.supplyLabel, 'On mains')
    assert.equal(ups.percent, 100)
    assert.equal(ups.ups.stats.find(({ label }) => label === 'Runtime').value, '31 min')
    assert.equal(ups.ups.interruption, undefined)
})

test('a battery without a design capacity shows no health instead of zero', () => {
    const payload = golden('power-laptop-and-ups')
    const [battery] = payload.devices
    const rest = { ...battery, designWh: undefined, healthPercent: undefined }
    const view = power.buildPowerView({ ...payload, devices: [rest] }, NOW)
    assert.equal(
        view.devices[0].stats.some(({ label }) => label === 'Health'),
        false,
    )
})

test('a UPS that missed its polls is stale and interrupted and says how old its values are', () => {
    const view = power.buildPowerView(golden('power-stale-ups'), NOW)
    const [ups] = view.devices
    assert.equal(ups.status.state, 'stale')
    assert.equal(ups.hasValues, true)
    assert.match(ups.staleNote, /Last values from/)
    assert.equal(ups.ups.interruption, 'Interrupted: the UPS missed 3 polls.')
    assert.match(ups.status.detail, /did not answer for 3 polls/)
})

test('a host without a battery and a UPS has nothing to show and the panel stays away', () => {
    const payload = golden('power-none')
    assert.equal(power.powerHasContent(payload), false)
    assert.equal(power.powerHasContent(golden('power-laptop-and-ups')), true)
    const denied = { devices: [], sources: { battery: { status: 'denied' } } }
    assert.equal(power.powerHasContent(denied), true)
    const applies = (powerSection) => panels.batteryPanel.appliesTo({ sections: { power: powerSection } })
    assert.equal(applies(section('power', payload)), false)
    assert.equal(applies(section('power', golden('power-laptop-and-ups'))), true)
    assert.equal(applies(undefined), false)
})

test('a device that is not read shows the placeholder and its reason, never a percentage of zero', () => {
    const view = power.buildPowerView(
        { devices: [{ id: 'sysfs:BAT0', kind: 'battery', status: 'denied', reason: 'no access', percent: 0 }] },
        NOW,
    )
    const [device] = view.devices
    assert.equal(device.hasValues, false)
    assert.equal(device.percentText, '—')
    assert.deepEqual(device.stats, [])
    assert.equal(device.chargeRate, undefined)
})

test('the battery panel words the sign, the supply and the stale state', () => {
    const html = render(batteryPanel, 'power', golden('power-laptop-and-ups'))
    assert.match(html, /Discharging at 11\.4 W/)
    assert.match(html, /Running on battery/)
    assert.match(html, /Cycle count/)
    assert.match(html, /On mains/)
    const stale = render(batteryPanel, 'power', golden('power-stale-ups'))
    assert.match(stale, /Stale/)
    assert.match(stale, /Interrupted: the UPS missed 3 polls/)
})

test('the designated source is shown with its coverage and the overlapping readings with a warning', () => {
    const view = sources.buildPowerSourceView(overlappingPowerSources)
    assert.equal(view.designated.label, 'System load')
    assert.equal(view.designated.coverage, 'system')
    assert.match(view.designated.coverageNote, /whole machine/)
    assert.match(view.overlapWarning, /never added together/)
    assert.deepEqual(
        view.readings.map(({ key, designated, overlap }) => [key, designated, overlap]),
        [
            ['power.system.load', true, true],
            ['power.soc.a1b2c3d4', false, true],
        ],
    )
    assert.equal(view.readings[1].watts, '7.9 W')
})

test('readings are never summed: no field of the view holds a total', () => {
    const view = sources.buildPowerSourceView(overlappingPowerSources)
    const serialized = JSON.stringify(view)
    assert.doesNotMatch(serialized, /19\.3/)
})

test('a partial designated source warns that the energy can be understated', () => {
    const view = sources.buildPowerSourceView({
        ...overlappingPowerSources,
        designated: { ...overlappingPowerSources.designated, kind: 'package', coverage: 'partial' },
    })
    assert.match(view.designated.coverageNote, /understated/)
})

test('without a designated source the row says energy is not accumulated, and unavailable sources keep their reason', () => {
    const view = sources.buildPowerSourceView({
        counterEpoch: 'e',
        observedAt: '2026-12-14T09:00:00+00:00',
        sources: [{ key: 'power.gpu', kind: 'gpu', label: 'GPU', watts: 40, overlap: false }],
        unavailable: [{ key: 'power.battery', kind: 'battery', reason: 'no reading for 90 s' }],
        truncated: true,
    })
    assert.equal(view.designated, undefined)
    assert.match(view.designatedNote, /not accumulated/)
    assert.equal(view.overlapWarning, undefined)
    assert.deepEqual(view.unavailable, [{ key: 'power.battery', label: 'Battery', reason: 'no reading for 90 s' }])
    assert.equal(view.truncated, true)
})
