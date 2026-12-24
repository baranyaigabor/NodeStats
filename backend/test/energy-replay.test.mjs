import assert from 'node:assert/strict'
import test from 'node:test'
import { IDLE_ADVANCE_MS, expectedUntil, leadingGapMs, replayStream } from '../dist/monitor/energy/energy-replay.js'
import { integrateEnergy } from '../dist/monitor/energy/energy-integrator.js'
import { priceEnergy } from '../dist/monitor/energy/energy-cost.js'
import { trackNode } from '../dist/monitor/energy/energy-tracker.js'
import { HourBook } from '../dist/monitor/energy/hour-book.js'
import { describeEffectiveSource, resolveWindow, periodsFor } from '../dist/monitor/energy/energy-report.js'
import { parsePowerMetrics, resolveSource } from '../dist/monitor/energy/power-source.js'

const SECOND = 1000
const HOUR = 3_600_000
const GAP = 8 * SECOND
const CADENCE = 2 * SECOND
const T0 = Date.parse('2026-01-01T10:00:00Z')

function raw(offsetSeconds, value) {
    return { tier: 'raw', atMs: T0 + offsetSeconds * SECOND, total: value, samples: 1 }
}

function near(actual, expected, message) {
    assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: expected ${expected} got ${actual}`)
}

function energyOf(slices) {
    return slices.reduce((sum, slice) => sum + slice.energyWh, 0)
}

test('a minute and an hour bucket are priced with their mean power over the time their samples cover', () => {
    const minute = { tier: 'minute', atMs: T0, total: 30 * 100, samples: 30 }
    const hour = { tier: 'hour', atMs: T0 + HOUR, total: 1800 * 200, samples: 1800 }
    const { slices, tierEndMs, baseline } = replayStream({
        kind: 'power',
        baseline: null,
        rows: [minute, hour],
        cadenceMs: CADENCE,
        gapMs: GAP,
    })
    near(energyOf(slices), (100 * 60) / 3600 + 200, 'energy')
    near(
        slices.reduce((sum, slice) => sum + slice.coveredSeconds, 0),
        3660,
        'covered seconds',
    )
    assert.equal(tierEndMs, T0 + 2 * HOUR)
    assert.equal(baseline, null)
})

test('a bucket never covers more than its width and unusable buckets add nothing', () => {
    const crowded = { tier: 'minute', atMs: T0, total: 100 * 100, samples: 100 }
    const faulty = { tier: 'minute', atMs: T0 + 60_000, total: 1e9, samples: 1 }
    const empty = { tier: 'minute', atMs: T0 + 120_000, total: 0, samples: 0 }
    const { slices } = replayStream({
        kind: 'power',
        baseline: null,
        rows: [crowded, faulty, empty],
        cadenceMs: CADENCE,
        gapMs: GAP,
    })
    assert.equal(slices.length, 1)
    near(slices[0].coveredSeconds, 60, 'covered seconds')
    near(slices[0].energyWh, (100 * 60) / 3600, 'energy')
})

test('raw samples after a tier bucket start a new run, and a run continues the baseline of the last pass', () => {
    const bucket = { tier: 'minute', atMs: T0, total: 60 * 50, samples: 30 }
    const afterBucket = [raw(60, 100), raw(62, 100), raw(64, 100)]
    const first = replayStream({
        kind: 'power',
        baseline: null,
        rows: [bucket, ...afterBucket],
        cadenceMs: CADENCE,
        gapMs: GAP,
    })
    near(energyOf(first.slices), (100 * 64) / 3600, 'energy')
    assert.deepEqual(first.baseline, { atMs: T0 + 64 * SECOND, value: 100 })
    const next = replayStream({
        kind: 'power',
        baseline: first.baseline,
        rows: [raw(66, 100), raw(68, 100)],
        cadenceMs: CADENCE,
        gapMs: GAP,
    })
    near(energyOf(next.slices), (100 * 4) / 3600, 'energy of the continued run')
})

test('the expected time follows the last reading while the node reports and runs on once it is silent', () => {
    const baseline = { atMs: T0 + 600 * SECOND, value: 100 }
    const common = { previousMs: T0 + 500 * SECOND, baseline, tierEndMs: null, gapMs: GAP }
    assert.equal(expectedUntil({ ...common, exhausted: true, upToMs: baseline.atMs + 3 * SECOND }), baseline.atMs)
    assert.equal(expectedUntil({ ...common, exhausted: true, upToMs: baseline.atMs + 100 * SECOND }), baseline.atMs)
    assert.equal(
        expectedUntil({ ...common, exhausted: true, upToMs: baseline.atMs + IDLE_ADVANCE_MS }),
        baseline.atMs + IDLE_ADVANCE_MS,
    )
    assert.equal(
        expectedUntil({ ...common, exhausted: false, upToMs: baseline.atMs + 10 * IDLE_ADVANCE_MS }),
        baseline.atMs,
    )
})

test('an idle node is extended in steps and never moves backwards', () => {
    const previousMs = T0 + 10 * HOUR
    const idle = { previousMs, baseline: null, tierEndMs: null, exhausted: true, gapMs: GAP }
    assert.equal(expectedUntil({ ...idle, upToMs: previousMs + IDLE_ADVANCE_MS - 1 }), previousMs)
    assert.equal(expectedUntil({ ...idle, upToMs: previousMs + IDLE_ADVANCE_MS }), previousMs + IDLE_ADVANCE_MS)
    assert.equal(expectedUntil({ ...idle, upToMs: previousMs - HOUR }), previousMs)
})

test('the first bucket of a history only counts the part in which the node reported', () => {
    assert.equal(leadingGapMs(undefined, CADENCE), 0)
    assert.equal(leadingGapMs(raw(0, 5), CADENCE), 0)
    assert.equal(leadingGapMs({ tier: 'hour', atMs: T0, total: 0, samples: 1800 }, CADENCE), 0)
    assert.equal(leadingGapMs({ tier: 'hour', atMs: T0, total: 0, samples: 900 }, CADENCE), HOUR / 2)
    assert.equal(leadingGapMs({ tier: 'minute', atMs: T0, total: 0, samples: 5 }, CADENCE), 50 * SECOND)
})

test('the hours of a pass are collected per UTC hour and expected time is split at hour boundaries', () => {
    const book = new HourBook()
    book.addSlices([
        { bucketStartMs: T0, energyWh: 1, coveredSeconds: 10 },
        { bucketStartMs: T0, energyWh: 2, coveredSeconds: 20 },
    ])
    book.addExpected(T0 + HOUR - 30 * SECOND, T0 + HOUR + 90 * SECOND)
    assert.deepEqual(book.entries(), [
        { bucketStartMs: T0, energyWh: 3, coveredSeconds: 30, expectedSeconds: 30 },
        { bucketStartMs: T0 + HOUR, energyWh: 0, coveredSeconds: 0, expectedSeconds: 90 },
    ])
})

const system = { key: 'power.system.load', label: 'System load', unit: 'W', group: 'power', scope: 'host', value: 12 }

test('stored metrics are read defensively and only the power group is kept', () => {
    const stored = [
        system,
        { key: 'cpu.usage', unit: '%', group: 'cpu', value: 3 },
        { key: 'power.draw', unit: 'W', group: 'power', value: null },
        { nonsense: true },
        'text',
    ]
    assert.deepEqual(
        parsePowerMetrics(stored).map((metric) => metric.key),
        ['power.system.load', 'power.draw'],
    )
    assert.deepEqual(parsePowerMetrics(null), [])
    assert.deepEqual(parsePowerMetrics({}), [])
})

test('an override is honoured exactly and never falls back to the automatic choice', () => {
    const metrics = parsePowerMetrics([
        system,
        { key: 'power.soc.cpu', label: 'CPU', unit: 'W', group: 'power', scope: 'host chip', value: 4 },
    ])
    assert.equal(resolveSource(metrics, null).metric.key, 'power.system.load')
    assert.equal(resolveSource(metrics, 'power.soc.cpu').selection, 'manual')
    assert.equal(resolveSource(metrics, 'power.missing'), null)
})

test('a tracked node keeps its source even when the latest sample no longer lists it', () => {
    const metrics = parsePowerMetrics([system])
    const tracked = { sourceKey: 'power.meter.gone', kind: 'power' }
    assert.deepEqual(describeEffectiveSource(metrics, null, tracked), {
        key: 'power.meter.gone',
        label: null,
        unit: 'W',
        completeness: 'partial',
        selection: 'automatic',
    })
    assert.equal(
        describeEffectiveSource(metrics, null, { sourceKey: 'power.system.load', kind: 'power' }).completeness,
        'host',
    )
    assert.equal(describeEffectiveSource([], null, null), null)
})

test('default windows end now and periods follow the account zone', () => {
    const now = Date.parse('2026-06-15T12:00:00Z')
    const day = resolveWindow({ granularity: 'day' }, now)
    assert.equal(day.toMs, now)
    assert.equal(now - day.fromMs, 30 * 86_400_000)
    const month = resolveWindow({ granularity: 'month' }, now)
    assert.equal(now - month.fromMs, 365 * 86_400_000)
    const explicit = resolveWindow(
        { granularity: 'day', from: '2026-01-01T00:00:00Z', to: '2026-01-03T00:00:00Z' },
        now,
    )
    assert.deepEqual(
        [explicit.fromMs, explicit.toMs],
        [Date.parse('2026-01-01T00:00:00Z'), Date.parse('2026-01-03T00:00:00Z')],
    )
    assert.equal(periodsFor([], day).timeZone, 'UTC')
    const budapest = [
        {
            id: 'x',
            effectiveFrom: '2026-01-01T00:00:00Z',
            currency: 'HUF',
            pricePerKwh: 1,
            billingTimeZone: 'Europe/Budapest',
        },
    ]
    assert.equal(periodsFor(budapest, day).timeZone, 'Europe/Budapest')
    assert.equal(periodsFor(budapest, day).periods.length, 31)
})

test('late backfilled samples behind the energy cursor keep reduced coverage and partial status instead of a wrong total', async () => {
    const startMs = Date.parse('2026-06-01T10:00:00Z')
    const outageStartMs = startMs + 600 * SECOND
    const outageEndMs = outageStartMs + 2 * HOUR
    const resumedEndMs = outageEndMs + 600 * SECOND
    const nodeId = '11111111-1111-4111-8111-111111111111'
    const storedHours = new Map()
    let cursor = {
        node_id: nodeId,
        source_key: 'power.system.load',
        kind: 'power',
        at: new Date(outageStartMs),
        value: 100,
        expected_until: new Date(outageStartMs),
        tracked_from: new Date(startMs),
    }
    const rawSamples = []
    for (let t = startMs; t <= outageStartMs; t += 2 * SECOND) rawSamples.push({ atMs: t, value: 100 })
    for (let t = outageEndMs; t <= resumedEndMs; t += 2 * SECOND) rawSamples.push({ atMs: t, value: 100 })

    // Seed initial pre-outage energy hour matching the cursor.
    storedHours.set(startMs, {
        bucketStartMs: startMs,
        energyWh: (100 * 600) / 3600,
        coveredSeconds: 600,
        expectedSeconds: 600,
    })

    const client = {
        async query(sql, params = []) {
            const q = sql.replace(/\s+/g, ' ').trim()
            if (q.startsWith('SELECT pg_try_advisory_xact_lock')) return { rowCount: 1, rows: [{ acquired: true }] }
            if (q.includes('FROM monitor_energy_cursor')) return { rowCount: 1, rows: [{ ...cursor }] }
            if (q.includes('UNION ALL') && q.includes('monitor_sample')) {
                const afterMs = params[2].getTime()
                const toMs = params[3].getTime()
                const rows = rawSamples
                    .filter((row) => row.atMs > afterMs && row.atMs <= toMs)
                    .sort((a, b) => a.atMs - b.atMs)
                    .map((row) => ({ tier: 'raw', at: new Date(row.atMs), total: row.value, samples: 1 }))
                return { rowCount: rows.length, rows }
            }
            if (q.startsWith('INSERT INTO monitor_energy_hour')) {
                const starts = params[1]
                const energies = params[2]
                const covered = params[3]
                const expected = params[4]
                for (let i = 0; i < starts.length; i++) {
                    const key = starts[i].getTime()
                    const prev = storedHours.get(key) ?? {
                        bucketStartMs: key,
                        energyWh: 0,
                        coveredSeconds: 0,
                        expectedSeconds: 0,
                    }
                    storedHours.set(key, {
                        bucketStartMs: key,
                        energyWh: prev.energyWh + energies[i],
                        coveredSeconds: prev.coveredSeconds + covered[i],
                        expectedSeconds: prev.expectedSeconds + expected[i],
                    })
                }
                return { rowCount: starts.length, rows: [] }
            }
            if (q.startsWith('INSERT INTO monitor_energy_cursor')) {
                cursor = {
                    node_id: params[0],
                    source_key: params[1],
                    kind: params[2],
                    at: params[3],
                    value: params[4],
                    expected_until: params[5],
                    tracked_from: params[6],
                }
                return { rowCount: 1, rows: [] }
            }
            throw new Error(`Unexpected SQL: ${q}`)
        },
    }

    const node = { id: nodeId, metrics: [system], refreshIntervalMs: 2000, overrideKey: null }
    await trackNode(client, node, resumedEndMs + 20_000)

    const beforeBackfill = priceEnergy(
        [...storedHours.values()],
        [{ startMs, endMs: startMs + 24 * HOUR }],
        [{ effectiveFromMs: startMs, pricePerKwh: 0.5 }],
    )
    assert.equal(beforeBackfill.total.partial, true)
    near(beforeBackfill.total.coveredSeconds, 1200, 'covered seconds before backfill')
    near(beforeBackfill.total.expectedSeconds, 2 * 3600 + 1200, 'expected seconds before backfill')
    assert.ok(beforeBackfill.total.coverage < 0.2)

    // Backfill outage samples after the cursor has already moved past the outage.
    for (let t = outageStartMs + 10 * SECOND; t < outageEndMs; t += 10 * SECOND)
        rawSamples.push({ atMs: t, value: 100 })
    const backfilledOnly = integrateEnergy(
        'power',
        { atMs: cursor.at.getTime(), value: cursor.value },
        rawSamples.filter((row) => row.atMs > outageStartMs && row.atMs < outageEndMs),
        GAP,
    )
    assert.equal(backfilledOnly.slices.length, 0)

    await trackNode(client, node, resumedEndMs + 25_000)

    const afterBackfill = priceEnergy(
        [...storedHours.values()],
        [{ startMs, endMs: startMs + 24 * HOUR }],
        [{ effectiveFromMs: startMs, pricePerKwh: 0.5 }],
    )
    assert.deepEqual(afterBackfill.total, beforeBackfill.total)
    assert.equal(afterBackfill.total.partial, true)
    assert.ok(afterBackfill.total.energyWh < 50)
})
