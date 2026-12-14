import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
    MAX_GAP_INTERVALS,
    assessMemoryGrowth,
    latestSegment,
    leastSquares,
    windowCoverage,
} from '../dist/monitor/anomaly/memory-fit.js'
import { observeMemoryGrowth } from '../dist/monitor/anomaly/memory-observation.js'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const MIB = 1024 ** 2
const NOW = Date.UTC(2026, 0, 1, 12, 0, 0)

const parameters = {
    windowMs: 6 * HOUR,
    minRSquared: 0.85,
    minGrowthBytesPerHour: 50 * MIB,
    minSamples: 60,
    minCoverage: 0.8,
    sampleIntervalMs: MINUTE,
}

function random(seed) {
    let state = seed >>> 0
    return () => {
        state = (state + 0x6d2b79f5) >>> 0
        let value = state
        value = Math.imul(value ^ (value >>> 15), value | 1)
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296
    }
}

function build(shape, { hours = 6, epoch = '' } = {}) {
    const total = hours * 60
    const points = []
    for (let minute = 0; minute <= total; minute++) {
        const bytes = shape(minute, total)
        if (bytes === null) continue
        points.push({
            at: NOW - (total - minute) * MINUTE,
            bytes,
            epoch: typeof epoch === 'function' ? epoch(minute) : epoch,
            limitBytes: null,
            replicas: null,
        })
    }
    return points
}

const ramp = (rate, base = 500 * MIB, noise = 2 * MIB, seed = 1) => {
    const next = random(seed)
    return (minute) => base + (rate * MIB * minute) / 60 + (next() - 0.5) * 2 * noise
}

const assess = (points, overrides = {}) => assessMemoryGrowth(points, { ...parameters, ...overrides }, NOW)

test('a steady rise fires with the measured growth, window, fit quality, samples and coverage', () => {
    const result = assess(build(ramp(120)))
    assert.equal(result.status, 'growing')
    assert.ok(Math.abs(result.fit.growthBytesPerHour - 120 * MIB) < 2 * MIB)
    assert.ok(result.fit.rSquared > 0.99)
    assert.equal(result.fit.samples, 361)
    assert.equal(result.fit.coverage, 1)
    assert.equal(result.fit.windowMs, 6 * HOUR)
    assert.equal(result.fit.fromMs, NOW - 6 * HOUR)
    assert.equal(result.fit.toMs, NOW)
})

test('a flat series does not fire', () => {
    const result = assess(build(ramp(0, 800 * MIB, 3 * MIB)))
    assert.equal(result.status, 'steady')
    assert.ok(Math.abs(result.fit.growthBytesPerHour) < 5 * MIB)
})

test('a perfectly constant series has no fit quality and does not fire', () => {
    const result = assess(build(() => 800 * MIB))
    assert.equal(result.status, 'steady')
    assert.equal(result.fit.rSquared, 0)
    assert.equal(result.fit.growthBytesPerHour, 0)
})

test('a noisy series with a weak drift does not fire', () => {
    const next = random(7)
    const noisy = (minute) => 1024 * MIB + (60 * MIB * minute) / 60 + (next() - 0.5) * 600 * MIB
    const result = assess(build(noisy))
    assert.equal(result.status, 'steady')
    assert.ok(result.fit.rSquared < parameters.minRSquared)
})

test('a single step jump does not fire wherever it happens', () => {
    for (const position of [0.1, 0.3, 0.5, 0.7, 0.9]) {
        const step = (minute, total) => (minute < position * total ? 500 * MIB : 1500 * MIB)
        const result = assess(build(step))
        assert.equal(result.status, 'steady', 'step at ' + position)
        assert.ok(result.fit.rSquared < parameters.minRSquared, 'step at ' + position)
    }
})

test('a restart reset sawtooth never fires and is reported as restarted', () => {
    const sawtooth = (minute) => 100 * MIB + ((minute % 60) / 60) * 1000 * MIB
    const result = assess(build(sawtooth))
    assert.equal(result.status, 'restarted')
    assert.equal(result.boundary, 'reset')
})

test('a new process start identifier starts a new series even without a drop', () => {
    const epoch = (minute) => (minute < 240 ? 'instance-1' : 'instance-2')
    const result = assess(build(ramp(120, 500 * MIB), { epoch }))
    assert.equal(result.status, 'restarted')
    assert.equal(result.boundary, 'epoch')
})

test('a change of the replica count or the memory limit splits the window', () => {
    const points = build(ramp(120))
    const replicas = points.map((point, index) => ({ ...point, replicas: index < 200 ? 2 : 3 }))
    assert.equal(assess(replicas).status, 'restarted')
    assert.equal(assess(replicas).boundary, 'scale')
    const limits = points.map((point, index) => ({ ...point, limitBytes: index < 200 ? 2048 * MIB : 4096 * MIB }))
    assert.equal(assess(limits).boundary, 'scale')
})

test('a long silence cuts the series so two levels are never fitted as one slope', () => {
    const levels = (minute) => {
        if (minute < 180) return 500 * MIB
        if (minute < 300) return null
        return 1500 * MIB
    }
    const result = assess(build(levels))
    assert.notEqual(result.status, 'growing')
    assert.notEqual(result.status, 'steady')
})

test('a ramp with a hole in the middle is judged only on its newest unbroken part', () => {
    const hole = (minute) => (minute > 100 && minute < 240 ? null : 500 * MIB + minute * 2 * MIB)
    const result = assess(build(hole))
    assert.equal(result.status, 'insufficient')
    assert.equal(result.reason, 'gap')
})

test('missing and invalid readings are dropped and never treated as zero', () => {
    const points = build(ramp(120))
    const damaged = points.map((point, index) =>
        index % 7 === 0 ? { ...point, bytes: index % 14 === 0 ? Number.NaN : -1 } : point,
    )
    const result = assess(damaged)
    assert.equal(result.status, 'growing')
    assert.ok(Math.abs(result.fit.growthBytesPerHour - 120 * MIB) < 3 * MIB)
    assert.ok(result.fit.samples < 361)
})

test('too few samples or too little coverage cannot decide', () => {
    assert.deepEqual(assess(build(ramp(120), { hours: 6 }).slice(-30)), { status: 'insufficient', reason: 'samples' })
    const sparse = build(ramp(120)).filter((_, index) => index % 4 !== 0)
    assert.equal(assess(sparse, { minCoverage: 0.95 }).status, 'insufficient')
})

test('a stale history cannot decide and an empty one has no data', () => {
    const old = build(ramp(120)).map((point) => ({ ...point, at: point.at - (MAX_GAP_INTERVALS + 1) * MINUTE }))
    assert.deepEqual(assess(old), { status: 'insufficient', reason: 'stale' })
    assert.deepEqual(assess([]), { status: 'insufficient', reason: 'no-data' })
})

test('the window length decides which part of the history is fitted', () => {
    const twoLevels = build((minute) => (minute < 180 ? 500 * MIB : 500 * MIB + (minute - 180) * 4 * MIB))
    assert.equal(assess(twoLevels, { windowMs: 3 * HOUR, minSamples: 30 }).status, 'growing')
})

test('the minimum growth is honored', () => {
    assert.equal(assess(build(ramp(20))).status, 'steady')
    assert.equal(assess(build(ramp(20)), { minGrowthBytesPerHour: 10 * MIB }).status, 'growing')
})

test('least squares recovers an exact line and clamps the fit quality', () => {
    const line = [0, 1, 2, 3].map((hour) => ({
        at: NOW + hour * HOUR,
        bytes: 10 * MIB + hour * 5 * MIB,
        epoch: '',
        limitBytes: null,
        replicas: null,
    }))
    const { slopePerHour, rSquared } = leastSquares(line)
    assert.ok(Math.abs(slopePerHour - 5 * MIB) < 1)
    assert.ok(rSquared <= 1 && rSquared > 0.999999)
})

test('coverage counts distinct sample slots over the whole window', () => {
    const points = build(ramp(120), { hours: 3 })
    assert.ok(Math.abs(windowCoverage(points, 6 * HOUR, MINUTE) - 181 / 360) < 1e-9)
    assert.equal(windowCoverage([...points, ...points], 3 * HOUR, MINUTE), 1)
})

test('the segment of a series starts after its last boundary', () => {
    const points = build(ramp(120), { epoch: (minute) => (minute < 100 ? 'a' : 'b') })
    const segment = latestSegment(points, MAX_GAP_INTERVALS * MINUTE)
    assert.equal(segment.boundary.kind, 'epoch')
    assert.equal(segment.points.length, 361 - 100)
})

test('randomized series never fit across a gap, a restart or a drop', () => {
    for (let seed = 1; seed <= 300; seed++) {
        const next = random(seed)
        const gapAt = Math.floor(next() * 300) + 20
        const gapLength = Math.floor(next() * 90)
        const resetAt = next() < 0.5 ? Math.floor(next() * 320) + 20 : -1
        const rate = next() * 300
        const shape = (minute) => {
            if (minute >= gapAt && minute < gapAt + gapLength) return null
            const sinceReset = resetAt >= 0 && minute >= resetAt ? minute - resetAt : minute
            return 400 * MIB + (rate * MIB * sinceReset) / 60 + (next() - 0.5) * 4 * MIB
        }
        const points = build(shape)
        const result = assess(points)
        if (result.status !== 'growing' && result.status !== 'steady') continue
        const fitted = points
            .filter(({ at }) => at >= result.fit.fromMs && at <= result.fit.toMs)
            .sort((a, b) => a.at - b.at)
        for (let index = 1; index < fitted.length; index++) {
            assert.ok(fitted[index].at - fitted[index - 1].at <= MAX_GAP_INTERVALS * MINUTE, 'seed ' + seed)
            assert.ok(fitted[index].bytes > fitted[index - 1].bytes * 0.5, 'seed ' + seed)
        }
        assert.ok(result.fit.coverage >= parameters.minCoverage, 'seed ' + seed)
        assert.ok(result.fit.samples >= parameters.minSamples, 'seed ' + seed)
    }
})

const subject = { kind: 'workload', id: 'workload.docker.abc', name: 'api' }

test('a growing series is breached and carries the structured facts', () => {
    const assessment = assess(build(ramp(120)))
    const observation = observeMemoryGrowth(assessment, subject, parameters, 'ok', NOW)
    assert.equal(observation.kind, 'breached')
    assert.equal(observation.value, assessment.fit.growthBytesPerHour)
    assert.match(
        observation.detail,
        /api memory grows 120\.\d MiB\/h over 6 h \(R² 1\.00, 361 samples, 100% coverage\)\./,
    )
    assert.deepEqual(
        { ...observation.data, growthBytesPerHour: undefined, rSquared: undefined },
        {
            kind: 'memory_growth',
            subject,
            growthBytesPerHour: undefined,
            windowSeconds: 21_600,
            rSquared: undefined,
            samples: 361,
            coverage: 1,
        },
    )
})

test('a firing incident holds inside the hysteresis band and recovers below it', () => {
    const nearLimit = assess(build(ramp(45)))
    assert.equal(nearLimit.status, 'steady')
    assert.equal(observeMemoryGrowth(nearLimit, subject, parameters, 'firing', NOW).kind, 'hold')
    assert.equal(observeMemoryGrowth(nearLimit, subject, parameters, 'pending', NOW).kind, 'healthy')
    const flat = assess(build(ramp(0, 800 * MIB, 3 * MIB)))
    assert.equal(observeMemoryGrowth(flat, subject, parameters, 'firing', NOW).kind, 'healthy')
})

test('a restart is healthy while missing data is unknown', () => {
    const restarted = { status: 'restarted', boundary: 'epoch', at: NOW }
    assert.equal(observeMemoryGrowth(restarted, subject, parameters, 'firing', NOW).kind, 'healthy')
    const missing = { status: 'insufficient', reason: 'stale' }
    assert.equal(observeMemoryGrowth(missing, subject, parameters, 'firing', NOW).kind, 'unknown')
})
