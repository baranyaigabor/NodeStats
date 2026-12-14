import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import {
    ControlCommandSubmitSchema,
    RESERVED_COMMAND_KINDS,
    SUPPORTED_COMMAND_KINDS,
    ServerMessageSchema,
    UPDATE_FAILURE_CODES,
    UpdateJobStatusSchema,
    capabilityForCommand,
} from '@fullstack-starter/shared'
import { toUpdateJobStatus } from '../dist/monitor/update-job/update-job-status.js'

const NOW = new Date('2026-03-01T12:00:00.000Z')
const minutes = (count) => new Date(NOW.getTime() + count * 60_000)

const row = (overrides = {}) => ({
    id: '3f6c1d2e-0a4b-4c1e-8f60-2f7f6a1b9c01',
    args: {},
    state: 'running',
    failureCode: null,
    result: null,
    createdAt: minutes(-5),
    expiresAt: minutes(5),
    timeoutAt: minutes(10),
    finishedAt: null,
    ...overrides,
})

const status = (overrides) => {
    const job = toUpdateJobStatus(row(overrides), NOW)
    assert.equal(UpdateJobStatusSchema.safeParse(job).success, true)
    return job
}

test('queued and running updates are pending', () => {
    assert.equal(status({ state: 'queued' }).outcome, 'pending')
    assert.equal(status({ state: 'sent' }).outcome, 'pending')
    assert.equal(status({ state: 'running' }).outcome, 'pending')
})

test('a succeeded command is a succeeded update with its finish time', () => {
    const job = status({ state: 'succeeded', finishedAt: minutes(-1) })
    assert.equal(job.outcome, 'succeeded')
    assert.equal(job.finishedAt, minutes(-1).toISOString())
    assert.equal(job.reason, undefined)
})

test('the requested channel and version are shown with every outcome', () => {
    for (const state of ['queued', 'running', 'succeeded', 'failed']) {
        const job = status({ state, args: { channel: 'beta', version: '1.2.3' } })
        assert.equal(job.channel, 'beta')
        assert.equal(job.version, '1.2.3')
    }
    assert.deepEqual(Object.keys(status({ state: 'running' })).sort(), ['commandId', 'outcome', 'requestedAt'].sort())
    assert.equal(status({ args: { channel: 'stable' } }).version, undefined)
})

test('stored arguments that do not match the update schema are never shown', () => {
    for (const args of [null, 'beta', { url: 'https://example.test' }, { channel: '../beta' }, { version: '1.2' }]) {
        const job = status({ args })
        assert.equal(job.channel, undefined)
        assert.equal(job.version, undefined)
    }
})

test('the agent reported rollback is shown as rolledBack with its reason', () => {
    const job = status({
        state: 'failed',
        failureCode: 'updateRolledBack',
        result: { status: 'failed', error: { code: 'updateRolledBack', message: 'The new build did not start' } },
        finishedAt: minutes(-1),
    })
    assert.equal(job.outcome, 'rolledBack')
    assert.equal(job.code, 'updateRolledBack')
    assert.equal(job.reason, 'The new build did not start')
})

test('an unsupported host is shown as unsupported although the server stored targetUnavailable', () => {
    const job = status({
        state: 'failed',
        failureCode: 'targetUnavailable',
        result: {
            status: 'unavailable',
            error: { code: 'updateUnsupported', message: 'Update by redeploying the image' },
        },
        finishedAt: minutes(-1),
    })
    assert.equal(job.outcome, 'unsupported')
    assert.equal(job.reason, 'Update by redeploying the image')
})

test('every other agent failure keeps its own code and reason', () => {
    for (const code of UPDATE_FAILURE_CODES.filter(
        (candidate) => candidate !== 'updateRolledBack' && candidate !== 'updateUnsupported',
    )) {
        const job = status({
            state: 'failed',
            failureCode: code,
            result: { status: 'failed', error: { code, message: `reason of ${code}` } },
            finishedAt: minutes(-1),
        })
        assert.equal(job.outcome, 'failed')
        assert.equal(job.code, code)
        assert.equal(job.reason, `reason of ${code}`)
    }
})

test('server side failures get a readable reason and the stored code', () => {
    const cases = {
        timeout: /did not report/,
        policyDenied: /policy/,
        agentRestarted: /restarted/,
        commandExpired: /did not pick up/,
    }
    for (const [code, reason] of Object.entries(cases)) {
        const job = status({ state: 'failed', failureCode: code, finishedAt: minutes(-1) })
        assert.equal(job.outcome, 'failed')
        assert.equal(job.code, code)
        assert.match(job.reason, reason)
    }
    assert.match(status({ state: 'expired', finishedAt: minutes(-1) }).reason, /did not pick up/)
    assert.equal(status({ state: 'cancelled', failureCode: 'targetUnavailable' }).outcome, 'failed')
})

test('a command past its deadline is not shown as pending before the sweep settles it', () => {
    const expired = status({ state: 'queued', expiresAt: minutes(-1) })
    assert.equal(expired.outcome, 'failed')
    assert.equal(expired.code, 'commandExpired')
    assert.equal(expired.finishedAt, minutes(-1).toISOString())
    const silent = status({ state: 'running', timeoutAt: minutes(-2) })
    assert.equal(silent.outcome, 'failed')
    assert.equal(silent.code, 'timeout')
})

test('the failure codes of the agent and the shared list never drift apart', async () => {
    const source = await readFile(new URL('../../client/src/update/job.rs', import.meta.url), 'utf8')
    const codes = source.match(/=> "update[A-Za-z]+"/g).map((match) => match.slice(4, -1))
    assert.deepEqual([...codes].sort(), [...UPDATE_FAILURE_CODES].sort())
})

test('the selfUpdate command is enabled, needs the updater capability and can never carry a URL', () => {
    assert.ok(SUPPORTED_COMMAND_KINDS.includes('selfUpdate'))
    assert.ok(!RESERVED_COMMAND_KINDS.includes('selfUpdate'))
    const submit = (args) => ControlCommandSubmitSchema.safeParse({ kind: 'selfUpdate', args })
    assert.equal(submit({}).success, true)
    assert.equal(submit({ channel: 'beta', version: '1.2.3' }).success, true)
    for (const hostile of [
        { url: 'https://example.test/agent' },
        { channel: 'https://example.test' },
        { channel: '../beta' },
        { version: '1.2' },
        { version: '1.2.3-rc1' },
        { source: 'file:///tmp/agent' },
    ]) {
        assert.equal(submit(hostile).success, false, JSON.stringify(hostile))
    }
    assert.equal(capabilityForCommand({ kind: 'selfUpdate', args: {} }), 'updater')
})

test('the command message of an update validates like every other kind', () => {
    const message = {
        v: 1,
        type: 'command',
        id: '3f6c1d2e-0a4b-4c1e-8f60-2f7f6a1b9c01',
        kind: 'selfUpdate',
        args: { channel: 'stable' },
        issuedAt: '2026-03-01T12:00:00.000Z',
        expiresAt: '2026-03-01T12:00:20.000Z',
        timeoutMs: 900_000,
        attempt: 1,
    }
    assert.equal(ServerMessageSchema.safeParse(message).success, true)
    assert.equal(ServerMessageSchema.safeParse({ ...message, args: { url: 'https://example.test' } }).success, false)
})
