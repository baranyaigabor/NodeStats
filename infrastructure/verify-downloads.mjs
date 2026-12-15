/**
 * Release check of the website downloads. It derives the files the Downloads page offers from the page's own
 * file list, then checks that every file exists in the downloads directory and matches the checksum list of its
 * release.
 * @module
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
    checksummedGroups,
    downloadsManifest,
    KUBERNETES_MANIFEST_FILE,
} from '../frontend/src/app/(main)/downloads/download-files.ts'
import { collectorRelease, desktopRelease } from '../frontend/src/lib/collector-release.ts'

/** Name of the signed desktop update feed that sits next to the desktop installers. */
export const DESKTOP_FEED_FILE = 'nodestats-desktop-updates-v1.json'
const DESKTOP_FILE_PREFIX = 'nodestats-desktop-'
const DEFAULT_DIRECTORY = fileURLToPath(new URL('../frontend/public/downloads/', import.meta.url))
const SCOPES = ['all', 'cli', 'desktop']
const COLLECTOR_RELEASE_PATTERN = /^\d+\.\d+\.\d+-[0-9a-f]{12}$/
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/
const CHECKSUM_LINE_PATTERN = /^([0-9a-f]{64}) [ *](.+)$/i
const CURRENT_DIRECTORY_PREFIX = /^\.\//
const EXIT_PROBLEMS = 1
const EXIT_USAGE = 2
const SHORT_HASH_LENGTH = 12

const USAGE = [
    'Usage: node infrastructure/verify-downloads.mjs [options]',
    '  --dir <path>                 Downloads directory (default frontend/public/downloads)',
    '  --scope all|cli|desktop      Files to check (default all)',
    '  --release <version-rev>      Agent release of the manual mode (default: collector-release.ts)',
    '  --desktop-release <version>  Desktop version of the manual mode (default: collector-release.ts)',
    '  --published-version <ver>    Check the file names of a release published on GitHub instead',
].join('\n')

/**
 * Reads a checksum list in the `sha256sum` format.
 * @param {string} text Content of the list.
 * @returns {{ entries: Map<string, string>, problems: string[] }} Lowercase hash by file name, and the lines that
 *   are neither blank nor valid, or that name a file twice with different hashes.
 */
export function parseChecksums(text) {
    const entries = new Map()
    const problems = []
    text.split(/\r?\n/).forEach((line, index) => {
        if (line.trim() === '') return
        const match = CHECKSUM_LINE_PATTERN.exec(line)
        if (!match) {
            problems.push(`line ${index + 1} is not a SHA-256 checksum entry: ${line}`)
            return
        }
        const file = match[2].replace(CURRENT_DIRECTORY_PREFIX, '')
        const hash = match[1].toLowerCase()
        if (entries.has(file) && entries.get(file) !== hash)
            problems.push(`${file} is listed twice with different hashes`)
        entries.set(file, hash)
    })
    return { entries, problems }
}

/**
 * Hashes a file without loading it into memory.
 * @param {string} path File to hash.
 * @returns {Promise<string>} Lowercase hex SHA-256 digest.
 */
export async function sha256Of(path) {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    return hash.digest('hex')
}

async function regularFileSize(path) {
    try {
        const info = await stat(path)
        return info.isFile() ? info.size : undefined
    } catch (cause) {
        if (cause.code === 'ENOENT') return undefined
        throw cause
    }
}

async function readChecksums(directory, checksumFile, label) {
    const path = join(directory, checksumFile)
    if ((await regularFileSize(path)) === undefined)
        return { problems: [`${label}: checksum list ${checksumFile} is missing in ${directory}`] }
    const { entries, problems } = parseChecksums(await readFile(path, 'utf8'))
    return { entries, problems: problems.map((problem) => `${label}: ${checksumFile} ${problem}`) }
}

async function verifyFile(directory, file, label, checksumFile, entries) {
    const size = await regularFileSize(join(directory, file))
    if (size === undefined) return { problem: `${label}: ${file} is missing in ${directory}` }
    if (size === 0) return { problem: `${label}: ${file} is empty` }
    if (entries === undefined) return { checked: undefined }
    const expected = entries.get(file)
    if (expected === undefined) return { problem: `${label}: ${file} is not listed in ${checksumFile}` }
    const actual = await sha256Of(join(directory, file))
    if (actual !== expected)
        return {
            problem: `${label}: checksum mismatch for ${file}: the file is ${actual} but ${checksumFile} lists ${expected}`,
        }
    return { checked: { file, sha256: actual, size } }
}

/**
 * Checks one group of downloads against the checksum list that covers it.
 * @param {string} directory Downloads directory.
 * @param {string} label Name of the group, used in the messages.
 * @param {{ files: readonly string[], checksumFile: string }} group Files and their checksum list.
 * @returns {Promise<{ checked: { file: string, sha256: string, size: number }[], problems: string[] }>} The files
 *   that match and every problem found.
 */
export async function verifyGroup(directory, label, group) {
    const { entries, problems } = await readChecksums(directory, group.checksumFile, label)
    const checked = []
    for (const file of group.files) {
        const result = await verifyFile(directory, file, label, group.checksumFile, entries)
        if (result.problem) problems.push(result.problem)
        else if (result.checked) checked.push(result.checked)
    }
    return { checked, problems }
}

/**
 * Finds desktop files in the downloads directory that the page does not offer, such as the installers of an
 * earlier desktop release. They would be served and shipped in the production image although nothing links them.
 * @param {string} directory Downloads directory.
 * @param {{ files: readonly string[], checksumFile: string }} group The desktop files of the release and their
 *   checksum list.
 * @returns {Promise<string[]>} Sorted names of the stale files, empty when the directory does not exist.
 */
export async function findStaleDesktopFiles(directory, group) {
    const offered = new Set([...group.files, group.checksumFile, DESKTOP_FEED_FILE])
    let names
    try {
        names = await readdir(directory)
    } catch (cause) {
        if (cause.code === 'ENOENT') return []
        throw cause
    }
    return names.filter((name) => name.startsWith(DESKTOP_FILE_PREFIX) && !offered.has(name)).sort()
}

async function verifyStaticFile(directory, file, label) {
    const size = await regularFileSize(join(directory, file))
    if (size === undefined) return { checked: [], problems: [`${label}: ${file} is missing in ${directory}`] }
    if (size === 0) return { checked: [], problems: [`${label}: ${file} is empty`] }
    return { checked: [{ file, sha256: await sha256Of(join(directory, file)), size }], problems: [] }
}

/**
 * Checks the downloads the page offers for a release.
 * @param {object} options What to check.
 * @param {string} options.directory Downloads directory.
 * @param {'all' | 'cli' | 'desktop'} [options.scope] Which files to check, `all` by default. The agent scope also
 *   covers the Kubernetes manifest the page links.
 * @param {{ publishedCliVersion?: string, collectorRelease: string, desktopRelease: string }} options.source
 *   The release the page is built for.
 * @returns {Promise<{ checked: { file: string, sha256: string, size: number }[], problems: string[] }>} Every file
 *   that matches and every problem found.
 */
export async function verifyDownloads({ directory, scope = 'all', source }) {
    const groups = checksummedGroups(downloadsManifest(source))
    const results = []
    if (scope !== 'desktop') {
        results.push(await verifyGroup(directory, 'cli', groups.cli))
        results.push(await verifyStaticFile(directory, KUBERNETES_MANIFEST_FILE, 'cli'))
    }
    if (scope !== 'cli') {
        results.push(await verifyGroup(directory, 'desktop', groups.desktop))
        const stale = await findStaleDesktopFiles(directory, groups.desktop)
        results.push({
            checked: [],
            problems: stale.map(
                (file) => `desktop: ${file} is not offered by the page and must be removed from ${directory}`,
            ),
        })
    }
    return {
        checked: results.flatMap((result) => result.checked),
        problems: results.flatMap((result) => result.problems),
    }
}

function parseOptions(argv) {
    const { values } = parseArgs({
        args: argv,
        options: {
            dir: { type: 'string', default: DEFAULT_DIRECTORY },
            scope: { type: 'string', default: 'all' },
            release: { type: 'string', default: collectorRelease },
            'desktop-release': { type: 'string', default: desktopRelease },
            'published-version': { type: 'string' },
        },
    })
    if (!SCOPES.includes(values.scope)) throw new Error(`--scope must be one of ${SCOPES.join(', ')}`)
    if (!COLLECTOR_RELEASE_PATTERN.test(values.release))
        throw new Error('--release must look like 0.3.0-0123456789ab (version, dash, 12 hex characters)')
    if (!VERSION_PATTERN.test(values['desktop-release'])) throw new Error('--desktop-release must look like 0.3.0')
    const published = values['published-version']
    if (published !== undefined && !VERSION_PATTERN.test(published))
        throw new Error('--published-version must look like 0.3.0')
    return {
        directory: resolve(values.dir),
        scope: values.scope,
        source: {
            publishedCliVersion: published,
            collectorRelease: values.release,
            desktopRelease: values['desktop-release'],
        },
    }
}

/**
 * Runs the check from the command line and prints the result.
 * @param {string[]} argv Command line arguments without the node and script paths.
 * @param {{ log: (line: string) => void, error: (line: string) => void }} [output] Where the lines go.
 * @returns {Promise<number>} Exit code: 0 when every file matches, 1 when a file is missing or wrong, 2 for bad usage.
 */
export async function main(argv, output = console) {
    let options
    try {
        options = parseOptions(argv)
    } catch (cause) {
        output.error(`${cause.message}\n${USAGE}`)
        return EXIT_USAGE
    }
    const { checked, problems } = await verifyDownloads(options)
    for (const { file, sha256, size } of checked)
        output.log(`ok  ${sha256.slice(0, SHORT_HASH_LENGTH)}  ${size} bytes  ${file}`)
    for (const problem of problems) output.error(`FAIL  ${problem}`)
    if (problems.length > 0) {
        output.error(`${problems.length} problem(s), ${checked.length} file(s) verified in ${options.directory}`)
        return EXIT_PROBLEMS
    }
    output.log(
        `All ${checked.length} downloads of scope ${options.scope} exist and match their checksums in ${options.directory}`,
    )
    return 0
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = await main(process.argv.slice(2))
}
