/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { createHmac, randomUUID } = require('node:crypto')
const { isIP } = require('node:net')
const { assertPublicHttpsUrl, createPublicPost } = require('./public-https.cjs')

const discordWebhook =
    /^https:\/\/(?:discord\.com|discordapp\.com)(\/api\/(?:v\d{1,2}\/)?webhooks\/\d{17,20}\/[A-Za-z0-9_-]{1,200})$/i
const slackWebhook =
    /^https:\/\/(hooks\.slack(?:-gov)?\.com)(\/services\/[A-Za-z0-9_-]{1,200}\/[A-Za-z0-9_-]{1,200}\/[A-Za-z0-9_-]{1,200})$/i
const botToken = /^\d{5,20}:[A-Za-z0-9_-]{20,100}$/
const chatId = /^-?[1-9]\d{0,19}$|^@[A-Za-z0-9_]{5,32}$/
const hostName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const mailbox = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@([^@]+)$/
const ntfyTopic = /^[A-Za-z0-9_-]{1,64}$/
const ntfyToken = /^tk_[A-Za-z0-9]{10,64}$/
const headerName = /^[A-Za-z0-9-]{1,64}$/
const headerValue = /^[\x20-\x7e]{1,512}$/
const NTFY_DEFAULT_SERVER = 'https://ntfy.sh'
const WEBHOOK_HEADER_LIMIT = 5
const WEBHOOK_SECRET_MIN = 16
const WEBHOOK_SECRET_MAX = 256
const SIGNATURE_HEADER = 'X-NodeStats-Signature'
const PUBLIC_TIMEOUT_MS = 10_000
const MILLISECONDS_PER_SECOND = 1000
const reservedHeaders = new Set([
    'host',
    'content-length',
    'content-type',
    'connection',
    'transfer-encoding',
    'user-agent',
    'upgrade',
    'proxy-authorization',
    'te',
    'trailer',
])
const ntfyTags = {
    'alert.firing': ['rotating_light'],
    'alert.resolved': ['white_check_mark'],
    'alert.reminder': ['alarm_clock'],
    test: ['bell'],
}
const ntfyPriorities = { 'alert.firing': 4, 'alert.resolved': 3, 'alert.reminder': 4, test: 3 }
const failure = {
    discord: 'Discord delivery failed.',
    slack: 'Slack delivery failed.',
    telegram: 'Telegram delivery failed.',
    email: 'Email delivery failed.',
    ntfy: 'ntfy delivery failed.',
    webhook: 'Webhook delivery failed.',
}
const defaultMeta = { kind: 'alert.firing', rule: null, node: null }

function trimmed(value) {
    return typeof value === 'string' ? value.trim() : ''
}

function validAddress(address) {
    const match = mailbox.exec(address)
    return address.length <= 254 && match && address.indexOf('@') <= 64 && hostName.test(match[1])
}

function validateNtfy(destination) {
    const serverInput = trimmed(destination?.server) || NTFY_DEFAULT_SERVER
    const server = assertPublicHttpsUrl(serverInput)
    if (server.search) throw new Error('Remove the query string from the ntfy server URL.')
    const topic = trimmed(destination?.topic)
    const token = trimmed(destination?.token)
    if (!ntfyTopic.test(topic)) throw new Error('Enter a valid ntfy topic.')
    if (token && !ntfyToken.test(token)) throw new Error('Enter a valid ntfy access token.')
    return {
        server: server.origin + server.pathname.replace(/\/+$/, ''),
        topic,
        ...(token && { token }),
    }
}

function validateHeaders(headers) {
    if (headers === undefined) return undefined
    if (!Array.isArray(headers) || headers.length > WEBHOOK_HEADER_LIMIT)
        throw new Error('Enter valid webhook header names and values.')
    const seen = new Set()
    const checked = headers.map((header) => {
        const name = trimmed(header?.name)
        const value = typeof header?.value === 'string' ? header.value : ''
        const key = name.toLowerCase()
        if (!headerName.test(name) || !headerValue.test(value))
            throw new Error('Enter valid webhook header names and values.')
        if (reservedHeaders.has(key) || key.startsWith('x-nodestats-'))
            throw new Error('This webhook header is reserved.')
        if (seen.has(key)) throw new Error('Webhook header names must be unique.')
        seen.add(key)
        return { name, value }
    })
    return checked.length ? checked : undefined
}

function validateWebhook(destination) {
    const url = assertPublicHttpsUrl(trimmed(destination?.url))
    const secret = typeof destination?.secret === 'string' ? destination.secret : ''
    if (secret && (secret.length < WEBHOOK_SECRET_MIN || secret.length > WEBHOOK_SECRET_MAX))
        throw new Error('Use a webhook secret of 16 to 256 characters.')
    const headers = validateHeaders(destination?.headers)
    return { url: url.href, ...(secret && { secret }), ...(headers && { headers }) }
}

/**
 * Describes a saved destination without revealing any secret.
 * @param {string} channel Channel identifier.
 * @param {object} destination Validated destination.
 * @returns {{ label: string } | undefined} A label for channels that expose one.
 */
function describeDestination(channel, destination) {
    if (channel === 'ntfy') return { label: new URL(destination.server).host }
    if (channel === 'webhook') return { label: new URL(destination.url).host }
    return undefined
}

function validateDestination(channel, destination) {
    switch (channel) {
        case 'ntfy':
            return validateNtfy(destination)
        case 'webhook':
            return validateWebhook(destination)
        case 'discord': {
            const match = discordWebhook.exec(trimmed(destination?.url))
            if (!match) throw new Error('Enter a valid Discord webhook URL.')
            return { url: 'https://discord.com' + match[1] }
        }
        case 'slack': {
            const match = slackWebhook.exec(trimmed(destination?.url))
            if (!match) throw new Error('Enter a valid Slack webhook URL.')
            return { url: 'https://' + match[1].toLowerCase() + match[2] }
        }
        case 'telegram': {
            const token = trimmed(destination?.token)
            const chat = trimmed(destination?.chatId)
            if (!botToken.test(token)) throw new Error('Enter a valid Telegram bot token.')
            if (!chatId.test(chat)) throw new Error('Enter a valid Telegram chat ID or channel username.')
            return { token, chatId: chat }
        }
        case 'email': {
            let host = trimmed(destination?.host).toLowerCase()
            if (host.startsWith('[') && host.endsWith(']') && isIP(host.slice(1, -1)) === 6) host = host.slice(1, -1)
            const rawPort = destination?.port
            const port = typeof rawPort === 'string' && /^\d{1,5}$/.test(rawPort.trim()) ? Number(rawPort) : rawPort
            const security = destination?.security
            const username = trimmed(destination?.username)
            const password = destination?.password
            const from = trimmed(destination?.from)
            const to = trimmed(destination?.to)
            if (host.length > 253 || !(isIP(host) || hostName.test(host))) throw new Error('Enter a valid SMTP host.')
            if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Enter a valid SMTP port.')
            if (security !== 'starttls' && security !== 'tls') throw new Error('Select an SMTP security mode.')
            if (
                !username ||
                username.length > 512 ||
                typeof password !== 'string' ||
                !password ||
                password.length > 512
            )
                throw new Error('Enter an SMTP username and password.')
            if (!validAddress(from) || !validAddress(to)) throw new Error('Enter one valid address per email field.')
            return { host, port, security, username, password, from, to }
        }
        default:
            throw new Error('Unknown notification channel.')
    }
}

function postJson(fetch, url, payload) {
    return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
    })
}

function signWebhook(secret, body, timestampSeconds) {
    const digest = createHmac('sha256', secret).update(`${timestampSeconds}.${body}`).digest('hex')
    return `t=${timestampSeconds},v1=${digest}`
}

function webhookRequest(config, notification, meta) {
    const body = JSON.stringify({
        version: 1,
        id: meta.id,
        type: meta.kind,
        at: new Date(meta.at).toISOString(),
        rule: meta.rule,
        node: meta.node,
        title: notification.title,
        body: notification.body,
    })
    const headers = {
        ...Object.fromEntries((config.headers ?? []).map(({ name, value }) => [name, value])),
        'Content-Type': 'application/json',
        'User-Agent': 'NodeStats-Alerts/1',
        'X-NodeStats-Event': meta.kind,
        'X-NodeStats-Delivery': meta.id,
    }
    if (config.secret)
        headers[SIGNATURE_HEADER] = signWebhook(config.secret, body, Math.floor(meta.at / MILLISECONDS_PER_SECOND))
    return { url: config.url, headers, body, timeoutMs: PUBLIC_TIMEOUT_MS }
}

function ntfyRequest(config, notification, meta) {
    return {
        url: config.server + '/',
        headers: {
            'Content-Type': 'application/json',
            ...(config.token && { Authorization: 'Bearer ' + config.token }),
        },
        body: JSON.stringify({
            topic: config.topic,
            title: notification.title,
            message: notification.body,
            priority: ntfyPriorities[meta.kind],
            tags: ntfyTags[meta.kind],
        }),
        timeoutMs: PUBLIC_TIMEOUT_MS,
    }
}

async function sendPublic(post, channel, config, notification, meta) {
    const request =
        channel === 'ntfy' ? ntfyRequest(config, notification, meta) : webhookRequest(config, notification, meta)
    const { status } = await post(request)
    if (status < 200 || status >= 300) throw new Error()
}

async function sendEmail(createTransport, destination, title, body) {
    const { host, port, security, username, password, from, to } = destination
    const transport = createTransport({
        host,
        port,
        secure: security === 'tls',
        requireTLS: security === 'starttls',
        auth: { user: username, pass: password },
        forceAuth: true,
        tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
        connectionTimeout: 5_000,
        greetingTimeout: 5_000,
        socketTimeout: 10_000,
        dnsTimeout: 5_000,
        disableFileAccess: true,
        disableUrlAccess: true,
    })
    await transport.sendMail({ from, to, subject: title, text: body })
}

const defaultPost = createPublicPost()

/**
 * Sends one notification to a saved destination. Every failure is reported with a message that never contains the
 * destination or any secret.
 * @param {string} channel Channel identifier.
 * @param {object} destination Saved destination of the channel.
 * @param {{ title: string, body: string }} notification Text to deliver.
 * @param {object} [options] Replaceable transports and the structured delivery details used by ntfy and webhooks.
 */
async function sendNotification(
    channel,
    destination,
    notification,
    { fetch = globalThis.fetch, createTransport, post = defaultPost, meta = {} } = {},
) {
    const config = validateDestination(channel, destination)
    const title = trimmed(notification?.title)
        .replace(/[\r\n]+/g, ' ')
        .slice(0, 100)
    const body = trimmed(notification?.body).slice(0, 1500)
    const message = [title, body].filter(Boolean).join('\n')
    if (!message) throw new Error('The notification is empty.')

    try {
        if (channel === 'ntfy' || channel === 'webhook') {
            const delivery = { ...defaultMeta, id: randomUUID(), at: Date.now(), ...meta }
            await sendPublic(post, channel, config, { title, body }, delivery)
            return
        }
        if (channel === 'email') {
            await sendEmail(createTransport ?? require('nodemailer').createTransport, config, title, body)
            return
        }
        if (channel === 'discord') {
            const url = new URL(config.url)
            url.searchParams.set('wait', 'true')
            const response = await postJson(fetch, url, { content: message, allowed_mentions: { parse: [] } })
            await response.body?.cancel()
            if (!response.ok) throw new Error()
            return
        }
        if (channel === 'slack') {
            const text = message.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
            const response = await postJson(fetch, config.url, { text, unfurl_links: false, unfurl_media: false })
            if (response.status !== 200) {
                await response.body?.cancel()
                throw new Error()
            }
            if ((await response.text()).trim() !== 'ok') throw new Error()
            return
        }
        const response = await postJson(fetch, `https://api.telegram.org/bot${config.token}/sendMessage`, {
            chat_id: config.chatId,
            text: message,
            link_preview_options: { is_disabled: true },
        })
        if (!response.ok) {
            await response.body?.cancel()
            throw new Error()
        }
        if ((await response.json()).ok !== true) throw new Error()
    } catch {
        throw new Error(failure[channel])
    }
}

module.exports = { describeDestination, sendNotification, validateDestination }
