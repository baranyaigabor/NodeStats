import 'reflect-metadata'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { UpdateJobViewSchema } from '@fullstack-starter/shared'
import { runMigrations } from '../../dist/database/migrations.js'
import { MonitorService } from '../../dist/monitor/monitor.service.js'
import { NodeQuota } from '../../dist/monitor/node-quota.js'
import { UpdateJobService } from '../../dist/monitor/update-job/update-job.service.js'

const adminUrl = new URL(process.env.TEST_DATABASE_URL || 'invalid:')
assert.ok(adminUrl.pathname.endsWith('_test'), 'TEST_DATABASE_URL must select a disposable database ending in _test')

const databaseName = 'updatejob_' + randomBytes(4).toString('hex') + '_test'
const admin = new Pool({ connectionString: new URL('/postgres', adminUrl).toString() })
await admin.query(`CREATE DATABASE ${databaseName}`)
const pool = new Pool({
    connectionString: new URL('/' + databaseName, adminUrl).toString(),
    options: '-c search_path=public',
})
pool.on('error', () => undefined)

async function createAccount(id) {
    await pool.query('INSERT INTO "user" (id,name,email,created_at,updated_at) VALUES ($1,$1,$2,now(),now())', [
        id,
        id + '@example.test',
    ])
}

async function pairNode(monitor, owner) {
    const pairing = await monitor.start({ name: 'agent', platform: 'linux' })
    const { nodeId } = await monitor.approve(owner, pairing.code)
    return nodeId
}

async function insertCommand(
    owner,
    nodeId,
    { kind = 'selfUpdate', state, failureCode = null, result = null, age = 0 },
) {
    const id = randomUUID()
    await pool.query(
        `INSERT INTO monitor_command(id,user_id,node_id,kind,args,state,requested_by,created_at,expires_at,timeout_at,finished_at,result,failure_code)
         VALUES ($1,$2,$3,$4,'{}',$5,$2, now() - $6 * interval '1 second', now() + interval '1 minute',
                 now() + interval '10 minutes', CASE WHEN $5 IN ('succeeded','failed') THEN now() END, $7, $8)`,
        [id, owner, nodeId, kind, state, age, result && JSON.stringify(result), failureCode],
    )
    return id
}

async function rejection(work) {
    try {
        await work()
    } catch (error) {
        return error
    }
    assert.fail('Expected the operation to be rejected')
}

async function pass(name, work) {
    await work()
    console.log('PASS ' + name)
}

try {
    await runMigrations(pool)
    const monitor = new MonitorService({ pool }, new NodeQuota({ pool }), {})
    const updates = new UpdateJobService({ pool })
    await createAccount('alice')
    await createAccount('bob')
    const aliceNode = await pairNode(monitor, 'alice')

    await pass('a node that never updated has no job', async () => {
        const view = await updates.latest('alice', aliceNode)
        assert.deepEqual(view, { job: null })
        UpdateJobViewSchema.parse(view)
    })

    await pass('the latest update command decides, other command kinds are ignored', async () => {
        await insertCommand('alice', aliceNode, {
            state: 'failed',
            failureCode: 'updateSwapFailed',
            result: { status: 'failed', error: { code: 'updateSwapFailed', message: 'old' } },
            age: 600,
        })
        const newest = await insertCommand('alice', aliceNode, { state: 'running', age: 30 })
        await insertCommand('alice', aliceNode, { kind: 'workloadAction', state: 'succeeded', age: 1 })
        const view = await updates.latest('alice', aliceNode)
        assert.equal(view.job.commandId, newest)
        assert.equal(view.job.outcome, 'pending')
        UpdateJobViewSchema.parse(view)
    })

    await pass('a rolled back update carries the reason of the agent', async () => {
        const id = await insertCommand('alice', aliceNode, {
            state: 'failed',
            failureCode: 'updateRolledBack',
            result: { status: 'failed', error: { code: 'updateRolledBack', message: 'The new build did not start' } },
            age: 0,
        })
        const { job } = await updates.latest('alice', aliceNode)
        assert.equal(job.commandId, id)
        assert.equal(job.outcome, 'rolledBack')
        assert.equal(job.reason, 'The new build did not start')
        assert.ok(job.finishedAt)
    })

    await pass('an account cannot read the update of a node it does not own', async () => {
        const error = await rejection(() => updates.latest('bob', aliceNode))
        assert.equal(error.getStatus(), 404)
        const missing = await rejection(() => updates.latest('alice', randomUUID()))
        assert.equal(missing.getStatus(), 404)
    })

    await pass('a command of another account on the same node id is never shown', async () => {
        const bobNode = await pairNode(monitor, 'bob')
        await insertCommand('alice', bobNode, { state: 'succeeded' })
        assert.deepEqual(await updates.latest('bob', bobNode), { job: null })
    })
} finally {
    await pool.end().catch(() => undefined)
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`)
    await admin.end()
}
