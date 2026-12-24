import assert from 'node:assert/strict'
import test from 'node:test'
import {
    CommandMessageSchema,
    ControlCommandRequestSchema,
    ControlCommandSubmitSchema,
    PROCESS_ACTION_FEATURE,
    ProcessActionArgsSchema,
    MonitorProcessActionResultSchema,
    MonitorTasksSchema,
    ResultMessageSchema,
    capabilityForCommand,
} from '../dist/index.js'

const COMMAND_ID = '00000000-0000-4000-8000-000000000001'

test('processAction feature flag and args schema validate strict shapes', () => {
    assert.equal(PROCESS_ACTION_FEATURE, 'processAction.v1')

    assert.deepEqual(ProcessActionArgsSchema.parse({ pid: 42, started: '100', action: 'quit' }), {
        pid: 42,
        started: '100',
        action: 'quit',
        scope: 'process',
    })
    assert.deepEqual(
        ProcessActionArgsSchema.parse({
            pid: 42,
            started: '100',
            action: 'setPriority',
            scope: 'process',
            priority: 'belowNormal',
        }),
        { pid: 42, started: '100', action: 'setPriority', scope: 'process', priority: 'belowNormal' },
    )
    assert.equal(ProcessActionArgsSchema.safeParse({ pid: 42, started: '100', action: 'setPriority' }).success, false)
    assert.equal(
        ProcessActionArgsSchema.safeParse({ pid: 42, started: '100', action: 'setPriority', priority: 'high' }).success,
        false,
    )
    assert.equal(
        ProcessActionArgsSchema.safeParse({ pid: 42, started: '100', action: 'setPriority', priority: 'realtime' })
            .success,
        false,
    )
    assert.equal(
        ProcessActionArgsSchema.safeParse({ pid: 42, started: '100', action: 'quit', priority: 'low' }).success,
        false,
    )
    assert.equal(
        ProcessActionArgsSchema.safeParse({ pid: 42, started: '100', action: 'suspend', extra: true }).success,
        false,
    )
    assert.equal(
        ProcessActionArgsSchema.safeParse({ pid: 42, started: '100', action: 'forceQuit', scope: 'tree' }).success,
        true,
    )
})

test('processAction integrates with control command schemas and maps to processKill', () => {
    const request = {
        kind: 'processAction',
        args: { pid: 99, started: '1234', action: 'quit', scope: 'tree' },
    }
    assert.equal(ControlCommandRequestSchema.safeParse(request).success, true)
    assert.equal(ControlCommandSubmitSchema.safeParse(request).success, true)
    assert.equal(capabilityForCommand(ControlCommandRequestSchema.parse(request)), 'processKill')

    const msg = CommandMessageSchema.parse({
        v: 1,
        type: 'command',
        id: COMMAND_ID,
        kind: 'processAction',
        args: { pid: 99, started: '1234', action: 'resume', scope: 'process' },
        issuedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: '2026-01-01T00:00:10.000Z',
        timeoutMs: 30_000,
        attempt: 1,
    })
    assert.equal(msg.kind, 'processAction')
    assert.equal(msg.args.action, 'resume')

    const result = ResultMessageSchema.parse({
        v: 1,
        type: 'result',
        commandId: COMMAND_ID,
        status: 'succeeded',
        output: {
            processAction: {
                status: 'exited',
                counts: { done: 2, skipped: 1, failed: 0 },
            },
        },
    })
    assert.deepEqual(MonitorProcessActionResultSchema.parse(result.output?.processAction), {
        status: 'exited',
        counts: { done: 2, skipped: 1, failed: 0 },
    })
})

test('MonitorTasksSchema accepts both legacy jobs and processAction jobs with feature support flag', () => {
    const tasks = MonitorTasksSchema.parse({
        available: true,
        processes: [],
        processActionSupported: true,
        job: {
            id: COMMAND_ID,
            name: 'Editor',
            pid: 42,
            started: '100',
            action: 'quit',
            scope: 'process',
            status: 'stillRunning',
            reason: 'The process is still running and may be asking to save.',
        },
    })
    assert.equal(tasks.processActionSupported, true)
    assert.equal(tasks.job?.status, 'stillRunning')
    assert.equal(tasks.job?.action, 'quit')
})
