import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { findArchives, methodName, readArchive } from './sevenzip-archive.mjs'

const USAGE = 'Usage: node infrastructure/windows-installer-audit.mjs --executable NodeStats.exe INSTALLER...'
const BYTES_PER_MIB = 1024 * 1024
const EXAMPLE_COUNT = 3

/**
 * Hexadecimal 7z method identifiers that the extractor of the NSIS installer is known to decode: Copy, LZMA2, LZMA, BCJ
 * and BCJ2. The x64 installer of 0.3.0 installs completely with BCJ2, the ARM64 filter is skipped silently.
 */
export const DECODABLE_METHODS = Object.freeze(['00', '21', '030101', '03030103', '0303011b'])

/** Smallest plausible size of the unpacked application: Electron alone unpacks to more than 200 MiB. */
export const MIN_UNPACKED_BYTES = 250 * BYTES_PER_MIB

/**
 * Files without which the installed desktop app does not run or loses its collector.
 *
 * @param {string} executable File name of the application executable, for example `NodeStats.exe`.
 * @returns {string[]} Paths inside the installer payload.
 */
export function requiredPayloadFiles(executable) {
    return [
        executable,
        'resources/app.asar',
        'resources/collector/nodestats.exe',
        'resources/collector/nodestats-overlay.exe',
        'resources/collector/PresentMon.exe',
        'resources/collector/smartmontools/smartctl.exe',
    ]
}

function undecodableProblems(files) {
    const byMethod = new Map()
    for (const { path, methods } of files)
        for (const method of methods.filter((candidate) => !DECODABLE_METHODS.includes(candidate)))
            byMethod.set(method, [...(byMethod.get(method) ?? []), path])
    return [...byMethod].map(
        ([method, paths]) =>
            `${paths.length} files use the ${methodName(method)} coder that the NSIS extractor does not decode and skips silently, for example ${paths.slice(0, EXAMPLE_COUNT).join(', ')}`,
    )
}

/**
 * Describes one application payload of an installer and lists what would keep the installed app from working.
 *
 * @typedef {object} PayloadAudit
 * @property {number} offset Position of the payload in the installer file.
 * @property {number} files Number of files in the payload.
 * @property {number} unpackedBytes Total unpacked size of the files.
 * @property {string[]} methods Names of the coders that occur in the payload.
 * @property {string[]} problems Reasons why the payload is not installable; empty for a healthy payload.
 */

/**
 * Audits the application payloads embedded in an NSIS installer by reading their 7z headers. Nothing is extracted or
 * executed. The NSIS extractor skips every file whose coder it cannot decode and still exits with zero, so the only
 * reliable check is to read the coders of every file.
 *
 * @param {Buffer} installer Content of the installer file.
 * @param {{ executable: string, requiredFiles?: readonly string[], minimumBytes?: number }} options The application
 *   executable name, the files that must be present and the smallest accepted unpacked size.
 * @returns {PayloadAudit[]} One audit per embedded 7z archive; empty when the installer holds none.
 * @throws {Error} When an archive header cannot be read.
 */
export function auditPayloads(
    installer,
    { executable, requiredFiles = requiredPayloadFiles(executable), minimumBytes = MIN_UNPACKED_BYTES },
) {
    return findArchives(installer).map((offset) => {
        const files = readArchive(installer, offset).filter(({ directory }) => !directory)
        const unpackedBytes = files.reduce((sum, { size }) => sum + size, 0)
        const paths = new Set(files.map(({ path }) => path))
        const problems = [
            ...requiredFiles.filter((path) => !paths.has(path)).map((path) => `${path} is missing from the payload`),
            ...undecodableProblems(files),
            ...(unpackedBytes < minimumBytes
                ? [
                      `the payload unpacks to ${Math.round(unpackedBytes / BYTES_PER_MIB)} MiB, below the minimum of ${Math.round(minimumBytes / BYTES_PER_MIB)} MiB`,
                  ]
                : []),
        ]
        const methods = [...new Set(files.flatMap((file) => file.methods))].map(methodName).sort()
        return { offset, files: files.length, unpackedBytes, methods, problems }
    })
}

/**
 * Asserts that a Windows installer lays down every file of the application when it runs silently.
 *
 * @param {string} path Path of the installer `.exe`.
 * @param {{ executable: string, requiredFiles?: readonly string[], minimumBytes?: number }} options See
 *   {@link auditPayloads}.
 * @returns {PayloadAudit[]} The audited payloads.
 * @throws {Error} When the installer has no payload or a payload is incomplete or not decodable by the installer.
 */
export function assertInstallableInstaller(path, options) {
    const audits = auditPayloads(readFileSync(path), options)
    if (audits.length === 0) throw new Error(`${path} holds no 7z application payload`)
    const problems = audits.flatMap((audit) => audit.problems)
    if (problems.length > 0) throw new Error(`${path} would not install completely:\n  ${problems.join('\n  ')}`)
    return audits
}

/**
 * Reads the command line of the audit script.
 *
 * @param {readonly string[]} args Arguments after the script name.
 * @returns {{ executable: string, paths: string[] }} The executable name and the installers to audit.
 * @throws {Error} When the executable name or the installer paths are missing.
 */
export function parseAuditArguments(args) {
    const flag = args.indexOf('--executable')
    const executable = args[flag + 1]
    const paths = args.filter((_, index) => flag === -1 || (index !== flag && index !== flag + 1))
    if (flag === -1 || executable === undefined || paths.length === 0) throw new Error(USAGE)
    return { executable, paths: paths.map((path) => resolve(path)) }
}

/**
 * Audits the installers named on the command line and prints what each payload holds.
 *
 * @param {readonly string[]} [args] Command line, see {@link parseAuditArguments}.
 * @throws {Error} When an installer would not install completely.
 */
export function auditMain(args = process.argv.slice(2)) {
    const { executable, paths } = parseAuditArguments(args)
    for (const path of paths)
        for (const { offset, files, unpackedBytes, methods } of assertInstallableInstaller(path, { executable }))
            console.log(
                `${path}: payload at ${offset}, ${files} files, ${Math.round(unpackedBytes / BYTES_PER_MIB)} MiB, coders ${methods.join(' + ')}`,
            )
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    try {
        auditMain()
    } catch (error) {
        console.error(error.message)
        process.exitCode = 1
    }
}
