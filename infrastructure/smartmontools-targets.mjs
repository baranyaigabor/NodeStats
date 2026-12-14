import { execFileSync } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { download, sourceName, stageSmartmontools, version, windowsName } from './smartmontools.mjs'

const CONFIGURE_OPTIONS = ['--without-libcap-ng', '--without-libsystemd', '--without-drivedbdir']
const COMPILE_TIMEOUT_MS = 600_000

/**
 * Finds a 7-Zip executable that can unpack the NSIS installer of smartmontools.
 *
 * @param {NodeJS.ProcessEnv} env Environment; `NODESTATS_7ZIP` names the executable explicitly.
 * @returns {Promise<string>} The path of the executable.
 * @throws {Error} When neither the override nor the copy cached by electron-builder exists.
 */
export async function findSevenZip(env) {
    if (env.NODESTATS_7ZIP) return env.NODESTATS_7ZIP
    const cache = join(homedir(), 'Library', 'Caches', 'electron-builder')
    const folders = existsSync(cache) ? await readdir(cache) : []
    for (const folder of folders.filter((name) => name.startsWith('7zip@'))) {
        for (const build of await readdir(join(cache, folder))) {
            const candidate = join(cache, folder, build, 'bin', '7zz')
            if (existsSync(candidate)) return candidate
        }
    }
    throw new Error('Set NODESTATS_7ZIP to a 7-Zip executable that can unpack the smartmontools installer')
}

/**
 * Environment and arguments that configure smartmontools for a cross build.
 *
 * @param {import('./desktop-release-targets.mjs').ReleaseTarget['smartctl']} smartctl Build recipe of the target.
 * @param {NodeJS.ProcessEnv} env Environment; `ZIG` names the zig executable.
 * @returns {{ env: NodeJS.ProcessEnv, options: string[] } | undefined} The compiler setup, or nothing for other kinds.
 */
export function crossConfigure(smartctl, env) {
    if (smartctl.kind === 'darwin')
        return {
            env: { CC: `clang -arch ${smartctl.arch}`, CXX: `clang++ -arch ${smartctl.arch}` },
            options: [`--host=${smartctl.host}`, ...CONFIGURE_OPTIONS],
        }
    if (smartctl.kind === 'zig') {
        const zig = env.ZIG || 'zig'
        return {
            env: {
                CC: `${zig} cc -target ${smartctl.target}`,
                CXX: `${zig} c++ -target ${smartctl.target}`,
                AR: `${zig} ar`,
                RANLIB: `${zig} ranlib`,
                LDFLAGS: '-s',
            },
            options: [`--host=${smartctl.host}`, ...CONFIGURE_OPTIONS],
        }
    }
    return undefined
}

async function copyPayload(source, binary, destination, filename) {
    await rm(destination, { recursive: true, force: true })
    await mkdir(destination, { recursive: true })
    await copyFile(binary, join(destination, filename))
    await chmod(join(destination, filename), 0o755)
    await Promise.all([
        copyFile(join(source, 'COPYING'), join(destination, 'COPYING')),
        copyFile(join(source, 'drivedb.h'), join(destination, 'drivedb.h')),
        copyFile(join(source, '..', sourceName), join(destination, sourceName)),
    ])
}

async function buildCross(target, destination, env) {
    const temp = await mkdtemp(join(tmpdir(), 'nodestats-smartmontools-'))
    try {
        const archive = await download(sourceName, temp)
        execFileSync('tar', ['-xf', archive], { cwd: temp, stdio: 'inherit' })
        const source = join(temp, `smartmontools-${version}`)
        const { env: compiler, options } = crossConfigure(target.smartctl, env)
        const run = (program, args) =>
            execFileSync(program, args, {
                cwd: source,
                env: { ...env, ...compiler },
                stdio: 'inherit',
                timeout: COMPILE_TIMEOUT_MS,
            })
        run('sh', ['./configure', ...options])
        run('make', ['-j2', 'smartctl'])
        await copyPayload(source, join(source, 'smartctl'), destination, 'smartctl')
    } finally {
        await rm(temp, { recursive: true, force: true })
    }
}

async function extractWindows(destination, env) {
    const temp = await mkdtemp(join(tmpdir(), 'nodestats-smartmontools-'))
    try {
        const archive = await download(sourceName, temp)
        execFileSync('tar', ['-xf', archive], { cwd: temp, stdio: 'inherit' })
        const installer = await download(windowsName, temp)
        execFileSync(await findSevenZip(env), ['x', '-y', installer, 'bin/smartctl.exe'], {
            cwd: temp,
            stdio: 'inherit',
        })
        await copyPayload(
            join(temp, `smartmontools-${version}`),
            join(temp, 'bin', 'smartctl.exe'),
            destination,
            'smartctl.exe',
        )
    } finally {
        await rm(temp, { recursive: true, force: true })
    }
}

/**
 * Produces the smartmontools payload of a release target: the host build, a cross compiled smartctl, or the
 * `smartctl.exe` of the upstream Windows installer. The upstream x64 executable also serves Windows on Arm.
 *
 * @param {import('./desktop-release-targets.mjs').ReleaseTarget} target Release target.
 * @param {string} destination Directory that receives `smartctl`, its licence, the drive database and the source.
 * @param {NodeJS.ProcessEnv} [env] Environment for the tools.
 * @returns {Promise<void>} Resolves when the directory is complete.
 */
export async function stageSmartmontoolsFor(target, destination, env = process.env) {
    const { kind } = target.smartctl
    if (kind === 'native') return stageSmartmontools(destination, env)
    if (kind === 'windows') return extractWindows(destination, env)
    return buildCross(target, destination, env)
}
