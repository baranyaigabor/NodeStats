import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
    FAN_COUNT_KEY,
    HEALTH_ALERTABLE_CHECK_IDS,
    HEALTH_CHECK_IDS,
    HEALTH_THRESHOLDS,
    HardwareHealthSectionSchema,
    SAMPLE_SECTION_SCHEMAS,
    alertableCriticalChecks,
    batteryVerdict,
    diskIoErrorVerdict,
    eccVerdict,
    fanMetricKey,
    fanVerdict,
    kernelPanicVerdict,
    overallVerdict,
    parseFanMetricKey,
    smartVerdict,
    ssdWearVerdict,
    summarizeChecks,
    thermalStateVerdict,
    worstVerdict,
} from '../dist/index.js'

const GOLDEN_DIRECTORY = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    'client',
    'src',
    'hardware_health',
    'golden',
)

const goldenFiles = () =>
    readdirSync(GOLDEN_DIRECTORY)
        .filter((file) => file.endsWith('.json'))
        .sort()

const readGolden = (file) => JSON.parse(readFileSync(join(GOLDEN_DIRECTORY, file), 'utf8'))

const checkOf = (report, id) => report.checks.find((check) => check.id === id)

test('the agent golden files parse and the schema drops none of their fields', () => {
    assert.ok(goldenFiles().length >= 3)
    for (const file of goldenFiles()) {
        const golden = readGolden(file)
        const parsed = HardwareHealthSectionSchema.parse(golden)

        assert.deepEqual(JSON.parse(JSON.stringify(parsed)), golden, file)
    }
})

test('a golden payload is accepted next to the metadata the registry writes', () => {
    const meta = { tier: 'slow', status: 'ok', collectedAt: '2026-12-21T10:00:01Z', intervalMs: 3_600_000 }
    for (const file of goldenFiles()) {
        const parsed = SAMPLE_SECTION_SCHEMAS.hardwareHealth.parse({ ...readGolden(file), ...meta })

        assert.equal(parsed.status, 'ok', file)
        assert.equal(parsed.tier, 'slow', file)
    }
})

test('every golden report lists the known checks in a fixed order', () => {
    for (const file of goldenFiles()) {
        assert.deepEqual(
            readGolden(file).checks.map((check) => check.id),
            [...HEALTH_CHECK_IDS],
            file,
        )
    }
})

test('the summary and the overall verdict of every golden report follow from its checks', () => {
    for (const file of goldenFiles()) {
        const golden = readGolden(file)

        assert.deepEqual(summarizeChecks(golden.checks), golden.summary, file)
        assert.equal(overallVerdict(golden.checks), golden.overall, file)
    }
})

test('the verdicts of the measured checks follow from their values and the one threshold table', () => {
    const recomputed = {
        battery: batteryVerdict,
        ssdWear: ssdWearVerdict,
        diskIoErrors: diskIoErrorVerdict,
        thermalState: thermalStateVerdict,
    }
    for (const file of goldenFiles()) {
        const golden = readGolden(file)
        for (const [id, verdictOf] of Object.entries(recomputed)) {
            const check = checkOf(golden, id)
            if (check.value === undefined) continue
            assert.equal(check.verdict, verdictOf(check.value), `${file} ${id}`)
        }
    }
})

test('a check that could not run is unavailable and carries a reason, never a value', () => {
    const golden = readGolden('hardware-health-unavailable.json')

    assert.equal(golden.overall, 'unavailable')
    for (const check of golden.checks) {
        assert.equal(check.verdict, 'unavailable', check.id)
        assert.ok(check.reason.length > 0, check.id)
        assert.equal(check.value, undefined, check.id)
    }
})

test('the battery boundaries are 80 and 60 percent of the design capacity', () => {
    assert.deepEqual(HEALTH_THRESHOLDS.battery, { warnBelowPercent: 80, criticalBelowPercent: 60 })
    assert.equal(batteryVerdict(80), 'ok')
    assert.equal(batteryVerdict(79.9), 'warning')
    assert.equal(batteryVerdict(60), 'warning')
    assert.equal(batteryVerdict(59.9), 'critical')
})

test('the SSD wear boundaries are 80 and 95 percent of the rated endurance', () => {
    assert.deepEqual(HEALTH_THRESHOLDS.ssdWear, { warnAbovePercent: 80, criticalAbovePercent: 95 })
    assert.equal(ssdWearVerdict(80), 'ok')
    assert.equal(ssdWearVerdict(80.1), 'warning')
    assert.equal(ssdWearVerdict(95), 'warning')
    assert.equal(ssdWearVerdict(95.1), 'critical')
})

test('a failed SMART assessment is critical and media errors on a passing drive are a warning', () => {
    assert.equal(smartVerdict(true, 0), 'ok')
    assert.equal(smartVerdict(true, undefined), 'ok')
    assert.equal(smartVerdict(true, 3), 'warning')
    assert.equal(smartVerdict(false, 0), 'critical')
})

test('an uncorrected memory error is critical and rising corrected errors are a warning', () => {
    assert.equal(eccVerdict(0, false), 'ok')
    assert.equal(eccVerdict(0, true), 'warning')
    assert.equal(eccVerdict(1, false), 'critical')
    assert.equal(HEALTH_THRESHOLDS.eccWindowHours, 24)
})

test('disk errors, the thermal level and a stopped fan escalate at their documented values', () => {
    assert.equal(diskIoErrorVerdict(0), 'ok')
    assert.equal(diskIoErrorVerdict(1), 'warning')
    assert.equal(diskIoErrorVerdict(25), 'critical')
    assert.equal(thermalStateVerdict(1), 'ok')
    assert.equal(thermalStateVerdict(2), 'warning')
    assert.equal(thermalStateVerdict(3), 'critical')
    assert.equal(fanVerdict(0, 40), 'ok')
    assert.equal(fanVerdict(0, 85), 'warning')
    assert.equal(fanVerdict(0, 95), 'critical')
    assert.equal(fanVerdict(2000, 95), 'ok')
})

test('kernel panics escalate at one and three within thirty days, like the agent', () => {
    assert.deepEqual(HEALTH_THRESHOLDS.kernelPanics, { warnAtCount: 1, criticalAtCount: 3, windowDays: 30 })
    assert.equal(kernelPanicVerdict(0), 'ok')
    assert.equal(kernelPanicVerdict(1), 'warning')
    assert.equal(kernelPanicVerdict(2), 'warning')
    assert.equal(kernelPanicVerdict(3), 'critical')
})

test('an unsupported check is counted on its own and never decides the overall verdict', () => {
    assert.equal(overallVerdict([{ verdict: 'ok' }, { verdict: 'unsupported' }]), 'ok')
    assert.equal(overallVerdict([{ verdict: 'unsupported' }]), 'unavailable')
    assert.deepEqual(summarizeChecks([{ verdict: 'ok' }, { verdict: 'unsupported' }, { verdict: 'unavailable' }]), {
        ok: 1,
        warning: 0,
        critical: 0,
        unavailable: 1,
        unsupported: 1,
    })
    const golden = readGolden('hardware-health-warning.json')
    const parsed = HardwareHealthSectionSchema.parse({
        ...golden,
        checks: [{ id: 'memoryEcc', verdict: 'unsupported', reason: 'macOS exposes no memory error counters.' }],
    })
    assert.equal(parsed.checks[0].verdict, 'unsupported')
})

test('the worst verdict wins, nothing at all is unavailable and unavailable outranks ok', () => {
    assert.equal(worstVerdict([]), 'unavailable')
    assert.equal(worstVerdict(['ok', 'unavailable']), 'unavailable')
    assert.equal(worstVerdict(['ok', 'warning', 'unavailable']), 'warning')
    assert.equal(worstVerdict(['warning', 'critical']), 'critical')
})

test('an unavailable check does not turn a healthy report yellow', () => {
    assert.equal(overallVerdict([{ verdict: 'ok' }, { verdict: 'unavailable' }]), 'ok')
    assert.equal(overallVerdict([{ verdict: 'unavailable' }]), 'unavailable')
    assert.equal(overallVerdict([]), 'unavailable')
})

test('only critical SMART and memory error checks raise the default alert', () => {
    assert.deepEqual([...HEALTH_ALERTABLE_CHECK_IDS], ['smart', 'memoryEcc', 'stabilityFailure'])
    const critical = readGolden('hardware-health-critical.json')

    assert.deepEqual(
        alertableCriticalChecks(critical.checks).map((check) => check.id),
        ['smart', 'memoryEcc', 'stabilityFailure'],
    )
    assert.deepEqual(alertableCriticalChecks(readGolden('hardware-health-warning.json').checks), [])
})

test('an unknown verdict from a newer agent reads as unavailable and the report still parses', () => {
    const golden = readGolden('hardware-health-warning.json')
    const parsed = HardwareHealthSectionSchema.parse({
        ...golden,
        checks: [{ id: 'gpuMemory', verdict: 'exploding', reason: 'future' }, ...golden.checks],
    })

    assert.equal(parsed.checks[0].verdict, 'unavailable')
    assert.equal(parsed.checks[0].id, 'gpuMemory')
})

test('the fan metric keys are built and read back with the keys the agent emits', () => {
    assert.equal(FAN_COUNT_KEY, 'fan.count')
    assert.equal(fanMetricKey(1, 'rpm'), 'fan.1.rpm')
    assert.deepEqual(parseFanMetricKey('fan.12.max'), { index: 12, field: 'max' })
    assert.equal(parseFanMetricKey('fan.count'), undefined)
    assert.equal(parseFanMetricKey('fan.0.target'), undefined)
    assert.equal(parseFanMetricKey('system.abc.fan1_input'), undefined)
})
