import assert from 'node:assert/strict'
import test from 'node:test'
import { parseUsage, summarizeLog, summarizeStatus, summarizeUsage } from './run-summary.mjs'

test('usage readings are parsed from the tab separated table with either line ending', () => {
    const readings = parseUsage('0\t0.01\t10240\r\n5\t0.51\t20480\r\n')
    assert.deepEqual(readings, [
        { elapsedSeconds: 0, cpuSeconds: 0.01, residentKib: 10240 },
        { elapsedSeconds: 5, cpuSeconds: 0.51, residentKib: 20480 },
    ])
})

test('the steady CPU share ignores the start up burst', () => {
    const readings = parseUsage('0\t0.00\t10240\n10\t1.00\t20480\n20\t1.10\t30720\n')
    const summary = summarizeUsage(readings)
    assert.equal(summary.steadyCpuPercent.toFixed(2), '1.00')
    assert.equal(summary.wholeRunCpuPercent.toFixed(2), '5.50')
    assert.equal(summary.peakResidentMiB, 30)
})

test('a run without readings has no usage summary', () => {
    assert.equal(summarizeUsage([]), null)
})

test('the log summary counts panics and error lines and keeps distinct examples', () => {
    const summary = summarizeLog('started\nthread panicked at x\nconnection failed\nconnection failed\n')
    assert.equal(summary.lines, 4)
    assert.equal(summary.panics, 1)
    assert.equal(summary.errorLines, 3)
    assert.deepEqual(summary.examples, ['thread panicked at x', 'connection failed'])
})

test('the status summary tolerates an empty document and keeps the exit code', () => {
    assert.deepEqual(summarizeStatus('', '4'), { exitCode: 4, state: null, stale: null, location: null })
    assert.deepEqual(summarizeStatus('{"state":"fresh","stale":false,"location":"state"}', '0'), {
        exitCode: 0,
        state: 'fresh',
        stale: false,
        location: 'state',
    })
})
