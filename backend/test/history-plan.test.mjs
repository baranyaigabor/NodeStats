import assert from 'node:assert/strict'
import test from 'node:test'
import { monitorRangeLimit } from '@fullstack-starter/shared'
import { findGaps, MAX_GAPS_PER_SERIES } from '../dist/monitor/history/history-gaps.js'
import { limitingTier, planHistory, sourceCadenceSeconds } from '../dist/monitor/history/history-plan.js'
import { retentionPolicyFromEnvironment } from '../dist/monitor/rollup/retention-policy.js'

const policy = retentionPolicyFromEnvironment({})
const now = Date.UTC(2026, 5, 15, 12, 0, 0)
const plan = (overrides) =>
    planHistory({
        startMs: now - 900_000,
        endMs: now,
        nowMs: now,
        relativeSeconds: null,
        cadenceSeconds: 2,
        policy,
        ...overrides,
    })

test('the limiting tier follows the age of the oldest requested point', () => {
    assert.equal(limitingTier(now - 59 * 60_000, now, policy), 'raw')
    assert.equal(limitingTier(now - 61 * 60_000, now, policy), 'minute')
    assert.equal(limitingTier(now - 7 * 86_400_000, now, policy), 'minute')
    assert.equal(limitingTier(now - 7 * 86_400_000 - 1, now, policy), 'hour')
    assert.equal(limitingTier(now - monitorRangeLimit * 1000, now, policy), 'hour')
})

test('node sampling interval is honoured and never finer than one second', () => {
    assert.equal(sourceCadenceSeconds(null, false), 2)
    assert.equal(sourceCadenceSeconds(10, false), 1)
    assert.equal(sourceCadenceSeconds(1000, false), 1)
    assert.equal(sourceCadenceSeconds(1500, false), 2)
    assert.equal(sourceCadenceSeconds(5000, false), 5)
    assert.equal(sourceCadenceSeconds(60_000, false), 60)
    assert.equal(sourceCadenceSeconds(100, true), 10)
    assert.equal(sourceCadenceSeconds(60_000, true), 60)
})

test('relative presets keep their resolution while the data allows it', () => {
    assert.deepEqual(plan({ relativeSeconds: 900 }), { tier: 'raw', resolutionSeconds: 2 })
    assert.deepEqual(plan({ relativeSeconds: 900, cadenceSeconds: 1 }), { tier: 'raw', resolutionSeconds: 1 })
    assert.deepEqual(plan({ startMs: now - 3_600_000, relativeSeconds: 3600 }), { tier: 'raw', resolutionSeconds: 10 })
    assert.deepEqual(plan({ startMs: now - 86_400_000, relativeSeconds: 86_400 }), {
        tier: 'minute',
        resolutionSeconds: 120,
    })
    assert.deepEqual(plan({ startMs: now - 7 * 86_400_000, relativeSeconds: 604_800 }), {
        tier: 'minute',
        resolutionSeconds: 600,
    })
})

test('a window that reaches the cold tier is served at hourly resolution or coarser', () => {
    assert.deepEqual(plan({ startMs: now - 30 * 86_400_000, relativeSeconds: 2_592_000 }), {
        tier: 'hour',
        resolutionSeconds: 3600,
    })
    assert.deepEqual(plan({ startMs: now - 90 * 86_400_000, relativeSeconds: 7_776_000 }), {
        tier: 'hour',
        resolutionSeconds: 7200,
    })
    const absolute = plan({ startMs: now - 40 * 86_400_000, endMs: now - 39 * 86_400_000 })
    assert.equal(absolute.tier, 'hour')
    assert.equal(absolute.resolutionSeconds, 3600)
})

test('a window older than the hot tier is never finer than one minute and stays minute aligned', () => {
    const result = plan({ startMs: now - 3 * 3_600_000, endMs: now - 2 * 3_600_000 })
    assert.deepEqual(result, { tier: 'minute', resolutionSeconds: 60 })
    const slow = plan({ startMs: now - 3 * 3_600_000, endMs: now - 2 * 3_600_000, cadenceSeconds: 60 })
    assert.equal(slow.resolutionSeconds % 60, 0)
})

test('a slow node is never promised finer points than it samples', () => {
    assert.equal(plan({ relativeSeconds: 900, cadenceSeconds: 30 }).resolutionSeconds, 30)
    assert.equal(plan({ relativeSeconds: 900, cadenceSeconds: 60 }).resolutionSeconds, 60)
})

test('a shorter hot window moves the minute tier boundary', () => {
    const short = retentionPolicyFromEnvironment({ NODESTATS_RETENTION_RAW_MINUTES: '15' })
    const result = planHistory({
        startMs: now - 3_600_000,
        endMs: now,
        nowMs: now,
        relativeSeconds: 3600,
        cadenceSeconds: 2,
        policy: short,
    })
    assert.deepEqual(result, { tier: 'minute', resolutionSeconds: 60 })
})

test('gaps are the intervals a series does not cover', () => {
    const base = Date.UTC(2026, 0, 1, 0, 0, 0)
    const resolutionMs = 60_000
    const times = [0, 1, 2, 6, 7, 8].map((minute) => base + minute * resolutionMs)
    const gaps = findGaps({
        pointTimesMs: times,
        resolutionMs,
        windowStartMs: base,
        windowEndMs: base + 9 * resolutionMs,
    })
    assert.deepEqual(
        gaps.map(({ from, to }) => [from.toISOString(), to.toISOString()]),
        [['2026-01-01T00:03:00.000Z', '2026-01-01T00:06:00.000Z']],
    )
})

test('a late start and an early end of a series are reported', () => {
    const base = Date.UTC(2026, 0, 1, 0, 0, 0)
    const resolutionMs = 60_000
    const gaps = findGaps({
        pointTimesMs: [base + 5 * resolutionMs, base + 6 * resolutionMs],
        resolutionMs,
        windowStartMs: base,
        windowEndMs: base + 20 * resolutionMs,
    })
    assert.deepEqual(
        gaps.map(({ from, to }) => [from.getTime() - base, to.getTime() - base]),
        [
            [0, 5 * resolutionMs],
            [7 * resolutionMs, 20 * resolutionMs],
        ],
    )
})

test('a series that is only slightly behind the live edge has no trailing gap', () => {
    const base = Date.UTC(2026, 0, 1, 0, 0, 0)
    const resolutionMs = 2000
    const times = Array.from({ length: 10 }, (_, index) => base + index * resolutionMs)
    assert.deepEqual(
        findGaps({
            pointTimesMs: times,
            resolutionMs,
            windowStartMs: base,
            windowEndMs: base + 10 * resolutionMs + 1000,
        }),
        [],
    )
})

test('an empty window is one gap and gap lists are bounded', () => {
    const base = Date.UTC(2026, 0, 1, 0, 0, 0)
    const empty = findGaps({
        pointTimesMs: [],
        resolutionMs: 60_000,
        windowStartMs: base,
        windowEndMs: base + 3_600_000,
    })
    assert.equal(empty.length, 1)
    assert.equal(empty[0].to.getTime() - empty[0].from.getTime(), 3_600_000)

    const sparse = Array.from({ length: 400 }, (_, index) => base + index * 600_000)
    const bounded = findGaps({
        pointTimesMs: sparse,
        resolutionMs: 60_000,
        windowStartMs: base,
        windowEndMs: base + 400 * 600_000,
    })
    assert.equal(bounded.length, MAX_GAPS_PER_SERIES)
})
