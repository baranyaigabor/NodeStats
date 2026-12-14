/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process tests. */
const assert = require('node:assert/strict')
const test = require('node:test')
const { createHmac } = require('node:crypto')
const {
    createGuardedLookup,
    isPublicAddress,
    assertPublicHttpsUrl,
    createPublicPost,
} = require('../src/public-https.cjs')
const { describeDestination, validateDestination, sendNotification } = require('../src/notification-providers.cjs')

const discord = { url: 'https://discord.com/api/webhooks/123456789012345678/example_token-123' }
const telegram = { token: '123456789:example_token-1234567890', chatId: '-1001234567890' }
const slack = { url: 'https://hooks.slack.com/services/T123/B456/example-secret' }
const email = {
    host: 'smtp.example.com',
    port: 587,
    security: 'starttls',
    username: 'mail-user',
    password: 'mail-password',
    from: 'sender@example.com',
    to: 'recipient@example.com',
}
const notification = { title: 'Host offline', body: 'Worker 01 stopped reporting.' }

test('validates provider destinations without including rejected data in errors', () => {
    assert.deepEqual(validateDestination('discord', { url: ` ${discord.url} ` }), discord)
    assert.deepEqual(validateDestination('telegram', telegram), telegram)
    assert.deepEqual(validateDestination('slack', { url: ` ${slack.url} ` }), slack)
    const govSlack = { url: slack.url.replace('slack.com', 'slack-gov.com') }
    assert.deepEqual(validateDestination('slack', govSlack), govSlack)
    assert.deepEqual(validateDestination('email', { ...email, host: 'SMTP.EXAMPLE.COM', port: '587' }), email)
    assert.deepEqual(validateDestination('email', { ...email, security: 'tls', port: 465 }).port, 465)

    for (const url of [
        discord.url.replace('https:', 'http:'),
        discord.url.replace('discord.com', 'discord.com.example.com'),
        discord.url.replace('discord.com', 'user:secret@discord.com'),
        discord.url.replace('discord.com', 'discord.com:4443'),
        discord.url.replace('/api/webhooks/', '/api/channels/'),
        `${discord.url}#secret`,
        `${discord.url}?url=secret`,
    ]) {
        assert.throws(() => validateDestination('discord', { url }), /^Error: Enter a valid Discord webhook URL\.$/)
    }
    for (const url of [
        slack.url.replace('https:', 'http:'),
        slack.url.replace('hooks.slack.com', 'hooks.slack.com.example.com'),
        slack.url.replace('hooks.slack.com', 'user:secret@hooks.slack.com'),
        slack.url.replace('hooks.slack.com', 'hooks.slack.com:4443'),
        slack.url.replace('/services/', '/workflows/'),
        slack.url.replace('/B456/', '/../'),
        `${slack.url}#secret`,
        `${slack.url}?url=secret`,
    ]) {
        assert.throws(() => validateDestination('slack', { url }), /^Error: Enter a valid Slack webhook URL\.$/)
    }
    assert.throws(() => validateDestination('telegram', { ...telegram, token: '../../../secret' }), /bot token/)
    assert.throws(() => validateDestination('telegram', { ...telegram, chatId: '123\n456' }), /chat ID/)
    assert.throws(() => validateDestination('email', { ...email, host: 'smtp://private' }), /SMTP host/)
    assert.throws(() => validateDestination('email', { ...email, port: 70000 }), /SMTP port/)
    assert.throws(() => validateDestination('email', { ...email, security: 'none' }), /SMTP security/)
    assert.throws(() => validateDestination('email', { ...email, to: 'one@example.com,two@example.com' }), /address/)
})

test('Discord waits for the webhook and disables mentions and redirects', async () => {
    const fetch = async (url, options) => {
        assert.equal(String(url), `${discord.url}?wait=true`)
        assert.equal(options.method, 'POST')
        assert.equal(options.redirect, 'error')
        assert.ok(options.signal instanceof AbortSignal)
        assert.deepEqual(JSON.parse(options.body), {
            content: 'Host offline\nWorker 01 stopped reporting.',
            allowed_mentions: { parse: [] },
        })
        return new Response(null, { status: 204 })
    }
    await sendNotification('discord', discord, notification, { fetch })
})

test('Telegram uses sendMessage with plain text and link previews disabled', async () => {
    const fetch = async (url, options) => {
        assert.equal(String(url), `https://api.telegram.org/bot${telegram.token}/sendMessage`)
        assert.equal(options.redirect, 'error')
        assert.deepEqual(JSON.parse(options.body), {
            chat_id: telegram.chatId,
            text: 'Host offline\nWorker 01 stopped reporting.',
            link_preview_options: { is_disabled: true },
        })
        return Response.json({ ok: true })
    }
    await sendNotification('telegram', telegram, notification, { fetch })
})

test('Slack requires a successful webhook response and suppresses mentions, previews and redirects', async () => {
    const fetch = async (url, options) => {
        assert.equal(url, slack.url)
        assert.equal(options.method, 'POST')
        assert.equal(options.redirect, 'error')
        assert.ok(options.signal instanceof AbortSignal)
        assert.deepEqual(JSON.parse(options.body), {
            text: 'Host offline\n&lt;!channel&gt; Work &amp; alerts',
            unfurl_links: false,
            unfurl_media: false,
        })
        return new Response('ok')
    }
    await sendNotification('slack', slack, { ...notification, body: '<!channel> Work & alerts' }, { fetch })
})

test('SMTP requires TLS and sends a plain-text alert to one recipient', async () => {
    for (const security of ['starttls', 'tls']) {
        const createTransport = (options) => {
            assert.equal(options.secure, security === 'tls')
            assert.equal(options.requireTLS, security === 'starttls')
            assert.equal(options.tls.rejectUnauthorized, true)
            assert.equal(options.forceAuth, true)
            assert.deepEqual(options.auth, { user: email.username, pass: email.password })
            assert.ok(options.connectionTimeout > 0 && options.connectionTimeout <= 10_000)
            assert.ok(options.greetingTimeout > 0 && options.greetingTimeout <= 10_000)
            assert.ok(options.socketTimeout > 0 && options.socketTimeout <= 15_000)
            return {
                sendMail(message) {
                    assert.deepEqual(message, {
                        from: email.from,
                        to: email.to,
                        subject: notification.title,
                        text: notification.body,
                    })
                    return { accepted: [email.to] }
                },
            }
        }
        await sendNotification('email', { ...email, security }, notification, { createTransport })
    }
})

test('provider failures keep credentials and response details out of thrown errors', async () => {
    const fetch = async () => {
        throw new Error(discord.url)
    }
    const createTransport = () => ({
        async sendMail() {
            throw new Error(email.password)
        },
    })
    await assert.rejects(
        sendNotification('discord', discord, notification, { fetch }),
        /^Error: Discord delivery failed\.$/,
    )
    await assert.rejects(
        sendNotification('email', email, notification, { createTransport }),
        /^Error: Email delivery failed\.$/,
    )
    await assert.rejects(
        sendNotification('telegram', telegram, notification, { fetch: async () => Response.json({ ok: false }) }),
        /^Error: Telegram delivery failed\.$/,
    )
    for (const status of [200, 400]) {
        await assert.rejects(
            sendNotification('slack', slack, notification, { fetch: async () => new Response(slack.url, { status }) }),
            /^Error: Slack delivery failed\.$/,
        )
    }
})

const ntfy = { server: 'https://ntfy.example.com', topic: 'nodestats-alerts', token: 'tk_abcdefghij0123456789' }
const webhook = {
    url: 'https://hooks.example.com/alerts',
    secret: 'shared-secret-0123456789',
    headers: [{ name: 'X-Team', value: 'ops' }],
}
const meta = {
    kind: 'alert.firing',
    id: '11111111-2222-4333-8444-555555555555',
    at: 1_700_000_000_000,
    rule: 'cpu',
    node: null,
}

test('ntfy and webhook destinations are normalized, described without secrets and strictly validated', () => {
    assert.deepEqual(validateDestination('ntfy', { topic: ' topic_1 ' }), {
        server: 'https://ntfy.sh',
        topic: 'topic_1',
    })
    assert.deepEqual(
        validateDestination('ntfy', { ...ntfy, server: 'https://ntfy.example.com/base//' }).server,
        'https://ntfy.example.com/base',
    )
    assert.deepEqual(describeDestination('ntfy', validateDestination('ntfy', ntfy)), { label: 'ntfy.example.com' })
    assert.deepEqual(describeDestination('webhook', validateDestination('webhook', webhook)), {
        label: 'hooks.example.com',
    })
    assert.equal(describeDestination('discord', discord), undefined)
    assert.deepEqual(validateDestination('webhook', { url: webhook.url }), { url: webhook.url })

    for (const [channel, destination, message] of [
        ['ntfy', { ...ntfy, topic: 'bad topic' }, /ntfy topic/],
        ['ntfy', { ...ntfy, token: 'nope' }, /access token/],
        ['ntfy', { ...ntfy, server: 'https://ntfy.example.com/?a=b' }, /query string/],
        ['ntfy', { ...ntfy, server: 'http://ntfy.example.com' }, /HTTPS/],
        ['webhook', { url: 'https://user:pass@hooks.example.com/' }, /credentials/],
        ['webhook', { url: 'https://hooks.example.com/#x' }, /fragment/],
        ['webhook', { url: 'https://localhost/' }, /not reachable/],
        ['webhook', { url: 'https://printer.local/' }, /not reachable/],
        ['webhook', { url: 'https://10.0.0.5/' }, /not reachable/],
        ['webhook', { url: 'https://[::1]/' }, /not reachable/],
        ['webhook', { url: 'https://[::ffff:127.0.0.1]/' }, /not reachable/],
        ['webhook', { url: 'https://hooks.example.com:8443x/' }, /valid HTTPS URL/],
        ['webhook', { url: 'https://hooks.example.com:80/' }, /port/],
        ['webhook', { url: webhook.url, secret: 'short' }, /secret/],
        ['webhook', { url: webhook.url, headers: [{ name: 'Host', value: 'x' }] }, /reserved/],
        ['webhook', { url: webhook.url, headers: [{ name: 'X-NodeStats-Event', value: 'x' }] }, /reserved/],
        [
            'webhook',
            {
                url: webhook.url,
                headers: [
                    { name: 'A', value: '1' },
                    { name: 'a', value: '2' },
                ],
            },
            /unique/,
        ],
        ['webhook', { url: webhook.url, headers: [{ name: 'A', value: 'line\nbreak' }] }, /header/],
        [
            'webhook',
            { url: webhook.url, headers: Array.from({ length: 6 }, (_, i) => ({ name: 'H' + i, value: 'v' })) },
            /header/,
        ],
    ]) {
        assert.throws(() => validateDestination(channel, destination), message)
    }
})

test('the address guard accepts public addresses only and a name must resolve to public addresses only', async () => {
    for (const address of ['8.8.8.8', '2606:4700:4700::1111', '1.1.1.1']) assert.equal(isPublicAddress(address), true)
    for (const address of [
        '127.0.0.1',
        '10.1.2.3',
        '172.16.0.1',
        '192.168.1.1',
        '169.254.169.254',
        '100.64.0.1',
        '::1',
        'fe80::1',
        'fd00::1',
        '::ffff:10.0.0.1',
        'bad',
    ])
        assert.equal(isPublicAddress(address), false)
    assert.equal(assertPublicHttpsUrl('https://8.8.8.8/hook').hostname, '8.8.8.8')

    const resolver = (answers) => (_host, _options, callback) => callback(null, answers)
    const lookupWith = (answers, options = {}) =>
        new Promise((resolve) =>
            createGuardedLookup(resolver(answers))('example.com', options, (...args) => resolve(args)),
        )
    const mixed = await lookupWith([
        { address: '8.8.8.8', family: 4 },
        { address: '10.0.0.1', family: 4 },
    ])
    assert.equal(mixed[0].code, 'EBLOCKED')
    assert.equal((await lookupWith([])).at(0).code, 'EBLOCKED')
    assert.deepEqual(await lookupWith([{ address: '8.8.8.8', family: 4 }]), [null, '8.8.8.8', 4])
    assert.deepEqual(await lookupWith([{ address: '8.8.8.8', family: 4 }], { all: true }), [
        null,
        [{ address: '8.8.8.8', family: 4 }],
    ])
})

test('ntfy posts a JSON message with the token as bearer and priorities by kind', async () => {
    const requests = []
    const post = async (request) => (requests.push(request), { status: 200 })
    await sendNotification('ntfy', ntfy, notification, { post, meta })
    await sendNotification('ntfy', { topic: 'plain' }, notification, {
        post,
        meta: { ...meta, kind: 'alert.resolved' },
    })
    const [first, second] = requests
    assert.equal(first.url, 'https://ntfy.example.com/')
    assert.equal(first.headers.Authorization, 'Bearer ' + ntfy.token)
    assert.deepEqual(JSON.parse(first.body), {
        topic: 'nodestats-alerts',
        title: notification.title,
        message: notification.body,
        priority: 4,
        tags: ['rotating_light'],
    })
    assert.equal(second.url, 'https://ntfy.sh/')
    assert.equal('Authorization' in second.headers, false)
    assert.deepEqual([JSON.parse(second.body).priority, JSON.parse(second.body).tags], [3, ['white_check_mark']])
})

test('webhook posts the public payload with a verifiable HMAC signature and custom headers', async () => {
    const requests = []
    await sendNotification('webhook', webhook, notification, {
        post: async (request) => (requests.push(request), { status: 204 }),
        meta: { ...meta, node: { id: '0b1c0d1e-0405-4607-8809-0a0b0c0d0e01', name: 'Worker 01' } },
    })
    const [request] = requests
    assert.equal(request.url, webhook.url)
    assert.deepEqual(JSON.parse(request.body), {
        version: 1,
        id: meta.id,
        type: 'alert.firing',
        at: '2023-11-14T22:13:20.000Z',
        rule: 'cpu',
        node: { id: '0b1c0d1e-0405-4607-8809-0a0b0c0d0e01', name: 'Worker 01' },
        title: notification.title,
        body: notification.body,
    })
    assert.equal(request.headers['X-Team'], 'ops')
    assert.equal(request.headers['X-NodeStats-Event'], 'alert.firing')
    assert.equal(request.headers['X-NodeStats-Delivery'], meta.id)
    const digest = createHmac('sha256', webhook.secret)
        .update('1700000000.' + request.body)
        .digest('hex')
    assert.equal(request.headers['X-NodeStats-Signature'], `t=1700000000,v1=${digest}`)

    await sendNotification('webhook', { url: webhook.url }, notification, {
        post: async (next) => (requests.push(next), { status: 200 }),
    })
    assert.equal('X-NodeStats-Signature' in requests[1].headers, false)
    assert.equal(JSON.parse(requests[1].body).type, 'alert.firing')
})

test('ntfy and webhook failures never expose destinations, secrets or response details', async () => {
    for (const [channel, destination, label] of [
        ['ntfy', ntfy, /^Error: ntfy delivery failed\.$/],
        ['webhook', webhook, /^Error: Webhook delivery failed\.$/],
    ]) {
        for (const post of [
            async () => ({ status: 500 }),
            async () => ({ status: 302 }),
            async () => {
                throw new Error(webhook.secret + ntfy.token)
            },
        ]) {
            await assert.rejects(sendNotification(channel, destination, notification, { post }), label)
        }
    }
})

test('the public transport refuses unsafe targets, bounds the exchange and never follows redirects', async () => {
    const calls = []
    const outgoing = {
        on(event, listener) {
            if (event === 'error') this.error = listener
            return this
        },
        destroy() {},
        end(body) {
            calls.at(-1).body = body
            calls.at(-1).respond()
        },
    }
    const send = (options, onResponse) => {
        calls.push({
            options,
            respond: () => {
                const handlers = {}
                onResponse({ statusCode: 307, on: (event, handler) => (handlers[event] = handler), destroy() {} })
                handlers.end()
            },
        })
        return outgoing
    }
    const post = createPublicPost({ send, guardedLookup: () => undefined })
    assert.throws(() => post({ url: 'http://example.com/', headers: {}, body: '{}', timeoutMs: 1000 }), /HTTPS/)
    assert.throws(() => post({ url: 'https://127.0.0.1/', headers: {}, body: '{}', timeoutMs: 1000 }), /not reachable/)
    assert.deepEqual(
        await post({ url: 'https://example.com/a?b=1', headers: { A: '1' }, body: '{"x":1}', timeoutMs: 1234 }),
        { status: 307 },
    )
    const [{ options }] = calls
    assert.deepEqual(
        [
            options.method,
            options.hostname,
            options.path,
            options.timeout,
            options.agent,
            options.headers['Content-Length'],
        ],
        ['POST', 'example.com', '/a?b=1', 1234, false, 7],
    )
    assert.equal(typeof options.lookup, 'function')
    assert.equal('redirect' in options, false)
})
