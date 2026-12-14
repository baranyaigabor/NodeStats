import 'reflect-metadata'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { Pool } from 'pg'
import { applySummaryFeedEvent } from '@fullstack-starter/shared'
import { runMigrations } from '../../dist/database/migrations.js'
import { AlertMutesService } from '../../dist/monitor/alerts/alert-mutes.service.js'
import { AlertOverviewService } from '../../dist/monitor/alerts/alert-overview.service.js'
import { MonitorService } from '../../dist/monitor/monitor.service.js'
import { NodeQuota } from '../../dist/monitor/node-quota.js'
import {
    SUMMARY_FEED_ACCOUNT_LIMIT,
    SUMMARY_FEED_POLL_MS,
} from '../../dist/monitor/summary-feed/summary-feed.constants.js'
import { SummaryFeedController } from '../../dist/monitor/summary-feed/summary-feed.controller.js'
import { SummaryFeedHub } from '../../dist/monitor/summary-feed/summary-feed-hub.js'
import { SummaryFeedService } from '../../dist/monitor/summary-feed/summary-feed.service.js'
import { SummaryFeedSource } from '../../dist/monitor/summary-feed/summary-feed-source.js'
import { createControlStack } from '../support/control-stack.mjs'

const adminUrl = new URL(process.env.TEST_DATABASE_URL || 'invalid:')
assert.ok(adminUrl.pathname.endsWith('_test'), 'TEST_DATABASE_URL must select a disposable database ending in _test')
process.env.BETTER_AUTH_SECRET = 'summary-feed-integration-secret-test-only'
process.env.MAIL_PROVIDER = 'disabled'

const databaseName = 'feed_' + randomBytes(4).toString('hex') + '_test'
const admin = new Pool({ connectionString: new URL('/postgres', adminUrl).toString() })
await admin.query(`CREATE DATABASE ${databaseName}`)
const pool = new Pool({
    connectionString: new URL('/' + databaseName, adminUrl).toString(),
    options: '-c search_path=public',
    max: 8,
})
pool.on('error', () => undefined)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const patience = SUMMARY_FEED_POLL_MS * 3
let sequence = 0

async function createAccount(id) {
    await pool.query('INSERT INTO "user" (id,name,email,created_at,updated_at) VALUES ($1,$1,$2,now(),now())', [
        id,
        id + '@example.test',
    ])
}

async function createNode(userId, name, cpu = 10) {
    const metrics = [{ key: 'cpu.usage', label: 'CPU', group: 'cpu', unit: '%', value: cpu }]
    const { rows } = await pool.query(
        `INSERT INTO monitor_node (user_id,name,platform,token_hash,last_seen,sample_at,metrics)
         VALUES ($1,$2,'linux',$3,now(),now(),$4) RETURNING id`,
        [userId, name, 'feed-token-' + ++sequence, JSON.stringify(metrics)],
    )
    return rows[0].id
}

const countingSource = (source) => {
    const reads = { count: 0 }
    return {
        reads,
        read: (accountId) => {
            reads.count += 1
            return source.read(accountId)
        },
    }
}

const monitor = new MonitorService({ pool }, new NodeQuota({ pool }), createControlStack(pool).commands)
const alerts = new AlertOverviewService({ pool }, new AlertMutesService({ pool }))
const source = countingSource(new SummaryFeedSource(monitor, alerts))
const hub = new SummaryFeedHub(source)
const controller = new SummaryFeedController(new SummaryFeedService(hub))
const sessionEnds = new Map()

const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    const account = request.headers['x-account']
    const session = {
        user: { id: account },
        session: { expiresAt: sessionEnds.get(account) ?? new Date(Date.now() + 3_600_000) },
    }
    controller.stream(session, Object.fromEntries(url.searchParams), request, response).catch((error) => {
        response.writeHead(error.getStatus?.() ?? 500, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ message: error.message }))
    })
})
await new Promise((resolve) => server.listen(Number(process.env.FEED_TEST_PORT ?? 0), '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

async function openFeed(account, query = '') {
    const abort = new AbortController()
    const response = await fetch(`${base}/monitor/summary-feed${query}`, {
        headers: { 'x-account': account },
        signal: abort.signal,
    })
    const events = []
    const waiters = []
    let mirror = null
    let resync = null
    const settle = () => {
        for (const waiter of [...waiters]) if (waiter.check()) waiters.splice(waiters.indexOf(waiter), 1)
    }
    const pump = async () => {
        const decoder = new TextDecoder()
        let buffer = ''
        try {
            for await (const chunk of response.body) {
                buffer += decoder.decode(chunk, { stream: true })
                let split
                while ((split = buffer.indexOf('\n\n')) >= 0) {
                    const frame = buffer.slice(0, split)
                    buffer = buffer.slice(split + 2)
                    const data = frame.split('\n').find((line) => line.startsWith('data: '))
                    if (!data) continue
                    const event = JSON.parse(data.slice(6))
                    events.push(event)
                    const result = applySummaryFeedEvent(mirror, event)
                    if (result.status === 'applied') mirror = result.mirror
                    else if (result.status === 'resync') resync = result.reason
                    settle()
                }
            }
        } catch {
            return
        } finally {
            settle()
        }
    }
    void pump()
    return {
        status: response.status,
        headers: response.headers,
        events,
        get mirror() {
            return mirror
        },
        get resync() {
            return resync
        },
        until(predicate, label) {
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), patience)
                const check = () => {
                    if (!predicate(mirror, events)) return false
                    clearTimeout(timer)
                    resolve()
                    return true
                }
                if (!check()) waiters.push({ check })
            })
        },
        close: () => abort.abort(),
        text: () => response.text(),
    }
}

async function listeners(expected) {
    for (let attempt = 0; attempt < 50 && hub.listenerCount !== expected; attempt += 1) await sleep(40)
    assert.equal(hub.listenerCount, expected)
}

const nodeNames = (feed) => [...feed.mirror.nodes.values()].map((node) => node.name).sort()

async function pass(name, work) {
    await work()
    console.log('PASS ' + name)
}

try {
    await runMigrations(pool)
    await createAccount('alice')
    await createAccount('bob')
    const aliceNode = await createNode('alice', 'alice-server', 12)
    await createNode('alice', 'alice-laptop', 30)
    await createNode('bob', 'bob-server', 55)

    await pass('a snapshot carries only the nodes of the signed in account', async () => {
        const alice = await openFeed('alice')
        const bob = await openFeed('bob')
        assert.equal(alice.status, 200)
        assert.match(alice.headers.get('content-type'), /^text\/event-stream/)
        assert.equal(alice.headers.get('cache-control'), 'no-store, no-transform')
        await Promise.all([
            alice.until((mirror) => mirror, 'alice snapshot'),
            bob.until((mirror) => mirror, 'bob snapshot'),
        ])
        assert.deepEqual(nodeNames(alice), ['alice-laptop', 'alice-server'])
        assert.deepEqual(nodeNames(bob), ['bob-server'])
        assert.equal(alice.events[0].seq, 0)
        assert.equal(alice.mirror.nodes.get(aliceNode).state, 'live')
        assert.equal(alice.mirror.nodes.get(aliceNode).utilization.cpu, 12)
        alice.close()
        bob.close()
    })

    await pass('changes, removals and firing alerts arrive in order and match the database', async () => {
        const feed = await openFeed('alice')
        await feed.until((mirror) => mirror, 'snapshot')
        await pool.query(`UPDATE monitor_node SET metrics=$2, sample_at=now(), last_seen=now() WHERE id=$1`, [
            aliceNode,
            JSON.stringify([{ key: 'cpu.usage', label: 'CPU', group: 'cpu', unit: '%', value: 88 }]),
        ])
        await feed.until((mirror) => mirror.nodes.get(aliceNode).utilization.cpu === 88, 'cpu change')
        await pool.query(
            `INSERT INTO monitor_alert_state (user_id, rule_key, node_key, node_id, state, since)
             VALUES ('alice','cpu',$1::text,$1::uuid,'firing',now()), ('alice','memory',$1::text,$1::uuid,'pending',now())`,
            [aliceNode],
        )
        await feed.until((mirror) => mirror.alerts.length === 1, 'firing alert')
        assert.deepEqual(feed.mirror.alerts, [{ nodeId: aliceNode, rule: 'cpu' }])
        await pool.query(`DELETE FROM monitor_node WHERE name='alice-laptop'`)
        await feed.until((mirror) => mirror.nodes.size === 1, 'removal')
        await pool.query(`UPDATE monitor_alert_state SET state='ok' WHERE user_id='alice'`)
        await feed.until((mirror) => mirror.alerts.length === 0, 'resolved alert')
        const sequences = feed.events.map((event) => event.seq)
        assert.deepEqual(sequences, [...sequences.keys()])
        assert.equal(feed.resync, null)
        feed.close()
    })

    await pass('a reconnect starts again with a fresh snapshot of the current state', async () => {
        const feed = await openFeed('alice')
        await feed.until((mirror) => mirror, 'snapshot')
        assert.equal(feed.events[0].type, 'snapshot')
        assert.equal(feed.events[0].seq, 0)
        assert.deepEqual(nodeNames(feed), ['alice-server'])
        assert.equal(feed.mirror.nodes.get(aliceNode).utilization.cpu, 88)
        feed.close()
    })

    await pass('selection leaves out unselected metric groups and workloads', async () => {
        const feed = await openFeed('alice', '?metrics=memory')
        await feed.until((mirror) => mirror, 'snapshot')
        const [node] = [...feed.mirror.nodes.values()]
        assert.deepEqual(node.utilization, { cpu: null, gpu: null, memory: null })
        assert.equal(node.workloads, undefined)
        feed.close()
        const refused = await openFeed('alice', '?metrics=nope')
        assert.equal(refused.status, 400)
        refused.close()
    })

    await pass('streams per account are limited and a closed stream frees its slot', async () => {
        const open = []
        for (let index = 0; index < SUMMARY_FEED_ACCOUNT_LIMIT; index += 1) open.push(await openFeed('bob'))
        for (const feed of open) await feed.until((mirror) => mirror, 'snapshot')
        const refused = await openFeed('bob')
        assert.equal(refused.status, 429)
        const sibling = await openFeed('alice')
        assert.equal(sibling.status, 200)
        sibling.close()
        open[0].close()
        await listeners(SUMMARY_FEED_ACCOUNT_LIMIT - 1)
        const accepted = await openFeed('bob')
        assert.equal(accepted.status, 200)
        accepted.close()
        for (const feed of open) feed.close()
        await listeners(0)
    })

    await pass('the stream ends with expired when the session ends and tells the client why', async () => {
        sessionEnds.set('bob', new Date(Date.now() + 300))
        const feed = await openFeed('bob')
        await feed.until((_mirror, events) => events.some((event) => event.type === 'end'), 'end frame')
        assert.equal(feed.events.at(-1).reason, 'expired')
        sessionEnds.delete('bob')
        feed.close()
    })

    await pass('nothing is read while nobody listens', async () => {
        await listeners(0)
        const before = source.reads.count
        await sleep(SUMMARY_FEED_POLL_MS + 500)
        assert.equal(source.reads.count, before)
    })
} finally {
    hub.onModuleDestroy()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await pool.end().catch(() => undefined)
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`)
    await admin.end()
}
