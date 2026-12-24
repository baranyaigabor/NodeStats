/* eslint-disable @typescript-eslint/no-require-imports -- Electron main process tests use CommonJS. */
const assert = require('node:assert/strict')
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto')
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { createNotificationChannels } = require('../src/notification-channels.cjs')

const discord = { url: 'https://discord.com/api/webhooks/123456789012345678/example-secret' }
const telegram = { chatId: '-1001234567890', token: '123456789:example-private-bot-token' }
const slack = { url: 'https://hooks.slack.com/services/T123/B456/example-secret' }
const alert = { title: 'Node offline', body: 'server-1 · Stopped reporting.' }

async function setup(context, { onRead, ...options } = {}) {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'nodestats-channels-'))
    context.after(() => rm(directory, { recursive: true, force: true }))
    const fileFor = (account) => path.join(directory, account ?? 'local')
    const key = randomBytes(32)
    const encrypt = (value) => {
        const iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', key, iv)
        const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
        return Buffer.concat([iv, cipher.getAuthTag(), data])
    }
    const create = () =>
        createNotificationChannels({
            fileFor,
            encrypt,
            decrypt(value) {
                const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0, 12))
                decipher.setAuthTag(value.subarray(12, 28))
                const data = Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8')
                onRead?.()
                return data
            },
            ...options,
        })
    return { create, fileFor, encrypt }
}

test('encrypted channel settings persist, serialize independent saves and isolate accounts', async (context) => {
    const { create, fileFor } = await setup(context)
    const service = create()
    await assert.rejects(service.save('alice', 'discord', { enabled: true }), /Save a destination/)
    await Promise.all([
        service.save('alice', 'discord', { enabled: true, destination: discord }),
        service.save('alice', 'telegram', { enabled: false, destination: telegram }),
        service.save('alice', 'slack', { enabled: true, destination: slack }),
    ])
    const reloaded = create()
    assert.deepEqual(await reloaded.get('alice'), {
        discord: { configured: true, enabled: true, excludedNodeIds: [], includeLikelyCause: false },
        telegram: { configured: true, enabled: false, excludedNodeIds: [], includeLikelyCause: false },
        slack: { configured: true, enabled: true, excludedNodeIds: [], includeLikelyCause: false },
        email: { configured: false, enabled: false, excludedNodeIds: [], includeLikelyCause: true },
        ntfy: { configured: false, enabled: false, excludedNodeIds: [], includeLikelyCause: false },
        webhook: { configured: false, enabled: false, excludedNodeIds: [], includeLikelyCause: false },
    })
    for (const scope of [undefined, 'bob']) {
        assert.equal((await reloaded.get(scope)).discord.configured, false)
    }
    const contents = await readFile(fileFor('alice'))
    assert.equal(contents.includes(discord.url), false)
    assert.equal(contents.includes(telegram.token), false)
    assert.equal(contents.includes(slack.url), false)
    assert.deepEqual(await reloaded.save('alice', 'telegram', { enabled: true }), {
        configured: true,
        enabled: true,
        excludedNodeIds: [],
        includeLikelyCause: false,
    })
    assert.deepEqual(await reloaded.save('alice', 'discord', { enabled: false, destination: null }), {
        configured: false,
        enabled: false,
        excludedNodeIds: [],
        includeLikelyCause: false,
    })
})

test('enabled channels fan out independently and the test button can use a disabled destination', async (context) => {
    const sent = []
    const statuses = []
    const { create } = await setup(context, {
        async send(channel, destination, notification) {
            sent.push({ channel, destination, notification })
            if (channel === 'discord') throw new Error(discord.url)
        },
        onStatus: (status) => statuses.push(status),
    })
    const service = create()
    await service.save(undefined, 'discord', { enabled: true, destination: discord })
    await service.save(undefined, 'telegram', { enabled: false, destination: telegram })
    await service.save(undefined, 'slack', { enabled: true, destination: slack })
    await service.publish(undefined, [alert])
    assert.deepEqual(new Set(sent.map((item) => item.channel)), new Set(['discord', 'slack']))
    const failed = (await service.get()).discord
    assert.match(failed.lastError, /Delivery failed/)
    assert.equal(JSON.stringify(failed).includes(discord.url), false)
    assert.deepEqual(statuses, [{ account: undefined, channel: 'discord', lastError: failed.lastError }])
    await service.test(undefined, 'telegram')
    assert.match(sent.at(-1).notification.title, /test notification/)
    await assert.rejects(service.test(undefined, 'telegram'), /Wait a few seconds/)
    await service.save(undefined, 'telegram', { enabled: true })
    await service.publish(undefined, [alert])
    assert.deepEqual(new Set(sent.slice(3).map((item) => item.channel)), new Set(['discord', 'telegram', 'slack']))
    assert.deepEqual(sent.findLast((item) => item.channel === 'telegram').notification, alert)
    assert.deepEqual(
        sent.findLast((item) => item.channel === 'slack'),
        {
            channel: 'slack',
            destination: slack,
            notification: alert,
        },
    )
})

test('replacing a destination does not send previously queued alerts to a new recipient', async (context) => {
    const started = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const sent = []
    let onRead
    const { create } = await setup(context, {
        onRead: () => onRead?.(),
        async send(_channel, destination) {
            sent.push(destination)
            if (sent.length === 1) {
                started.resolve()
                await finish.promise
            }
        },
    })
    const service = create()
    await service.save(undefined, 'discord', { enabled: true, destination: discord })
    const inFlight = service.publish(undefined, [alert])
    await started.promise

    const snapshot = Promise.withResolvers()
    onRead = snapshot.resolve
    const pending = service.publish(undefined, [alert])
    await snapshot.promise
    const replacement = { url: 'https://discord.com/api/webhooks/123456789012345679/new-destination' }
    try {
        await service.save(undefined, 'discord', { enabled: true, destination: replacement })
    } finally {
        finish.resolve()
    }
    await Promise.all([inFlight, pending])
    await service.publish(undefined, [alert])
    assert.deepEqual(sent, [discord, replacement])
})

test('node exclusions persist per channel and new nodes default to delivery', async (context) => {
    const sent = []
    const { create } = await setup(context, {
        async send(channel, _destination, notification) {
            sent.push({ channel, notification })
        },
    })
    const service = create()
    await service.save('alice', 'discord', { enabled: true, destination: discord })
    await service.save('alice', 'telegram', { enabled: true, destination: telegram })
    await service.save('alice', 'discord', { enabled: true, excludedNodeIds: ['server-1'] })

    const reloaded = create()
    const otherAlert = { id: 'new-server', title: 'Node offline', body: 'new-server · Stopped reporting.' }
    const excludedAlert = { ...alert, id: 'server-1' }
    await reloaded.publish('alice', [excludedAlert, otherAlert])
    assert.deepEqual((await reloaded.get('alice')).discord.excludedNodeIds, ['server-1'])
    assert.deepEqual(sent.find((item) => item.channel === 'discord').notification, otherAlert)
    assert.match(sent.find((item) => item.channel === 'telegram').notification.body, /server-1/)

    await reloaded.save('alice', 'discord', { enabled: false })
    const enabled = await reloaded.save('alice', 'discord', { enabled: true })
    assert.deepEqual(enabled.excludedNodeIds, ['server-1'])
    await reloaded.save('alice', 'discord', { enabled: true, excludedNodeIds: [] })
    await reloaded.publish('alice', [excludedAlert])
    assert.deepEqual(sent.findLast((item) => item.channel === 'discord').notification, excludedAlert)
})

test('legacy configuration receives all node alerts and respects paired aliases once exclusions are saved', async (context) => {
    const sent = []
    const { create, fileFor, encrypt } = await setup(context, {
        async send(_channel, _destination, notification) {
            sent.push(notification)
        },
    })
    await writeFile(fileFor('alice'), encrypt(JSON.stringify({ discord: { enabled: true, destination: discord } })))
    const service = create()
    const local = { ...alert, id: 'this-machine', aliasIds: ['paired-machine'] }
    const newNode = { title: 'Node offline', body: 'new-machine · Stopped reporting.', id: 'new-machine' }
    assert.deepEqual((await service.get('alice')).discord.excludedNodeIds, [])
    await service.publish('alice', [local])
    assert.deepEqual(sent, [local])

    await service.save('alice', 'discord', { enabled: true, excludedNodeIds: ['paired-machine'] })
    await service.publish('alice', [local, newNode])
    assert.deepEqual(sent.at(-1), newNode)
    await service.save('alice', 'discord', { enabled: true, excludedNodeIds: ['this-machine'] })
    await service.publish('alice', [{ ...local, id: 'paired-machine', aliasIds: ['this-machine'] }])
    assert.equal(sent.length, 2)
})

test('ntfy and webhook channels persist encrypted, expose only a host label and send structured details', async (context) => {
    const sent = []
    const { create, fileFor } = await setup(context, {
        async send(channel, destination, notification, options) {
            sent.push({ channel, destination, notification, meta: options?.meta })
        },
    })
    const service = create()
    const ntfy = {
        server: 'https://ntfy.example.com/base/',
        topic: 'nodestats-alerts',
        token: 'tk_abcdefghij0123456789',
    }
    const webhook = { url: 'https://hooks.example.com/alerts/very-secret-path', secret: 'shared-secret-0123456789' }
    assert.deepEqual(await service.save(undefined, 'ntfy', { enabled: true, destination: ntfy }), {
        configured: true,
        enabled: true,
        excludedNodeIds: [],
        includeLikelyCause: false,
        destination: { label: 'ntfy.example.com' },
    })
    const saved = await service.save('alice', 'webhook', { enabled: true, destination: webhook })
    assert.deepEqual(saved.destination, { label: 'hooks.example.com' })
    const contents = Buffer.concat([await readFile(fileFor(undefined)), await readFile(fileFor('alice'))])
    for (const secret of [ntfy.token, webhook.secret, 'very-secret-path'])
        assert.equal(contents.includes(secret), false)
    assert.equal(JSON.stringify(await service.get('alice')).includes('very-secret-path'), false)

    const node = '0b1c0d1e-0405-4607-8809-0a0b0c0d0e01'
    await service.publish('alice', [
        {
            id: 'this-machine',
            aliasIds: [node.toUpperCase()],
            name: 'Worker',
            rule: 'cpu',
            status: 'resolved',
            at: 1_700_000_000_000,
            title: 'CPU recovered',
            body: 'Worker · ok',
        },
    ])
    assert.deepEqual(sent[0].meta, {
        kind: 'alert.resolved',
        id: sent[0].meta.id,
        at: 1_700_000_000_000,
        rule: 'cpu',
        node: { id: node, name: 'Worker' },
    })
    assert.match(sent[0].meta.id, /^[0-9a-f-]{36}$/)

    await service.publish('alice', [
        { id: 'a', title: 'One', body: 'x', status: 'firing' },
        { id: 'b', title: 'Two', body: 'y', status: 'resolved' },
    ])
    assert.deepEqual([sent[1].meta.kind, sent[1].meta.rule, sent[1].meta.node], ['alert.firing', null, null])

    await service.test('alice', 'webhook')
    assert.deepEqual([sent.at(-1).meta.kind, sent.at(-1).meta.node], ['test', null])
})
