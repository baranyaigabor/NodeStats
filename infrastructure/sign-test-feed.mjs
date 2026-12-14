import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'

const SPKI_ED25519_PREFIX = '302a300506032b6570032100'
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const CHANNEL_PATTERN = /^[a-z][a-z0-9-]{0,31}$/
const PLATFORM_PATTERN = /^(macos|linux|windows)-(x64|arm64)$/
const MAX_BINARY_BYTES = 48 * 1024 * 1024

/** Name of the signed feed of a release channel, as the agent requests it. */
export function feedFileName(channel) {
    return channel === 'stable' ? 'nodestats-updates-v1.json' : `nodestats-updates-v1-${channel}.json`
}

/** Name an agent binary has to carry to be accepted from a signed feed. */
export function artifactFileName(version, platform) {
    return `nodestats-agent-${version}-${platform}${platform.startsWith('windows') ? '.exe' : ''}`
}

/** Creates an Ed25519 signing key and returns it as PEM together with the raw public key in hex. */
export function generateSigningKey() {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    return {
        privatePem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
        publicHex: publicKey.export({ format: 'der', type: 'spki' }).toString('hex').slice(SPKI_ED25519_PREFIX.length),
    }
}

async function describeArtifact(directory, version, platform, source) {
    const file = artifactFileName(version, platform)
    const info = await stat(source)
    if (!info.isFile() || info.size <= 0 || info.size > MAX_BINARY_BYTES) {
        throw new Error(`Unexpected artifact size for ${platform}`)
    }
    const content = await readFile(source)
    await copyFile(source, join(directory, file))
    return { file, size: info.size, sha256: createHash('sha256').update(content).digest('hex') }
}

/**
 * Writes a locally signed update feed and the agent binaries it describes into a directory.
 * The feed has the shape of the release feed but carries no desktop section.
 */
export async function writeTestFeed({ directory, version, channel = 'stable', privatePem, artifacts }) {
    if (!VERSION_PATTERN.test(version)) throw new Error('The version must look like major.minor.patch')
    if (!CHANNEL_PATTERN.test(channel)) throw new Error('The channel must be lowercase letters, digits and dashes')
    const platforms = Object.keys(artifacts)
    if (platforms.length === 0 || !platforms.every((platform) => PLATFORM_PATTERN.test(platform))) {
        throw new Error('Name each artifact as os-arch, such as linux-x64')
    }
    const privateKey = createPrivateKey(privatePem)
    const publicHex = createPublicKey(privateKey)
        .export({ format: 'der', type: 'spki' })
        .toString('hex')
        .slice(SPKI_ED25519_PREFIX.length)
    await mkdir(directory, { recursive: true })
    const described = {}
    for (const platform of platforms) {
        described[platform] = await describeArtifact(directory, version, platform, artifacts[platform])
    }
    const payload = JSON.stringify({ schema: 1, cli: { version, artifacts: described } })
    const signature = sign(null, Buffer.from(payload), privateKey).toString('hex')
    const feed = join(directory, feedFileName(channel))
    await writeFile(feed, JSON.stringify({ payload, signature }) + '\n')
    return { feed, publicHex }
}

async function main() {
    const { values } = parseArgs({
        options: {
            out: { type: 'string' },
            version: { type: 'string' },
            channel: { type: 'string', default: 'stable' },
            'key-file': { type: 'string' },
            artifact: { type: 'string', multiple: true },
        },
    })
    if (!values.out || !values.version || !values.artifact?.length) {
        throw new Error(
            'Usage: sign-test-feed.mjs --out DIR --version X.Y.Z [--channel stable] --key-file KEY.pem --artifact os-arch=PATH',
        )
    }
    const artifacts = Object.fromEntries(
        values.artifact.map((entry) => {
            const [platform, path] = entry.split('=')
            return [platform, resolve(path)]
        }),
    )
    let privatePem
    if (values['key-file']) {
        privatePem = await readFile(values['key-file'], 'utf8').catch(async (error) => {
            if (error.code !== 'ENOENT') throw error
            const generated = generateSigningKey()
            await writeFile(values['key-file'], generated.privatePem, { mode: 0o600 })
            return generated.privatePem
        })
    } else {
        throw new Error('A signing key file is required. A new one is created when the file does not exist.')
    }
    const { feed, publicHex } = await writeTestFeed({
        directory: resolve(values.out),
        version: values.version,
        channel: values.channel,
        privatePem,
        artifacts,
    })
    process.stdout.write(JSON.stringify({ feed, publicKey: publicHex }) + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
