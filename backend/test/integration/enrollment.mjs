import 'reflect-metadata'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { Pool } from 'pg'
import { ENROLLMENT_MAX_PENDING, EnrollmentRedeemResultSchema } from '@fullstack-starter/shared'
import { runMigrations } from '../../dist/database/migrations.js'
import { ENROLLMENT_REJECTED_MESSAGE, EnrollmentService } from '../../dist/monitor/enrollment/enrollment.service.js'
import { MonitorService } from '../../dist/monitor/monitor.service.js'
import { NodeQuota } from '../../dist/monitor/node-quota.js'

const adminUrl = new URL(process.env.TEST_DATABASE_URL || 'invalid:')
assert.ok(adminUrl.pathname.endsWith('_test'), 'TEST_DATABASE_URL must select a disposable database ending in _test')

const databaseName = 'enrollment_' + randomBytes(4).toString('hex') + '_test'
const admin = new Pool({ connectionString: new URL('/postgres', adminUrl).toString() })
await admin.query(`CREATE DATABASE ${databaseName}`)
const databaseUrl = new URL('/' + databaseName, adminUrl).toString()

const pools = []
function openPool(max = 12) {
    const pool = new Pool({ connectionString: databaseUrl, options: '-c search_path=public', max })
    pool.on('error', () => undefined)
    pools.push(pool)
    return pool
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex')
const CLIENT = '203.0.113.7'
const MINUTE_MS = 60_000

function createServices(pool, rateLimit = { consume: async () => ({ allowed: true }) }) {
    const database = { pool }
    const nodeQuota = new NodeQuota(database)
    const monitor = new MonitorService(database, nodeQuota, {})
    return { monitor, nodeQuota, enrollments: new EnrollmentService(database, monitor, nodeQuota, rateLimit) }
}

async function createAccount(pool, id) {
    await pool.query('INSERT INTO "user" (id,name,email,created_at,updated_at) VALUES ($1,$1,$2,now(),now())', [
        id,
        id + '@example.test',
    ])
}

const identity = (overrides = {}) => ({
    name: 'Build server',
    platform: 'linux',
    hostname: 'build-01',
    arch: 'x86_64',
    osVersion: 'Debian 13',
    ...overrides,
})

const nodeCount = async (pool, user) =>
    Number((await pool.query('SELECT count(*) FROM monitor_node WHERE user_id=$1', [user])).rows[0].count)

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
    const pool = openPool()
    await runMigrations(pool)
    const { enrollments, nodeQuota } = createServices(pool)
    await createAccount(pool, 'alice')
    await createAccount(pool, 'bob')

    await pass('creation shows the token once and stores only its hash', async () => {
        const created = await enrollments.create('alice', { label: 'Rack 3', platform: 'linux' })
        assert.match(created.token, /^nsenr_[A-Za-z0-9_-]{43}$/)
        const { rows } = await pool.query('SELECT * FROM monitor_enrollment WHERE id=$1', [created.id])
        assert.equal(rows.length, 1)
        assert.equal(rows[0].token_hash, sha256(created.token))
        assert.ok(!JSON.stringify(rows[0]).includes(created.token))
        const listed = await enrollments.list('alice')
        assert.deepEqual(
            listed.enrollments.map((item) => item.id),
            [created.id],
        )
        assert.ok(!JSON.stringify(listed).includes(created.token))
        assert.equal(created.label, 'Rack 3')
        assert.equal(created.platform, 'linux')
    })

    await pass('the default lifetime is 15 minutes and the maximum is enforced', async () => {
        const created = await enrollments.create('alice', {})
        const lifetime = new Date(created.expiresAt).getTime() - new Date(created.createdAt).getTime()
        assert.equal(Math.round(lifetime / MINUTE_MS), 15)
        const custom = await enrollments.create('alice', { ttlMinutes: 5 })
        const customLifetime = new Date(custom.expiresAt).getTime() - new Date(custom.createdAt).getTime()
        assert.equal(Math.round(customLifetime / MINUTE_MS), 5)
        const error = await rejection(() => enrollments.create('alice', { ttlMinutes: 61 }))
        assert.equal(error.getStatus(), 400)
        await pool.query('DELETE FROM monitor_enrollment WHERE user_id=$1', ['alice'])
    })

    await pass('redeeming returns a credential in the pairing format and creates the node once', async () => {
        const created = await enrollments.create('alice', {})
        const result = await enrollments.redeem({ token: created.token, identity: identity() }, CLIENT)
        assert.ok(EnrollmentRedeemResultSchema.safeParse(result).success)
        const { rows } = await pool.query('SELECT user_id,token_hash,name FROM monitor_node WHERE id=$1', [
            result.nodeId,
        ])
        assert.equal(rows[0].user_id, 'alice')
        assert.equal(rows[0].token_hash, sha256(result.token))
        assert.equal(nodeQuota.principal(sha256(result.token)), result.nodeId)
        const used = await pool.query('SELECT redeemed_at,node_id FROM monitor_enrollment WHERE id=$1', [created.id])
        assert.ok(used.rows[0].redeemed_at)
        assert.equal(used.rows[0].node_id, result.nodeId)
        assert.equal((await enrollments.list('alice')).enrollments.length, 0)
    })

    await pass('a token cannot be redeemed twice', async () => {
        const created = await enrollments.create('alice', {})
        await enrollments.redeem({ token: created.token, identity: identity({ hostname: 'twice-01' }) }, CLIENT)
        const nodes = await nodeCount(pool, 'alice')
        const error = await rejection(() =>
            enrollments.redeem({ token: created.token, identity: identity({ hostname: 'twice-02' }) }, CLIENT),
        )
        assert.equal(error.getStatus(), 410)
        assert.equal(await nodeCount(pool, 'alice'), nodes)
    })

    await pass('unknown, expired, revoked and used tokens fail with one indistinguishable error', async () => {
        const expired = await enrollments.create('alice', {})
        await pool.query("UPDATE monitor_enrollment SET expires_at=now() - interval '1 second' WHERE id=$1", [
            expired.id,
        ])
        const revoked = await enrollments.create('alice', {})
        await enrollments.revoke('alice', revoked.id)
        const used = await enrollments.create('alice', {})
        await enrollments.redeem({ token: used.token, identity: identity({ hostname: 'used-01' }) }, CLIENT)
        const unknown = 'nsenr_' + randomBytes(32).toString('base64url')
        const bodies = []
        for (const token of [expired.token, revoked.token, used.token, unknown]) {
            const error = await rejection(() => enrollments.redeem({ token, identity: identity() }, CLIENT))
            assert.equal(error.getStatus(), 410)
            bodies.push(JSON.stringify(error.getResponse()))
        }
        assert.equal(new Set(bodies).size, 1)
        assert.match(bodies[0], new RegExp(ENROLLMENT_REJECTED_MESSAGE))
    })

    await pass('parallel redemptions of one token succeed exactly once', async () => {
        const created = await enrollments.create('alice', {})
        const before = await nodeCount(pool, 'alice')
        const contenders = Array.from({ length: 12 }, (_, index) =>
            createServices(openPool(2)).enrollments.redeem(
                { token: created.token, identity: identity({ hostname: `race-${index}` }) },
                CLIENT,
            ),
        )
        const outcomes = await Promise.allSettled(contenders)
        const winners = outcomes.filter((outcome) => outcome.status === 'fulfilled')
        assert.equal(winners.length, 1)
        for (const outcome of outcomes.filter((entry) => entry.status === 'rejected')) {
            assert.equal(outcome.reason.getStatus(), 410)
        }
        assert.equal(await nodeCount(pool, 'alice'), before + 1)
    })

    await pass('two accounts stay isolated', async () => {
        const mine = await enrollments.create('alice', { label: 'Alice only' })
        assert.equal((await enrollments.list('bob')).enrollments.length, 0)
        const foreign = await rejection(() => enrollments.revoke('bob', mine.id))
        assert.equal(foreign.getStatus(), 404)
        const result = await enrollments.redeem(
            { token: mine.token, identity: identity({ hostname: 'alice-box' }) },
            CLIENT,
        )
        const { rows } = await pool.query('SELECT user_id FROM monitor_node WHERE id=$1', [result.nodeId])
        assert.equal(rows[0].user_id, 'alice')
        assert.equal(await nodeCount(pool, 'bob'), 0)
        const bobs = await enrollments.create('bob', {})
        const bobResult = await enrollments.redeem(
            { token: bobs.token, identity: identity({ hostname: 'bob-box' }) },
            CLIENT,
        )
        const bobNode = await pool.query('SELECT user_id FROM monitor_node WHERE id=$1', [bobResult.nodeId])
        assert.equal(bobNode.rows[0].user_id, 'bob')
    })

    await pass('a bound platform is enforced without consuming the token', async () => {
        const created = await enrollments.create('alice', { platform: 'windows' })
        const wrong = await rejection(() =>
            enrollments.redeem(
                { token: created.token, identity: identity({ platform: 'linux', hostname: 'plat-01' }) },
                CLIENT,
            ),
        )
        assert.equal(wrong.getStatus(), 410)
        const result = await enrollments.redeem(
            { token: created.token, identity: identity({ platform: 'windows', hostname: 'plat-02' }) },
            CLIENT,
        )
        assert.ok(result.nodeId)
        const container = await enrollments.create('alice', { platform: 'container' })
        const kubernetes = await enrollments.redeem(
            {
                token: container.token,
                identity: identity({ platform: 'kubernetes', hostname: null, workload: 'ns/agent', name: 'k8s' }),
            },
            CLIENT,
        )
        assert.ok(kubernetes.nodeId)
    })

    await pass('enrolling a known host keeps its node and rotates the credential', async () => {
        const first = await enrollments.create('alice', {})
        const known = identity({ hostname: 'identity-01', name: 'Identity host' })
        const initial = await enrollments.redeem({ token: first.token, identity: known }, CLIENT)
        const second = await enrollments.create('alice', {})
        const again = await enrollments.redeem({ token: second.token, identity: known }, CLIENT)
        assert.equal(again.nodeId, initial.nodeId)
        assert.notEqual(again.token, initial.token)
        const { rows } = await pool.query('SELECT token_hash FROM monitor_node WHERE id=$1', [initial.nodeId])
        assert.equal(rows[0].token_hash, sha256(again.token))
    })

    await pass('revoking is idempotent and refuses a used enrollment', async () => {
        const created = await enrollments.create('alice', {})
        assert.deepEqual(await enrollments.revoke('alice', created.id), { ok: true })
        assert.deepEqual(await enrollments.revoke('alice', created.id), { ok: true })
        assert.equal(
            (await enrollments.list('alice')).enrollments.some((item) => item.id === created.id),
            false,
        )
        const used = await enrollments.create('alice', {})
        await enrollments.redeem({ token: used.token, identity: identity({ hostname: 'revoke-used' }) }, CLIENT)
        const refused = await rejection(() => enrollments.revoke('alice', used.id))
        assert.equal(refused.getStatus(), 409)
        const missing = await rejection(() => enrollments.revoke('alice', '00000000-0000-4000-8000-000000000000'))
        assert.equal(missing.getStatus(), 404)
    })

    await pass('an account holds a bounded number of pending enrollments', async () => {
        await pool.query('DELETE FROM monitor_enrollment WHERE user_id=$1', ['bob'])
        for (let index = 0; index < ENROLLMENT_MAX_PENDING; index++) await enrollments.create('bob', {})
        const error = await rejection(() => enrollments.create('bob', {}))
        assert.equal(error.getStatus(), 409)
        assert.equal((await enrollments.list('bob')).enrollments.length, ENROLLMENT_MAX_PENDING)
    })

    await pass('closed enrollments are pruned after the retention period', async () => {
        const stale = await enrollments.create('alice', {})
        await pool.query(
            "UPDATE monitor_enrollment SET expires_at=now() - interval '3 days', revoked_at=now() - interval '3 days' WHERE id=$1",
            [stale.id],
        )
        await enrollments.create('alice', {})
        const { rowCount } = await pool.query('SELECT 1 FROM monitor_enrollment WHERE id=$1', [stale.id])
        assert.equal(rowCount, 0)
    })

    await pass('redeem attempts are rate limited per client address', async () => {
        const blocked = createServices(pool, { consume: async () => ({ allowed: false }) }).enrollments
        const error = await rejection(() =>
            blocked.redeem({ token: 'nsenr_' + randomBytes(32).toString('base64url'), identity: identity() }, CLIENT),
        )
        assert.equal(error.getStatus(), 429)
    })
} finally {
    await Promise.allSettled(pools.map((pool) => pool.end()))
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`)
    await admin.end()
}
