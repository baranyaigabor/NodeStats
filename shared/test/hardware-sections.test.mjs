import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
    GPU_MAX_ADAPTERS,
    HARDWARE_REASON_MAX_CHARS,
    HARDWARE_SECTION_PAYLOADS,
    RESERVED_SECTION_NAMES,
    SECTION_NAME_PATTERN,
    sectionIsCurrent,
    withSectionMeta,
} from '../dist/index.js'

const GOLDEN_DIRECTORY = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    'client',
    'src',
    'hardware',
    'golden',
)

const SECTION_BY_PREFIX = [
    ['apple-silicon-', 'appleSilicon'],
    ['gpu-details-', 'gpuDetails'],
    ['power-', 'power'],
]

const goldenFiles = () =>
    readdirSync(GOLDEN_DIRECTORY)
        .filter((file) => file.endsWith('.json'))
        .sort()

const readGolden = (file) => JSON.parse(readFileSync(join(GOLDEN_DIRECTORY, file), 'utf8'))

const sectionOf = (file) => {
    const entry = SECTION_BY_PREFIX.find(([prefix]) => file.startsWith(prefix))
    assert.ok(entry, `${file} has no section prefix`)
    return entry[1]
}

const schemaOf = (file) => HARDWARE_SECTION_PAYLOADS[sectionOf(file)]

const meta = (overrides = {}) => ({
    tier: 'medium',
    status: 'ok',
    collectedAt: '2026-01-01T00:00:00+00:00',
    intervalMs: 10_000,
    ...overrides,
})

test('the agent golden files exist for every hardware section', () => {
    const covered = new Set(goldenFiles().map(sectionOf))

    assert.deepEqual([...covered].sort(), Object.keys(HARDWARE_SECTION_PAYLOADS).sort())
})

test('every golden payload parses and the schema drops none of its fields', () => {
    for (const file of goldenFiles()) {
        const golden = readGolden(file)
        const parsed = schemaOf(file).parse(golden)

        assert.deepEqual(JSON.parse(JSON.stringify(parsed)), golden, file)
    }
})

test('a golden payload is accepted next to the metadata the registry writes', () => {
    for (const file of goldenFiles()) {
        const golden = readGolden(file)
        const parsed = withSectionMeta(schemaOf(file)).parse({ ...golden, ...meta() })

        assert.equal(parsed.status, 'ok', file)
        assert.equal(parsed.tier, 'medium', file)
        assert.equal(sectionIsCurrent(parsed), true, file)
    }
})

test('a section that went out with metadata only parses with every payload field absent', () => {
    for (const name of Object.keys(HARDWARE_SECTION_PAYLOADS)) {
        const parsed = withSectionMeta(HARDWARE_SECTION_PAYLOADS[name]).parse(meta({ status: 'denied' }))

        assert.equal(parsed.status, 'denied', name)
        assert.equal(sectionIsCurrent(parsed), false, name)
        assert.deepEqual(
            Object.keys(parsed).filter(
                (key) => parsed[key] !== undefined && !['tier', 'status', 'collectedAt', 'intervalMs'].includes(key),
            ),
            [],
            name,
        )
    }
})

test('the section names follow the registry rules', () => {
    for (const name of Object.keys(HARDWARE_SECTION_PAYLOADS)) {
        assert.match(name, SECTION_NAME_PATTERN)
        assert.equal(RESERVED_SECTION_NAMES.includes(name), false)
    }
})

test('a withheld Apple Silicon domain keeps its status and carries no number', () => {
    const parsed = HARDWARE_SECTION_PAYLOADS.appleSilicon.parse(readGolden('apple-silicon-unprivileged.json'))

    assert.equal(parsed.energy.cpu.status, 'denied')
    assert.equal(parsed.energy.cpu.watts, undefined)
    assert.equal(parsed.energy.gpu.watts, 0.053)
    assert.equal(parsed.energy.combinedWatts, undefined)
    assert.equal(parsed.sources.ioreport.status, 'ok')
})

test('an Intel Mac reports unsupported energy and no energy object', () => {
    const parsed = HARDWARE_SECTION_PAYLOADS.appleSilicon.parse(readGolden('apple-silicon-intel.json'))

    assert.equal(parsed.chip.appleSilicon, false)
    assert.equal(parsed.energy, undefined)
    assert.equal(parsed.sources.ioreport.status, 'unsupported')
})

test('the charge rate keeps its sign and a real zero stays a number', () => {
    const parsed = HARDWARE_SECTION_PAYLOADS.power.parse(readGolden('power-laptop-and-ups.json'))
    const battery = parsed.devices.find((device) => device.kind === 'battery')

    assert.equal(battery.chargeRateW < 0, true)
    const zero = HARDWARE_SECTION_PAYLOADS.power.parse({
        devices: [{ id: 'sysfs:BAT0', status: 'ok', cycleCount: 0, chargeRateW: 0, percent: 0 }],
    })
    assert.equal(zero.devices[0].cycleCount, 0)
    assert.equal(zero.devices[0].chargeRateW, 0)
    assert.equal(zero.devices[0].percent, 0)
})

test('a stale UPS stays visible with its own status', () => {
    const parsed = HARDWARE_SECTION_PAYLOADS.power.parse(readGolden('power-stale-ups.json'))

    assert.equal(parsed.devices[0].status, 'stale')
    assert.equal(parsed.devices[0].ups.missedPolls, 3)
    assert.equal(parsed.sources.battery.status, 'unsupported')
})

test('a machine without power hardware has two unsupported sources and no devices', () => {
    const parsed = HARDWARE_SECTION_PAYLOADS.power.parse(readGolden('power-none.json'))

    assert.deepEqual(parsed.devices, [])
    assert.equal(parsed.sources.battery.status, 'unsupported')
    assert.equal(parsed.sources.ups.status, 'unsupported')
})

test('a process without a memory figure reports why and never a zero', () => {
    const parsed = HARDWARE_SECTION_PAYLOADS.gpuDetails.parse(readGolden('gpu-details-two-adapters.json'))
    const xorg = parsed.processes.find((process) => process.pid === 99)

    assert.equal(xorg.memoryStatus, 'unsupported')
    assert.equal(xorg.dedicatedBytes, undefined)
    assert.equal(xorg.sharedBytes, undefined)
})

test('a merged adapter lists every source and an adapter with partial access names the gap', () => {
    const parsed = HARDWARE_SECTION_PAYLOADS.gpuDetails.parse(readGolden('gpu-details-two-adapters.json'))

    assert.deepEqual(parsed.adapters[0].sources, ['nvml', 'sysfs'])
    assert.equal(parsed.adapters[1].reason, 'may not read: fan')
    assert.equal(parsed.adapters[1].status, 'ok')
})

test('a missing vendor library is an unsupported source and the other sources still deliver', () => {
    const parsed = HARDWARE_SECTION_PAYLOADS.gpuDetails.parse(readGolden('gpu-details-no-vendor-library.json'))

    assert.equal(parsed.sources.nvml.status, 'unsupported')
    assert.equal(parsed.sources.fdinfo.status, 'denied')
    assert.equal(parsed.adapters.length, 1)
})

test('the process source is optional and an unknown value degrades to absent', () => {
    const parse = (processSource) =>
        HARDWARE_SECTION_PAYLOADS.gpuDetails.parse({ adapters: [], processes: [], processSource, sources: {} })

    assert.equal(parse('unsupported').processSource, 'unsupported')
    assert.equal(parse('available').processSource, 'available')
    assert.equal(parse('sometimes').processSource, undefined)
    assert.equal(HARDWARE_SECTION_PAYLOADS.gpuDetails.parse({ adapters: [] }).processSource, undefined)
})

test('unknown enum values degrade instead of failing the section', () => {
    const parsed = HARDWARE_SECTION_PAYLOADS.gpuDetails.parse({
        adapters: [{ id: 'pci:0000:01:00.0', vendor: 'matrox', status: 'sleeping' }],
        processes: [{ pid: 1, adapterId: 'x', kind: 'raytracing', memoryStatus: 'maybe' }],
        sources: { nvml: { status: 'broken' } },
    })

    assert.equal(parsed.adapters[0].vendor, 'other')
    assert.equal(parsed.adapters[0].status, 'unknown')
    assert.equal(parsed.processes[0].kind, 'unknown')
    assert.equal(parsed.processes[0].memoryStatus, 'unknown')
    assert.equal(parsed.sources.nvml.status, 'unknown')
})

test('an out of range value is dropped and never kept as a wrong number', () => {
    const parsed = HARDWARE_SECTION_PAYLOADS.gpuDetails.parse({
        adapters: [
            {
                id: 'pci:0000:01:00.0',
                vendor: 'nvidia',
                status: 'ok',
                utilizationPercent: 140,
                temperatureC: -400,
                fanRpm: -1,
                memory: { dedicatedTotalBytes: -5, dedicatedUsedBytes: 1024 },
                pcie: { generation: 9, width: 16 },
                name: 'x'.repeat(500),
            },
        ],
    })
    const [adapter] = parsed.adapters

    assert.equal(adapter.utilizationPercent, undefined)
    assert.equal(adapter.temperatureC, undefined)
    assert.equal(adapter.fanRpm, undefined)
    assert.equal(adapter.memory.dedicatedTotalBytes, undefined)
    assert.equal(adapter.memory.dedicatedUsedBytes, 1024)
    assert.equal(adapter.pcie.generation, undefined)
    assert.equal(adapter.pcie.width, 16)
    assert.equal(adapter.name, undefined)
})

test('an unbounded list is dropped as a whole', () => {
    const adapter = (index) => ({ id: `drm:card${index}`, vendor: 'other', status: 'ok' })
    const full = HARDWARE_SECTION_PAYLOADS.gpuDetails.parse({
        adapters: Array.from({ length: GPU_MAX_ADAPTERS }, (_, index) => adapter(index)),
    })
    const over = HARDWARE_SECTION_PAYLOADS.gpuDetails.parse({
        adapters: Array.from({ length: GPU_MAX_ADAPTERS + 1 }, (_, index) => adapter(index)),
    })

    assert.equal(full.adapters.length, GPU_MAX_ADAPTERS)
    assert.equal(over.adapters, undefined)
})

test('a reason longer than the agent ever sends is dropped', () => {
    const parsed = HARDWARE_SECTION_PAYLOADS.appleSilicon.parse({
        sources: {
            ioreport: { status: 'denied', reason: 'x'.repeat(HARDWARE_REASON_MAX_CHARS + 1) },
        },
    })

    assert.equal(parsed.sources.ioreport.status, 'denied')
    assert.equal(parsed.sources.ioreport.reason, undefined)
})

test('fields of a newer agent are ignored and a missing section object parses as empty', () => {
    const parsed = HARDWARE_SECTION_PAYLOADS.power.parse({ devices: [], futureField: { a: 1 } })

    assert.equal('futureField' in parsed, false)
    assert.deepEqual(HARDWARE_SECTION_PAYLOADS.appleSilicon.parse({}), {})
})

test('a payload of the wrong type is rejected as a whole', () => {
    for (const schema of Object.values(HARDWARE_SECTION_PAYLOADS)) {
        assert.equal(schema.safeParse('text').success, false)
        assert.equal(schema.safeParse(null).success, false)
    }
})
