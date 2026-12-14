/**
 * Release check of the signed desktop update feed. It verifies the Ed25519 signature with the public key the
 * clients embed, then checks that the feed lists exactly the desktop installers the Downloads page links and that
 * every entry matches the installer on disk and the checksum list of the release.
 * @module
 */

import { createPublicKey, verify } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { checksummedGroups, downloadsManifest } from '../frontend/src/app/(main)/downloads/download-files.ts'
import { collectorRelease, desktopRelease } from '../frontend/src/lib/collector-release.ts'
import { parseChecksums, sha256Of } from './verify-downloads.mjs'

const DEFAULT_DIRECTORY = fileURLToPath(new URL('../frontend/public/downloads/', import.meta.url))
const DEFAULT_FEED_FILE = 'nodestats-desktop-updates-v1.json'
const MAX_FEED_BYTES = 32 * 1024
const ED25519_SPKI_PREFIX = '302a300506032b6570032100'
const PUBLIC_KEY_PATTERN = /^[0-9a-f]{64}$/i
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/
const TARGET_PATTERN = /-(macos|windows|linux)-(x64|arm64)\.[a-z.]+$/
const SIGNATURE_PATTERN = /^[0-9a-f]{128}$/i
const SHORT_HASH_LENGTH = 12
const EXIT_PROBLEMS = 1
const EXIT_USAGE = 2

const USAGE = [
    'Usage: node infrastructure/verify-update-feed.mjs [options]',
    '  --dir <path>               Downloads directory (default frontend/public/downloads)',
    '  --feed <file>              Feed file name inside the directory (default nodestats-desktop-updates-v1.json)',
    '  --public-key <hex>         Ed25519 public key, 64 hex characters (default $NODESTATS_UPDATE_PUBLIC_KEY)',
    '  --desktop-release <ver>    Desktop version the feed must announce (default: collector-release.ts)',
].join('\n')

/**
 * Wraps a raw Ed25519 public key so Node can verify with it.
 * @param {string} hex The 32-byte public key as 64 hexadecimal characters.
 * @returns {import('node:crypto').KeyObject} The public key object.
 */
function publicKeyOf(hex) {
    return createPublicKey({ key: Buffer.from(ED25519_SPKI_PREFIX + hex, 'hex'), format: 'der', type: 'spki' })
}

async function readEnvelope(path) {
    const info = await stat(path).catch((cause) => (cause.code === 'ENOENT' ? undefined : Promise.reject(cause)))
    if (!info?.isFile()) return { problem: `the feed ${path} is missing` }
    if (info.size > MAX_FEED_BYTES) return { problem: `the feed is larger than ${MAX_FEED_BYTES} bytes` }
    try {
        const envelope = JSON.parse(await readFile(path, 'utf8'))
        if (typeof envelope?.payload !== 'string' || !SIGNATURE_PATTERN.test(envelope?.signature ?? ''))
            return { problem: 'the feed is not a signed envelope with a payload and a 64-byte hex signature' }
        return { envelope }
    } catch {
        return { problem: 'the feed is not valid JSON' }
    }
}

function readPayload(envelope, publicKey) {
    const signed = verify(null, Buffer.from(envelope.payload), publicKey, Buffer.from(envelope.signature, 'hex'))
    if (!signed) return { problem: 'the signature does not verify with the given public key' }
    try {
        return { payload: JSON.parse(envelope.payload) }
    } catch {
        return { problem: 'the signed payload is not valid JSON' }
    }
}

async function verifyEntry({ directory, file, target, entry, listed, checksumFile }) {
    if (entry === undefined) return { problem: `the feed has no entry for ${target}` }
    if (entry.file !== file) return { problem: `the feed names ${entry.file} for ${target} but the page links ${file}` }
    const path = join(directory, file)
    const info = await stat(path).catch((cause) => (cause.code === 'ENOENT' ? undefined : Promise.reject(cause)))
    if (!info?.isFile()) return { problem: `${file} is missing in ${directory}` }
    if (entry.size !== info.size)
        return { problem: `the feed lists ${entry.size} bytes for ${file} but the file has ${info.size}` }
    const actual = await sha256Of(path)
    if (entry.sha256 !== actual)
        return { problem: `the feed lists ${entry.sha256} for ${file} but the file is ${actual}` }
    if (listed !== undefined && listed !== actual)
        return { problem: `${checksumFile} lists ${listed} for ${file} but the file is ${actual}` }
    return { checked: { file, sha256: actual, size: info.size } }
}

/**
 * Verifies a signed desktop update feed against the installers of a release.
 * @param {object} options What to check.
 * @param {string} options.directory Downloads directory holding the feed and the installers.
 * @param {string} options.publicKey Ed25519 public key as 64 hexadecimal characters.
 * @param {string} options.desktopRelease Desktop version the feed must announce.
 * @param {string} options.collectorRelease Agent release the page is built for, needed to derive the page files.
 * @param {string} [options.feedFile] Feed file name, the desktop feed by default.
 * @returns {Promise<{ checked: { file: string, sha256: string, size: number }[], problems: string[] }>} Every
 *   installer the feed describes correctly and every problem found.
 */
export async function verifyUpdateFeed(options) {
    const { directory, publicKey, feedFile = DEFAULT_FEED_FILE } = options
    const fail = (problem) => ({ checked: [], problems: [problem] })
    if (!PUBLIC_KEY_PATTERN.test(publicKey ?? '')) return fail('the public key must be 64 hexadecimal characters')
    const read = await readEnvelope(join(directory, feedFile))
    if (read.problem) return fail(read.problem)
    const signed = readPayload(read.envelope, publicKeyOf(publicKey))
    if (signed.problem) return fail(signed.problem)
    const { payload } = signed
    const group = checksummedGroups(
        downloadsManifest({ collectorRelease: options.collectorRelease, desktopRelease: options.desktopRelease }),
    ).desktop
    const problems = []
    if (payload.schema !== 1) problems.push(`the feed schema is ${payload.schema} instead of 1`)
    if (payload.desktop?.version !== options.desktopRelease)
        problems.push(`the feed announces ${payload.desktop?.version} instead of ${options.desktopRelease}`)
    const checksumPath = join(directory, group.checksumFile)
    const checksums = await readFile(checksumPath, 'utf8')
        .then((text) => parseChecksums(text).entries)
        .catch((cause) => (cause.code === 'ENOENT' ? undefined : Promise.reject(cause)))
    if (checksums === undefined) problems.push(`checksum list ${group.checksumFile} is missing in ${directory}`)
    const artifacts = payload.desktop?.artifacts ?? {}
    const targets = group.files.map((file) => TARGET_PATTERN.exec(file).slice(1, 3).join('-'))
    const extra = Object.keys(artifacts).filter((target) => !targets.includes(target))
    if (extra.length > 0) problems.push(`the feed lists targets the page does not offer: ${extra.join(', ')}`)
    const checked = []
    for (const [index, file] of group.files.entries()) {
        const target = targets[index]
        const result = await verifyEntry({
            directory,
            file,
            target,
            entry: artifacts[target],
            listed: checksums?.get(file),
            checksumFile: group.checksumFile,
        })
        if (result.problem) problems.push(result.problem)
        else checked.push(result.checked)
    }
    return { checked, problems }
}

function parseOptions(argv, environment) {
    const { values } = parseArgs({
        args: argv,
        options: {
            dir: { type: 'string', default: DEFAULT_DIRECTORY },
            feed: { type: 'string', default: DEFAULT_FEED_FILE },
            'public-key': { type: 'string', default: environment.NODESTATS_UPDATE_PUBLIC_KEY },
            'desktop-release': { type: 'string', default: desktopRelease },
        },
    })
    if (!PUBLIC_KEY_PATTERN.test(values['public-key'] ?? ''))
        throw new Error('--public-key (or NODESTATS_UPDATE_PUBLIC_KEY) must be 64 hexadecimal characters')
    if (!VERSION_PATTERN.test(values['desktop-release'])) throw new Error('--desktop-release must look like 0.3.0')
    return {
        directory: resolve(values.dir),
        feedFile: values.feed,
        publicKey: values['public-key'],
        desktopRelease: values['desktop-release'],
        collectorRelease,
    }
}

/**
 * Runs the feed check from the command line and prints the result.
 * @param {string[]} argv Command line arguments without the node and script paths.
 * @param {{ log: (line: string) => void, error: (line: string) => void }} [output] Where the lines go.
 * @param {Record<string, string | undefined>} [environment] Environment holding the default public key.
 * @returns {Promise<number>} Exit code: 0 when the feed is valid, 1 when it is not, 2 for bad usage.
 */
export async function main(argv, output = console, environment = process.env) {
    let options
    try {
        options = parseOptions(argv, environment)
    } catch (cause) {
        output.error(`${cause.message}\n${USAGE}`)
        return EXIT_USAGE
    }
    const { checked, problems } = await verifyUpdateFeed(options)
    for (const { file, sha256, size } of checked)
        output.log(`ok  ${sha256.slice(0, SHORT_HASH_LENGTH)}  ${size} bytes  ${file}`)
    for (const problem of problems) output.error(`FAIL  ${problem}`)
    if (problems.length > 0) {
        output.error(`${problems.length} problem(s) in ${join(options.directory, options.feedFile)}`)
        return EXIT_PROBLEMS
    }
    output.log(
        `${options.feedFile} is signed by the given key and describes ${checked.length} installer(s) of ${options.desktopRelease}`,
    )
    return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = await main(process.argv.slice(2))
}
