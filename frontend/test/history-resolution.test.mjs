import assert from 'node:assert/strict'
import test from 'node:test'
import * as shared from '@fullstack-starter/shared'

test('history bucket widths are formatted without rounding', () => {
    assert.equal(shared.formatHistoryResolution(0.5), '0.5s')
    assert.equal(shared.formatHistoryResolution(2), '2s')
    assert.equal(shared.formatHistoryResolution(45), '45s')
    assert.equal(shared.formatHistoryResolution(60), '1 min')
    assert.equal(shared.formatHistoryResolution(90), '90s')
    assert.equal(shared.formatHistoryResolution(900), '15 min')
    assert.equal(shared.formatHistoryResolution(3600), '1 h')
    assert.equal(shared.formatHistoryResolution(14_400), '4 h')
    assert.equal(shared.formatHistoryResolution(5400), '90 min')
})

test('the chart footer names the storage tier only when the server reports it', () => {
    assert.equal(shared.describeHistoryResolution(10), '10s resolution')
    assert.equal(shared.describeHistoryResolution(2, 'raw'), '2s resolution · raw samples')
    assert.equal(shared.describeHistoryResolution(60, 'minute'), '1 min resolution · minute rollup')
    assert.equal(shared.describeHistoryResolution(7200, 'hour'), '2 h resolution · hourly rollup')
})

test('history responses accept the optional tier, gap and percentile fields and stay backward compatible', () => {
    const point = { at: '2026-12-14T10:00:00.000Z', value: 1, min: 0, max: 2 }
    const legacy = { from: point.at, to: point.at, resolutionSeconds: 60, points: [point] }
    assert.equal(shared.MonitorHistorySchema.safeParse(legacy).success, true)
    const enriched = {
        ...legacy,
        tier: 'minute',
        gaps: [{ from: point.at, to: '2026-12-14T10:05:00.000Z' }],
        points: [
            { ...point, p95: 1.9 },
            { ...point, p95Missing: true },
        ],
    }
    assert.equal(shared.MonitorHistorySchema.safeParse(enriched).success, true)
    assert.equal(shared.MonitorHistorySchema.safeParse({ ...legacy, tier: 'cold' }).success, false)
    assert.equal(shared.MonitorRangeSchema.safeParse('90d').success, true)
    assert.equal(shared.MonitorRangeSchema.safeParse('91d').success, false)
})
