import assert from 'node:assert/strict'
import test from 'node:test'
import { applyEvent, isTimedOut, settleAt } from '../dist/monitor/control/command-lifecycle.js'
import { legacyTaskJob, legacyWorkloadJob } from '../dist/monitor/control/legacy-projection.js'

const start = new Date('2026-01-01T00:00:00.000Z')
const after = (ms) => new Date(start.getTime() + ms)

const command = (overrides = {}) => ({
    id: '11111111-1111-4111-8111-111111111111',
    userId: 'user',
    nodeId: '22222222-2222-4222-8222-222222222222',
    kind: 'processForceQuit',
    args: { pid: 42, started: '100' },
    state: 'queued',
    label: 'Example',
    requestKey: null,
    requestedBy: 'user',
    channel: null,
    attempts: 0,
    createdAt: start,
    expiresAt: after(10_000),
    sentAt: null,
    ackedAt: null,
    startedAt: null,
    timeoutAt: null,
    finishedAt: null,
    result: null,
    failureCode: null,
    ...overrides,
})

const merge = (record, transition) => {
    assert.equal(transition.applied, true)
    return { ...record, ...transition.patch }
}

const deliver = (record, at = after(1000)) =>
    applyEvent(record, { type: 'deliver', at, channel: 'ws', timeoutMs: 30_000 })

test('a command is delivered exactly once and never after it expired', () => {
    const sent = merge(command(), deliver(command()))
    assert.equal(sent.state, 'sent')
    assert.equal(sent.attempts, 1)
    assert.equal(sent.channel, 'ws')
    assert.equal(sent.timeoutAt.getTime(), after(31_000).getTime())
    assert.deepEqual(deliver(sent), { applied: false, reason: 'invalid' })
    assert.deepEqual(deliver(command(), after(10_000)), { applied: false, reason: 'invalid' })
    assert.deepEqual(deliver(command(), after(60_000)), { applied: false, reason: 'invalid' })
})

test('acknowledgements walk the command forward and repeat harmlessly', () => {
    const sent = merge(command(), deliver(command()))
    const acked = merge(sent, applyEvent(sent, { type: 'ack', at: after(1100), status: 'accepted' }))
    assert.equal(acked.state, 'acked')
    assert.deepEqual(applyEvent(acked, { type: 'ack', at: after(1200), status: 'accepted' }), {
        applied: false,
        reason: 'duplicate',
    })
    const running = merge(acked, applyEvent(acked, { type: 'ack', at: after(1300), status: 'running' }))
    assert.equal(running.state, 'running')
    assert.equal(running.startedAt.getTime(), after(1300).getTime())
    assert.deepEqual(applyEvent(running, { type: 'ack', at: after(1400), status: 'running' }).reason, 'duplicate')
    assert.equal(applyEvent(command(), { type: 'ack', at: after(1), status: 'running' }).reason, 'invalid')
    const skipped = merge(sent, applyEvent(sent, { type: 'ack', at: after(1100), status: 'running' }))
    assert.equal(skipped.state, 'running')
    assert.equal(skipped.ackedAt.getTime(), after(1100).getTime())
})

test('the first final result wins and a repeated result changes nothing', () => {
    const running = { ...merge(command(), deliver(command())), state: 'running' }
    const done = merge(running, applyEvent(running, { type: 'result', at: after(2000), status: 'succeeded' }))
    assert.equal(done.state, 'succeeded')
    assert.equal(done.failureCode, null)
    assert.deepEqual(applyEvent(done, { type: 'result', at: after(3000), status: 'failed' }), {
        applied: false,
        reason: 'terminal',
    })
    assert.equal(applyEvent(command(), { type: 'result', at: after(1), status: 'succeeded' }).reason, 'invalid')
})

test('failed outcomes carry stable failure codes', () => {
    const running = { ...merge(command(), deliver(command())), state: 'running' }
    const outcome = (status, error) =>
        merge(running, applyEvent(running, { type: 'result', at: after(2000), status, error }))
    assert.equal(outcome('failed', { code: 'killFailed', message: 'no' }).failureCode, 'killFailed')
    assert.equal(outcome('failed').failureCode, 'agentError')
    assert.equal(outcome('unavailable').failureCode, 'targetUnavailable')
    assert.equal(outcome('denied').failureCode, 'policyDenied')
    assert.equal(outcome('expired').failureCode, 'commandExpired')
    const sent = merge(command(), deliver(command()))
    assert.equal(merge(sent, applyEvent(sent, { type: 'result', at: after(2000), status: 'expired' })).state, 'expired')
})

test('a queued command expires and a silent agent times out', () => {
    assert.equal(applyEvent(command(), { type: 'expire', at: after(9_999) }).applied, false)
    assert.equal(merge(command(), applyEvent(command(), { type: 'expire', at: after(10_000) })).state, 'expired')
    const sent = merge(command(), deliver(command()))
    assert.equal(applyEvent(sent, { type: 'timeout', at: after(30_000) }).applied, false)
    const timedOut = merge(sent, applyEvent(sent, { type: 'timeout', at: after(31_000) }))
    assert.equal(timedOut.state, 'failed')
    assert.equal(timedOut.failureCode, 'timeout')
    assert.equal(isTimedOut(timedOut), true)
})

test('a late result corrects a timed out command once', () => {
    const sent = merge(command(), deliver(command()))
    const timedOut = merge(sent, applyEvent(sent, { type: 'timeout', at: after(31_000) }))
    const corrected = merge(timedOut, applyEvent(timedOut, { type: 'result', at: after(40_000), status: 'succeeded' }))
    assert.equal(corrected.state, 'succeeded')
    assert.equal(corrected.failureCode, null)
    assert.equal(applyEvent(corrected, { type: 'result', at: after(50_000), status: 'failed' }).reason, 'terminal')
})

test('a reconnect returns undelivered commands to the queue unless they expired', () => {
    const sent = merge(command(), deliver(command()))
    const queued = merge(sent, applyEvent(sent, { type: 'requeue', at: after(2000) }))
    assert.equal(queued.state, 'queued')
    assert.equal(queued.channel, null)
    assert.equal(queued.timeoutAt, null)
    assert.equal(queued.attempts, 1)
    assert.equal(merge(sent, applyEvent(sent, { type: 'requeue', at: after(11_000) })).state, 'expired')
    const acked = { ...sent, state: 'acked' }
    assert.equal(applyEvent(acked, { type: 'requeue', at: after(2000) }).reason, 'invalid')
    const redelivered = merge(queued, deliver(queued, after(3000)))
    assert.equal(redelivered.attempts, 2)
})

test('commands the agent lost in a restart fail, queued ones can be rejected or cancelled', () => {
    const running = { ...merge(command(), deliver(command())), state: 'running' }
    const lost = merge(running, applyEvent(running, { type: 'abandon', at: after(5000) }))
    assert.deepEqual([lost.state, lost.failureCode], ['failed', 'agentRestarted'])
    assert.equal(applyEvent(command(), { type: 'abandon', at: after(1) }).reason, 'invalid')
    const rejected = merge(
        command(),
        applyEvent(command(), { type: 'reject', at: after(1), code: 'targetUnavailable' }),
    )
    assert.deepEqual(
        [rejected.state, rejected.failureCode, rejected.result.status],
        ['failed', 'targetUnavailable', 'unavailable'],
    )
    const cancelled = merge(command(), applyEvent(command(), { type: 'cancel', at: after(1), code: 'readOnly' }))
    assert.deepEqual([cancelled.state, cancelled.failureCode], ['cancelled', 'readOnly'])
    assert.equal(applyEvent(running, { type: 'cancel', at: after(1), code: 'readOnly' }).reason, 'invalid')
})

test('settling a command applies deadlines that no sweep has handled yet', () => {
    assert.equal(settleAt(command(), after(10_000)).state, 'expired')
    assert.equal(settleAt(command(), after(9_000)).state, 'queued')
    const sent = merge(command(), deliver(command()))
    assert.equal(settleAt(sent, after(31_000)).failureCode, 'timeout')
})

test('legacy projections keep the vocabulary of the original HTTP endpoints', () => {
    const now = after(500).getTime()
    assert.deepEqual(legacyTaskJob(command(), now), { id: command().id, name: 'Example', pid: 42, status: 'queued' })
    const sent = merge(command(), deliver(command()))
    assert.equal(legacyTaskJob(sent, after(2000).getTime()).status, 'sent')
    assert.equal(legacyTaskJob(sent, after(31_000).getTime()).status, 'unknown')
    assert.equal(legacyTaskJob(command(), after(11_000).getTime()).status, 'expired')
    const done = { ...sent, state: 'succeeded' }
    assert.equal(legacyTaskJob(done, now).status, 'stopped')
    assert.equal(
        legacyTaskJob({ ...sent, state: 'failed', failureCode: 'targetUnavailable' }, now).status,
        'unavailable',
    )
    assert.equal(legacyTaskJob({ ...sent, state: 'failed', failureCode: 'killFailed' }, now).status, 'failed')
    assert.equal(legacyTaskJob({ ...sent, state: 'cancelled', failureCode: 'readOnly' }, now).status, 'unavailable')
    assert.equal(legacyTaskJob(undefined, now), null)

    const target = 'workload.docker.012345abcdef'
    const workload = command({ kind: 'workloadLogs', args: { target }, state: 'succeeded' })
    assert.deepEqual(legacyWorkloadJob(workload, target, now), {
        id: workload.id,
        operation: 'logs',
        target,
        status: 'done',
    })
    assert.equal(legacyWorkloadJob(workload, 'workload.docker.abcdefabcdef', now), null)
    const action = command({ kind: 'workloadAction', args: { target, operation: 'restart' } })
    assert.equal(legacyWorkloadJob(action, target, now).operation, 'restart')
})
