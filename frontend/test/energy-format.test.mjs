import test from 'node:test'
import assert from 'node:assert/strict'
import {
    costTile,
    coverageNotice,
    currentPeriod,
    defaultTariffForm,
    formatCost,
    formatEnergy,
    sourceNotice,
    startOfDayInstant,
    tariffInputFromForm,
    tariffToFormValues,
} from '../src/components/monitor/energy-format.ts'

const totals = (overrides = {}) => ({
    energyWh: 1500,
    coveredSeconds: 3600,
    expectedSeconds: 3600,
    coverage: 1,
    partial: false,
    cost: 450,
    unpricedEnergyWh: 0,
    estimatedFullCost: null,
    ...overrides,
})

test('energy is shown in the unit that keeps the number short', () => {
    assert.equal(formatEnergy(0), '0.0 Wh')
    assert.equal(formatEnergy(7.26), '7.3 Wh')
    assert.equal(formatEnergy(850.4), '850 Wh')
    assert.equal(formatEnergy(1500), '1.50 kWh')
    assert.equal(formatEnergy(12_340), '12.3 kWh')
    assert.equal(formatEnergy(250_000), '250 kWh')
})

test('cost uses the tariff currency and falls back to a dash without one', () => {
    assert.equal(formatCost(12.5, 'EUR', 'en-US'), '€12.50')
    assert.equal(formatCost(null, 'EUR', 'en-US'), '—')
    assert.equal(formatCost(12.5, null, 'en-US'), '—')
    assert.match(formatCost(1234, 'HUF', 'hu-HU'), /^1\s?234\s?Ft$/)
})

test('coverage never presents an incomplete period as complete', () => {
    assert.deepEqual(coverageNotice(totals()), { tone: 'complete', label: 'Complete' })
    assert.deepEqual(coverageNotice(totals({ coverage: 0.625, partial: true })), {
        tone: 'partial',
        label: '62% covered',
    })
    assert.deepEqual(coverageNotice(totals({ coverage: 0.999, partial: true })), {
        tone: 'partial',
        label: '99% covered',
    })
    assert.deepEqual(coverageNotice(totals({ coverage: null, partial: false })), {
        tone: 'none',
        label: 'No readings yet',
    })
})

test('a priced tile shows cost first and the energy beside the coverage', () => {
    const tile = costTile(totals(), 'EUR', 'en-US')
    assert.equal(tile.value, '€450.00')
    assert.equal(tile.detail, '1.50 kWh · Complete')
    assert.equal(tile.estimate, null)
})

test('a partial tile labels the estimated full cost as an estimate', () => {
    const tile = costTile(totals({ coverage: 0.5, partial: true, cost: 100, estimatedFullCost: 200 }), 'EUR', 'en-US')
    assert.equal(tile.detail, '1.50 kWh · 50% covered')
    assert.equal(tile.estimate, '≈ €200.00 if fully covered (estimate)')
})

test('without a tariff the tile shows the energy instead of a cost', () => {
    const tile = costTile(totals({ cost: null }), null, 'en-US')
    assert.equal(tile.value, '1.50 kWh')
    assert.equal(tile.detail, 'Complete')
})

test('energy before the first tariff period is reported as unpriced', () => {
    const tile = costTile(totals({ cost: null, unpricedEnergyWh: 1500 }), 'EUR', 'en-US')
    assert.equal(tile.value, '1.50 kWh')
    assert.equal(tile.detail, 'Complete · 1.50 kWh unpriced')
    const mixed = costTile(totals({ unpricedEnergyWh: 500 }), 'EUR', 'en-US')
    assert.equal(mixed.detail, '1.50 kWh · Complete · 500 Wh unpriced')
})

test('the source notice names partial readings and manual choices', () => {
    const base = {
        key: 'power.system.load',
        label: 'System power',
        unit: 'W',
        completeness: 'host',
        selection: 'automatic',
    }
    assert.equal(sourceNotice(base), 'Source: System power')
    assert.equal(
        sourceNotice({ ...base, label: null, key: 'power.cpu', completeness: 'partial', selection: 'manual' }),
        'Source: power.cpu · partial reading, the machine may draw more · chosen manually',
    )
})

test('the running period is the last one', () => {
    assert.equal(currentPeriod([]), undefined)
    assert.equal(currentPeriod([{ id: 1 }, { id: 2 }]).id, 2)
})

test('the start of a day follows the offset of the billing zone', () => {
    assert.equal(startOfDayInstant('2026-01-15', 'Europe/Budapest'), '2026-01-14T23:00:00.000Z')
    assert.equal(startOfDayInstant('2026-07-15', 'Europe/Budapest'), '2026-07-14T22:00:00.000Z')
    assert.equal(startOfDayInstant('2026-03-29', 'Europe/Budapest'), '2026-03-28T23:00:00.000Z')
    assert.equal(startOfDayInstant('2026-03-30', 'Europe/Budapest'), '2026-03-29T22:00:00.000Z')
    assert.equal(startOfDayInstant('2026-10-25', 'Europe/Budapest'), '2026-10-24T22:00:00.000Z')
    assert.equal(startOfDayInstant('2026-06-01', 'Asia/Kolkata'), '2026-05-31T18:30:00.000Z')
    assert.equal(startOfDayInstant('2026-06-01', 'America/Los_Angeles'), '2026-06-01T07:00:00.000Z')
    assert.equal(startOfDayInstant('2026-06-01', 'UTC'), '2026-06-01T00:00:00.000Z')
})

test('invalid dates and zones are rejected', () => {
    assert.equal(startOfDayInstant('2026-02-30', 'UTC'), null)
    assert.equal(startOfDayInstant('15/01/2026', 'UTC'), null)
    assert.equal(startOfDayInstant('2026-01-15', 'Mars/Olympus'), null)
})

const form = (overrides = {}) => ({
    effectiveDate: '2026-01-15',
    currency: 'huf',
    pricePerKwh: '70,5',
    billingTimeZone: 'Europe/Budapest',
    ...overrides,
})

test('the tariff form becomes a validated request body', () => {
    const result = tariffInputFromForm(form())
    assert.deepEqual(result, {
        ok: true,
        value: {
            effectiveFrom: '2026-01-14T23:00:00.000Z',
            currency: 'HUF',
            pricePerKwh: 70.5,
            billingTimeZone: 'Europe/Budapest',
        },
    })
})

test('the tariff form explains what is wrong', () => {
    assert.equal(tariffInputFromForm(form({ pricePerKwh: '' })).ok, false)
    assert.match(tariffInputFromForm(form({ pricePerKwh: 'abc' })).error, /price per kWh/)
    assert.match(tariffInputFromForm(form({ pricePerKwh: '0' })).error, /price per kWh/)
    assert.match(tariffInputFromForm(form({ pricePerKwh: '-3' })).error, /price per kWh/)
    assert.match(tariffInputFromForm(form({ effectiveDate: '' })).error, /start date/)
    assert.match(tariffInputFromForm(form({ billingTimeZone: 'Nowhere/City' })).error, /time zone/)
    assert.match(tariffInputFromForm(form({ currency: 'XX' })).error, /currency/i)
    assert.match(tariffInputFromForm(form({ currency: 'ZZZ' })).error, /currency/i)
})

test('a stored tariff round trips through the form', () => {
    const tariff = {
        id: '00000000-0000-4000-8000-000000000001',
        effectiveFrom: '2026-01-14T23:00:00.000Z',
        currency: 'HUF',
        pricePerKwh: 70.5,
        billingTimeZone: 'Europe/Budapest',
    }
    const values = tariffToFormValues(tariff)
    assert.deepEqual(values, {
        effectiveDate: '2026-01-15',
        currency: 'HUF',
        pricePerKwh: '70.5',
        billingTimeZone: 'Europe/Budapest',
    })
    const result = tariffInputFromForm(values)
    assert.equal(result.ok, true)
    assert.equal(result.value.effectiveFrom, tariff.effectiveFrom)
})

test('a new period inherits the currency and zone of the latest one', () => {
    const now = Date.parse('2026-05-01T22:30:00Z')
    assert.deepEqual(defaultTariffForm([], now, 'America/New_York'), {
        effectiveDate: '2026-05-01',
        currency: 'EUR',
        pricePerKwh: '',
        billingTimeZone: 'America/New_York',
    })
    const latest = {
        id: '00000000-0000-4000-8000-000000000001',
        effectiveFrom: '2026-01-14T23:00:00.000Z',
        currency: 'HUF',
        pricePerKwh: 70,
        billingTimeZone: 'Europe/Budapest',
    }
    assert.deepEqual(defaultTariffForm([latest], now, 'America/New_York'), {
        effectiveDate: '2026-05-02',
        currency: 'HUF',
        pricePerKwh: '',
        billingTimeZone: 'Europe/Budapest',
    })
})
