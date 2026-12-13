/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process module. */
const { isIP } = require('node:net')

const discordWebhook =
    /^https:\/\/(?:discord\.com|discordapp\.com)(\/api\/(?:v\d{1,2}\/)?webhooks\/\d{17,20}\/[A-Za-z0-9_-]{1,200})$/i
const slackWebhook =
    /^https:\/\/(hooks\.slack(?:-gov)?\.com)(\/services\/[A-Za-z0-9_-]{1,200}\/[A-Za-z0-9_-]{1,200}\/[A-Za-z0-9_-]{1,200})$/i
const botToken = /^\d{5,20}:[A-Za-z0-9_-]{20,100}$/
const chatId = /^-?[1-9]\d{0,19}$|^@[A-Za-z0-9_]{5,32}$/
const hostName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const mailbox = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@([^@]+)$/
const failure = {
    discord: 'Discord delivery failed.',
    slack: 'Slack delivery failed.',
    telegram: 'Telegram delivery failed.',
    email: 'Email delivery failed.',
}

function trimmed(value) {
    return typeof value === 'string' ? value.trim() : ''
}

function validAddress(address) {
    const match = mailbox.exec(address)
    return address.length <= 254 && match && address.indexOf('@') <= 64 && hostName.test(match[1])
}

function validateDestination(channel, destination) {
    switch (channel) {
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

async function sendNotification(
    channel,
    destination,
    notification,
    { fetch = globalThis.fetch, createTransport } = {},
) {
    const config = validateDestination(channel, destination)
    const title = trimmed(notification?.title)
        .replace(/[\r\n]+/g, ' ')
        .slice(0, 100)
    const body = trimmed(notification?.body).slice(0, 1500)
    const message = [title, body].filter(Boolean).join('\n')
    if (!message) throw new Error('The notification is empty.')

    try {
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

module.exports = { validateDestination, sendNotification }
