import assert from 'node:assert/strict'
import test from 'node:test'
import { priceEnergy } from '../dist/monitor/energy/energy-cost.js'
import { integrateEnergy, maxGapMs } from '../dist/monitor/energy/energy-integrator.js'
import {
    chooseAutomaticSource,
    describeSource,
    findSelectableSource,
    isHostTotal,
    sourceKindOfUnit,
} from '../dist/monitor/energy/power-source.js'
import {
    MS_PER_HOUR,
    billingPeriods,
    nextPeriodStart,
    periodStartContaining,
    splitIntoHours,
    startOfLocalDay,
    utcOffsetMs,
} from '../dist/monitor/energy/zoned-time.js'

const SECOND = 1000
const HOUR = MS_PER_HOUR
const GAP = 8 * SECOND

function utc(text) {
    return Date.parse(text)
}

function points(fromText, seconds, stepSeconds, valueAt) {
    const start = utc(fromText)
    const result = []
    for (let offset = 0; offset <= seconds; offset += stepSeconds) {
        result.push({ atMs: start + offset * SECOND, value: valueAt(offset) })
    }
    return result
}

function totalEnergy(slices) {
    return slices.reduce((sum, slice) => sum + slice.energyWh, 0)
}

function totalCovered(slices) {
    return slices.reduce((sum, slice) => sum + slice.coveredSeconds, 0)
}

function day(timeZone, year, month, dayOfMonth) {
    const startMs = startOfLocalDay(timeZone, { year, month, day: dayOfMonth })
    return { startMs, hours: (nextPeriodStart(timeZone, 'day', startMs) - startMs) / HOUR }
}

test('zoned time knows 23, 24, 25 and half hour long days', () => {
    assert.equal(day('Europe/Budapest', 2026, 3, 29).hours, 23)
    assert.equal(day('Europe/Budapest', 2026, 10, 25).hours, 25)
    assert.equal(day('Europe/Budapest', 2026, 6, 1).hours, 24)
    assert.equal(day('America/New_York', 2026, 3, 8).hours, 23)
    assert.equal(day('America/New_York', 2026, 11, 1).hours, 25)
    assert.equal(day('Australia/Lord_Howe', 2026, 10, 4).hours, 23.5)
    assert.equal(day('Australia/Lord_Howe', 2026, 4, 5).hours, 24.5)
    assert.equal(day('Asia/Kolkata', 2026, 5, 1).hours, 24)
    assert.equal(day('UTC', 2026, 5, 1).hours, 24)
})

test('local midnight is resolved to the right instant in every zone', () => {
    assert.equal(startOfLocalDay('Europe/Budapest', { year: 2026, month: 7, day: 1 }), utc('2026-06-30T22:00:00Z'))
    assert.equal(startOfLocalDay('Europe/Budapest', { year: 2026, month: 1, day: 1 }), utc('2025-12-31T23:00:00Z'))
    assert.equal(startOfLocalDay('Asia/Kolkata', { year: 2026, month: 1, day: 1 }), utc('2025-12-31T18:30:00Z'))
    assert.equal(startOfLocalDay('America/Sao_Paulo', { year: 2018, month: 11, day: 4 }), utc('2018-11-04T03:00:00Z'))
    assert.equal(startOfLocalDay('America/Havana', { year: 2024, month: 11, day: 3 }), utc('2024-11-03T04:00:00Z'))
    assert.equal(startOfLocalDay('America/Havana', { year: 2024, month: 11, day: 4 }), utc('2024-11-04T05:00:00Z'))
    assert.equal(utcOffsetMs('Asia/Kolkata', utc('2026-01-01T00:00:00Z')), 5.5 * HOUR)
})

test('billing periods follow local days and months and every instant belongs to exactly one period', () => {
    const days = billingPeriods('Europe/Budapest', 'day', utc('2026-03-28T12:00:00Z'), utc('2026-03-31T00:00:00Z'), 10)
    assert.equal(days.length, 4)
    assert.deepEqual(
        days.map(({ startMs, endMs }) => (endMs - startMs) / HOUR),
        [24, 23, 24, 24],
    )
    for (let index = 1; index < days.length; index++) assert.equal(days[index].startMs, days[index - 1].endMs)
    const months = billingPeriods(
        'Europe/Budapest',
        'month',
        utc('2026-02-10T00:00:00Z'),
        utc('2026-04-10T00:00:00Z'),
        10,
    )
    assert.deepEqual(
        months.map(({ startMs, endMs }) => (endMs - startMs) / HOUR),
        [672, 743, 720],
    )
    assert.equal(periodStartContaining('Europe/Budapest', 'month', utc('2026-03-31T21:59:59Z')), months[1].startMs)
    assert.equal(periodStartContaining('Europe/Budapest', 'month', utc('2026-03-31T22:00:00Z')), months[2].startMs)
    assert.throws(
        () => billingPeriods('UTC', 'day', utc('2026-01-01T00:00:00Z'), utc('2026-03-01T00:00:00Z'), 10),
        RangeError,
    )
})

test('an interval is shared out over the UTC hours it touches', () => {
    assert.deepEqual(splitIntoHours(utc('2026-01-01T10:30:00Z'), utc('2026-01-01T12:15:00Z')), [
        { bucketStartMs: utc('2026-01-01T10:00:00Z'), seconds: 1800 },
        { bucketStartMs: utc('2026-01-01T11:00:00Z'), seconds: 3600 },
        { bucketStartMs: utc('2026-01-01T12:00:00Z'), seconds: 900 },
    ])
    assert.deepEqual(splitIntoHours(1000, 1000), [])
})

test('the gap limit follows the sampling interval', () => {
    assert.equal(maxGapMs(null, 2000), 8000)
    assert.equal(maxGapMs(500, 2000), 8000)
    assert.equal(maxGapMs(10_000, 2000), 24_000)
})

test('a known constant power gives the exact energy and coverage', () => {
    const samples = points('2026-01-01T10:00:00Z', 3600, 2, () => 100)
    const { slices } = integrateEnergy('power', null, samples, GAP)
    assert.deepEqual(slices, [{ bucketStartMs: utc('2026-01-01T10:00:00Z'), energyWh: 100, coveredSeconds: 3600 }])
})

test('an interval across an hour boundary is split exactly for a constant load', () => {
    const samples = points('2026-01-01T10:59:00Z', 120, 2, () => 240)
    const { slices } = integrateEnergy('power', null, samples, GAP)
    assert.deepEqual(
        slices.map((slice) => [slice.bucketStartMs, slice.energyWh, slice.coveredSeconds]),
        [
            [utc('2026-01-01T10:00:00Z'), 4, 60],
            [utc('2026-01-01T11:00:00Z'), 4, 60],
        ],
    )
})

test('a linear ramp integrates with the trapezoid rule', () => {
    const samples = points('2026-01-01T10:00:00Z', 3600, 60, (offset) => (offset / 3600) * 200)
    const { slices } = integrateEnergy('power', null, samples, 120 * SECOND)
    assert.ok(Math.abs(totalEnergy(slices) - 100) < 1e-9)
})

test('a silence longer than the gap limit adds neither energy nor coverage', () => {
    const before = points('2026-01-01T10:00:00Z', 60, 2, () => 100)
    const after = points('2026-01-01T10:10:00Z', 60, 2, () => 100)
    const { slices } = integrateEnergy('power', null, [...before, ...after], GAP)
    assert.equal(totalCovered(slices), 120)
    assert.ok(Math.abs(totalEnergy(slices) - (100 * 120) / 3600) < 1e-9)
})

test('unusable and out of order readings are ignored', () => {
    const base = points('2026-01-01T10:00:00Z', 20, 2, () => 100)
    const noisy = [
        base[0],
        { atMs: base[1].atMs, value: -5 },
        { atMs: base[1].atMs, value: Number.NaN },
        { atMs: base[1].atMs, value: 1e9 },
        ...base.slice(1),
        base[3],
        { atMs: base[0].atMs, value: 100 },
    ]
    const clean = integrateEnergy('power', null, base, GAP)
    assert.deepEqual(integrateEnergy('power', null, noisy, GAP).slices, clean.slices)
})

test('integrating in chunks equals integrating in one pass, so a rerun never doubles energy', () => {
    const samples = points('2026-01-01T10:30:00Z', 7200, 2, (offset) => 80 + (offset % 40))
    const whole = integrateEnergy('power', null, samples, GAP)
    const merged = new Map()
    let baseline = null
    for (let start = 0; start < samples.length; start += 137) {
        const chunk = integrateEnergy('power', baseline, samples.slice(start, start + 137), GAP)
        baseline = chunk.baseline
        for (const slice of chunk.slices) {
            const known = merged.get(slice.bucketStartMs) ?? { energyWh: 0, coveredSeconds: 0 }
            merged.set(slice.bucketStartMs, {
                energyWh: known.energyWh + slice.energyWh,
                coveredSeconds: known.coveredSeconds + slice.coveredSeconds,
            })
        }
    }
    assert.equal(merged.size, whole.slices.length)
    for (const slice of whole.slices) {
        const chunked = merged.get(slice.bucketStartMs)
        assert.ok(Math.abs(chunked.energyWh - slice.energyWh) < 1e-9)
        assert.ok(Math.abs(chunked.coveredSeconds - slice.coveredSeconds) < 1e-9)
    }
    const again = integrateEnergy('power', whole.baseline, samples, GAP)
    assert.deepEqual(again.slices, [])
})

test('a cumulative counter is differenced and its reset never adds or removes energy', () => {
    const rising = points('2026-01-01T10:00:00Z', 600, 2, (offset) => 5 + offset * 0.005)
    const afterRestart = points('2026-01-01T10:10:02Z', 600, 2, (offset) => offset * 0.005)
    const { slices, baseline } = integrateEnergy('counter', null, [...rising, ...afterRestart], GAP)
    assert.ok(Math.abs(totalEnergy(slices) - 6) < 1e-9)
    assert.ok(slices.every((slice) => slice.energyWh >= 0))
    assert.ok(Math.abs(baseline.value - 3) < 1e-9)
    assert.ok(Math.abs(totalCovered(slices) - 1200) < 1e-9)
})

test('a counter that falls back reseeds the baseline and the first interval after it is the only loss', () => {
    const samples = [
        { atMs: utc('2026-01-01T10:00:00Z'), value: 100 },
        { atMs: utc('2026-01-01T10:00:02Z'), value: 100.01 },
        { atMs: utc('2026-01-01T10:00:04Z'), value: 0.001 },
        { atMs: utc('2026-01-01T10:00:06Z'), value: 0.011 },
    ]
    const { slices } = integrateEnergy('counter', null, samples, GAP)
    assert.ok(Math.abs(totalEnergy(slices) - 0.02) < 1e-12)
    assert.equal(totalCovered(slices), 4)
})

test('a counter that jumps by an impossible amount is treated as a fault', () => {
    const samples = [
        { atMs: utc('2026-01-01T10:00:00Z'), value: 1 },
        { atMs: utc('2026-01-01T10:00:02Z'), value: 1e9 },
        { atMs: utc('2026-01-01T10:00:04Z'), value: 1e9 + 0.01 },
    ]
    const { slices } = integrateEnergy('counter', null, samples, GAP)
    assert.ok(Math.abs(totalEnergy(slices) - 0.01) < 1e-6)
})

function metric(key, unit, scope, label = key, value = 1, group = 'power') {
    return { key, unit, scope, label, value, group }
}

test('the automatic source prefers the system load, then a host meter, then a partial reading, and never sums', () => {
    const macSystem = metric('power.system.load', 'W', 'host')
    const macChip = metric('power.soc.cpu_power', 'W', 'host chip')
    const macInput = metric('power.system.input', 'W', 'host')
    assert.equal(chooseAutomaticSource([macChip, macInput, macSystem]).key, 'power.system.load')
    assert.equal(chooseAutomaticSource([macChip, macInput]).key, 'power.system.input')
    const meter = metric('power.meter.psu', 'W', 'host', 'Power Meter 1')
    const rapl = metric('power.rapl.package-0.watts', 'W', 'host', 'Package 0')
    assert.equal(chooseAutomaticSource([rapl, meter]).key, 'power.meter.psu')
    assert.equal(chooseAutomaticSource([rapl]).key, 'power.rapl.package-0.watts')
    const gpu = metric('power.sensor.power1_input', 'W', 'host', 'amdgpu power1 input')
    assert.equal(isHostTotal(gpu), false)
    assert.equal(isHostTotal(meter), true)
    assert.equal(isHostTotal(rapl), false)
})

test('batteries, counters and missing readings are never chosen automatically', () => {
    const battery = metric('power.battery.flow', 'W', 'battery')
    const discharge = metric('power.battery.acpi', 'W', 'battery', 'Battery discharge')
    const counter = metric('power.system.load.energy', 'Wh', 'host')
    const empty = metric('power.draw', 'W', 'host', 'Power draw', null)
    assert.equal(chooseAutomaticSource([battery, discharge, counter, empty]), null)
    assert.equal(chooseAutomaticSource([]), null)
    assert.equal(sourceKindOfUnit('W'), 'power')
    assert.equal(sourceKindOfUnit('Wh'), 'counter')
    assert.equal(sourceKindOfUnit('V'), null)
})

test('an owner may select any power or counter reading and the response states how complete it is', () => {
    const counter = metric('power.system.load.energy', 'Wh', 'host', 'Session energy')
    const chip = metric('power.soc.combined', 'W', 'host chip')
    const volts = metric('power.battery.voltage', 'V', 'battery')
    assert.equal(findSelectableSource([counter, chip, volts], 'power.system.load.energy'), counter)
    assert.equal(findSelectableSource([counter, chip, volts], 'power.battery.voltage'), null)
    assert.equal(findSelectableSource([counter, chip, volts], 'cpu.usage'), null)
    assert.deepEqual(describeSource(chip, 'manual'), {
        key: 'power.soc.combined',
        label: 'power.soc.combined',
        unit: 'W',
        completeness: 'partial',
        selection: 'manual',
    })
    assert.equal(describeSource(counter, 'automatic').unit, 'Wh')
})

function hours(fromText, count, perHour) {
    return Array.from({ length: count }, (_, index) => ({
        bucketStartMs: utc(fromText) + index * HOUR,
        energyWh: perHour.energyWh,
        coveredSeconds: perHour.coveredSeconds ?? 3600,
        expectedSeconds: perHour.expectedSeconds ?? 3600,
    }))
}

function tariff(fromText, pricePerKwh) {
    return { effectiveFromMs: utc(fromText), pricePerKwh }
}

function approx(actual, expected, message) {
    assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: expected ${expected} got ${actual}`)
}

test('a constant 100 W for a day costs exactly the tariff times 2.4 kWh', () => {
    const periods = billingPeriods('UTC', 'day', utc('2026-01-01T00:00:00Z'), utc('2026-01-02T00:00:00Z'), 5)
    const { periods: priced, total } = priceEnergy(hours('2026-01-01T00:00:00Z', 24, { energyWh: 100 }), periods, [
        tariff('2025-01-01T00:00:00Z', 50),
    ])
    assert.equal(priced.length, 1)
    approx(priced[0].energyWh, 2400, 'energy')
    approx(priced[0].cost, 120, 'cost')
    assert.equal(priced[0].coverage, 1)
    assert.equal(priced[0].partial, false)
    assert.equal(priced[0].estimatedFullCost, null)
    approx(total.cost, 120, 'total')
})

test('a tariff change takes effect at its effective instant even in the middle of an hour', () => {
    const periods = billingPeriods('UTC', 'day', utc('2026-01-01T00:00:00Z'), utc('2026-01-02T00:00:00Z'), 5)
    const { total } = priceEnergy(hours('2026-01-01T00:00:00Z', 24, { energyWh: 100 }), periods, [
        tariff('2025-01-01T00:00:00Z', 50),
        tariff('2026-01-01T12:30:00Z', 70),
    ])
    approx(total.cost, 1.25 * 50 + 1.15 * 70, 'prorated cost')
})

test('a price change at midnight splits two days between the old and the new price', () => {
    const periods = billingPeriods('UTC', 'day', utc('2026-01-01T00:00:00Z'), utc('2026-01-03T00:00:00Z'), 5)
    const { periods: priced } = priceEnergy(hours('2026-01-01T00:00:00Z', 48, { energyWh: 100 }), periods, [
        tariff('2025-01-01T00:00:00Z', 50),
        tariff('2026-01-02T00:00:00Z', 60),
    ])
    approx(priced[0].cost, 120, 'first day')
    approx(priced[1].cost, 144, 'second day')
})

test('daylight saving days hold 23 and 25 hours of energy and the month adds up', () => {
    const budapest = 'Europe/Budapest'
    const springPeriods = billingPeriods(budapest, 'day', utc('2026-03-27T23:00:00Z'), utc('2026-03-29T22:00:00Z'), 5)
    const spring = priceEnergy(hours('2026-03-27T23:00:00Z', 47, { energyWh: 100 }), springPeriods, [
        tariff('2025-01-01T00:00:00Z', 40),
    ])
    approx(spring.periods[0].energyWh, 2400, 'normal day')
    approx(spring.periods[1].energyWh, 2300, 'short day')
    approx(spring.periods[1].cost, 2.3 * 40, 'short day cost')
    const autumnPeriods = billingPeriods(budapest, 'day', utc('2026-10-24T22:00:00Z'), utc('2026-10-26T23:00:00Z'), 5)
    const autumn = priceEnergy(hours('2026-10-24T22:00:00Z', 49, { energyWh: 100 }), autumnPeriods, [
        tariff('2025-01-01T00:00:00Z', 40),
    ])
    approx(autumn.periods[0].energyWh, 2500, 'long day')
    approx(autumn.periods[0].cost, 2.5 * 40, 'long day cost')
    const monthPeriods = billingPeriods(budapest, 'month', utc('2026-03-01T00:00:00Z'), utc('2026-03-31T00:00:00Z'), 5)
    const march = priceEnergy(hours('2026-02-28T23:00:00Z', 743, { energyWh: 100 }), monthPeriods, [
        tariff('2025-01-01T00:00:00Z', 40),
    ])
    approx(march.periods[0].energyWh, 74_300, 'march energy')
    approx(march.periods[0].cost, 74.3 * 40, 'march cost')
})

test('a zone with a half hour offset cuts days inside an hour and still gives exact day totals', () => {
    const periods = billingPeriods('Asia/Kolkata', 'day', utc('2026-01-01T18:30:00Z'), utc('2026-01-03T18:30:00Z'), 5)
    const { periods: priced } = priceEnergy(hours('2026-01-01T00:00:00Z', 72, { energyWh: 100 }), periods, [
        tariff('2025-01-01T00:00:00Z', 10),
    ])
    assert.equal(priced.length, 2)
    approx(priced[0].energyWh, 2400, 'first day')
    approx(priced[1].energyWh, 2400, 'second day')
    approx(priced[0].coveredSeconds, 86_400, 'covered')
})

test('missing coverage is reported, priced for the covered part and never silently extrapolated', () => {
    const periods = billingPeriods('UTC', 'day', utc('2026-01-01T00:00:00Z'), utc('2026-01-02T00:00:00Z'), 5)
    const half = hours('2026-01-01T00:00:00Z', 24, { energyWh: 50, coveredSeconds: 1800 })
    const { periods: priced } = priceEnergy(half, periods, [tariff('2025-01-01T00:00:00Z', 50)])
    approx(priced[0].coverage, 0.5, 'coverage')
    assert.equal(priced[0].partial, true)
    approx(priced[0].cost, 60, 'covered cost')
    approx(priced[0].estimatedFullCost, 120, 'labeled estimate')
    const sparse = hours('2026-01-01T00:00:00Z', 24, { energyWh: 1, coveredSeconds: 100 })
    assert.equal(priceEnergy(sparse, periods, [tariff('2025-01-01T00:00:00Z', 50)]).periods[0].estimatedFullCost, null)
})

test('without a tariff there is no cost and energy before the first tariff is reported as unpriced', () => {
    const periods = billingPeriods('UTC', 'day', utc('2026-01-01T00:00:00Z'), utc('2026-01-02T00:00:00Z'), 5)
    const energy = hours('2026-01-01T00:00:00Z', 24, { energyWh: 100 })
    const none = priceEnergy(energy, periods, [])
    assert.equal(none.periods[0].cost, null)
    approx(none.periods[0].unpricedEnergyWh, 2400, 'unpriced without tariff')
    const late = priceEnergy(energy, periods, [tariff('2026-01-01T12:00:00Z', 50)])
    approx(late.periods[0].cost, 1.2 * 50, 'priced half')
    approx(late.periods[0].unpricedEnergyWh, 1200, 'unpriced half')
    const allUnpriced = priceEnergy(energy, periods, [tariff('2026-02-01T00:00:00Z', 50)])
    assert.equal(allUnpriced.periods[0].cost, null)
})

test('a period with no tracked time reports no coverage instead of zero', () => {
    const periods = billingPeriods('UTC', 'day', utc('2026-01-01T00:00:00Z'), utc('2026-01-02T00:00:00Z'), 5)
    const { periods: priced } = priceEnergy([], periods, [tariff('2025-01-01T00:00:00Z', 50)])
    assert.equal(priced[0].coverage, null)
    assert.equal(priced[0].partial, true)
    assert.equal(priced[0].cost, 0)
})

test('hours outside the requested periods are ignored', () => {
    const periods = billingPeriods('UTC', 'day', utc('2026-01-02T00:00:00Z'), utc('2026-01-03T00:00:00Z'), 5)
    const { total } = priceEnergy(hours('2026-01-01T00:00:00Z', 72, { energyWh: 100 }), periods, [
        tariff('2025-01-01T00:00:00Z', 50),
    ])
    approx(total.energyWh, 2400, 'only the second day')
})
