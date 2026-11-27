const assert = require('node:assert/strict')
const { createHash, generateKeyPairSync, sign } = require('node:crypto')
const { mkdtemp, readFile, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { createUpdater, verifyFeed } = require('../src/update.cjs')

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const publicHex = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')
const installer = 'real fixture installer'
const extension = { darwin: 'dmg', win32: 'exe', linux: 'tar.gz' }[process.platform]
const os = { darwin: 'macos', win32: 'windows', linux: 'linux' }[process.platform]
const file = `nodestats-desktop-1.10.0-${os}-${process.arch}.${extension}`
const payload = JSON.stringify({
    schema: 1,
    desktop: {
        version: '1.10.0',
        artifacts: {
            [os + '-' + process.arch]: {
                file,
                size: installer.length,
                sha256: createHash('sha256').update(installer).digest('hex'),
            },
        },
    },
})
const signature = sign(null, Buffer.from(payload), privateKey).toString('hex')
const feed = Buffer.from(JSON.stringify({ payload, signature }))

test('desktop feed is signed and only offers a strictly newer installer', () => {
    assert.equal(verifyFeed(feed, publicHex, process.platform, process.arch, '1.9.0').file, file)
    assert.equal(verifyFeed(feed, publicHex, process.platform, process.arch, '1.10.0'), null)
    assert.equal(verifyFeed(feed, publicHex, process.platform, process.arch, '2.0.0'), null)
    const tampered = Buffer.from(JSON.stringify({ payload: payload.replace('1.10.0', '9.10.0'), signature }))
    assert.throws(() => verifyFeed(tampered, publicHex, process.platform, process.arch, '1.9.0'), /signature/)
})

test('check, bounded progress, and confirmation are separate and cancel preserves the downloaded update', async (t) => {
    const path = await mkdtemp(join(tmpdir(), 'nodestats-update-qa-'))
    t.after(() => rm(path, { recursive: true, force: true }))
    const statuses = []
    const requests = []
    let confirmation = 0
    let launched = 0
    const updater = createUpdater({
        config: {
            apiUrl: 'https://api.nodestats.test/api',
            webUrl: 'https://nodestats.test',
            updatePublicKey: publicHex,
        },
        app: { isPackaged: true, getVersion: () => '1.9.0', getPath: () => path },
        dialog: {
            showMessageBox: async (_, options) => {
                assert.match(options.message, /Are you sure/)
                assert.equal(options.defaultId, 0)
                return { response: confirmation }
            },
        },
        publish: (status) => statuses.push(status),
        request: async (url, options) => {
            assert.equal(url.origin, 'https://api.nodestats.test')
            assert.equal(options.redirect, 'error')
            requests.push(url.pathname)
            if (url.pathname.endsWith('.json')) return new Response(feed)
            return new Response(
                new ReadableStream({
                    start(stream) {
                        stream.enqueue(Buffer.from(installer.slice(0, 4)))
                        stream.enqueue(Buffer.from(installer.slice(4)))
                        stream.close()
                    },
                }),
            )
        },
        install: async ({ path: filePath }) => {
            assert.equal(await readFile(filePath, 'utf8'), installer)
            launched++
        },
    })

    updater.start()
    t.after(() => updater.stop())
    await updater.check()
    assert.deepEqual(updater.status(), { status: 'available', version: '1.10.0' })
    assert.equal(requests.length, 1)
    await updater.confirmInstall()
    assert.equal(launched, 0)
    await updater.download()
    assert.equal(updater.status().status, 'ready')
    const progress = statuses.filter(({ status }) => status === 'downloading').map((status) => status.progress)
    assert.deepEqual(progress, [0, Math.floor(400 / installer.length), 99])
    assert.equal(launched, 0)
    await updater.confirmInstall()
    assert.equal(updater.status().status, 'ready')
    assert.equal(launched, 0)
    confirmation = 1
    await updater.confirmInstall()
    assert.equal(launched, 1)
})

test('corrupt or oversized artifacts stay available for download and cannot be installed', async (t) => {
    const path = await mkdtemp(join(tmpdir(), 'nodestats-update-qa-'))
    t.after(() => rm(path, { recursive: true, force: true }))
    let downloaded = installer.toUpperCase()
    const updater = createUpdater({
        config: { webUrl: 'https://nodestats.test', updatePublicKey: publicHex },
        app: { isPackaged: true, getVersion: () => '1.9.0', getPath: () => path },
        publish() {},
        request: async (url) => new Response(url.pathname.endsWith('.json') ? feed : downloaded),
        install() {
            assert.fail('invalid artifact reached installer')
        },
    })
    await updater.check()
    await updater.download()
    assert.deepEqual(updater.status(), {
        status: 'available',
        version: '1.10.0',
        message: 'Download failed. Try again.',
    })
    downloaded += '-too-long'
    await updater.download()
    assert.equal(updater.status().status, 'available')
    await updater.confirmInstall()
})

test('an installed current version remains idle and makes no artifact request', async () => {
    let requests = 0
    const updater = createUpdater({
        config: { webUrl: 'https://nodestats.test', updatePublicKey: publicHex },
        app: { isPackaged: true, getVersion: () => '1.10.0' },
        publish() {},
        request: async () => {
            requests++
            return new Response(feed)
        },
    })
    await updater.check()
    await updater.download()
    assert.deepEqual(updater.status(), { status: 'idle' })
    assert.equal(requests, 1)
})
