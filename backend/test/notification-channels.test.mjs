import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NotificationChannelsController } from '../dist/monitor/notification-channels.controller.js'
import { NotificationChannelsService } from '../dist/monitor/notification-channels.service.js'

const owned = '01a10203-0405-4607-8809-0a0b0c0d0e01'
const added = '01a10203-0405-4607-8809-0a0b0c0d0e02'
const foreign = '01a10203-0405-4607-8809-0a0b0c0d0e03'
const discord = { url: 'https://discord.com/api/webhooks/123456789012345678/example-secret' }
const session = { user: { id: 'alice' } }

function setup(context, { onClaim, allow = () => true, respond = () => Response.json({ ok: true }) } = {}) {
    const rows = new Map()
    const cacheStore = new Map()
    const requests = []
    const mail = []
    const quotas = []
    const nodeFixture = (id, name) => ({
        id,
        name,
        last_seen: new Date(Date.now() - 180_000),
        sample_at: new Date(),
        refresh_interval_ms: null,
    })
    const nodes = {
        alice: [nodeFixture(owned, 'Old node'), nodeFixture(added, 'New node')],
        bob: [nodeFixture(foreign, 'Another account')],
    }
    const addresses = { alice: 'alice@example.com' }
    const serverEvaluation = { alice: false }
    const publicPosts = []
    context.mock.method(globalThis, 'fetch', async (url, options) => {
        requests.push({ url, options })
        return respond()
    })
    async function query(sql, [user, channel, enabled, destination, excluded_node_ids, include_likely_cause] = []) {
        const key = JSON.stringify([user, channel])
        if (sql.startsWith('SELECT channel')) {
            return {
                rows: [...rows.values()].filter((row) => row.user === user && (!channel || channel === row.channel)),
            }
        }
        if (sql.startsWith('INSERT INTO monitor_notification_channel')) {
            const row = { user, channel, enabled, destination, excluded_node_ids, include_likely_cause }
            rows.set(key, row)
            return { rows: [row] }
        }
        if (sql.startsWith('DELETE FROM monitor_notification_channel')) {
            rows.delete(key)
            return {}
        }
        if (sql.includes('FROM monitor_node WHERE user_id=')) {
            return { rows: (nodes[user] ?? []).filter(({ id }) => channel.includes(id)) }
        }
        if (sql.startsWith('SELECT email')) {
            return { rows: addresses[user] ? [{ email: addresses[user] }] : [] }
        }
        if (sql.includes('FROM monitor_alert_settings')) {
            return { rows: serverEvaluation.alice ? [{ server_evaluation: true }] : [] }
        }
        if (/^(BEGIN|COMMIT|ROLLBACK|SELECT pg_advisory_xact_lock)/.test(sql)) return {}
        assert.fail('Unexpected SQL: ' + sql)
    }
    const service = new NotificationChannelsService(
        { pool: { query, connect: async () => ({ query, release() {} }) } },
        {
            get: async (key) => cacheStore.get(key),
            set: async (key, value) => cacheStore.set(key, value),
            del: async (key) => cacheStore.delete(key),
            client: {
                async set(key, value, _ex, _seconds, nx) {
                    await onClaim?.()
                    assert.equal(nx, 'NX')
                    if (cacheStore.has(key)) return null
                    cacheStore.set(key, value)
                    return 'OK'
                },
            },
        },
        {
            consume: async (key) => {
                quotas.push(key)
                return { allowed: allow(key) }
            },
        },
        { send: async (message) => mail.push(message) },
    )
    service.transport.postPublic = async (request) => {
        publicPosts.push(request)
        return { status: 200, body: '' }
    }
    const controller = new NotificationChannelsController(service)
    process.env.BETTER_AUTH_SECRET = 'notification-test-encryption-secret-test-only'
    process.env.MAIL_PROVIDER = 'smtp'
    return { controller, rows, requests, mail, quotas, nodes, addresses, serverEvaluation, publicPosts }
}

test('web delivery stores account credentials privately and enables new nodes by default', async (context) => {
    const { controller, rows, requests, quotas } = setup(context)
    const created = await controller.save(session, 'discord', { enabled: true, destination: discord })
    assert.deepEqual(created, { configured: true, enabled: true, excludedNodeIds: [], includeLikelyCause: false })
    assert.equal(JSON.stringify([...rows.values()]).includes('example-secret'), false)
    const stored = await controller.save(session, 'discord', {
        enabled: true,
        excludedNodeIds: [owned.toUpperCase(), owned, foreign],
    })
    assert.deepEqual(stored.excludedNodeIds, [owned])
    assert.deepEqual((await controller.list({ user: { id: 'bob' } })).discord, {
        configured: false,
        enabled: false,
        excludedNodeIds: [],
        includeLikelyCause: false,
    })

    const hostAlerts = {
        alerts: [owned, foreign, added].map((id) => ({
            id,
            rule: 'offline',
            status: 'firing',
            at: Date.now(),
            title: 'Untrusted browser title',
            body: 'Untrusted body',
        })),
    }
    await controller.publish(session, hostAlerts)
    await controller.publish(session, hostAlerts)
    assert.equal(requests.length, 1)
    assert.match(requests[0].url, /^https:\/\/discord\.com\//)
    const payload = JSON.parse(requests[0].options.body)
    assert.match(payload.content, /New node/)
    assert.doesNotMatch(payload.content, /Old node|Another account|Untrusted/)
    assert.deepEqual(payload.allowed_mentions, { parse: [] })
    assert.equal(quotas[0], 'notifications:publish:alice')
    assert.match(quotas[1], /^notifications:target:[0-9a-f]{64}$/)
    assert.equal(quotas[2], 'notifications:publish:alice')
})

test('web email uses verified account recipient and rejects custom SMTP settings', async (context) => {
    const { controller, mail, addresses } = setup(context)
    assert.throws(() => controller.save(session, 'email', { enabled: true, destination: { host: 'smtp.example.com' } }))
    await assert.rejects(
        controller.save({ user: { id: 'bob' } }, 'email', { enabled: true, destination: {} }),
        /Verify/,
    )
    await controller.save(session, 'email', { enabled: true, destination: {} })
    await controller.test(session, 'email')
    assert.deepEqual(
        mail.map(({ to }) => to),
        ['alice@example.com'],
    )
    delete addresses.alice
    await assert.rejects(controller.test(session, 'email'), /Delivery failed/)
    assert.equal(mail.length, 1)
})

test('web Telegram delivers only to the official API and rejects unknown Discord origins', async (context) => {
    const { controller, requests } = setup(context)
    const token = '123456789:example-private-bot-token'
    assert.throws(() =>
        controller.save(session, 'discord', {
            enabled: true,
            destination: { url: 'https://other.example.com/api/webhooks/123456789012345678/example-secret' },
        }),
    )
    await controller.save(session, 'telegram', { enabled: true, destination: { token, chatId: '-1001234567890' } })
    await controller.test(session, 'telegram')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, 'https://api.telegram.org/bot' + token + '/sendMessage')
    assert.equal(requests[0].options.redirect, 'error')
    const payload = JSON.parse(requests[0].options.body)
    assert.equal(payload.chat_id, '-1001234567890')
    assert.match(payload.text, /NodeStats test notification/)
})

test('web Slack validates its webhook, stores it privately and recognizes delivery', async (context) => {
    let accepted = true
    const { controller, rows, requests, nodes } = setup(context, {
        respond: () => new Response(accepted ? 'ok' : 'invalid_payload'),
    })
    const url = 'https://hooks.slack.com/services/TWORKSPACE/BCONNECTOR/slack-private-token'
    for (const invalid of [url.replace('slack.com', 'slack.com.example.org'), url + '?query=1']) {
        assert.throws(() => controller.save(session, 'slack', { enabled: true, destination: { url: invalid } }))
    }
    await controller.save(session, 'slack', { enabled: true, destination: { url } })
    assert.equal(JSON.stringify([...rows.values()]).includes('slack-private-token'), false)
    assert.equal((await controller.list(session)).slack.enabled, true)
    await controller.test(session, 'slack')
    assert.equal(requests[0].url, url)
    assert.equal(requests[0].options.redirect, 'error')
    assert.deepEqual(JSON.parse(requests[0].options.body), {
        text: 'NodeStats test notification\nThis channel can receive NodeStats alerts.',
        unfurl_links: false,
        unfurl_media: false,
    })

    nodes.alice[0].name = 'Node <!channel> & test'
    await controller.publish(session, { alerts: [{ id: owned, rule: 'offline', status: 'firing', at: Date.now() }] })
    assert.match(JSON.parse(requests[1].options.body).text, /Node &lt;!channel&gt; &amp; test/)
    accepted = false
    await assert.rejects(controller.test(session, 'slack'), /Delivery failed/)
})

test('web ignores offline hints contradicted by current contact and keeps corroborated recovery and restart hints', async (context) => {
    const { controller, nodes, requests } = setup(context)
    await controller.save(session, 'discord', { enabled: true, destination: discord })
    const at = Date.now()
    nodes.alice[0].last_seen = new Date(at)
    nodes.alice[0].sample_at = new Date(at)
    await assert.rejects(
        controller.publish(session, { alerts: [{ id: owned, rule: 'restart:forged', status: 'firing', at }] }),
        (error) => error.getStatus() === 400,
    )
    await controller.publish(session, {
        alerts: [
            { id: owned, rule: 'offline', status: 'firing', at },
            { id: owned, rule: 'memory', status: 'firing', at: at + 1000 },
        ],
    })
    assert.equal(requests.length, 0)

    await controller.publish(session, {
        alerts: [
            { id: owned, rule: 'offline', status: 'resolved', at },
            { id: owned, rule: 'restart:workload.docker.abc', status: 'firing', at },
            { id: owned, rule: 'cpu', status: 'resolved', at: at - 1000 },
        ],
    })
    const text = JSON.parse(requests[0].options.body).content
    assert.match(text, /^3 NodeStats alerts/)
    assert.match(text, /Node availability alert resolved/)
    assert.match(text, /Workload stop\/start rate alert/)
    assert.match(text, /CPU usage alert resolved/)
})

test('web shares a sanitized destination rate limit across accounts', async (context) => {
    let targetAttempts = 0
    const { controller, requests, quotas } = setup(context, {
        allow: (key) => !key.startsWith('notifications:target:') || ++targetAttempts === 1,
    })
    const bob = { user: { id: 'bob' } }
    await controller.save(session, 'discord', { enabled: true, destination: discord })
    await controller.save(bob, 'discord', { enabled: true, destination: discord })
    await controller.test(session, 'discord')
    await assert.rejects(controller.test(bob, 'discord'), (error) => error.getStatus() === 429)
    assert.equal(requests.length, 1)
    assert.equal(quotas[1], quotas[3])
    assert.doesNotMatch(quotas[1], /discord|example-secret/)
})

test('web pending alerts stay away from a changed channel destination', async (context) => {
    const started = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const { controller, requests } = setup(context, {
        onClaim: async () => {
            started.resolve()
            await finish.promise
        },
    })
    await controller.save(session, 'discord', { enabled: true, destination: discord })
    const batch = controller.publish(session, {
        alerts: [{ id: owned, rule: 'offline', status: 'firing', at: Date.now() }],
    })
    await started.promise
    try {
        await controller.save(session, 'discord', {
            enabled: true,
            destination: { url: 'https://discord.com/api/webhooks/123456789012345679/new-destination' },
        })
    } finally {
        finish.resolve()
    }
    await batch
    assert.equal(requests.length, 0)
})

test('web ntfy and webhook channels validate targets, hide secrets and deliver through the guarded transport', async (context) => {
    const { controller, rows, publicPosts } = setup(context)
    const webhook = {
        url: 'https://hooks.example.com/nodestats',
        secret: 'webhook-signing-secret-value',
        headers: [{ name: 'X-Team', value: 'ops' }],
    }
    for (const destination of [
        { url: 'https://127.0.0.1/hook' },
        { url: 'http://hooks.example.com/hook' },
        { url: webhook.url, token: 'x' },
    ])
        assert.throws(
            () => controller.save(session, 'webhook', { enabled: true, destination }),
            /URL|HTTPS|address|Unrecognized/i,
        )
    assert.throws(() => controller.save(session, 'ntfy', { enabled: true, destination: { topic: 'bad topic' } }))
    assert.throws(() =>
        controller.save(session, 'ntfy', {
            enabled: true,
            destination: { topic: 'alerts', server: 'https://10.0.0.1' },
        }),
    )

    const saved = await controller.save(session, 'webhook', { enabled: true, destination: webhook })
    assert.deepEqual(saved, {
        configured: true,
        enabled: true,
        excludedNodeIds: [],
        includeLikelyCause: false,
        destination: { label: 'hooks.example.com' },
    })
    const ntfy = await controller.save(session, 'ntfy', {
        enabled: true,
        destination: { topic: 'node_alerts', token: 'tk_abcdefghij0123456789' },
    })
    assert.equal(ntfy.destination.label, 'ntfy.sh')
    const stored = JSON.stringify([...rows.values()])
    for (const secret of ['webhook-signing-secret-value', 'tk_abcdefghij', 'node_alerts', 'hooks.example.com'])
        assert.equal(stored.includes(secret), false, secret)

    await controller.test(session, 'webhook')
    await controller.test(session, 'ntfy')
    assert.equal(publicPosts.length, 2)
    assert.equal(publicPosts[0].url, webhook.url)
    assert.match(publicPosts[0].headers['X-NodeStats-Signature'], /^t=\d+,v1=[0-9a-f]{64}$/)
    assert.equal(JSON.parse(publicPosts[0].body).type, 'test')
    assert.equal(publicPosts[1].url, 'https://ntfy.sh/')
    assert.equal(JSON.parse(publicPosts[1].body).topic, 'node_alerts')
    assert.equal(JSON.stringify(await controller.list(session)).includes('webhook-signing-secret-value'), false)
})

test('web publish drops server evaluated rules once server evaluation is enabled', async (context) => {
    const { controller, requests, serverEvaluation, nodes } = setup(context)
    await controller.save(session, 'discord', { enabled: true, destination: discord })
    serverEvaluation.alice = true
    const at = Date.now()
    await controller.publish(session, { alerts: [{ id: owned, rule: 'offline', status: 'firing', at }] })
    assert.equal(requests.length, 0)
    nodes.alice[0].sample_at = new Date(at + 1000)
    await controller.publish(session, {
        alerts: [{ id: owned, rule: 'restart:workload.docker.abc', status: 'firing', at }],
    })
    assert.equal(requests.length, 1)
    assert.match(JSON.parse(requests[0].options.body).content, /Workload stop\/start rate alert/)
})
