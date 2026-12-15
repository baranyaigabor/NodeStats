import { execFile } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { MACHO_ARCHITECTURE, asarEntries, machOArchitectures, readBytes } from './macho.mjs'

const run = promisify(execFile)
const USAGE = 'Usage: node infrastructure/macos-package-audit.mjs --arch arm64|x64 PATH...'

/**
 * One Mach-O file found in a macOS package.
 *
 * @typedef {object} MachOFile
 * @property {string} path Path relative to the audited root; a file inside an `.asar` archive reads
 *   `Contents/Resources/app.asar!module/addon.node`.
 * @property {string[]} architectures Sorted architecture names of the file.
 */

function describe(path, header) {
    const architectures = machOArchitectures(header)
    return architectures === null ? [] : [{ path, architectures }]
}

function auditArchive(archive, label) {
    return asarEntries(archive).flatMap(({ path, offset, size }) =>
        size < 8 ? [] : describe(`${label}!${path}`, readBytes(archive, offset)),
    )
}

function auditDirectory(directory, root) {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const path = join(directory, entry.name)
        if (entry.isSymbolicLink()) return []
        if (entry.isDirectory()) return auditDirectory(path, root)
        if (!entry.isFile()) return []
        const label = relative(root, path)
        return [...describe(label, readBytes(path)), ...(entry.name.endsWith('.asar') ? auditArchive(path, label) : [])]
    })
}

/**
 * Lists every Mach-O file of an application bundle, including the ones packed inside `.asar` archives, together with
 * its architectures. The files are only read, never executed.
 *
 * @param {string} bundle Path of an `.app` directory.
 * @returns {MachOFile[]} The Mach-O files in path order.
 */
export function listMachOFiles(bundle) {
    return auditDirectory(bundle, bundle).sort((left, right) => left.path.localeCompare(right.path))
}

/**
 * Names the Mach-O architecture a release target must contain.
 *
 * @param {'arm64' | 'x64'} arch CPU architecture of the release target.
 * @returns {string} `arm64` or `x86_64`.
 * @throws {Error} When the architecture is not one of the release architectures.
 */
export function expectedMachOArchitecture(arch) {
    const expected = MACHO_ARCHITECTURE[arch]
    if (expected === undefined) throw new Error(`Unknown package architecture ${arch}`)
    return expected
}

/**
 * Finds the Mach-O files of a bundle that are not built for exactly the expected architecture. A universal binary
 * counts as a violation: a package of one architecture must not carry code of another one.
 *
 * @param {readonly MachOFile[]} files Result of {@link listMachOFiles}.
 * @param {'arm64' | 'x64'} arch CPU architecture of the release target.
 * @returns {MachOFile[]} The offending files.
 */
export function foreignMachOFiles(files, arch) {
    const expected = expectedMachOArchitecture(arch)
    return files.filter(({ architectures }) => architectures.length !== 1 || architectures[0] !== expected)
}

/**
 * Asserts that every Mach-O file of a bundle is native to the release target.
 *
 * @param {string} bundle Path of an `.app` directory.
 * @param {'arm64' | 'x64'} arch CPU architecture of the release target.
 * @returns {MachOFile[]} The audited Mach-O files.
 * @throws {Error} When the bundle holds no Mach-O file at all, or a file of another architecture.
 */
export function assertNativeBundle(bundle, arch) {
    const files = listMachOFiles(bundle)
    if (files.length === 0) throw new Error(`${bundle} contains no Mach-O file; the audit looked at the wrong path`)
    const foreign = foreignMachOFiles(files, arch)
    if (foreign.length > 0) {
        const list = foreign.map(({ path, architectures }) => `${path} (${architectures.join(', ')})`).join('\n  ')
        throw new Error(`The ${arch} package contains code of another architecture:\n  ${list}`)
    }
    return files
}

function findBundle(directory) {
    const bundles = readdirSync(directory).filter((name) => name.endsWith('.app'))
    if (bundles.length !== 1) throw new Error(`Expected exactly one .app in ${directory}, found ${bundles.length}`)
    return join(directory, bundles[0])
}

async function withMountedImage(image, audit) {
    const mount = mkdtempSync(join(tmpdir(), 'nodestats-audit-'))
    await run('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', '-noverify', '-mountpoint', mount, image])
    try {
        return audit(findBundle(mount))
    } finally {
        await run('/usr/bin/hdiutil', ['detach', '-force', mount])
        rmSync(mount, { recursive: true, force: true })
    }
}

/**
 * Asserts that a macOS package, an `.app` directory or a `.dmg` image, holds only code native to the target. The image
 * is mounted read-only for the check and detached afterwards.
 *
 * @param {string} path Path of the `.app` directory or the `.dmg` file.
 * @param {'arm64' | 'x64'} arch CPU architecture of the release target.
 * @returns {Promise<MachOFile[]>} The audited Mach-O files.
 * @throws {Error} When the package holds no Mach-O file, or a file of another architecture.
 */
export async function assertNativePackage(path, arch) {
    if (!path.endsWith('.dmg')) return assertNativeBundle(path, arch)
    return withMountedImage(path, (bundle) => assertNativeBundle(bundle, arch))
}

/**
 * Reads the command line of the audit script.
 *
 * @param {readonly string[]} args Arguments after the script name.
 * @returns {{ arch: 'arm64' | 'x64', paths: string[] }} The target architecture and the packages to audit.
 * @throws {Error} When the architecture or the package paths are missing.
 */
export function parseAuditArguments(args) {
    const flag = args.indexOf('--arch')
    const arch = args[flag + 1]
    const paths = args.filter((_, index) => flag === -1 || (index !== flag && index !== flag + 1))
    if (flag === -1 || !['arm64', 'x64'].includes(arch) || paths.length === 0) throw new Error(USAGE)
    return { arch, paths: paths.map((path) => resolve(path)) }
}

/**
 * Audits the packages named on the command line and prints the architecture of every Mach-O file found.
 *
 * @param {readonly string[]} [args] Command line, see {@link parseAuditArguments}.
 * @returns {Promise<void>} Resolves when every package is native to the target.
 * @throws {Error} When a package contains code of another architecture.
 */
export async function auditMain(args = process.argv.slice(2)) {
    const { arch, paths } = parseAuditArguments(args)
    for (const path of paths) {
        const files = await assertNativePackage(path, arch)
        console.log(`${path}: ${files.length} Mach-O files, all ${arch}`)
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    auditMain().catch((error) => {
        console.error(error.message)
        process.exitCode = 1
    })
}
