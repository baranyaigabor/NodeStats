/* eslint-disable @typescript-eslint/no-require-imports -- Electron's main process uses CommonJS. */
const { createHash, createPublicKey, verify } = require('node:crypto')
const { createReadStream } = require('node:fs')
const { mkdtemp, open, rm } = require('node:fs/promises')
const { join } = require('node:path')
const { installUpdate } = require('./install-update.cjs')

const feedName = 'nodestats-desktop-updates-v1.json'
const maxFeed = 32 * 1024
const maxInstaller = 250 * 1024 * 1024
const platforms = { darwin: 'macos', win32: 'windows', linux: 'linux' }
const extensions = { darwin: 'dmg', win32: 'exe', linux: 'tar.gz' }
const ed25519SpkiPrefix = '302a300506032b6570032100'
const intervalMs = 15 * 60_000

function version(value) {
    if (typeof value !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value))
        throw new Error('Invalid desktop update version')
    const parts = value.split('.').map(Number)
    if (parts.some((part) => part > 0xffffffff)) throw new Error('Invalid desktop update version')
    return parts
}

/**
 * Verifies the signed update feed and selects the installer of the host.
 *
 * @param {Buffer} bytes Feed response body.
 * @param {string} publicKey Ed25519 public key as 64 hexadecimal characters.
 * @param {string} platform Node.js platform of the running app.
 * @param {string} arch Architecture of the installer to offer.
 * @param {string} installed Version of the installed app.
 * @param {boolean} [sameVersion] Also offers the installer of the installed version, which moves a translated
 *   build to its native installer.
 * @returns {object | null} The installer entry, or `null` when the feed offers nothing to install.
 * @throws {Error} When the signature, the schema or the installer metadata is invalid.
 */
function verifyFeed(bytes, publicKey, platform, arch, installed, sameVersion = false) {
    const envelope = JSON.parse(bytes.toString('utf8'))
    if (typeof envelope.payload !== 'string' || !/^[a-f0-9]{128}$/i.test(envelope.signature))
        throw new Error('Invalid update signature')
    const key = createPublicKey({ key: Buffer.from(ed25519SpkiPrefix + publicKey, 'hex'), format: 'der', type: 'spki' })
    if (!verify(null, Buffer.from(envelope.payload), key, Buffer.from(envelope.signature, 'hex')))
        throw new Error('Update signature did not verify')
    const feed = JSON.parse(envelope.payload)
    if (feed.schema !== 1) throw new Error('Unsupported update feed')
    const here = version(installed)
    const available = version(feed.desktop.version)
    const firstDifference = available.findIndex((part, index) => part !== here[index])
    if (firstDifference === -1 ? !sameVersion : available[firstDifference] < here[firstDifference]) return null
    const os = platforms[platform]
    const entry = feed.desktop.artifacts?.[os + '-' + arch]
    const versionedFile = `nodestats-desktop-${feed.desktop.version}-${os}-${arch}.${extensions[platform]}`
    const ciFile = `nodestats-desktop-${arch}.${platform === 'linux' ? 'AppImage' : extensions[platform]}`
    if (
        !os ||
        !['x64', 'arm64'].includes(arch) ||
        !entry ||
        ![versionedFile, ciFile].includes(entry.file) ||
        !/^[a-f0-9]{64}$/i.test(entry.sha256) ||
        !Number.isSafeInteger(entry.size) ||
        entry.size <= 0 ||
        entry.size > maxInstaller
    )
        throw new Error('Invalid installer metadata')
    return { ...entry, version: feed.desktop.version }
}

async function readBounded(body, limit, consume) {
    if (!body) throw new Error('Empty update response')
    let size = 0
    for await (const chunk of body) {
        size += chunk.length
        if (size > limit) throw new Error('Update response exceeded its size limit')
        await consume(chunk, size)
    }
    return size
}

function checkIntegrity(size, hash, entry) {
    if (size !== entry.size || hash.digest('hex') !== entry.sha256.toLowerCase())
        throw new Error('Installer integrity check failed')
}

/**
 * Picks the installer architecture that runs natively on the host.
 *
 * An x64 build that Rosetta 2 translates on an Apple silicon Mac, or that Windows on Arm emulates, reports `x64` as
 * its process architecture. The update must still move such an installation to the arm64 installer, because macOS
 * 28 no longer runs translated apps.
 *
 * @param {string} arch Process architecture of the running build.
 * @param {{ runningUnderARM64Translation?: boolean }} app Electron app that reports the translation state.
 * @returns {string} `arm64` for a translated x64 build on an Arm host, otherwise `arch`.
 */
function nativeArchitecture(arch, app) {
    return arch === 'x64' && app.runningUnderARM64Translation === true ? 'arm64' : arch
}

function createUpdater({
    config,
    app,
    dialog,
    shell,
    publish,
    request = fetch,
    install = installUpdate,
    arch = process.arch,
}) {
    const origin = new URL(config.apiUrl ?? config.webUrl).origin
    const downloads = new URL('/downloads/', origin)
    const architecture = nativeArchitecture(arch, app)
    const supported =
        app.isPackaged &&
        downloads.protocol === 'https:' &&
        /^[a-f0-9]{64}$/i.test(config.updatePublicKey ?? '') &&
        Boolean(platforms[process.platform]) &&
        ['x64', 'arm64'].includes(architecture)
    let state = { status: 'idle' }
    let entry,
        staged,
        checking,
        active,
        timer,
        lastChecked = 0

    function setState(status, fields = {}) {
        state = { status, ...fields }
        publish(state)
    }

    function get(url, timeout) {
        return request(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeout) })
    }

    async function readFeed() {
        if (!supported || active || Date.now() - lastChecked < intervalMs) return
        const response = await get(new URL(feedName, downloads), 8000)
        if (!response.ok) throw new Error('Update feed is unavailable')
        const chunks = []
        await readBounded(response.body, maxFeed, (chunk) => chunks.push(Buffer.from(chunk)))
        const next = verifyFeed(
            Buffer.concat(chunks),
            config.updatePublicKey,
            process.platform,
            architecture,
            app.getVersion(),
            architecture !== arch,
        )
        lastChecked = Date.now()
        if (active || (staged && next?.sha256 === entry?.sha256 && next?.version === entry?.version)) return
        const obsolete = staged
        staged = undefined
        entry = next
        if (entry) setState('available', { version: entry.version })
        else setState('idle')
        if (obsolete) await rm(obsolete.directory, { recursive: true, force: true })
    }

    function check() {
        checking ??= readFeed()
            .catch((error) => {
                console.warn('Could not check for a NodeStats update:', error.message)
            })
            .finally(() => {
                checking = undefined
            })
        return checking
    }

    function download() {
        if (active || state.status !== 'available' || !entry) return Promise.resolve()
        const artifact = entry
        setState('downloading', { version: artifact.version, progress: 0 })
        active = (async () => {
            let directory
            try {
                directory = await mkdtemp(join(app.getPath('temp'), 'nodestats-download-'))
                const path = join(directory, artifact.file)
                const response = await get(new URL(artifact.file, downloads), 15 * 60_000)
                if (!response.ok) throw new Error('Installer download is unavailable')
                const file = await open(path, 'wx', 0o600)
                try {
                    const hash = createHash('sha256')
                    const size = await readBounded(response.body, artifact.size, async (chunk, bytes) => {
                        hash.update(chunk)
                        await file.writeFile(chunk)
                        const progress = Math.min(99, Math.floor((bytes * 100) / artifact.size))
                        if (progress > state.progress) setState('downloading', { version: artifact.version, progress })
                    })
                    checkIntegrity(size, hash, artifact)
                    await file.sync()
                } finally {
                    await file.close()
                }
                staged = { path, directory }
                setState('ready', { version: artifact.version })
            } catch {
                if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
                setState('available', { version: artifact.version, message: 'Download failed. Try again.' })
            }
        })().finally(() => {
            active = undefined
        })
        return active
    }

    function confirmInstall(window) {
        if (active || state.status !== 'ready' || !staged || !entry) return Promise.resolve()
        const artifact = entry
        const { path } = staged
        active = (async () => {
            try {
                const result = await dialog.showMessageBox(window, {
                    type: 'question',
                    title: 'Install NodeStats update',
                    message: `Are you sure you want to install NodeStats ${artifact.version}?`,
                    detail: 'NodeStats will close to install the update.',
                    buttons: ['Cancel', 'Install'],
                    defaultId: 0,
                    cancelId: 0,
                })
                if (result.response !== 1) return
                setState('installing', { version: artifact.version })
                const hash = createHash('sha256')
                const size = await readBounded(createReadStream(path), artifact.size, (chunk) => hash.update(chunk))
                checkIntegrity(size, hash, artifact)
                await install({ app, shell, path, directory: staged.directory })
            } catch (error) {
                console.warn('Could not install the NodeStats update:', error.message)
                setState('ready', { version: artifact.version, message: 'Installation failed. Try again.' })
            }
        })().finally(() => {
            active = undefined
        })
        return active
    }

    return {
        status: () => state,
        start() {
            if (!supported || timer) return
            void check()
            timer = setInterval(check, intervalMs)
            timer.unref()
        },
        stop() {
            clearInterval(timer)
            timer = undefined
        },
        check,
        download,
        confirmInstall,
    }
}

module.exports = { createUpdater, nativeArchitecture, verifyFeed }
