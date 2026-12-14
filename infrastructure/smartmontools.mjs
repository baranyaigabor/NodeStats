import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const version = '7.5'
export const sourceName = `smartmontools-${version}.tar.gz`
export const windowsName = `smartmontools-${version}.win32-setup.exe`
const release = 'https://github.com/smartmontools/smartmontools/releases/download/RELEASE_7_5/'
const hashes = {
    [sourceName]: '690b83ca331378da9ea0d9d61008c4b22dde391387b9bbad7f29387f2595f76e',
    [windowsName]: '896337fcc253220614cf8cdbd5cf2321c5aa326a37a04160a672a281e6104c70',
}

export async function download(name, directory) {
    const response = await fetch(release + name, { signal: AbortSignal.timeout(60_000) })
    if (!response.ok) throw new Error(`smartmontools download failed (${response.status})`)
    const content = Buffer.from(await response.arrayBuffer())
    if (createHash('sha256').update(content).digest('hex') !== hashes[name])
        throw new Error(`smartmontools checksum mismatch for ${name}`)
    const path = join(directory, name)
    await writeFile(path, content)
    return path
}

export function smartmontoolsPayload(platform, arch) {
    if (!['darwin', 'linux', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch))
        throw new Error(`Unsupported smartmontools desktop target ${platform}/${arch}`)
    // The upstream x64 binary also runs on Windows 11 on Arm via Windows' x64 emulation.
    return platform === 'win32'
        ? { filename: 'smartctl.exe', windowsEntry: 'bin/smartctl.exe' }
        : { filename: 'smartctl' }
}

export async function stageSmartmontools(destination, env = process.env) {
    const { filename, windowsEntry } = smartmontoolsPayload(process.platform, process.arch)
    const temp = await mkdtemp(join(tmpdir(), 'nodestats-smartmontools-'))
    const run = (program, args, cwd = temp, options = {}) =>
        execFileSync(program, args, { cwd, env, stdio: 'inherit', timeout: 300_000, ...options })
    try {
        const archive = await download(sourceName, temp)
        run('tar', ['-xf', archive])
        const source = join(temp, `smartmontools-${version}`)
        let binary = join(source, filename)
        if (windowsEntry) {
            const installer = await download(windowsName, temp)
            const sevenZip =
                env.NODESTATS_7ZIP || (env.ProgramFiles ? join(env.ProgramFiles, '7-Zip', '7z.exe') : '7z.exe')
            run(sevenZip, ['x', '-y', installer, windowsEntry])
            binary = join(temp, windowsEntry)
        } else {
            const options = ['--without-libcap-ng', '--without-libsystemd', '--without-drivedbdir']
            if (process.platform === 'linux') options.push('LDFLAGS=-static-libstdc++ -static-libgcc')
            run('sh', ['./configure', ...options], source)
            run('make', ['-j2', 'smartctl'], source)
        }
        await rm(destination, { recursive: true, force: true })
        await mkdir(destination, { recursive: true })
        await copyFile(binary, join(destination, filename))
        await chmod(join(destination, filename), 0o755)
        await Promise.all([
            copyFile(join(source, 'COPYING'), join(destination, 'COPYING')),
            copyFile(join(source, 'drivedb.h'), join(destination, 'drivedb.h')),
            copyFile(archive, join(destination, sourceName)),
        ])
    } finally {
        await rm(temp, { recursive: true, force: true })
    }
}
