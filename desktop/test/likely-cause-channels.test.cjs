/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process tests use CommonJS. */
const assert = require('node:assert/strict')
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto')
const { mkdtemp, rm, writeFile } = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { createNotificationChannels } = require('../src/notification-channels.cjs')

const discord = { url: 'https://discord.com/api/webhooks/123456789012345678/example-secret' }
const slack = { url: 'https://hooks.slack.com/services/T123/B456/example-secret' }
const email = {
    host: 'smtp.example.com',
    port: 587,
    security: 'starttls',
    username: 'alerts',
    password: 'example-password',
    from: 'alerts@example.com',
    to: 'alice@example.com',
}
const evidence = {
    kind: 'evidence',
    collectedAt: '2026-12-24T12:00:00.000Z',
    resource: 'cpu',
    topProcesses: [{ name: 'ffmpeg', cpuPercent: 612, memoryBytes: 0, diskBytes: 0, networkBytes: 0 }],
    recentChanges: [],
}
const alert = {
    id: 'node-1',
    rule: 'cpu',
    status: 'firing',
    at: Date.parse('2026-12-24T12:00:00.000Z'),
    title: 'CPU usage alert',
    body: 'web-1 · CPU 97%.',
    data: { memory_growth: { kind: 'memory_growth' }, evidence },
    evidenceLines: ['Top: ffmpeg 612%', 'Shortly before: container api updated 1.4.2 -> 1.5.0 (6 min earlier)'],
}

async function setup(context, options = {}) {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'nodestats-likely-cause-'))
    context.after(() => rm(directory, { recursive: true, force: true }))
    const fileFor = (account) => path.join(directory, account ?? 'local')
    const key = randomBytes(32)
    const encrypt = (value) => {
        const iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', key, iv)
        const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
        return Buffer.concat([iv, cipher.getAuthTag(), data])
    }
    const decrypt = (value) => {
        const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12))
        decipher.setAuthTag(value.subarray(12, 28))
        return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8')
    }
    const sent = []
    const service = createNotificationChannels({
        fileFor,
        encrypt,
        decrypt,
        send: async (channel, destination, notification, delivery) => {
            sent.push({ channel, notification, meta: delivery.meta })
        },
        ...options,
    })
    return { service, fileFor, encrypt, sent }
}

test('a new email channel includes likely cause by default and every other new channel does not', async (context) => {
    const { service } = await setup(context)
    assert.equal(
        (await service.save(undefined, 'email', { enabled: true, destination: email })).includeLikelyCause,
        true,
    )
    assert.equal(
        (await service.save(undefined, 'discord', { enabled: true, destination: discord })).includeLikelyCause,
        false,
    )
    const states = await service.get(undefined)
    assert.equal(states.email.includeLikelyCause, true)
    assert.equal(states.discord.includeLikelyCause, false)
    assert.equal(states.slack.includeLikelyCause, false)
})

test('an explicit switch is stored, updates without it keep it, and legacy rows read as off', async (context) => {
    const { service, fileFor, encrypt } = await setup(context)
    assert.equal(
        (await service.save(undefined, 'slack', { enabled: true, destination: slack, includeLikelyCause: true }))
            .includeLikelyCause,
        true,
    )
    assert.equal((await service.save(undefined, 'slack', { enabled: false })).includeLikelyCause, true)
    assert.equal(
        (await service.save(undefined, 'email', { enabled: true, destination: email, includeLikelyCause: false }))
            .includeLikelyCause,
        false,
    )
    await assert.rejects(
        service.save(undefined, 'slack', { enabled: true, includeLikelyCause: 'yes' }),
        /Invalid notification channel settings/,
    )

    const legacy = JSON.stringify({
        email: { enabled: true, destination: email, excludedNodeIds: [], revision: 'legacy' },
    })
    await writeFile(fileFor(undefined), encrypt(legacy))
    assert.equal((await service.get(undefined)).email.includeLikelyCause, false)
})

test('the switch decides whether evidence lines reach a channel, and data.evidence never does', async (context) => {
    const { service, sent } = await setup(context)
    await service.save(undefined, 'discord', { enabled: true, destination: discord })
    await service.save(undefined, 'slack', { enabled: true, destination: slack, includeLikelyCause: true })
    await service.publish(undefined, [alert])

    const byChannel = Object.fromEntries(sent.map((entry) => [entry.channel, entry]))
    assert.equal(byChannel.discord.notification.body, 'web-1 · CPU 97%.')
    assert.equal(byChannel.discord.notification.evidenceLines, undefined)
    assert.match(byChannel.slack.notification.body, /^web-1 · CPU 97%\.\nTop: ffmpeg 612%\nShortly before: /)
    for (const { notification } of sent) {
        assert.equal(notification.data?.evidence, undefined)
        assert.deepEqual(notification.data?.memory_growth, { kind: 'memory_growth' })
        assert.doesNotMatch(JSON.stringify(notification), /caused by/i)
    }
    assert.equal(JSON.stringify(byChannel.discord).includes('ffmpeg'), false)
})

test('desktop local alerts carrying only data.evidence format Top lines when the switch is on', async (context) => {
    const { service, sent } = await setup(context)
    await service.save(undefined, 'discord', { enabled: true, destination: discord })
    await service.save(undefined, 'email', { enabled: true, destination: email })
    const localAlert = {
        id: 'this-machine',
        rule: 'cpu',
        status: 'firing',
        at: Date.parse('2026-12-24T12:00:00.000Z'),
        title: 'CPU usage alert',
        body: 'MacBook · CPU 96%.',
        data: { evidence },
    }
    await service.publish(undefined, [localAlert])

    const byChannel = Object.fromEntries(sent.map((entry) => [entry.channel, entry]))
    assert.equal(byChannel.discord.notification.body, 'MacBook · CPU 96%.')
    assert.equal(byChannel.email.notification.body, 'MacBook · CPU 96%.\nTop: ffmpeg 612%')
    assert.equal(byChannel.email.notification.data?.evidence, undefined)
    assert.equal(byChannel.discord.notification.data?.evidence, undefined)
})

test('a batch of alerts follows the same switch', async (context) => {
    const { service, sent } = await setup(context)
    await service.save(undefined, 'discord', { enabled: true, destination: discord })
    await service.save(undefined, 'slack', { enabled: true, destination: slack, includeLikelyCause: true })
    const second = { ...alert, id: 'node-2', title: 'Memory usage alert', body: 'web-2 · Memory 91%.' }
    await service.publish(undefined, [alert, second])

    const byChannel = Object.fromEntries(sent.map((entry) => [entry.channel, entry]))
    assert.equal(byChannel.discord.notification.title, '2 NodeStats alerts')
    assert.doesNotMatch(byChannel.discord.notification.body, /Top:/)
    assert.match(byChannel.slack.notification.body, /Top: ffmpeg 612%/)
    assert.equal(JSON.stringify(byChannel.discord.notification).includes('ffmpeg'), false)
})
