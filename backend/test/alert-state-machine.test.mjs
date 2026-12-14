import assert from 'node:assert/strict'
import { test } from 'node:test'
import { advanceAlert, INITIAL_ALERT_STATE } from '../dist/monitor/alerts/state-machine.js'

const SECOND = 1000
const params = { forDurationMs: 120 * SECOND, maxGapMs: 15 * SECOND, noData: 'keep' }

function createClock(start = 1_000_000) {
    let now = start
    return {
        tick(seconds) {
            now += seconds * SECOND
            return now
        },
        now: () => now,
    }
}

function run(steps, ruleParams = params) {
    let state = INITIAL_ALERT_STATE
    const effects = []
    for (const [kind, at, value] of steps) {
        const result = advanceAlert(state, { kind, at, value }, ruleParams)
        state = result.state
        effects.push(...result.effects)
    }
    return { state, effects }
}

function series(clock, kind, seconds, step = 5) {
    const steps = []
    for (let elapsed = 0; elapsed < seconds; elapsed += step) steps.push([kind, clock.tick(step)])
    return steps
}

test('a flapping condition never leaves pending and stays silent', () => {
    const clock = createClock()
    const steps = []
    for (let cycle = 0; cycle < 20; cycle++) {
        steps.push(...series(clock, 'breached', 60), ...series(clock, 'healthy', 10))
    }
    const { state, effects } = run(steps)
    assert.deepEqual(effects, [])
    assert.notEqual(state.state, 'firing')
})

test('a continuous breach fires exactly once after the pending duration', () => {
    const clock = createClock()
    const { state, effects } = run([...series(clock, 'breached', 119), ...series(clock, 'breached', 60)])
    assert.equal(effects.length, 1)
    assert.equal(effects[0].transition, 'firing')
    assert.equal(effects[0].episode, 1)
    assert.equal(state.state, 'firing')
})

test('recovery produces exactly one resolved effect and later healthy samples are silent', () => {
    const clock = createClock()
    const { state, effects } = run([...series(clock, 'breached', 140), ...series(clock, 'healthy', 60)])
    assert.deepEqual(
        effects.map(({ transition, episode }) => [transition, episode]),
        [
            ['firing', 1],
            ['resolved', 1],
        ],
    )
    assert.equal(state.state, 'resolved')
})

test('a new breach after recovery opens a new episode', () => {
    const clock = createClock()
    const { state, effects } = run([
        ...series(clock, 'breached', 140),
        ...series(clock, 'healthy', 10),
        ...series(clock, 'breached', 140),
    ])
    assert.deepEqual(
        effects.map(({ transition, episode }) => [transition, episode]),
        [
            ['firing', 1],
            ['resolved', 1],
            ['firing', 2],
        ],
    )
    assert.equal(state.episode, 2)
})

test('unknown time never advances the pending window', () => {
    const clock = createClock()
    const steps = [...series(clock, 'breached', 60)]
    for (let round = 0; round < 6; round++) {
        steps.push(['unknown', clock.tick(5)], ...series(clock, 'breached', 10))
    }
    const { state, effects } = run(steps)
    const elapsedSeconds = (clock.now() - 1_000_000) / SECOND
    assert.ok(elapsedSeconds > 120)
    assert.ok(state.pendingMs < params.forDurationMs)
    assert.deepEqual(effects, [])
})

test('an unknown gap longer than the allowed maximum restarts the pending window', () => {
    const clock = createClock()
    const { state, effects } = run([
        ...series(clock, 'breached', 100),
        ['unknown', clock.tick(5)],
        ['unknown', clock.tick(30)],
        ['breached', clock.tick(5)],
    ])
    assert.equal(state.state, 'pending')
    assert.equal(state.pendingMs, 0)
    assert.deepEqual(effects, [])
})

test('keep holds a firing incident through unknown data and resolves only on a healthy sample', () => {
    const clock = createClock()
    const { state, effects } = run([...series(clock, 'breached', 130), ...series(clock, 'unknown', 300)])
    assert.equal(state.state, 'firing')
    assert.equal(effects.length, 1)
    const recovered = advanceAlert(state, { kind: 'healthy', at: clock.tick(5) }, params)
    assert.deepEqual(
        recovered.effects.map(({ transition, cause }) => [transition, cause]),
        [['resolved', 'condition']],
    )
})

test('resolve treats unknown data as healthy and records the cause', () => {
    const clock = createClock()
    const resolving = { ...params, noData: 'resolve' }
    const { state, effects } = run([...series(clock, 'breached', 130), ...series(clock, 'unknown', 20)], resolving)
    assert.equal(state.state, 'resolved')
    assert.deepEqual(
        effects.map(({ transition, cause }) => [transition, cause]),
        [
            ['firing', 'condition'],
            ['resolved', 'no-data'],
        ],
    )
})

test('fire turns continuous unknown data into an incident after the pending duration', () => {
    const clock = createClock()
    const firing = { ...params, noData: 'fire' }
    const { state, effects } = run([...series(clock, 'unknown', 119), ...series(clock, 'unknown', 20)], firing)
    assert.equal(state.state, 'firing')
    assert.deepEqual(
        effects.map(({ transition, cause }) => [transition, cause]),
        [['firing', 'no-data']],
    )
    const recovered = advanceAlert(state, { kind: 'healthy', at: clock.tick(5) }, firing)
    assert.deepEqual(
        recovered.effects.map(({ transition }) => transition),
        ['resolved'],
    )
})

test('the same instant is idempotent and older observations are ignored', () => {
    const clock = createClock()
    const steps = series(clock, 'breached', 125)
    const { state } = run(steps)
    const replay = advanceAlert(state, { kind: 'healthy', at: state.lastObservedAt }, params)
    assert.equal(replay.state, state)
    assert.deepEqual(replay.effects, [])
    const stale = advanceAlert(state, { kind: 'healthy', at: state.lastObservedAt - SECOND }, params)
    assert.equal(stale.state, state)
})

test('a hold observation keeps a firing incident open and a healthy one closes it', () => {
    const clock = createClock()
    const { state } = run(series(clock, 'breached', 130))
    const held = advanceAlert(state, { kind: 'hold', at: clock.tick(5) }, params)
    assert.equal(held.state.state, 'firing')
    assert.deepEqual(held.effects, [])
    const closed = advanceAlert(held.state, { kind: 'healthy', at: clock.tick(5) }, params)
    assert.equal(closed.state.state, 'resolved')
})

test('a hold observation outside a firing incident counts as healthy', () => {
    const clock = createClock()
    const { state } = run(series(clock, 'breached', 30))
    const held = advanceAlert(state, { kind: 'hold', at: clock.tick(5) }, params)
    assert.equal(held.state.state, 'ok')
})

test('a zero pending duration fires on the first breach', () => {
    const { state, effects } = run([['breached', 1000]], { ...params, forDurationMs: 0 })
    assert.equal(state.state, 'firing')
    assert.equal(effects.length, 1)
})
