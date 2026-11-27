import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const directory = process.argv[2]
const desktopVersion = process.argv[3]?.replace(/^v/, '')
const desktopOnly = process.argv[4] === '--desktop-only'
const clientManifest = [
    process.env.NODESTATS_CLIENT_DIR?.trim() ? resolve(process.env.NODESTATS_CLIENT_DIR.trim(), 'Cargo.toml') : null,
    'client/Cargo.toml',
    '../NodeStats-client/Cargo.toml',
    '../NodeStats/Cargo.toml',
].find((candidate) => candidate && existsSync(candidate))
const cliVersion = desktopOnly
    ? undefined
    : /\[package\]\s+[\s\S]*?^version = "([0-9.]+)"/m.exec(
          await readFile(clientManifest || 'client/Cargo.toml', 'utf8'),
      )?.[1]
const isVersion = (value) =>
    typeof value === 'string' &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value) &&
    value.split('.').every((part) => Number(part) <= 0xffffffff)

if (!directory || !isVersion(desktopVersion) || (!desktopOnly && !isVersion(cliVersion)))
    throw new Error('Usage: node infrastructure/sign-updates.mjs DOWNLOAD_DIRECTORY DESKTOP_VERSION [--desktop-only]')
const publicKey = process.env.NODESTATS_UPDATE_PUBLIC_KEY
if (!/^[a-f0-9]{64}$/i.test(publicKey ?? '')) throw new Error('An Ed25519 update public key is required')
const privateKey = createPrivateKey(
    process.env.NODESTATS_UPDATE_PRIVATE_KEY_FILE
        ? await readFile(process.env.NODESTATS_UPDATE_PRIVATE_KEY_FILE)
        : (process.env.NODESTATS_UPDATE_PRIVATE_KEY ?? ''),
)
const actualPublicKey = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('hex')
if (actualPublicKey !== '302a300506032b6570032100' + publicKey.toLowerCase())
    throw new Error('The release signing key does not match the public key embedded in the clients')

async function metadata(file, limit) {
    const path = join(directory, file)
    const info = await stat(path)
    if (!info.isFile() || info.size <= 0 || info.size > limit)
        throw new Error('Unexpected release artifact size: ' + file)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    return { file, size: info.size, sha256: hash.digest('hex') }
}

const desktop = { version: desktopVersion, artifacts: {} }
const cli = { version: cliVersion, artifacts: {} }
for (const [os, extension] of Object.entries({ macos: 'dmg', windows: 'exe', linux: 'AppImage' })) {
    for (const arch of ['x64', 'arm64']) {
        const target = os + '-' + arch
        const installerExtension = desktopOnly && os === 'linux' ? 'tar.gz' : extension
        const file = desktopOnly
            ? `nodestats-desktop-${desktopVersion}-${target}.${installerExtension}`
            : `nodestats-desktop-${arch}.${extension}`
        desktop.artifacts[target] = await metadata(file, 250 * 1024 * 1024)
        if (!desktopOnly) {
            const extensionCli = os === 'windows' ? '.exe' : ''
            cli.artifacts[target] = await metadata(
                `nodestats-agent-${cliVersion}-${target}${extensionCli}`,
                48 * 1024 * 1024,
            )
        }
    }
}
async function writeFeed(file, data) {
    const payload = JSON.stringify({ schema: 1, ...data })
    const signature = sign(null, Buffer.from(payload), privateKey).toString('hex')
    await writeFile(join(directory, file), JSON.stringify({ payload, signature }) + '\n')
}

await writeFeed('nodestats-desktop-updates-v1.json', { desktop })
if (!desktopOnly) await writeFeed('nodestats-updates-v1.json', { desktop, cli })
