import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import sharp from 'sharp'
import { pnpmCommand } from './process.mjs'
import { loadEnvironment } from './config.mjs'
import { buildNative, nativeBuildSettings } from './native-build.mjs'
import { stagePresentMon } from './electron-presentmon.mjs'
import { stageSmartmontools } from './smartmontools.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const desktop = resolve(root, 'desktop')

function desktopBuildSource(source, development) {
    if (!development) {
        return {
            ...source,
            APP_DOMAIN: source.APP_DOMAIN || source.PROD_APP_DOMAIN,
        }
    }
    return {
        ...source,
        APP_DOMAIN: source.DEV_APP_DOMAIN || source.APP_DOMAIN,
        APP_URL:
            source.APP_URL ||
            (source.NATIVE_API_URL ? undefined : `http://localhost:${source.DEV_HTTP_PORT || '8080'}`),
        NATIVE_APP_SCHEME: source.DEV_NATIVE_APP_SCHEME || source.NATIVE_APP_SCHEME,
    }
}

export function electronSettings(source, development = false) {
    const native = nativeBuildSettings(desktopBuildSource(source, development), development)
    const appId = native.NEXT_PUBLIC_APP_ID
    const appName = source.APP_NAME || 'Fullstack Starter'
    const appVersion = source.APP_VERSION || '0.1.0'
    const updatePublicKey = source.NODESTATS_UPDATE_PUBLIC_KEY?.trim()
    if (updatePublicKey && !/^[0-9a-f]{64}$/i.test(updatePublicKey))
        throw new Error('NODESTATS_UPDATE_PUBLIC_KEY must be an Ed25519 public key encoded in hex')
    const maintainer = source.ELECTRON_MAINTAINER?.trim() || undefined
    const bundleId = source.ELECTRON_BUNDLE_ID || `com.example.${appId.replaceAll('-', '')}`
    if (!/^[a-zA-Z][a-zA-Z0-9-]*(\.[a-zA-Z][a-zA-Z0-9-]*){2,}$/.test(bundleId) || bundleId.length > 180)
        throw new Error('ELECTRON_BUNDLE_ID must be a reverse-DNS identifier')
    if (
        !appName ||
        appName.length > 50 ||
        /[<>:"/\\|?*]/.test(appName) ||
        [...appName].some((char) => char.charCodeAt(0) < 32)
    )
        throw new Error('APP_NAME must be a portable application name of 1–50 characters')
    if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(appVersion))
        throw new Error('APP_VERSION must contain three numeric parts')
    if (maintainer && !/^[^<>\s][^<>]* <[^@\s<>]+@[^@\s<>]+>$/.test(maintainer))
        throw new Error('ELECTRON_MAINTAINER must be Name <email@example.com>')
    if (process.platform === 'linux' && !maintainer)
        throw new Error('Set ELECTRON_MAINTAINER=Name <email@example.com> for Linux packages')
    return {
        appId,
        appName,
        appVersion,
        ...(updatePublicKey ? { updatePublicKey } : {}),
        ...(maintainer ? { maintainer } : {}),
        bundleId,
        apiUrl: native.NEXT_PUBLIC_API_URL,
        webUrl: native.NEXT_PUBLIC_APP_URL,
        scheme: native.NEXT_PUBLIC_NATIVE_SCHEME,
        development,
    }
}

export function resolveClientCrate(source = process.env) {
    if (source.NODESTATS_CLIENT_DIR?.trim()) return source.NODESTATS_CLIENT_DIR.trim()
    for (const candidate of ['client', '../NodeStats-client', '../NodeStats']) {
        if (existsSync(resolve(root, candidate, 'Cargo.toml'))) return candidate
    }
    return 'client'
}

// Rust binaries packaged together in resources/collector.
export function collectorBinaries(platform = process.platform, clientCrate = 'client') {
    const suffix = platform === 'win32' ? '.exe' : ''
    return [
        { name: 'NodeStats collector', crate: clientCrate, filename: `nodestats${suffix}` },
        { name: 'Performance Monitor overlay', crate: 'desktop/overlay', filename: `nodestats-overlay${suffix}` },
    ]
}

function cargoBuild(cargo, { name, crate }) {
    const manifestPath = resolve(root, crate, 'Cargo.toml')
    const targetDir = resolve(root, crate, 'target')
    return new Promise((accept, reject) => {
        const child = spawn(
            cargo,
            ['build', '--locked', '--release', '--manifest-path', manifestPath, '--target-dir', targetDir],
            { cwd: root, stdio: 'inherit' },
        )
        child.once('error', reject)
        child.once('close', (code) => {
            if (code === 0) accept()
            else reject(new Error(`${name} build failed (${code})`))
        })
    })
}

export async function prepareElectron(source, development = false) {
    const settings = electronSettings(source, development)
    const generated = resolve(desktop, '.generated')
    const collector = resolve(generated, 'collector')
    mkdirSync(collector, { recursive: true })
    const binaries = collectorBinaries(process.platform, resolveClientCrate(source))
    const rustupCargo = resolve(homedir(), '.cargo', 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo')
    const cargo = source.CARGO || (existsSync(rustupCargo) ? rustupCargo : 'cargo')
    await Promise.all([
        buildNative(desktopBuildSource(source, development), { development, desktop: true }),
        ...binaries.map((binary) => cargoBuild(cargo, binary)),
        stageSmartmontools(resolve(generated, 'smartmontools'), source),
        ...(process.platform === 'win32' ? [stagePresentMon(collector)] : []),
    ])
    cpSync(resolve(root, 'shared/dist/workspace-panel.cjs'), resolve(generated, 'workspace-panel.cjs'))
    cpSync(resolve(root, 'shared/dist/prometheus-alerts.cjs'), resolve(generated, 'prometheus-alerts.cjs'))
    cpSync(resolve(root, 'shared/dist/process-history-core.cjs'), resolve(generated, 'process-history-core.cjs'))
    for (const { crate, filename } of binaries)
        cpSync(resolve(root, crate, 'target/release', filename), resolve(collector, filename))
    const renderer = resolve(desktop, 'renderer')
    rmSync(renderer, { recursive: true, force: true })
    cpSync(resolve(root, 'frontend/out-native'), renderer, { recursive: true })
    writeFileSync(resolve(generated, 'config.json'), `${JSON.stringify(settings, null, 2)}\n`)
    await sharp(resolve(root, source.ELECTRON_ICON || 'frontend/public/logo.svg'))
        .resize(1024, 1024, { fit: 'contain', background: '#00000000' })
        .png()
        .toFile(resolve(generated, 'icon.png'))
    const mark = await sharp(resolve(root, 'frontend/public/logo.svg'), { density: 144 })
        .resize(32, 32)
        .ensureAlpha()
        .png()
        .toBuffer()
    // The five dark bars from the product mark become the macOS template's alpha mask.
    const { data, info } = await sharp(mark).raw().toBuffer({ resolveWithObject: true })
    for (let i = 0; i < data.length; i += 4) {
        data[i + 3] = Math.round((data[i + 3] * Math.max(0, 255 - 2 * data[i])) / 255)
        data[i] = data[i + 1] = data[i + 2] = 0
    }
    await Promise.all([
        sharp(mark).toFile(resolve(generated, 'tray.png')),
        ...[16, 32].map((size) =>
            sharp(data, { raw: info })
                .resize(size, size)
                .withMetadata({ density: size === 32 ? 144 : 72 })
                .png()
                .toFile(resolve(generated, size === 32 ? 'trayTemplate@2x.png' : 'trayTemplate.png')),
        ),
    ])
    return settings
}

async function runDesktop(command) {
    await new Promise((resolveRun, reject) => {
        const environment = { ...process.env }
        delete environment.ELECTRON_RUN_AS_NODE
        const invocation = pnpmCommand(['--filter', 'fullstack-starter-desktop', command])
        const child = spawn(invocation.command, invocation.args, {
            cwd: root,
            env: environment,
            stdio: 'inherit',
        })
        child.once('error', reject)
        child.once('exit', (code) =>
            code === 0 ? resolveRun() : reject(new Error(`Electron ${command} exited ${code}`)),
        )
    })
}

export async function electronMain(args = process.argv.slice(2), source = process.env) {
    const [mode = 'prepare', ...flags] = args
    if (
        !['prepare', 'dev', 'package', 'make'].includes(mode) ||
        flags.some((flag) => !['--development', '--isolated'].includes(flag))
    )
        throw new Error('Use prepare, dev, package, or make; optional --development and --isolated')
    if (!flags.includes('--isolated')) loadEnvironment(resolve(root, '.env'))
    const development = mode === 'dev' || flags.includes('--development')
    await prepareElectron(source, development)
    if (mode !== 'prepare') await runDesktop(mode === 'dev' ? 'start' : mode)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await electronMain()
