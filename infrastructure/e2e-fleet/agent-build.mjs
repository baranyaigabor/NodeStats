import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { generateSigningKey } from '../sign-test-feed.mjs'
import { CARGO_TARGET_DIRECTORY, PORTS, REPOSITORY_ROOT, statePath } from './config.mjs'
import { mustRun } from './process-tools.mjs'

const CARGO_VERSION_LINE = /^version = "[^"]+"$/m
const SKIPPED_SOURCE_ENTRIES = new Set(['target'])

/** The release builds of the agent, one per platform the fleet runs on. */
export const AGENT_TARGETS = {
    'macos-arm64': { cargo: ['build', '--release'], artifact: 'release/nodestats' },
    'linux-arm64': {
        cargo: ['zigbuild', '--release', '--target', 'aarch64-unknown-linux-gnu.2.31'],
        artifact: 'aarch64-unknown-linux-gnu/release/nodestats',
    },
    'linux-x64': {
        cargo: ['zigbuild', '--release', '--target', 'x86_64-unknown-linux-gnu.2.31'],
        artifact: 'x86_64-unknown-linux-gnu/release/nodestats',
    },
    'windows-x64': {
        cargo: ['build', '--release', '--target', 'x86_64-pc-windows-gnu'],
        artifact: 'x86_64-pc-windows-gnu/release/nodestats.exe',
    },
}

/**
 * The origin the agents of the bed ask for updates. Plain HTTP is only accepted for loopback, so every host
 * reaches the feed through a forwarded loopback port.
 *
 * @returns {string} The compile time update origin.
 */
export function updateOrigin() {
    return `http://127.0.0.1:${PORTS.feed}`
}

/**
 * Creates the update signing key of the bed when it does not exist yet.
 *
 * @returns {{ privatePem: string, publicHex: string }} The private key as PEM and the raw public key in hex.
 */
export function ensureSigningKey() {
    const pemFile = statePath('keys', 'update.pem')
    const hexFile = statePath('keys', 'update.pub.hex')
    if (existsSync(pemFile) && existsSync(hexFile)) {
        return { privatePem: readFileSync(pemFile, 'utf8'), publicHex: readFileSync(hexFile, 'utf8').trim() }
    }
    const generated = generateSigningKey()
    mkdirSync(statePath('keys'), { recursive: true })
    writeFileSync(pemFile, generated.privatePem, { mode: 0o600 })
    writeFileSync(hexFile, generated.publicHex)
    return generated
}

/**
 * Path of a built agent binary of the bed.
 *
 * @param {string} platform Platform id such as `linux-arm64`.
 * @param {string} version Agent version.
 * @returns {string} The path inside the state directory.
 */
export function agentBinaryPath(platform, version) {
    return statePath('bin', version, platform, platform.startsWith('windows') ? 'nodestats.exe' : 'nodestats')
}

/**
 * Version of the agent crate of this checkout.
 *
 * @returns {string} The manifest version.
 */
export function crateVersion() {
    return readCrateVersion(join(REPOSITORY_ROOT, 'client'))
}

function readCrateVersion(clientDirectory) {
    const manifest = readFileSync(join(clientDirectory, 'Cargo.toml'), 'utf8')
    const match = manifest.match(CARGO_VERSION_LINE)
    if (!match) throw new Error('The client manifest has no version line')
    return match[0].slice('version = "'.length, -1)
}

function sourceFor(version) {
    const original = join(REPOSITORY_ROOT, 'client')
    if (readCrateVersion(original) === version) return original
    const copy = statePath('src', `client-${version}`)
    cpSync(original, copy, { recursive: true, filter: (path) => !SKIPPED_SOURCE_ENTRIES.has(path.split('/').pop()) })
    const manifest = join(copy, 'Cargo.toml')
    writeFileSync(manifest, readFileSync(manifest, 'utf8').replace(CARGO_VERSION_LINE, `version = "${version}"`))
    return copy
}

function buildEnvironment() {
    const environment = {
        ...process.env,
        PATH: `${join(homedir(), '.cargo', 'bin')}:${process.env.PATH}`,
        CARGO_TARGET_DIR: CARGO_TARGET_DIRECTORY,
        CARGO_BUILD_JOBS: '4',
        NODESTATS_UPDATE_PUBLIC_KEY: ensureSigningKey().publicHex,
        NODESTATS_UPDATE_ORIGIN: updateOrigin(),
    }
    for (const name of Object.keys(environment)) {
        if (/^(CC|CFLAGS)_x86_64_unknown_linux_gnu$/.test(name)) delete environment[name]
    }
    return environment
}

/**
 * Builds the agent for one platform and stores the binary in the state directory.
 * A version other than the one in the manifest is built from a patched copy of the sources, which is how the
 * newer release of the update flow is made.
 *
 * @param {string} platform Platform id, a key of `AGENT_TARGETS`.
 * @param {string} [version] Version to build. The manifest version is used when omitted.
 * @returns {string} The path of the built binary.
 */
export function buildAgent(platform, version = crateVersion()) {
    const target = AGENT_TARGETS[platform]
    if (!target) throw new Error(`Unknown platform ${platform}`)
    const destination = agentBinaryPath(platform, version)
    const source = sourceFor(version)
    mustRun('cargo', target.cargo, { cwd: source, env: buildEnvironment(), stdio: 'inherit' })
    mkdirSync(join(destination, '..'), { recursive: true })
    cpSync(join(CARGO_TARGET_DIRECTORY, target.artifact), destination)
    return destination
}
