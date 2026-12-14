import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { ntfyDestinationSchema, webhookDestinationSchema } from '@fullstack-starter/shared'
import {
    ChannelConfigurationError,
    ChannelDeliveryError,
    SINGLE_ATTEMPT_POLICY,
    sendThroughChannel,
    testMessage,
} from '../dist/monitor/alerts/providers/contract.js'
import { postPublicHttps } from '../dist/monitor/alerts/providers/public-transport.js'
import { signWebhook, webhookPayload } from '../dist/monitor/alerts/providers/custom-providers.js'
import { channelProvider, reservedPushChannel } from '../dist/monitor/alerts/providers/registry.js'
import { assertPublicHttpsUrl, guardedLookup, isPublicAddress } from '../dist/monitor/alerts/providers/target-guard.js'

const RETRYING_POLICY = { maxAttempts: 2, backoffMs: [1500] }
const AT = Date.parse('2026-03-10T12:00:00Z')
const message = {
    title: 'CPU usage alert',
    body: 'Build server · CPU 95% (limit 90%).',
    kind: 'alert.firing',
    id: 'a1b2c3d4-0000-4000-8000-000000000001',
    at: AT,
    rule: 'cpu',
    node: { id: '0b1c0d1e-0405-4607-8809-0a0b0c0d0e01', name: 'Build server' },
}

function createContext(overrides = {}) {
    const posts = []
    const fetches = []
    const context = {
        posts,
        fetches,
        timeoutMs: 1000,
        fetch: async (url, init) => {
            fetches.push({ url, init })
            return new Response('ok', { status: 200 })
        },
        postPublic: async (request) => {
            posts.push(request)
            return { status: 200, body: '' }
        },
        mail: { send: async () => undefined },
        accountEmail: async () => 'owner@example.com',
        ...overrides,
    }
    return context
}

function noSleep() {
    const delays = []
    return { delays, sleep: async (ms) => void delays.push(ms) }
}

test('ntfy publishes JSON to the server root with a token and per kind priority', async () => {
    const context = createContext()
    const config = {
        server: 'https://ntfy.example.com/base/',
        topic: 'nodestats_alerts',
        token: 'tk_abcdefghij0123456789',
    }
    await sendThroughChannel(channelProvider('ntfy'), config, message, context, SINGLE_ATTEMPT_POLICY)
    assert.equal(context.posts.length, 1)
    const [post] = context.posts
    assert.equal(post.url, 'https://ntfy.example.com/base/')
    assert.equal(post.headers.Authorization, 'Bearer tk_abcdefghij0123456789')
    assert.deepEqual(JSON.parse(post.body), {
        topic: 'nodestats_alerts',
        title: message.title,
        message: message.body,
        priority: 4,
        tags: ['rotating_light'],
    })
})

test('ntfy defaults to the public server and describes it without the topic or token', () => {
    const provider = channelProvider('ntfy')
    const config = provider.validateConfiguration({ topic: 'nodestats_alerts', token: 'tk_abcdefghij0123456789' })
    assert.equal(config.server, 'https://ntfy.sh')
    assert.deepEqual(provider.describe(config), { label: 'ntfy.sh' })
    assert.equal(JSON.stringify(provider.describe(config)).includes('tk_'), false)
    assert.equal(ntfyDestinationSchema.safeParse({ topic: 'bad topic' }).success, false)
})

test('webhook posts the versioned payload with a verifiable signature and unique delivery id', async () => {
    const context = createContext()
    const config = {
        url: 'https://hooks.example.com/alerts',
        secret: 'shared-secret-0123456789',
        headers: [{ name: 'X-Team', value: 'ops' }],
    }
    await sendThroughChannel(channelProvider('webhook'), config, message, context, SINGLE_ATTEMPT_POLICY)
    const [post] = context.posts
    assert.equal(post.url, 'https://hooks.example.com/alerts')
    assert.equal(post.headers['X-Team'], 'ops')
    assert.equal(post.headers['X-NodeStats-Event'], 'alert.firing')
    assert.equal(post.headers['X-NodeStats-Delivery'], message.id)
    const timestamp = Math.floor(AT / 1000)
    const expected = createHmac('sha256', 'shared-secret-0123456789').update(`${timestamp}.${post.body}`).digest('hex')
    assert.equal(post.headers['X-NodeStats-Signature'], `t=${timestamp},v1=${expected}`)
    assert.deepEqual(JSON.parse(post.body), {
        version: 1,
        id: message.id,
        type: 'alert.firing',
        at: '2026-03-10T12:00:00.000Z',
        rule: 'cpu',
        node: { id: '0b1c0d1e-0405-4607-8809-0a0b0c0d0e01', name: 'Build server' },
        title: message.title,
        body: message.body,
    })
    assert.deepEqual(webhookPayload(message), JSON.parse(post.body))
    assert.equal(signWebhook('shared-secret-0123456789', post.body, timestamp), post.headers['X-NodeStats-Signature'])
})

test('webhook without a secret sends no signature header', async () => {
    const context = createContext()
    await sendThroughChannel(
        channelProvider('webhook'),
        { url: 'https://hooks.example.com/a' },
        message,
        context,
        SINGLE_ATTEMPT_POLICY,
    )
    assert.equal('X-NodeStats-Signature' in context.posts[0].headers, false)
})

test('webhook destinations reject private targets, credentials and reserved or duplicate headers', () => {
    const provider = channelProvider('webhook')
    const refused = [
        { url: 'http://hooks.example.com/a' },
        { url: 'https://localhost/a' },
        { url: 'https://127.0.0.1/a' },
        { url: 'https://10.0.0.5/a' },
        { url: 'https://169.254.169.254/latest/meta-data' },
        { url: 'https://[::1]/a' },
        { url: 'https://[::ffff:127.0.0.1]/a' },
        { url: 'https://2130706433/a' },
        { url: 'https://printer.local/a' },
        { url: 'https://intranet/a' },
        { url: 'https://user:pass@hooks.example.com/a' },
        { url: 'https://hooks.example.com:8443/a#frag' },
        { url: 'https://hooks.example.com:22/a' },
        { url: 'https://hooks.example.com/a', headers: [{ name: 'Host', value: 'internal' }] },
        { url: 'https://hooks.example.com/a', headers: [{ name: 'X-NodeStats-Event', value: 'forged' }] },
        {
            url: 'https://hooks.example.com/a',
            headers: [
                { name: 'X-A', value: 'a' },
                { name: 'x-a', value: 'b' },
            ],
        },
        { url: 'https://hooks.example.com/a', headers: [{ name: 'X-A', value: 'line\nbreak' }] },
        { url: 'https://hooks.example.com/a', extra: true },
    ]
    for (const destination of refused)
        assert.throws(
            () => provider.validateConfiguration(destination),
            ChannelConfigurationError,
            JSON.stringify(destination),
        )
    assert.equal(webhookDestinationSchema.safeParse({ url: 'https://hooks.example.com/a' }).success, true)
    const accepted = provider.validateConfiguration({ url: 'https://hooks.example.com:8443/a?x=1' })
    assert.equal(accepted.url, 'https://hooks.example.com:8443/a?x=1')
})

test('the SSRF guard classifies address literals', () => {
    for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111'])
        assert.equal(isPublicAddress(address), true, address)
    for (const address of [
        '0.0.0.0',
        '10.1.2.3',
        '100.64.0.1',
        '127.0.0.1',
        '169.254.169.254',
        '172.16.0.1',
        '172.31.255.255',
        '192.168.1.1',
        '224.0.0.1',
        '255.255.255.255',
        '::',
        '::1',
        '::ffff:7f00:1',
        'fc00::1',
        'fd12:3456::1',
        'fe80::1',
        'ff02::1',
        'not-an-ip',
    ])
        assert.equal(isPublicAddress(address), false, address)
    assert.equal(assertPublicHttpsUrl('https://hooks.example.com/a').hostname, 'hooks.example.com')
})

test('the guarded lookup refuses names that resolve to non public addresses', async () => {
    const error = await new Promise((resolve) =>
        guardedLookup('localhost', { family: 0 }, (failure) => resolve(failure)),
    )
    assert.equal(error?.code, 'EBLOCKED')
    const refused = await postPublicHttps({
        url: 'https://127.0.0.1/a',
        headers: {},
        body: '{}',
        timeoutMs: 500,
    }).catch((failure) => failure)
    assert.ok(refused instanceof ChannelConfigurationError)
})

test('a transient failure is retried within the policy and a permanent one is not', async () => {
    const statuses = [503, 200]
    const context = createContext({
        postPublic: async () => ({ status: statuses.shift() ?? 200, body: '' }),
    })
    const { delays, sleep } = noSleep()
    const config = { url: 'https://hooks.example.com/a' }
    await sendThroughChannel(channelProvider('webhook'), config, message, context, RETRYING_POLICY, sleep)
    assert.deepEqual(delays, [1500])

    const permanent = createContext({ postPublic: async () => ({ status: 404, body: '' }) })
    const quiet = noSleep()
    await assert.rejects(
        sendThroughChannel(
            channelProvider('webhook'),
            config,
            message,
            permanent,
            RETRYING_POLICY,
            quiet.sleep,
        ),
        (error) => error instanceof ChannelDeliveryError && error.retryable === false,
    )
    assert.deepEqual(quiet.delays, [])

    const failing = createContext({ postPublic: async () => ({ status: 500, body: '' }) })
    await assert.rejects(
        sendThroughChannel(channelProvider('webhook'), config, message, failing, SINGLE_ATTEMPT_POLICY, quiet.sleep),
        (error) => error instanceof ChannelDeliveryError && error.retryable === true,
    )
})

test('errors never echo the destination or the response body', async () => {
    const context = createContext({
        postPublic: async () => ({ status: 400, body: 'secret-token-in-body https://hooks.example.com/a' }),
    })
    const config = { url: 'https://hooks.example.com/a', secret: 'shared-secret-0123456789' }
    await assert.rejects(
        sendThroughChannel(channelProvider('webhook'), config, message, context, SINGLE_ATTEMPT_POLICY),
        (error) => !/secret|hooks\.example/.test(error.message),
    )
})

test('a test message travels the same validated path as an alert and is stored configuration checked again', async () => {
    const context = createContext()
    const config = { url: 'https://hooks.example.com/a' }
    await sendThroughChannel(
        channelProvider('webhook'),
        config,
        testMessage('test-1', AT),
        context,
        SINGLE_ATTEMPT_POLICY,
    )
    assert.equal(JSON.parse(context.posts[0].body).type, 'test')
    await assert.rejects(
        sendThroughChannel(
            channelProvider('webhook'),
            { url: 'https://127.0.0.1/a' },
            testMessage('test-2', AT),
            context,
            SINGLE_ATTEMPT_POLICY,
        ),
        ChannelConfigurationError,
    )
    assert.equal(context.posts.length, 1)
})

test('discord, telegram, slack and email keep their wire behavior', async () => {
    const discord = createContext()
    const discordUrl = 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz'
    await sendThroughChannel(channelProvider('discord'), { url: discordUrl }, message, discord, SINGLE_ATTEMPT_POLICY)
    assert.equal(discord.fetches[0].url, discordUrl + '?wait=true')
    const discordBody = JSON.parse(discord.fetches[0].init.body)
    assert.equal(discordBody.content, message.title + '\n' + message.body)
    assert.deepEqual(discordBody.allowed_mentions, { parse: [] })
    assert.equal(discord.fetches[0].init.redirect, 'error')

    const telegram = createContext({
        fetch: async (url, init) => {
            telegram.fetches.push({ url, init })
            return Response.json({ ok: true })
        },
    })
    const telegramConfig = { token: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ', chatId: '-100123' }
    await sendThroughChannel(channelProvider('telegram'), telegramConfig, message, telegram, SINGLE_ATTEMPT_POLICY)
    assert.equal(telegram.fetches[0].url, 'https://api.telegram.org/bot123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ/sendMessage')
    assert.equal(JSON.parse(telegram.fetches[0].init.body).chat_id, '-100123')

    const slack = createContext()
    const slackUrl = 'https://hooks.slack.com/services/T000/B000/XXXXXXXX'
    await sendThroughChannel(
        channelProvider('slack'),
        { url: slackUrl },
        { ...message, body: 'a <b> & c' },
        slack,
        SINGLE_ATTEMPT_POLICY,
    )
    assert.equal(JSON.parse(slack.fetches[0].init.body).text, 'CPU usage alert\na &lt;b&gt; &amp; c')

    const sent = []
    const mail = createContext({ mail: { send: async (mail) => void sent.push(mail) } })
    await sendThroughChannel(channelProvider('email'), {}, message, mail, SINGLE_ATTEMPT_POLICY)
    assert.deepEqual(sent, [{ to: 'owner@example.com', subject: message.title, text: message.body }])
})

test('the reserved push channel refuses configuration and delivery', async () => {
    assert.equal(reservedPushChannel.id, 'push')
    assert.throws(() => reservedPushChannel.validateConfiguration({}), ChannelConfigurationError)
    await assert.rejects(reservedPushChannel.send({}, message, createContext()), ChannelConfigurationError)
})

test('a provider contract implementation can be exercised with a fake channel', async () => {
    const delivered = []
    const fake = {
        id: 'webhook',
        validateConfiguration: (input) => input,
        describe: () => ({ label: 'fake' }),
        deliveryTarget: () => 'fake',
        send: async (config, notification) => void delivered.push([config, notification.id]),
    }
    await sendThroughChannel(fake, { n: 1 }, message, createContext(), SINGLE_ATTEMPT_POLICY)
    assert.deepEqual(delivered, [[{ n: 1 }, message.id]])
})
