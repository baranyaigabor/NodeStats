import assert from 'node:assert/strict'
import test from 'node:test'
import { loadTs, plain } from './support/load-ts.mjs'

const model = loadTs(new URL('../src/components/monitor/tasks/task-history-model.ts', import.meta.url), {})

test('resolveHistoryWindow aligns single-minute queries and builds relative windows', () => {
    const t = Date.UTC(2026, 11, 24, 14, 32, 45)
    const minuteStart = Date.UTC(2026, 11, 24, 14, 32, 0)
    const single = model.resolveHistoryWindow('minute', t, t + 60_000)
    assert.equal(single.fromMs, minuteStart)
    assert.equal(single.toMs, minuteStart + 59_999)

    const hour = model.resolveHistoryWindow('1h', t, t)
    assert.equal(hour.toMs - hour.fromMs, 60 * 60_000)
})

test('formatSeriesCpuLabel and formatSeriesMemoryLabel explicitly say "Not among the busiest" instead of zero', () => {
    const missing = {
        at: '2026-12-24T14:32:00.000Z',
        bucketStartMs: Date.UTC(2026, 11, 24, 14, 32, 0),
        sampleCount: 6,
        present: false,
        cpuAvg: null,
        cpuPeak: null,
        memoryPeak: null,
        diskBytes: null,
        networkBytes: null,
        maxProcesses: null,
        seenSamples: null,
    }
    assert.equal(model.formatSeriesCpuLabel(missing), 'Not among the busiest')
    assert.equal(
        model.formatSeriesMemoryLabel(missing, (value) => `${value} B`),
        'Not among the busiest',
    )

    const present = {
        ...missing,
        present: true,
        cpuAvg: 12.5,
        cpuPeak: 24,
        memoryPeak: 2048,
        seenSamples: 3,
    }
    assert.equal(model.formatSeriesCpuLabel(present), '12.5% (peak 24.0%)')
    assert.equal(
        model.formatSeriesMemoryLabel(present, (value) => `${value} B`),
        '2048 B',
    )
})

test('formatProcessCoverage, summarizeSeriesPresence, and filterHistoryEntries work as expected', () => {
    assert.equal(model.formatProcessCoverage(3, 6), '3 / 6 (50%)')
    assert.equal(model.formatProcessCoverage(2, 0), '2 samples')

    const counts = model.summarizeSeriesPresence([{ present: true }, { present: false }, { present: true }])
    assert.deepEqual(plain(counts), { presentMinutes: 2, missingMinutes: 1, totalMinutes: 3 })

    const filtered = model.filterHistoryEntries(
        [{ name: 'Google Chrome' }, { name: 'postgres' }, { name: 'node' }],
        'CHROME',
    )
    assert.equal(filtered.length, 1)
    assert.equal(filtered[0].name, 'Google Chrome')

    assert.equal(
        model.formatSelectionRule({ cpu: 25, memory: 15, disk: 10, network: 10 }),
        'Top 25 CPU · 15 memory · 10 disk · 10 network per sample (up to 40 entries/min)',
    )
})
