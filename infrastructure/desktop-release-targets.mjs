import { basename, join } from 'node:path'

/**
 * Describes one installer of the desktop release: which Rust triple the collector is built for, how it is built on a
 * macOS arm64 host, how the bundled smartctl is produced and which electron-builder target packs the application.
 *
 * @typedef {object} ReleaseTarget
 * @property {string} name Release name such as `linux-arm64`, also used in the artifact name.
 * @property {'macos' | 'windows' | 'linux'} os Operating system of the installer.
 * @property {'x64' | 'arm64'} arch CPU architecture of the installer.
 * @property {string} triple Rust target triple the collector and the overlay are built for.
 * @property {string} [linkerTarget] Target passed to cargo-zigbuild when it differs from the triple (glibc baseline).
 * @property {'build' | 'zigbuild'} cargo Cargo subcommand that produces the binaries.
 * @property {'mac' | 'win' | 'linux'} builderPlatform electron-builder platform key.
 * @property {string} builderTarget electron-builder target, `dmg`, `nsis` or `tar.gz`.
 * @property {'dmg' | 'exe' | 'tar.gz'} extension File extension of the installer.
 * @property {{ kind: 'native' } | { kind: 'darwin', arch: string, host: string } | { kind: 'zig', target: string, host: string } | { kind: 'windows' }} smartctl How the bundled smartctl is produced.
 * @property {boolean} presentMon Whether PresentMon is bundled next to the collector.
 */

/** Glibc baseline of the Linux binaries, matching the oldest distribution the agent supports. */
const GLIBC_BASELINE = '2.28'

/** @type {readonly ReleaseTarget[]} */
export const RELEASE_TARGETS = Object.freeze([
    {
        name: 'macos-arm64',
        os: 'macos',
        arch: 'arm64',
        triple: 'aarch64-apple-darwin',
        cargo: 'build',
        builderPlatform: 'mac',
        builderTarget: 'dmg',
        extension: 'dmg',
        smartctl: { kind: 'native' },
        presentMon: false,
    },
    {
        name: 'macos-x64',
        os: 'macos',
        arch: 'x64',
        triple: 'x86_64-apple-darwin',
        cargo: 'build',
        builderPlatform: 'mac',
        builderTarget: 'dmg',
        extension: 'dmg',
        smartctl: { kind: 'darwin', arch: 'x86_64', host: 'x86_64-apple-darwin' },
        presentMon: false,
    },
    {
        name: 'windows-x64',
        os: 'windows',
        arch: 'x64',
        triple: 'x86_64-pc-windows-gnu',
        cargo: 'build',
        builderPlatform: 'win',
        builderTarget: 'nsis',
        extension: 'exe',
        smartctl: { kind: 'windows' },
        presentMon: true,
    },
    {
        name: 'windows-arm64',
        os: 'windows',
        arch: 'arm64',
        triple: 'aarch64-pc-windows-gnullvm',
        cargo: 'zigbuild',
        builderPlatform: 'win',
        builderTarget: 'nsis',
        extension: 'exe',
        smartctl: { kind: 'windows' },
        presentMon: true,
    },
    {
        name: 'linux-x64',
        os: 'linux',
        arch: 'x64',
        triple: 'x86_64-unknown-linux-gnu',
        linkerTarget: `x86_64-unknown-linux-gnu.${GLIBC_BASELINE}`,
        cargo: 'zigbuild',
        builderPlatform: 'linux',
        builderTarget: 'tar.gz',
        extension: 'tar.gz',
        smartctl: { kind: 'zig', target: `x86_64-linux-gnu.${GLIBC_BASELINE}`, host: 'x86_64-linux-gnu' },
        presentMon: false,
    },
    {
        name: 'linux-arm64',
        os: 'linux',
        arch: 'arm64',
        triple: 'aarch64-unknown-linux-gnu',
        linkerTarget: `aarch64-unknown-linux-gnu.${GLIBC_BASELINE}`,
        cargo: 'zigbuild',
        builderPlatform: 'linux',
        builderTarget: 'tar.gz',
        extension: 'tar.gz',
        smartctl: { kind: 'zig', target: `aarch64-linux-gnu.${GLIBC_BASELINE}`, host: 'aarch64-linux-gnu' },
        presentMon: false,
    },
])

/**
 * Looks up release targets by name.
 *
 * @param {readonly string[]} names Requested names; an empty list selects every target.
 * @returns {ReleaseTarget[]} The selected targets in release order.
 * @throws {Error} When a name is unknown.
 */
export function selectTargets(names) {
    if (names.length === 0) return [...RELEASE_TARGETS]
    const unknown = names.filter((name) => !RELEASE_TARGETS.some((target) => target.name === name))
    if (unknown.length > 0)
        throw new Error(
            `Unknown desktop target ${unknown.join(', ')}; use ${RELEASE_TARGETS.map(({ name }) => name).join(', ')}`,
        )
    return RELEASE_TARGETS.filter((target) => names.includes(target.name))
}

/**
 * File name of the installer on the Downloads page.
 *
 * @param {string} version Desktop version without a leading `v`.
 * @param {ReleaseTarget} target Release target.
 * @returns {string} For example `nodestats-desktop-0.3.0-linux-arm64.tar.gz`.
 */
export function artifactFile(version, target) {
    return `nodestats-desktop-${version}-${target.name}.${target.extension}`
}

/**
 * electron-builder artifact name template that produces exactly {@link artifactFile} for the target.
 *
 * @param {ReleaseTarget} target Release target.
 * @returns {string} The template with the `version` and `ext` placeholders.
 */
export function artifactTemplate(target) {
    return `nodestats-desktop-\${version}-${target.os}-\${arch}.\${ext}`
}

/**
 * Command line flags that make electron-builder pack one target and name its installer.
 *
 * @param {ReleaseTarget} target Release target.
 * @returns {string[]} The flags after the shared `--config` and `--publish never` flags.
 */
export function builderArguments(target) {
    return [
        `--${target.builderPlatform}`,
        target.builderTarget,
        `--${target.arch}`,
        `-c.${target.builderPlatform}.artifactName=${artifactTemplate(target)}`,
    ]
}

/**
 * Cargo arguments that build one crate of the collector set for the target.
 *
 * @param {ReleaseTarget} target Release target.
 * @param {string} manifest Path of the crate's `Cargo.toml`.
 * @param {string} targetDirectory Cargo target directory.
 * @returns {string[]} The arguments after `cargo`.
 */
export function cargoArguments(target, manifest, targetDirectory) {
    return [
        target.cargo,
        '--release',
        '--locked',
        '--target',
        target.linkerTarget ?? target.triple,
        '--manifest-path',
        manifest,
        '--target-dir',
        targetDirectory,
    ]
}

/**
 * Executable file name for a binary on the target.
 *
 * @param {ReleaseTarget} target Release target.
 * @param {string} name Binary name without extension.
 * @returns {string} The name with `.exe` on Windows.
 */
export function executableName(target, name) {
    return target.os === 'windows' ? `${name}.exe` : name
}

/**
 * Path of a built binary inside a cargo target directory.
 *
 * @param {ReleaseTarget} target Release target.
 * @param {string} targetDirectory Cargo target directory the crate was built into.
 * @param {string} name Binary name without extension.
 * @returns {string} The absolute path of the release binary.
 */
export function binaryPath(target, targetDirectory, name) {
    return join(targetDirectory, target.triple, 'release', executableName(target, name))
}

/**
 * Parses a build environment file of `KEY=value` lines. Empty lines are skipped and the value is everything after
 * the first equals sign, without quote handling.
 *
 * @param {string} text Content of the file.
 * @returns {Record<string, string>} The variables.
 * @throws {Error} When a line has no equals sign or an invalid name.
 */
export function parseEnvironmentFile(text) {
    const variables = {}
    for (const line of text.split(/\r?\n/).filter((entry) => entry.trim() !== '')) {
        const separator = line.indexOf('=')
        const name = line.slice(0, separator)
        if (separator < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
            throw new Error(`Invalid line in the build environment file: ${line.slice(0, 40)}`)
        variables[name] = line.slice(separator + 1)
    }
    return variables
}

/**
 * Line of a `SHA256SUMS.txt` file in the format `sha256sum --check` reads.
 *
 * @param {string} hash Lowercase hexadecimal SHA-256 digest.
 * @param {string} file Path of the file; only its base name is written.
 * @returns {string} The checksum line without a trailing newline.
 */
export function checksumLine(hash, file) {
    return `${hash}  ${basename(file)}`
}
