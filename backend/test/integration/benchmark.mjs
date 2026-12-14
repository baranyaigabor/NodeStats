import 'reflect-metadata'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { runMigrations } from '../../dist/database/migrations.js'
import { BenchmarkSectionSink } from '../../dist/monitor/benchmark/benchmark-section-sink.js'
import { BenchmarkService } from '../../dist/monitor/benchmark/benchmark.service.js'
import { BenchmarkSettlement } from '../../dist/monitor/benchmark/benchmark-settlement.js'
import { BenchmarkStore } from '../../dist/monitor/benchmark/benchmark-store.js'
import { capabilityReport } from '../support/control-client.mjs'

const adminUrl = new URL(process.env.TEST_DATABASE_URL || 'invalid:')
assert.ok(adminUrl.pathname.endsWith('_test'), 'TEST_DATABASE_URL must select a disposable database ending in _test')
process.env.BETTER_AUTH_SECRET = 'benchmark-integration-secret-test-only'
process.env.MAIL_PROVIDER = 'disabled'
process.env.CONTROL_TEST_PORT ??= '41340'

const { ControlHarness, refusal, until } = await import('./control-harness.mjs')

const databaseName = 'benchmark_' + randomBytes(4).toString('hex') + '_test'
const admin = new Pool({ connectionString: new URL('/postgres', adminUrl).toString() })
await admin.query(`CREATE DATABASE ${databaseName}`)
const databaseUrl = new URL('/' + databaseName, adminUrl).toString()
const pool = new Pool({ connectionString: databaseUrl, options: '-c search_path=public', max: 12 })
pool.on('error', () => undefined)

const ALLOWED = capabilityReport({ policy: { benchmark: true } })
const MINUTE = 60_000
const NOW = Date.now()
const iso = (offsetMs = 0) => new Date(NOW + offsetMs).toISOString()

function report(runId, overrides = {}) {
    return {
        version: 1,
        runId,
        testVersion: '1',
        status: 'completed',
        startedAt: iso(-20_000),
        finishedAt: iso(-1_000),
        host: { os: 'linux', arch: 'x86_64', logicalCores: 8 },
        settings: {
            cases: ['cpu', 'disk'],
            cpuIterations: 150_000_000,
            threads: 4,
            memoryBytes: 134_217_728,
            diskBytes: 134_217_728,
            blockBytes: 1_048_576,
            randomReads: 2048,
        },
        cases: [
            {
                case: 'cpu',
                status: 'ok',
                durationMs: 9000,
                metrics: [{ name: 'throughput', value: 120.5, unit: 'Mops/s' }],
            },
            {
                case: 'disk',
                status: 'ok',
                durationMs: 9000,
                metrics: [{ name: 'sequentialRead', value: 900, unit: 'MiB/s' }],
                ioMode: { directIo: true, method: 'o_direct' },
            },
        ],
        ...overrides,
    }
}

async function pass(name, work) {
    await work()
    console.log('PASS ' + name)
}

async function createAccount(id) {
    await pool.query('INSERT INTO "user" (id,name,email,created_at,updated_at) VALUES ($1,$1,$2,now(),now())', [
        id,
        id + '@example.test',
    ])
    return id
}

const commandsOf = async (nodeId, kind = 'runBenchmark') =>
    (await pool.query('SELECT * FROM monitor_command WHERE node_id=$1 AND kind=$2 ORDER BY created_at', [nodeId, kind]))
        .rows

try {
    await runMigrations(pool)
    const user = await createAccount('bench_owner')
    const otherUser = await createAccount('bench_other')
    const harness = new ControlHarness({ pool, user, otherUser })
    const store = new BenchmarkStore({ pool })
    const settlement = new BenchmarkSettlement(store, harness.stack.outputs)
    harness.stack.outputs.register(settlement)
    harness.stack.sections.register(new BenchmarkSectionSink(settlement))
    const service = new BenchmarkService(store, harness.stack.nodes, harness.stack.commands, settlement)
    await harness.start()

    const connectAgent = async (node, capabilities = ALLOWED) => {
        await harness.report(node)
        return harness.connect(node, { capabilities })
    }
    const settle = (at = new Date()) => settlement.settleActive(at)
    const startRun = async (node, input = {}) => service.start(user, node.nodeId, input)
    const nextRun = (agent) => agent.next((message) => message.type === 'command' && message.kind === 'runBenchmark')

    try {
        await pass('a node without the effective benchmark capability is refused with the exact reason', async () => {
            const denied = await harness.pair(user)
            await connectAgent(denied, capabilityReport())
            const missing = await refusal(startRun(denied))
            assert.deepEqual([missing.status, missing.code], [403, 'CAPABILITY_MISSING'])
            const readOnly = await harness.pair(user)
            await connectAgent(readOnly, capabilityReport({ readOnly: true, policy: { benchmark: true } }))
            const locked = await refusal(startRun(readOnly))
            assert.deepEqual([locked.status, locked.code], [403, 'CAPABILITY_READ_ONLY'])
            const legacy = await harness.pair(user)
            await harness.report(legacy)
            const unknown = await refusal(startRun(legacy))
            assert.deepEqual([unknown.status, unknown.code], [403, 'NOT_SUPPORTED'])
            const offline = await harness.pair(user)
            await harness.report(offline, { capabilities: ALLOWED })
            const detached = await refusal(startRun(offline))
            assert.deepEqual([detached.status, detached.code], [409, 'AGENT_OFFLINE'])
            for (const node of [denied, readOnly, legacy, offline]) {
                assert.equal((await service.history(user, node.nodeId)).runs.length, 0)
                assert.equal((await commandsOf(node.nodeId)).length, 0)
            }
        })

        const node = await harness.pair(user)
        const agent = await connectAgent(node)
        let first

        await pass(
            'a started run is delivered over the control channel with flat arguments, its run id and the agent budget',
            async () => {
                const settings = { cases: ['cpu', 'disk'], threads: 4 }
                first = await startRun(node, { settings })
                assert.equal(first.status, 'queued')
                assert.equal(first.maxDurationMs, 120_000)
                assert.deepEqual(first.requestedSettings, settings)
                const command = await nextRun(agent)
                assert.deepEqual(command.args, { runId: first.id, ...settings })
                assert.equal(command.timeoutMs, 180_000)
                agent.ack(command.id, 'accepted')
                agent.ack(command.id, 'running')
                await harness.untilState(command.id, 'running')
                await settle()
                const running = await service.get(user, node.nodeId, first.id)
                assert.equal(running.status, 'running')
                assert.ok(running.leaseUntil)
                assert.ok(new Date(running.leaseUntil) > new Date(running.startedAt))
                first.commandId = command.id
            },
        )

        await pass('repeating a request with the same run id is a no-op', async () => {
            const again = await startRun(node, { runId: first.id })
            assert.equal(again.id, first.id)
            assert.equal(again.status, 'running')
            assert.equal((await commandsOf(node.nodeId)).length, 1)
            assert.equal(await agent.quietFor('command', 400), true)
        })

        await pass('one run per node and a bounded number per account', async () => {
            const busy = await refusal(startRun(node))
            assert.deepEqual([busy.status, busy.code], [409, 'BENCHMARK_IN_PROGRESS'])
            const second = await harness.pair(user)
            const secondAgent = await connectAgent(second)
            const secondRun = await startRun(second)
            await nextRun(secondAgent)
            const third = await harness.pair(user)
            await connectAgent(third)
            const limited = await refusal(startRun(third))
            assert.deepEqual([limited.status, limited.code], [429, 'BENCHMARK_LIMIT'])
            assert.equal((await service.history(user, third.nodeId)).runs.length, 0)
            await service.cancel(user, second.nodeId, secondRun.id)
            const stop = await secondAgent.next((message) => message.kind === 'cancelBenchmark')
            assert.deepEqual(stop.args, { runId: secondRun.id })
            secondAgent.result(stop.id, 'succeeded')
            await settlement.settleOne(second.nodeId, secondRun.id, new Date(Date.now() + 60_000))
            assert.equal((await service.get(user, second.nodeId, secondRun.id)).status, 'cancelled')
        })

        await pass('the report completes the run with settings, test version and metrics', async () => {
            agent.result(first.commandId, 'succeeded', { output: { benchmark: report(first.id) } })
            await harness.untilState(first.commandId, 'succeeded')
            const done = await service.get(user, node.nodeId, first.id)
            assert.equal(done.status, 'succeeded')
            assert.equal(done.testVersion, '1')
            assert.equal(done.failure, null)
            assert.equal(done.report.cases[0].metrics[0].value, 120.5)
            assert.deepEqual(done.report.settings.cases, ['cpu', 'disk'])
            assert.equal(done.leaseUntil, null)
            assert.equal((await service.history(user, node.nodeId)).runs[0].id, first.id)
        })

        await pass(
            'a result without numbers finishes the run and the benchmark section delivers them later',
            async () => {
                const slow = await harness.pair(user)
                const slowAgent = await connectAgent(slow)
                const run = await startRun(slow)
                const command = await nextRun(slowAgent)
                slowAgent.ack(command.id, 'running')
                slowAgent.result(command.id, 'succeeded')
                await harness.untilState(command.id, 'succeeded')
                const finished = await service.get(user, slow.nodeId, run.id)
                assert.equal(finished.status, 'succeeded')
                assert.equal(finished.report, null)
                assert.equal(finished.failure, null)
                assert.equal(finished.leaseUntil, null)
                await settle(new Date(Date.now() + 600_000))
                assert.equal((await service.get(user, slow.nodeId, run.id)).status, 'succeeded')
                await harness.report(slow, { benchmark: { version: 1, lastResult: report(run.id) } })
                const delivered = await service.get(user, slow.nodeId, run.id)
                assert.equal(delivered.status, 'succeeded')
                assert.equal(delivered.testVersion, '1')
                assert.equal(delivered.report.cases[0].metrics[0].value, 120.5)
                await harness.report(slow, {
                    benchmark: { version: 1, lastResult: report(run.id, { testVersion: '9' }) },
                })
                assert.equal((await service.get(user, slow.nodeId, run.id)).testVersion, '1')
            },
        )

        await pass('a run the agent ends by its own time budget fails with the budget as the reason', async () => {
            const bounded = await harness.pair(user)
            const boundedAgent = await connectAgent(bounded)
            const run = await startRun(bounded)
            const command = await nextRun(boundedAgent)
            boundedAgent.ack(command.id, 'running')
            boundedAgent.result(command.id, 'failed', {
                error: { code: 'benchmarkCancelled', message: 'The run was stopped' },
            })
            await harness.untilState(command.id, 'failed')
            const stored = await service.get(user, bounded.nodeId, run.id)
            assert.equal(stored.status, 'failed')
            assert.equal(stored.failure.code, 'timeBudget')
            assert.equal(stored.failure.message, 'The run was stopped')
        })

        await pass(
            'an agent that cannot stop a run leaves the cancellation unconfirmed and still delivers the numbers',
            async () => {
                const stubborn = await harness.pair(user)
                const stubbornAgent = await connectAgent(stubborn)
                const run = await startRun(stubborn)
                const command = await nextRun(stubbornAgent)
                stubbornAgent.ack(command.id, 'running')
                await harness.untilState(command.id, 'running')
                await settle()
                const asked = await service.cancel(user, stubborn.nodeId, run.id)
                assert.equal(asked.cancelRequested, true)
                const stop = await stubbornAgent.next((message) => message.kind === 'cancelBenchmark')
                stubbornAgent.result(stop.id, 'unavailable', {
                    error: { code: 'notSupported', message: 'Not supported' },
                })
                await harness.untilState(stop.id, 'failed')
                await settle()
                assert.equal((await service.get(user, stubborn.nodeId, run.id)).status, 'running')
                await settle(new Date(Date.now() + 31_000))
                const unconfirmed = await service.get(user, stubborn.nodeId, run.id)
                assert.equal(unconfirmed.status, 'cancelled')
                assert.equal(unconfirmed.failure.code, 'cancelUnconfirmed')
                stubbornAgent.result(command.id, 'succeeded')
                await harness.untilState(command.id, 'succeeded')
                await harness.report(stubborn, { benchmark: { version: 1, lastResult: report(run.id) } })
                assert.equal((await service.get(user, stubborn.nodeId, run.id)).status, 'succeeded')
            },
        )

        await pass('a full disk is reported by the agent and kept with its reason in the history', async () => {
            const run = await startRun(node, { settings: { cases: ['disk'] } })
            const command = await nextRun(agent)
            agent.ack(command.id, 'running')
            const failed = report(run.id, {
                status: 'failed',
                cases: [
                    { case: 'disk', status: 'failed', reason: 'not enough free space', durationMs: 5, metrics: [] },
                ],
            })
            agent.result(command.id, 'succeeded', { output: { benchmark: failed } })
            await harness.untilState(command.id, 'succeeded')
            const stored = await service.get(user, node.nodeId, run.id)
            assert.equal(stored.status, 'failed')
            assert.deepEqual(stored.failure, { code: 'benchmarkFailed', message: 'disk: not enough free space' })
            assert.equal(stored.report.cases[0].reason, 'not enough free space')

            const second = await startRun(node)
            const retry = await nextRun(agent)
            agent.result(retry.id, 'failed', { error: { code: 'diskFull', message: 'The volume is full' } })
            await harness.untilState(retry.id, 'failed')
            const rejected = await service.get(user, node.nodeId, second.id)
            assert.equal(rejected.status, 'failed')
            assert.deepEqual(rejected.failure, { code: 'diskFull', message: 'The volume is full' })
        })

        await pass('cancelling a running run asks the agent and stores the cancelled report', async () => {
            const run = await startRun(node)
            const command = await nextRun(agent)
            agent.ack(command.id, 'running')
            await harness.untilState(command.id, 'running')
            const asked = await service.cancel(user, node.nodeId, run.id)
            assert.equal(asked.cancelRequested, true)
            const stop = await agent.next((message) => message.kind === 'cancelBenchmark')
            assert.deepEqual(stop.args, { runId: run.id })
            assert.equal(stop.timeoutMs, 15_000)
            const cancelled = report(run.id, {
                status: 'cancelled',
                cases: [
                    { case: 'cpu', status: 'cancelled', reason: 'cancelled by request', durationMs: 5, metrics: [] },
                ],
            })
            agent.result(stop.id, 'succeeded')
            agent.result(command.id, 'succeeded', { output: { benchmark: cancelled } })
            await harness.untilState(command.id, 'succeeded')
            const stored = await service.get(user, node.nodeId, run.id)
            assert.equal(stored.status, 'cancelled')
            assert.equal(stored.failure.code, 'cancelledByUser')
            assert.equal((await service.cancel(user, node.nodeId, run.id)).status, 'cancelled')
            assert.equal((await commandsOf(node.nodeId, 'cancelBenchmark')).length >= 1, true)
        })

        await pass(
            'an agent that confirms the stop ends the run cancelled and keeps the numbers it measured',
            async () => {
                const stopped = await harness.pair(user)
                const stoppedAgent = await connectAgent(stopped)
                const run = await startRun(stopped)
                const command = await nextRun(stoppedAgent)
                stoppedAgent.ack(command.id, 'running')
                await harness.untilState(command.id, 'running')
                await service.cancel(user, stopped.nodeId, run.id)
                const stop = await stoppedAgent.next((message) => message.kind === 'cancelBenchmark')
                assert.deepEqual(stop.args, { runId: run.id })
                const partial = report(run.id, {
                    status: 'cancelled',
                    cases: [
                        {
                            case: 'cpu',
                            status: 'ok',
                            durationMs: 900,
                            metrics: [{ name: 'throughput', value: 90, unit: 'Mops/s' }],
                        },
                        {
                            case: 'disk',
                            status: 'cancelled',
                            reason: 'cancelled by request',
                            durationMs: 5,
                            metrics: [],
                        },
                    ],
                })
                stoppedAgent.result(stop.id, 'succeeded')
                stoppedAgent.result(command.id, 'failed', {
                    error: { code: 'benchmarkCancelled', message: 'The benchmark was stopped' },
                    output: { benchmark: partial },
                })
                await harness.untilState(command.id, 'failed')
                const confirmed = await service.get(user, stopped.nodeId, run.id)
                assert.equal(confirmed.status, 'cancelled')
                assert.equal(confirmed.failure.code, 'cancelledByUser')
                assert.equal(confirmed.report.status, 'cancelled')
                assert.equal(confirmed.report.cases.find((entry) => entry.case === 'cpu').metrics[0].value, 90)
                await settle(new Date(Date.now() + 31_000))
                assert.equal((await service.get(user, stopped.nodeId, run.id)).failure.code, 'cancelledByUser')
            },
        )

        await pass('the stop reaches an agent that went read-only and ends the run cancelled', async () => {
            const locked = await harness.pair(user)
            const lockedAgent = await connectAgent(locked)
            const run = await startRun(locked)
            const command = await nextRun(lockedAgent)
            lockedAgent.ack(command.id, 'running')
            await harness.untilState(command.id, 'running')
            await settle()
            await harness.report(locked, {
                capabilities: capabilityReport({ readOnly: true, policy: { benchmark: true } }),
            })
            const asked = await service.cancel(user, locked.nodeId, run.id)
            assert.equal(asked.cancelRequested, true)
            const stop = await lockedAgent.next((message) => message.kind === 'cancelBenchmark')
            assert.deepEqual(stop.args, { runId: run.id })
            lockedAgent.result(stop.id, 'succeeded')
            lockedAgent.result(command.id, 'failed', {
                error: { code: 'benchmarkCancelled', message: 'The benchmark was stopped' },
                output: { benchmark: report(run.id, { status: 'cancelled' }) },
            })
            await harness.untilState(command.id, 'failed')
            const stopped = await service.get(user, locked.nodeId, run.id)
            assert.deepEqual([stopped.status, stopped.failure.code], ['cancelled', 'cancelledByUser'])
        })

        await pass(
            'a stop needs a live control channel: without one no stop is queued and the request is kept',
            async () => {
                const away = await harness.pair(user)
                const awayAgent = await connectAgent(away)
                const run = await startRun(away)
                const command = await nextRun(awayAgent)
                awayAgent.ack(command.id, 'running')
                await harness.untilState(command.id, 'running')
                await settle()
                await awayAgent.close()
                await until(() => harness.stack.registry.get(away.nodeId) === undefined)
                const asked = await service.cancel(user, away.nodeId, run.id)
                assert.equal(asked.cancelRequested, true)
                assert.equal((await commandsOf(away.nodeId, 'cancelBenchmark')).length, 0)
                await settle(new Date(Date.now() + 31_000))
                assert.equal((await service.get(user, away.nodeId, run.id)).failure.code, 'cancelUnconfirmed')
            },
        )

        await pass('a run that no agent holds yet is cancelled at once', async () => {
            const fresh = await harness.pair(user)
            const freshAgent = await connectAgent(fresh)
            const busyIds = []
            for (let index = 0; index < 4; index++) {
                const id = randomUUID()
                busyIds.push(id)
                await pool.query(
                    `INSERT INTO monitor_command (id,user_id,node_id,kind,args,state,label,requested_by,channel,attempts,
                        created_at,expires_at,sent_at,started_at,timeout_at)
                     VALUES ($1,$2,$3,'workloadLogs','{}','running','',$2,'ws',1,now(),now()+interval '1 hour',now(),now(),
                        now()+interval '1 hour')`,
                    [id, user, fresh.nodeId],
                )
            }
            const run = await startRun(fresh)
            assert.equal(await freshAgent.quietFor('command', 400), true)
            assert.equal((await service.get(user, fresh.nodeId, run.id)).status, 'queued')
            const cancelled = await service.cancel(user, fresh.nodeId, run.id)
            assert.equal(cancelled.status, 'cancelled')
            assert.equal(cancelled.failure.code, 'cancelledByUser')
            assert.equal((await commandsOf(fresh.nodeId, 'cancelBenchmark')).length, 0)
            assert.equal((await commandsOf(fresh.nodeId))[0].state, 'cancelled')
            await pool.query('DELETE FROM monitor_command WHERE id = ANY($1)', [busyIds])
        })

        await pass('a run that was never picked up expires with the reason', async () => {
            const lazy = await harness.pair(user)
            await connectAgent(lazy)
            const filler = []
            for (let index = 0; index < 4; index++) {
                const id = randomUUID()
                filler.push(id)
                await pool.query(
                    `INSERT INTO monitor_command (id,user_id,node_id,kind,args,state,label,requested_by,channel,attempts,
                        created_at,expires_at,sent_at,started_at,timeout_at)
                     VALUES ($1,$2,$3,'workloadLogs','{}','running','',$2,'ws',1,now(),now()+interval '1 hour',now(),now(),
                        now()+interval '1 hour')`,
                    [id, user, lazy.nodeId],
                )
            }
            const run = await startRun(lazy)
            await pool.query(
                `UPDATE monitor_command SET expires_at = now() - interval '1 second' WHERE node_id=$1 AND kind='runBenchmark'`,
                [lazy.nodeId],
            )
            await harness.stack.dispatcher.sweep()
            await settle()
            const stored = await service.get(user, lazy.nodeId, run.id)
            assert.equal(stored.status, 'expired')
            assert.equal(stored.failure.code, 'commandExpired')
            await pool.query('DELETE FROM monitor_command WHERE id = ANY($1)', [filler])
        })

        await pass('a node that reconnects without the run fails it, and a later report corrects that', async () => {
            const lost = await harness.pair(user)
            const lostAgent = await connectAgent(lost)
            const run = await startRun(lost)
            const command = await nextRun(lostAgent)
            lostAgent.ack(command.id, 'running')
            await harness.untilState(command.id, 'running')
            await lostAgent.close()
            await until(() => harness.stack.registry.get(lost.nodeId) === undefined)
            const returned = await harness.connect(lost, { capabilities: ALLOWED, resume: { inflight: [] } })
            assert.ok(returned)
            await harness.untilState(command.id, 'failed')
            await settle()
            const failed = await service.get(user, lost.nodeId, run.id)
            assert.equal(failed.status, 'failed')
            assert.equal(failed.failure.code, 'agentRestarted')
            assert.match(failed.failure.message, /restarted/)
            await harness.report(lost, { benchmark: { version: 1, lastResult: report(run.id) } })
            const corrected = await service.get(user, lost.nodeId, run.id)
            assert.equal(corrected.status, 'succeeded')
            assert.equal(corrected.failure, null)
            assert.equal(corrected.report.testVersion, '1')
        })

        await pass('a run started on the command line never touches the runs of the server', async () => {
            const cli = await harness.pair(user)
            await connectAgent(cli)
            const run = await startRun(cli)
            const before = await service.history(user, cli.nodeId)
            await harness.report(cli, {
                benchmark: {
                    version: 1,
                    lastResult: report('cli_run-01', {
                        cases: [
                            { case: 'cpu', status: 'ok', durationMs: 9000, metrics: [] },
                            { case: 'memory', status: 'skipped', reason: 'Not enough free memory', durationMs: 0 },
                        ],
                    }),
                },
            })
            await harness.report(cli, { benchmark: { version: 1, lastResult: null } })
            const after = await service.history(user, cli.nodeId)
            assert.deepEqual(
                after.runs.map(({ id, status }) => [id, status]),
                before.runs.map(({ id, status }) => [id, status]),
            )
            assert.equal((await service.get(user, cli.nodeId, run.id)).status, 'queued')
        })

        await pass('a silent agent times the run out and a late result corrects it once', async () => {
            const quiet = await harness.pair(user)
            const quietAgent = await connectAgent(quiet)
            const run = await startRun(quiet)
            const command = await nextRun(quietAgent)
            quietAgent.ack(command.id, 'running')
            await harness.untilState(command.id, 'running')
            await pool.query(`UPDATE monitor_command SET timeout_at = now() - interval '1 second' WHERE id=$1`, [
                command.id,
            ])
            await harness.stack.dispatcher.sweep()
            await settle()
            const timedOut = await service.get(user, quiet.nodeId, run.id)
            assert.equal(timedOut.status, 'failed')
            assert.equal(timedOut.failure.code, 'timeout')
            quietAgent.result(command.id, 'succeeded', { output: { benchmark: report(run.id) } })
            await until(async () => (await service.get(user, quiet.nodeId, run.id)).status === 'succeeded')
            quietAgent.result(command.id, 'succeeded', { output: { benchmark: report(run.id, { testVersion: '9' }) } })
            await quietAgent.nextOfType('stored')
            await quietAgent.nextOfType('stored')
            assert.equal((await service.get(user, quiet.nodeId, run.id)).testVersion, '1')
        })

        await pass('a lease that ran out ends a run whose command never finished', async () => {
            const leased = await harness.pair(user)
            const leasedAgent = await connectAgent(leased)
            const run = await startRun(leased)
            const command = await nextRun(leasedAgent)
            leasedAgent.ack(command.id, 'running')
            await harness.untilState(command.id, 'running')
            await settle()
            await pool.query(`UPDATE monitor_benchmark_run SET lease_until = now() - interval '1 second' WHERE id=$1`, [
                run.id,
            ])
            await settle()
            const stored = await service.get(user, leased.nodeId, run.id)
            assert.equal(stored.status, 'failed')
            assert.equal(stored.failure.code, 'leaseExpired')
        })

        await pass('a malformed report never loses the command result and settles as an invalid report', async () => {
            const sloppy = await harness.pair(user)
            const sloppyAgent = await connectAgent(sloppy)
            const run = await startRun(sloppy)
            const command = await nextRun(sloppyAgent)
            sloppyAgent.ack(command.id, 'running')
            sloppyAgent.result(command.id, 'succeeded', { output: { benchmark: { runId: run.id, nonsense: true } } })
            await harness.untilState(command.id, 'succeeded')
            await settle()
            const stored = await service.get(user, sloppy.nodeId, run.id)
            assert.equal(stored.status, 'failed')
            assert.equal(stored.failure.code, 'invalidReport')
            assert.equal((await harness.row(command.id)).state, 'succeeded')
        })

        await pass('a report for another run is ignored', async () => {
            const stray = await harness.pair(user)
            const strayAgent = await connectAgent(stray)
            const run = await startRun(stray)
            const command = await nextRun(strayAgent)
            strayAgent.ack(command.id, 'running')
            strayAgent.result(command.id, 'succeeded', { output: { benchmark: report(randomUUID()) } })
            await harness.untilState(command.id, 'succeeded')
            const stored = await service.get(user, stray.nodeId, run.id)
            assert.equal(stored.status, 'failed')
            assert.equal(stored.failure.code, 'invalidReport')
            assert.equal(stored.report, null)
        })

        await pass('results of the same test version are compared, other versions are not comparable', async () => {
            const peer = await harness.pair(user)
            const peerAgent = await connectAgent(peer)
            const faster = await startRun(peer)
            const command = await nextRun(peerAgent)
            peerAgent.ack(command.id, 'running')
            const quick = report(faster.id)
            quick.cases[0].metrics[0].value = 240
            peerAgent.result(command.id, 'succeeded', { output: { benchmark: quick } })
            await harness.untilState(command.id, 'succeeded')
            const comparison = await service.compare(user, [first.id, faster.id])
            assert.equal(comparison.comparable, true)
            assert.equal(comparison.testVersion, '1')
            const throughput = comparison.metrics.find((metric) => metric.name === 'throughput')
            assert.deepEqual(
                throughput.values.map((entry) => entry.value),
                [120.5, 240],
            )
            assert.equal(throughput.bestRunId, faster.id)
            assert.deepEqual(
                comparison.runs.map((entry) => entry.nodeId),
                [node.nodeId, peer.nodeId],
            )
            await pool.query(
                `UPDATE monitor_benchmark_run SET report = jsonb_set(report, '{testVersion}', '"2"') WHERE id=$1`,
                [faster.id],
            )
            const mixed = await service.compare(user, [first.id, faster.id])
            assert.equal(mixed.comparable, false)
            assert.equal(mixed.reason, 'testVersion')
            assert.deepEqual(mixed.versions, ['1', '2'])
            assert.deepEqual(mixed.metrics, [])
        })

        await pass('runs stay isolated between accounts', async () => {
            const foreign = await refusal(service.get(otherUser, node.nodeId, first.id))
            assert.equal(foreign.status, 404)
            assert.equal((await refusal(service.cancel(otherUser, node.nodeId, first.id))).status, 404)
            assert.equal((await refusal(service.history(otherUser, node.nodeId))).status, 404)
            assert.equal((await refusal(service.start(otherUser, node.nodeId, {}))).status, 404)
            assert.equal((await refusal(service.compare(otherUser, [first.id]))).status, 404)
            const own = await harness.pair(otherUser)
            const ownAgent = await connectAgent(own)
            const mine = await service.start(otherUser, own.nodeId, {})
            await nextRun(ownAgent)
            assert.equal(
                (await service.history(user, node.nodeId)).runs.every((run) => run.id !== mine.id),
                true,
            )
            assert.equal((await refusal(service.compare(user, [first.id, mine.id]))).status, 404)
        })

        await pass('deleting a node removes its runs and the history keeps only the newest hundred', async () => {
            const crowded = await harness.pair(user)
            await pool.query(
                `INSERT INTO monitor_benchmark_run (id,user_id,node_id,status,max_duration_ms,created_at,updated_at)
                 SELECT gen_random_uuid(), $1, $2, 'succeeded', 1000, now() - make_interval(secs => g), now() FROM generate_series(1,105) g`,
                [user, crowded.nodeId],
            )
            await connectAgent(crowded)
            const run = await startRun(crowded)
            await service.cancel(user, crowded.nodeId, run.id)
            await settlement.settleOne(crowded.nodeId, run.id, new Date(Date.now() + 2 * MINUTE))
            const kept = await pool.query('SELECT count(*) FROM monitor_benchmark_run WHERE node_id=$1', [
                crowded.nodeId,
            ])
            assert.equal(Number(kept.rows[0].count) <= 100, true)
            await pool.query('DELETE FROM monitor_node WHERE id=$1', [crowded.nodeId])
            const left = await pool.query('SELECT count(*) FROM monitor_benchmark_run WHERE node_id=$1', [
                crowded.nodeId,
            ])
            assert.equal(Number(left.rows[0].count), 0)
        })
    } finally {
        await harness.shutdown()
    }
} finally {
    await pool.end().catch(() => undefined)
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`)
    await admin.end()
}
