import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
    artifactFile,
    binaryPath,
    builderArguments,
    cargoArguments,
    checksumLine,
    executableName,
    parseEnvironmentFile,
    selectTargets,
} from './desktop-release-targets.mjs'
import { stagePresentMon } from './electron-presentmon.mjs'
import { prepareElectron, resolveClientCrate } from './electron.mjs'
import { assertNativePackage } from './macos-package-audit.mjs'
import { pnpmCommand } from './process.mjs'
import { stageSmartmontoolsFor } from './smartmontools-targets.mjs'
import { assertInstallableInstaller } from './windows-installer-audit.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const desktop = resolve(root, 'desktop')
const generated = resolve(desktop, '.generated')
const builderOutput = resolve(desktop, 'out')
const DEFAULT_CARGO_JOBS = '4'
const USAGE =
    'Usage: node infrastructure/desktop-release.mjs [--env-file FILE] [--output DIRECTORY] [--target NAME]... [--skip-prepare]'

/**
 * Reads the command line of the release script.
 *
 * @param {readonly string[]} args Arguments after the script name.
 * @returns {{ envFile?: string, output: string, targets: string[], skipPrepare: boolean }} The options.
 * @throws {Error} When an argument is unknown or misses its value.
 */
export function parseArguments(args) {
    const options = { output: resolve(builderOutput, 'release'), targets: [], skipPrepare: false }
    for (let index = 0; index < args.length; index += 1) {
        const flag = args[index]
        if (flag === '--skip-prepare') {
            options.skipPrepare = true
            continue
        }
        const value = args[index + 1]
        if (!['--env-file', '--output', '--target'].includes(flag) || value === undefined) throw new Error(USAGE)
        index += 1
        if (flag === '--env-file') options.envFile = resolve(value)
        else if (flag === '--output') options.output = resolve(value)
        else options.targets.push(value)
    }
    return options
}

function execute(command, args, { cwd = root, env = process.env } = {}) {
    return new Promise((accept, reject) => {
        const child = spawn(command, args, { cwd, env, stdio: 'inherit' })
        child.once('error', reject)
        child.once('close', (code) =>
            code === 0 ? accept() : reject(new Error(`${command} ${args.slice(0, 2).join(' ')} exited ${code}`)),
        )
    })
}

function cargoExecutable(source) {
    const rustup = resolve(homedir(), '.cargo', 'bin', 'cargo')
    return source.CARGO || (existsSync(rustup) ? rustup : 'cargo')
}

async function buildBinaries(target, source, cargoRoot) {
    const environment = { ...source, CARGO_BUILD_JOBS: source.CARGO_BUILD_JOBS || DEFAULT_CARGO_JOBS }
    const crates = [
        { crate: resolveClientCrate(source), binary: 'nodestats', directory: 'client' },
        { crate: 'desktop/overlay', binary: 'nodestats-overlay', directory: 'overlay' },
    ]
    const built = []
    for (const { crate, binary, directory } of crates) {
        const targetDirectory = join(cargoRoot, directory)
        await execute(
            cargoExecutable(source),
            cargoArguments(target, resolve(root, crate, 'Cargo.toml'), targetDirectory),
            { env: environment },
        )
        built.push({ binary, path: binaryPath(target, targetDirectory, binary) })
    }
    return built
}

async function stageCollector(target, binaries) {
    const collector = resolve(generated, 'collector')
    rmSync(collector, { recursive: true, force: true })
    mkdirSync(collector, { recursive: true })
    for (const { binary, path } of binaries) {
        const destination = join(collector, executableName(target, binary))
        copyFileSync(path, destination)
        chmodSync(destination, 0o755)
    }
    if (target.presentMon) await stagePresentMon(collector)
}

function sha256(path) {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function writeChecksums(output, version) {
    const prefix = `nodestats-desktop-${version}-`
    const sums = `${prefix}SHA256SUMS.txt`
    const files = readdirSync(output)
        .filter((name) => name.startsWith(prefix) && name !== sums)
        .sort()
    writeFileSync(
        join(output, sums),
        files.map((name) => checksumLine(sha256(join(output, name)), name)).join('\n') + '\n',
    )
    return sums
}

async function auditInstaller(target, path, appName) {
    switch (target.os) {
        case 'macos': {
            const audited = await assertNativePackage(path, target.arch)
            console.log(`${target.name}: ${audited.length} Mach-O files, all ${target.arch}`)
            return
        }
        case 'windows': {
            const [payload] = assertInstallableInstaller(path, { executable: `${appName}.exe` })
            console.log(
                `${target.name}: ${payload.files} payload files, ${payload.methods.join(' + ')}, installs completely`,
            )
            return
        }
        case 'linux':
            return
        default:
            throw new Error(`Unknown release operating system ${target.os}`)
    }
}

async function releaseTarget(target, { source, version, appName, output, cargoRoot }) {
    console.log(`\n== ${target.name}`)
    const started = Date.now()
    await stageCollector(target, await buildBinaries(target, source, cargoRoot))
    await stageSmartmontoolsFor(target, resolve(generated, 'smartmontools'), source)
    const environment = { ...source }
    delete environment.ELECTRON_RUN_AS_NODE
    const invocation = pnpmCommand([
        '--filter',
        'fullstack-starter-desktop',
        'exec',
        'electron-builder',
        '--config',
        'electron-builder.config.cjs',
        '--publish',
        'never',
        ...builderArguments(target),
    ])
    await execute(invocation.command, invocation.args, { env: environment })
    const file = artifactFile(version, target)
    await auditInstaller(target, join(builderOutput, file), appName)
    copyFileSync(join(builderOutput, file), join(output, file))
    rmSync(builderOutput, { recursive: true, force: true })
    console.log(`${target.name} finished in ${Math.round((Date.now() - started) / 1000)} s: ${file}`)
}

/**
 * Builds the desktop installers of the release from a macOS arm64 host: the collector and overlay of each target are
 * cross compiled, the smartctl payload is produced for the target, and electron-builder packs the installer. The
 * installers and a `SHA256SUMS.txt` file land in the output directory.
 *
 * @param {readonly string[]} [args] Command line, see {@link parseArguments}.
 * @param {NodeJS.ProcessEnv} [env] Process environment, completed by the optional build environment file.
 * @returns {Promise<string[]>} Absolute paths of the written installers.
 * @throws {Error} When the host is not macOS arm64 or a step fails.
 */
export async function releaseMain(args = process.argv.slice(2), env = process.env) {
    if (process.platform !== 'darwin' || process.arch !== 'arm64')
        throw new Error('The desktop release is built on a macOS arm64 host')
    const options = parseArguments(args)
    const targets = selectTargets(options.targets)
    const source = {
        ...env,
        ...(options.envFile ? parseEnvironmentFile(readFileSync(options.envFile, 'utf8')) : {}),
    }
    const cargoRoot =
        source.NODESTATS_DESKTOP_RELEASE_TARGET_DIR ||
        resolve(homedir(), '.cache', 'nodestats-targets', 'desktop-release')
    mkdirSync(options.output, { recursive: true })
    rmSync(builderOutput, { recursive: true, force: true })
    const settings = options.skipPrepare
        ? { appVersion: source.APP_VERSION, appName: source.APP_NAME }
        : await prepareElectron(source)
    for (const target of targets)
        await releaseTarget(target, {
            source,
            version: settings.appVersion,
            appName: settings.appName,
            output: options.output,
            cargoRoot,
        })
    const sums = writeChecksums(options.output, settings.appVersion)
    console.log(`\nWrote ${join(options.output, sums)}`)
    return targets.map((target) => join(options.output, artifactFile(settings.appVersion, target)))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await releaseMain()
