/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process tests. */
const assert = require('node:assert/strict')
const test = require('node:test')
const { validateDestination, sendNotification } = require('../src/notification-providers.cjs')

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
